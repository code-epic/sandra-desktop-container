use crate::miap_channel::{
    decrypt_blob_from_filebucket, encrypt_blob_for_filebucket, EncryptedBucketMeta,
    MiapChannelManager, MiapStatus, OpenedEnvelopeOut, SealedEnvelopeOut,
};
use crate::storage::DbState;
use futures_util::{SinkExt, StreamExt};
use native_tls::TlsConnector;
use reqwest::Client;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc;
use tokio_tungstenite::{
    connect_async_tls_with_config,
    tungstenite::{client::IntoClientRequest, protocol::Message},
    Connector,
};
use urlencoding::encode;
use zeroize::Zeroizing;

static MIAP: OnceLock<MiapChannelManager> = OnceLock::new();
static MIAP_RELAY: OnceLock<Mutex<Option<ActiveMiapRelay>>> = OnceLock::new();

fn manager() -> &'static MiapChannelManager {
    MIAP.get_or_init(MiapChannelManager::default)
}

fn relay_slot() -> &'static Mutex<Option<ActiveMiapRelay>> {
    MIAP_RELAY.get_or_init(|| Mutex::new(None))
}

struct ActiveMiapRelay {
    tx: mpsc::UnboundedSender<Message>,
    handle: tauri::async_runtime::JoinHandle<()>,
}

#[derive(Debug, Deserialize)]
pub struct MiapCreateSessionInput {
    pub session_id_hex: String,
    pub peer_public_b64: String,
    #[serde(default = "default_skipped")]
    pub max_skipped: u32,
}

fn default_skipped() -> u32 {
    64
}

#[derive(Debug, Clone, Serialize)]
pub struct MiapConnectionDefaults {
    pub connection_name: String,
    pub api_host: String,
    pub api_port: u16,
    pub wss_host: String,
    pub wss_port: u16,
    pub has_jwt: bool,
    pub self_login: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct MiapConnectRelayInput {
    pub session_id_hex: String,
    #[serde(default)]
    pub api_host: Option<String>,
    #[serde(default)]
    pub api_port: Option<u16>,
    #[serde(default)]
    pub wss_host: Option<String>,
    #[serde(default)]
    pub wss_port: Option<u16>,
    #[serde(default)]
    pub jwt: Option<String>,
    #[serde(default)]
    pub ticket: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MiapConnectRelayOut {
    pub endpoint: String,
    pub api_used: String,
    pub local_public_b64: String,
    pub hello_sent: String,
    pub ticket_expires_in: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct MiapTicketResponse {
    ticket: String,
    #[serde(default)]
    expires_in: Option<i64>,
}

#[derive(Debug, Clone)]
struct DbConnRecord {
    name: String,
    api_host: String,
    api_port: u16,
    wss_host: Option<String>,
    wss_port: Option<u16>,
    hash: String,
    jwt: Option<String>,
}

fn parse_host_and_port(raw: &str) -> (Option<&'static str>, String, Option<u16>) {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    let (scheme, rest) = if lower.starts_with("miap://") {
        (Some("wss"), &trimmed[7..])
    } else if lower.starts_with("miaps://") {
        (Some("wss"), &trimmed[8..])
    } else if lower.starts_with("wss://") {
        (Some("wss"), &trimmed[6..])
    } else if lower.starts_with("ws://") {
        (Some("ws"), &trimmed[5..])
    } else if lower.starts_with("https://") {
        (Some("https"), &trimmed[8..])
    } else if lower.starts_with("http://") {
        (Some("http"), &trimmed[7..])
    } else {
        (None, trimmed)
    };

    let host_port = rest.split('/').next().unwrap_or("").trim();
    if !host_port.starts_with('[') {
        if let Some((h, p_str)) = host_port.rsplit_once(':') {
            if !h.contains(':') {
                if let Ok(p) = p_str.parse::<u16>() {
                    return (scheme, h.to_string(), Some(p));
                }
            }
        }
    }
    (scheme, host_port.to_string(), None)
}

fn read_active_db_connection(state: &DbState) -> Option<DbConnRecord> {
    let conn = state.0.lock().ok()?;
    conn.query_row(
        "SELECT name, ip_address, port, wss_host, wss_port, hash, jwt
         FROM connections
         ORDER BY is_connected DESC, id DESC
         LIMIT 1",
        [],
        |row| {
            Ok(DbConnRecord {
                name: row.get::<_, Option<String>>(0)?.unwrap_or_else(|| "Sandra Server".to_string()),
                api_host: row.get::<_, String>(1)?,
                api_port: row.get::<_, u16>(2)?,
                wss_host: row.get::<_, Option<String>>(3)?,
                wss_port: row.get::<_, Option<u16>>(4)?,
                hash: row.get::<_, Option<String>>(5)?.unwrap_or_default(),
                jwt: row.get::<_, Option<String>>(6)?,
            })
        },
    )
    .optional()
    .ok()
    .flatten()
}

fn push_unique_port(list: &mut Vec<u16>, port: u16) {
    if port > 0 && !list.contains(&port) {
        list.push(port);
    }
}

async fn fetch_miap_ticket(
    http_client: &Client,
    api_scheme: Option<&str>,
    api_host: &str,
    api_ports: &[u16],
    hash: &str,
    jwt: &str,
) -> Result<(MiapTicketResponse, String), String> {
    let mut last_err = String::from("No se pudo contactar el endpoint /v1/api/miap/ticket.");

    for &port in api_ports {
        let schemes: &[&str] = match api_scheme {
            Some("http") | Some("ws") => &["http"],
            Some("https") | Some("wss") => &["https"],
            _ if port == 80 => &["http", "https"],
            _ => &["https"],
        };

        for &scheme in schemes {
            let base = if (scheme == "https" && port == 443) || (scheme == "http" && port == 80) {
                format!("{}://{}", scheme, api_host)
            } else {
                format!("{}://{}:{}", scheme, api_host, port)
            };
            let url = format!("{}/v1/api/miap/ticket", base);
            let headers = crate::commands::api::get_auth_headers(hash, Some(jwt.to_string()), "{}")?;

            match http_client.post(&url).headers(headers).body("{}").send().await {
                Ok(resp) => {
                    let status = resp.status();
                    let body_text = resp.text().await.unwrap_or_default();

                    if status.as_u16() == 404 && port == 8443 {
                        last_err = format!(
                            "El puerto 8443 solo expone WebSockets (/miap); la API REST vive en 443 o 2004 ({}).",
                            url
                        );
                        continue;
                    }

                    if status.as_u16() == 403 && body_text.contains("MIAP disabled") {
                        return Err(
                            "El relay MIAP está deshabilitado en el servidor (HTTP 403: MIAP disabled). Activa [miap] enabled = true en go/sandra/sandra.ini y recarga/reinicia Sandra Server."
                                .to_string(),
                        );
                    }

                    if status.as_u16() == 401 || status.as_u16() == 403 {
                        return Err(format!(
                            "Autorización rechazada en {} (HTTP {}): {}",
                            url,
                            status.as_u16(),
                            body_text.trim()
                        ));
                    }

                    if !status.is_success() {
                        last_err = format!("HTTP {} en {}: {}", status.as_u16(), url, body_text.trim());
                        continue;
                    }

                    let parsed: MiapTicketResponse = serde_json::from_str(&body_text)
                        .map_err(|e| format!("Respuesta JSON inválida de {}: {}", url, e))?;
                    if parsed.ticket.trim().is_empty() {
                        return Err("El servidor devolvió un ticket MIAP vacío.".to_string());
                    }
                    return Ok((parsed, base));
                }
                Err(e) => {
                    last_err = format!("Error de red hacia {}: {}", url, e);
                }
            }
        }
    }

    Err(last_err)
}

fn close_previous_relay() {
    if let Ok(mut guard) = relay_slot().lock() {
        if let Some(prev) = guard.take() {
            let _ = prev.tx.send(Message::Text("MIAP/1.0 BYE".into()));
            let _ = prev.tx.send(Message::Close(None));
            prev.handle.abort();
        }
    }
}

fn extract_login_from_jwt(jwt: Option<&str>) -> Option<String> {
    use base64::Engine;
    let token = jwt?.trim();
    let payload_b64 = token.split('.').nth(1)?;
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload_b64)
        .or_else(|_| base64::engine::general_purpose::STANDARD.decode(payload_b64))
        .ok()?;
    let v: serde_json::Value = serde_json::from_slice(&decoded).ok()?;
    for key in ["login", "usuario", "user", "username", "preferred_username", "sub"] {
        if let Some(s) = v.get(key).and_then(|x| x.as_str()) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    for container in ["Usuario", "usuario", "user"] {
        if let Some(obj) = v.get(container) {
            for key in ["Login", "login", "Usuario", "usuario", "Cedula", "cedula"] {
                if let Some(s) = obj.get(key).and_then(|x| x.as_str()) {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        return Some(trimmed.to_string());
                    }
                }
            }
        }
    }
    None
}

#[tauri::command]
pub fn miap_active_connection(state: tauri::State<'_, DbState>) -> Result<MiapConnectionDefaults, String> {
    if let Some(rec) = read_active_db_connection(&state) {
        let (_, clean_api_host, emb_api_port) = parse_host_and_port(&rec.api_host);
        let api_host = if clean_api_host.is_empty() {
            "localhost".to_string()
        } else {
            clean_api_host
        };
        let api_port = emb_api_port.unwrap_or(rec.api_port).max(1);

        let raw_wss = rec
            .wss_host
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&api_host);
        let (_, clean_wss_host, emb_wss_port) = parse_host_and_port(raw_wss);
        let wss_host = if clean_wss_host.is_empty() {
            api_host.clone()
        } else {
            clean_wss_host
        };
        let wss_port = rec.wss_port.or(emb_wss_port).filter(|&p| p > 0).unwrap_or(8443);
        let has_jwt = rec
            .jwt
            .as_deref()
            .map(|t| t.trim().len() > 20 && t.contains('.'))
            .unwrap_or(false);
        let self_login = extract_login_from_jwt(rec.jwt.as_deref());

        return Ok(MiapConnectionDefaults {
            connection_name: rec.name,
            api_host,
            api_port,
            wss_host,
            wss_port,
            has_jwt,
            self_login,
        });
    }

    Ok(MiapConnectionDefaults {
        connection_name: "Localhost (sin perfil activo)".to_string(),
        api_host: "localhost".to_string(),
        api_port: 443,
        wss_host: "localhost".to_string(),
        wss_port: 8443,
        has_jwt: false,
        self_login: None,
    })
}

#[tauri::command]
pub async fn miap_connect_relay(
    app: AppHandle,
    state: tauri::State<'_, DbState>,
    input: MiapConnectRelayInput,
) -> Result<MiapConnectRelayOut, String> {
    close_previous_relay();

    let local_public_b64 = manager().generate_local_public()?;
    let hello_line = manager().build_hello(
        &input.session_id_hex,
        &local_public_b64,
        "sig-sdc",
        "kid-sdc",
    )?;

    let db_rec = read_active_db_connection(&state);

    let raw_api_host = input
        .api_host
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| db_rec.as_ref().map(|r| r.api_host.as_str()))
        .unwrap_or("localhost");
    let (api_scheme, clean_api_host, emb_api_port) = parse_host_and_port(raw_api_host);
    let api_host = if clean_api_host.is_empty() {
        "localhost".to_string()
    } else {
        clean_api_host
    };
    let primary_api_port = input
        .api_port
        .filter(|&p| p > 0)
        .or(emb_api_port)
        .or_else(|| db_rec.as_ref().map(|r| r.api_port))
        .unwrap_or(443);

    let raw_wss_host = input
        .wss_host
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            db_rec
                .as_ref()
                .and_then(|r| r.wss_host.as_deref())
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or(&api_host);
    let (wss_scheme_opt, clean_wss_host, emb_wss_port) = parse_host_and_port(raw_wss_host);
    let wss_host = if clean_wss_host.is_empty() {
        api_host.clone()
    } else {
        clean_wss_host
    };
    let primary_wss_port = input
        .wss_port
        .filter(|&p| p > 0)
        .or(emb_wss_port)
        .or_else(|| db_rec.as_ref().and_then(|r| r.wss_port).filter(|&p| p > 0))
        .unwrap_or(8443);

    let effective_jwt = input
        .jwt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            db_rec
                .as_ref()
                .and_then(|r| r.jwt.as_deref())
                .map(str::trim)
                .filter(|s| s.len() > 20 && s.contains('.'))
                .map(str::to_string)
        });

    let hash = crate::commands::api::resolve_connection_hash(
        &state,
        &api_host,
        primary_api_port,
        db_rec.as_ref().map(|r| r.hash.as_str()).unwrap_or(""),
    );

    let http_client = Client::builder()
        .danger_accept_invalid_certs(true)
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("Error inicializando cliente HTTP MIAP: {}", e))?;

    // Candidatos de puerto API REST (/v1/api/miap/ticket vive en Enrutador: 443 / 2004, no en 8443)
    let mut api_ports = Vec::new();
    if primary_api_port == 8443 {
        push_unique_port(&mut api_ports, 443);
        push_unique_port(&mut api_ports, 2004);
        push_unique_port(&mut api_ports, 8443);
    } else {
        push_unique_port(&mut api_ports, primary_api_port);
        if api_host == "localhost" || api_host == "127.0.0.1" {
            push_unique_port(&mut api_ports, 443);
            push_unique_port(&mut api_ports, 2004);
        }
    }

    let manual_ticket = input
        .ticket
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let (mut current_ticket, mut expires_in, api_used) = if let Some(t) = manual_ticket.clone() {
        (t, None, format!("manual ({}:{})", api_host, primary_api_port))
    } else {
        let Some(ref jwt) = effective_jwt else {
            return Err(
                "No hay sesión JWT activa en Sandra Desktop. Inicia sesión primero en Conexiones o pega un token JWT en Ajustes de servidor."
                    .to_string(),
            );
        };
        let (tk, base_used) =
            fetch_miap_ticket(&http_client, api_scheme, &api_host, &api_ports, &hash, jwt).await?;
        (tk.ticket, tk.expires_in, base_used)
    };

    // Candidatos de puerto WebSocket (/miap está registrado tanto en WsEnrutador 8443 como en Enrutador 443/2004)
    let mut ws_ports = Vec::new();
    push_unique_port(&mut ws_ports, primary_wss_port);
    push_unique_port(&mut ws_ports, primary_api_port);
    if wss_host == "localhost" || wss_host == "127.0.0.1" {
        push_unique_port(&mut ws_ports, 8443);
        push_unique_port(&mut ws_ports, 443);
        push_unique_port(&mut ws_ports, 2004);
    }

    let mut tls_builder = TlsConnector::builder();
    tls_builder.danger_accept_invalid_certs(true);
    tls_builder.min_protocol_version(Some(native_tls::Protocol::Tlsv12));
    let tls_connector = Connector::NativeTls(
        tls_builder
            .build()
            .map_err(|e| format!("Error TLS MIAP: {}", e))?,
    );

    let mut connected = None;
    let mut last_ws_err = String::from("No se pudo abrir WebSocket MIAP.");

    for (idx, &ws_port) in ws_ports.iter().enumerate() {
        if idx > 0 && manual_ticket.is_none() {
            if let Some(ref jwt) = effective_jwt {
                if let Ok((fresh, _)) =
                    fetch_miap_ticket(&http_client, api_scheme, &api_host, &api_ports, &hash, jwt).await
                {
                    current_ticket = fresh.ticket;
                    expires_in = fresh.expires_in;
                }
            }
        }

        let ws_scheme = match wss_scheme_opt {
            Some("ws") | Some("http") => "ws",
            Some("wss") | Some("https") => "wss",
            _ if ws_port == 80 => "ws",
            _ => "wss",
        };
        let authority = if (ws_scheme == "wss" && ws_port == 443) || (ws_scheme == "ws" && ws_port == 80) {
            format!("{}://{}", ws_scheme, wss_host)
        } else {
            format!("{}://{}:{}", ws_scheme, wss_host, ws_port)
        };
        let ws_url = format!("{}/miap?ticket={}", authority, encode(current_ticket.trim()));
        let miap_display = format!("miap://{}:{}/miap", wss_host, ws_port);

        let request = match ws_url.as_str().into_client_request() {
            Ok(req) => req,
            Err(e) => {
                last_ws_err = format!("URL WS inválida ({}): {}", miap_display, e);
                continue;
            }
        };

        let connector_opt = if ws_scheme == "wss" {
            Some(tls_connector.clone())
        } else {
            None
        };

        match connect_async_tls_with_config(request, None, false, connector_opt).await {
            Ok((stream, _)) => {
                connected = Some((stream, miap_display));
                break;
            }
            Err(e) => {
                last_ws_err = format!("Fallo conectando a {}: {}", miap_display, e);
            }
        }
    }

    let (mut ws_stream, endpoint_display) = connected.ok_or(last_ws_err)?;

    // Enviar inmediatamente HELLO de negociación MIAP/1.0 al servidor
    ws_stream
        .send(Message::Text(hello_line.clone().into()))
        .await
        .map_err(|e| format!("Conectó al servidor pero falló envío de HELLO: {}", e))?;

    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
    let app_events = app.clone();

    let join_handle = tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                Some(out_msg) = rx.recv() => {
                    let is_close = matches!(out_msg, Message::Close(_));
                    if let Err(e) = ws_stream.send(out_msg).await {
                        let _ = app_events.emit("miap-ws-event", serde_json::json!({
                            "kind": "error",
                            "message": format!("Error enviando trama MIAP: {}", e),
                        }));
                        break;
                    }
                    if is_close {
                        break;
                    }
                }
                incoming = ws_stream.next() => {
                    match incoming {
                        Some(Ok(Message::Text(text))) => {
                            let raw = text.to_string();
                            match manager().parse_control(&raw) {
                                Ok((verb, args)) => {
                                    let _ = app_events.emit("miap-ws-event", serde_json::json!({
                                        "kind": "control",
                                        "verb": verb,
                                        "args": args,
                                        "raw": raw,
                                    }));
                                    // Rendezvous automático: OK <sid> <peer_eph_32B> <sig> ...
                                    if verb == "OK" && args.len() >= 2 {
                                        if let Ok(status) = manager().create_session(
                                            args[0].clone(),
                                            args[1].clone(),
                                            64,
                                        ) {
                                            let _ = app_events.emit("miap-ws-event", serde_json::json!({
                                                "kind": "paired",
                                                "status": status,
                                            }));
                                        }
                                    } else if verb == "ROTATE" && args.len() >= 2 {
                                        if let Ok(next_ep) = args[1].parse::<u32>() {
                                            if let Ok(status) = manager().rotate_epoch(&args[0], next_ep) {
                                                let _ = app_events.emit("miap-ws-event", serde_json::json!({
                                                    "kind": "rotated",
                                                    "status": status,
                                                }));
                                            }
                                        }
                                    } else if verb == "REKEY" && args.len() >= 2 {
                                        if let Ok(status) = manager().rekey_peer(&args[0], &args[1]) {
                                            let _ = app_events.emit("miap-ws-event", serde_json::json!({
                                                "kind": "rekeyed",
                                                "status": status,
                                            }));
                                        }
                                    }
                                }
                                Err(_) => {
                                    let _ = app_events.emit("miap-ws-event", serde_json::json!({
                                        "kind": "control",
                                        "verb": "RAW",
                                        "args": [],
                                        "raw": raw,
                                    }));
                                }
                            }
                        }
                        Some(Ok(Message::Binary(bytes))) => {
                            let slice = bytes.as_ref();
                            let _ = app_events.emit("miap-ws-event", serde_json::json!({
                                "kind": "envelope",
                                "bytes": slice.len(),
                                "envelope_hex": hex::encode(slice),
                            }));
                        }
                        Some(Ok(Message::Ping(payload))) => {
                            let _ = ws_stream.send(Message::Pong(payload)).await;
                        }
                        Some(Ok(Message::Pong(_))) => {}
                        Some(Ok(Message::Close(frame))) => {
                            let reason = frame
                                .map(|f| format!("code={}, reason={}", f.code, f.reason))
                                .unwrap_or_else(|| "cierre limpio".to_string());
                            let _ = app_events.emit("miap-ws-event", serde_json::json!({
                                "kind": "closed",
                                "reason": reason,
                            }));
                            break;
                        }
                        Some(Ok(_)) => {}
                        Some(Err(e)) => {
                            let _ = app_events.emit("miap-ws-event", serde_json::json!({
                                "kind": "closed",
                                "reason": format!("conexión cerrada: {}", e),
                            }));
                            break;
                        }
                        None => {
                            let _ = app_events.emit("miap-ws-event", serde_json::json!({
                                "kind": "closed",
                                "reason": "fin de stream",
                            }));
                            break;
                        }
                    }
                }
            }
        }
    });

    if let Ok(mut guard) = relay_slot().lock() {
        *guard = Some(ActiveMiapRelay {
            tx,
            handle: join_handle,
        });
    }

    Ok(MiapConnectRelayOut {
        endpoint: endpoint_display,
        api_used,
        local_public_b64,
        hello_sent: hello_line,
        ticket_expires_in: expires_in,
    })
}

#[tauri::command]
pub fn miap_disconnect_relay() -> Result<(), String> {
    close_previous_relay();
    Ok(())
}

#[tauri::command]
pub fn miap_send_control(line: String) -> Result<(), String> {
    let clean = line.trim();
    if clean.is_empty() {
        return Err("Línea de control MIAP vacía.".to_string());
    }
    let guard = relay_slot()
        .lock()
        .map_err(|_| "Mutex de transporte MIAP envenenado.".to_string())?;
    let active = guard
        .as_ref()
        .ok_or_else(|| "No hay conexión activa con el servidor MIAP.".to_string())?;
    active
        .tx
        .send(Message::Text(clean.to_string().into()))
        .map_err(|_| "El canal WebSocket MIAP ya no está abierto.".to_string())
}

#[tauri::command]
pub fn miap_send_envelope(envelope_hex: String) -> Result<(), String> {
    let bytes = hex::decode(envelope_hex.trim())
        .map_err(|e| format!("Sobre MIAP hexadecimal inválido: {}", e))?;
    let guard = relay_slot()
        .lock()
        .map_err(|_| "Mutex de transporte MIAP envenenado.".to_string())?;
    let active = guard
        .as_ref()
        .ok_or_else(|| "No hay conexión activa con el servidor MIAP.".to_string())?;
    active
        .tx
        .send(Message::Binary(bytes.into()))
        .map_err(|_| "El canal WebSocket MIAP ya no está abierto.".to_string())
}

#[tauri::command]
pub fn miap_create_session(input: MiapCreateSessionInput) -> Result<MiapStatus, String> {
    manager().create_session(input.session_id_hex, input.peer_public_b64, input.max_skipped)
}

#[tauri::command]
pub fn miap_status(session_id_hex: String) -> Result<MiapStatus, String> {
    manager().status(&session_id_hex)
}

#[tauri::command]
pub fn miap_close_session(session_id_hex: String) -> Result<(), String> {
    manager().close(&session_id_hex)
}

#[tauri::command]
pub fn miap_build_hello(
    session_id_hex: String,
    eph_b64: String,
    sig: String,
    kid: String,
) -> Result<String, String> {
    manager().build_hello(&session_id_hex, &eph_b64, &sig, &kid)
}

#[tauri::command]
pub fn miap_parse_control(line: String) -> Result<serde_json::Value, String> {
    let (verb, args) = manager().parse_control(&line)?;
    Ok(serde_json::json!({ "verb": verb, "args": args }))
}

#[tauri::command]
pub fn miap_seal_envelope(
    session_id_hex: String,
    payload: Vec<u8>,
    flags: Option<u8>,
    ack: Option<u64>,
    counter: Option<u64>,
) -> Result<SealedEnvelopeOut, String> {
    manager().seal(
        &session_id_hex,
        payload,
        flags.unwrap_or(0),
        ack.unwrap_or(0),
        counter,
    )
}

#[tauri::command]
pub fn miap_open_envelope(
    session_id_hex: String,
    envelope_hex: String,
) -> Result<OpenedEnvelopeOut, String> {
    manager().open(&session_id_hex, &envelope_hex)
}

#[tauri::command]
pub fn miap_generate_local_public() -> Result<String, String> {
    manager().generate_local_public()
}

#[tauri::command]
pub fn miap_regenerate_local_public() -> Result<String, String> {
    manager().regenerate_local_public()
}

#[tauri::command]
pub fn miap_rotate_epoch(session_id_hex: String, next_epoch: u32) -> Result<MiapStatus, String> {
    manager().rotate_epoch(&session_id_hex, next_epoch)
}

#[derive(Debug, Clone, Serialize)]
pub struct MiapEncryptedBucketOut {
    pub cipher_bytes: Vec<u8>,
    pub meta: EncryptedBucketMeta,
}

#[derive(Debug, Deserialize)]
pub struct MiapDecryptBucketInput {
    pub cipher_bytes: Vec<u8>,
    pub dek_b64: String,
    pub nonce_b64: String,
    pub sha256_plain: String,
    #[serde(default)]
    pub sha256_cipher: String,
    pub orig_mime: String,
}

#[tauri::command]
pub fn miap_encrypt_bucket_payload(
    plain: Vec<u8>,
    orig_mime: String,
) -> Result<MiapEncryptedBucketOut, String> {
    let z_plain = Zeroizing::new(plain);
    let (cipher_bytes, meta) = encrypt_blob_for_filebucket(&z_plain, &orig_mime)?;
    Ok(MiapEncryptedBucketOut { cipher_bytes, meta })
}

#[tauri::command]
pub fn miap_decrypt_bucket_payload(input: MiapDecryptBucketInput) -> Result<Vec<u8>, String> {
    decrypt_blob_from_filebucket(
        &input.cipher_bytes,
        &input.dek_b64,
        &input.nonce_b64,
        &input.sha256_plain,
        &input.sha256_cipher,
        &input.orig_mime,
    )
}

#[tauri::command]
pub async fn miap_upload_bucket_bytes(
    state: tauri::State<'_, DbState>,
    bucket_id: String,
    object_name: String,
    cipher_bytes: Vec<u8>,
    api_host: Option<String>,
    api_port: Option<u16>,
    jwt: Option<String>,
) -> Result<serde_json::Value, String> {
    let db_rec = read_active_db_connection(&state);
    let raw_host = api_host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| db_rec.as_ref().map(|r| r.api_host.as_str()))
        .unwrap_or("localhost");
    let (scheme_opt, clean_host, emb_port) = parse_host_and_port(raw_host);
    let host = if clean_host.is_empty() { "localhost".to_string() } else { clean_host };
    let port = api_port
        .filter(|&p| p > 0)
        .or(emb_port)
        .or_else(|| db_rec.as_ref().map(|r| r.api_port).filter(|&p| p > 0))
        .unwrap_or(443);
    let scheme = match scheme_opt {
        Some("http") => "http",
        Some("https") => "https",
        _ if port == 80 => "http",
        _ => "https",
    };
    let effective_jwt = jwt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            db_rec
                .as_ref()
                .and_then(|r| r.jwt.as_deref())
                .map(str::trim)
                .filter(|s| s.len() > 20 && s.contains('.'))
                .map(str::to_string)
        })
        .ok_or_else(|| "JWT requerido para subir objeto MIAP".to_string())?;

    let client = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| format!("Error cliente HTTP MIAP: {e}"))?;

    let url = format!("{scheme}://{host}:{port}/v1/api/miap/filebuckets/{}", encode(bucket_id.trim()));
    let part = reqwest::multipart::Part::bytes(cipher_bytes)
        .file_name(object_name)
        .mime_str("application/octet-stream")
        .map_err(|e| format!("Error creando parte multipart: {e}"))?;
    let form = reqwest::multipart::Form::new()
        .text("identificador", bucket_id)
        .part("archivos", part);

    let resp = client
        .post(&url)
        .bearer_auth(&effective_jwt)
        .multipart(form)
        .send()
        .await
        .map_err(|e| format!("Error subiendo objeto a MIAP FileBuckets: {e}"))?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("HTTP {} en miap/filebuckets: {}", status.as_u16(), text));
    }
    serde_json::from_str(&text).map_err(|e| format!("JSON inválido de miap/filebuckets: {e}"))
}

#[tauri::command]
pub async fn miap_download_bucket_bytes(
    state: tauri::State<'_, DbState>,
    bucket_id: String,
    object_name: String,
    api_host: Option<String>,
    api_port: Option<u16>,
    jwt: Option<String>,
) -> Result<Vec<u8>, String> {
    let db_rec = read_active_db_connection(&state);
    let raw_host = api_host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| db_rec.as_ref().map(|r| r.api_host.as_str()))
        .unwrap_or("localhost");
    let (scheme_opt, clean_host, emb_port) = parse_host_and_port(raw_host);
    let host = if clean_host.is_empty() { "localhost".to_string() } else { clean_host };
    let port = api_port
        .filter(|&p| p > 0)
        .or(emb_port)
        .or_else(|| db_rec.as_ref().map(|r| r.api_port).filter(|&p| p > 0))
        .unwrap_or(443);
    let scheme = match scheme_opt {
        Some("http") => "http",
        Some("https") => "https",
        _ if port == 80 => "http",
        _ => "https",
    };
    let effective_jwt = jwt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            db_rec
                .as_ref()
                .and_then(|r| r.jwt.as_deref())
                .map(str::trim)
                .filter(|s| s.len() > 20 && s.contains('.'))
                .map(str::to_string)
        })
        .ok_or_else(|| "JWT requerido para descargar objeto MIAP".to_string())?;

    let client = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| format!("Error cliente HTTP MIAP: {e}"))?;

    let url = format!(
        "{scheme}://{host}:{port}/v1/api/miap/dwscdn/{}/{}",
        encode(bucket_id.trim()),
        encode(object_name.trim())
    );
    let resp = client
        .get(&url)
        .bearer_auth(&effective_jwt)
        .send()
        .await
        .map_err(|e| format!("Error descargando objeto desde MIAP DwsCDN: {e}"))?;

    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("HTTP {} en miap/dwscdn: {}", status.as_u16(), text));
    }
    resp.bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|e| format!("Error leyendo bytes MIAP DwsCDN: {e}"))
}

fn write_os_clipboard(value: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut child = Command::new("pbcopy")
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|e| format!("No se pudo abrir pbcopy: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(value.as_bytes())
                .map_err(|e| format!("Error escribiendo en portapapeles: {e}"))?;
        }
        let status = child
            .wait()
            .map_err(|e| format!("Error esperando pbcopy: {e}"))?;
        if !status.success() {
            return Err("pbcopy terminó con error".to_string());
        }
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        let mut child = Command::new("cmd")
            .args(["/C", "clip"])
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|e| format!("No se pudo abrir clip: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(value.as_bytes());
        }
        let _ = child.wait();
        return Ok(());
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        for (bin, args) in [
            ("wl-copy", &[][..]),
            ("xclip", &["-selection", "clipboard"][..]),
        ] {
            if let Ok(mut child) = Command::new(bin).args(args).stdin(Stdio::piped()).spawn() {
                if let Some(mut stdin) = child.stdin.take() {
                    let _ = stdin.write_all(value.as_bytes());
                }
                if child.wait().map(|s| s.success()).unwrap_or(false) {
                    return Ok(());
                }
            }
        }
        Err("No se encontró gestor de portapapeles nativo (wl-copy / xclip)".to_string())
    }
}

fn read_os_clipboard() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("pbpaste").output().ok()?;
        if out.status.success() {
            return String::from_utf8(out.stdout).ok();
        }
        return None;
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

/// Copia un secreto en el portapapeles del sistema y lo purga tras `ttl_secs`
/// únicamente si el hash SHA-256 sigue coincidiendo con el secreto copiado.
#[tauri::command]
pub async fn miap_secure_copy_ttl(secret: String, ttl_secs: Option<u64>) -> Result<(), String> {
    let z_secret = Zeroizing::new(secret);
    write_os_clipboard(z_secret.as_str())?;
    let expected_hash = Sha256::digest(z_secret.as_bytes());
    let wait_secs = ttl_secs.unwrap_or(15);

    if wait_secs > 0 {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(wait_secs.min(300))).await;
            let should_clear = match read_os_clipboard() {
                Some(current) => Sha256::digest(current.as_bytes()) == expected_hash,
                None => true,
            };
            if should_clear {
                let _ = write_os_clipboard("");
            }
        });
    }
    Ok(())
}
