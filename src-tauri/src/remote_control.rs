use futures_util::{SinkExt, StreamExt};
use reqwest::Client;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::process::Command;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use urlencoding::encode;

use tokio_tungstenite::{
    connect_async_tls_with_config,
    tungstenite::{client::IntoClientRequest, protocol::Message},
    Connector,
};

use crate::commands::monitor::collect_system_stats;
use crate::crypto::encrypt_string;
use crate::storage::DbState;

#[derive(Clone, Debug)]
pub struct WsConnectionConfig {
    pub api_host: String,
    pub api_port: u16,
    pub wss_host: Option<String>,
    pub wss_port: Option<u16>,
    pub connection_id: Option<i64>,
    pub client_id: String,
    pub secret_hash: String,
    pub initial_jwt: String,
    pub machine_name: String,
}

#[derive(Debug, Deserialize)]
struct WsTicketResponse {
    ticket: String,
    #[serde(default)]
    #[allow(dead_code)]
    expires_in: Option<i64>,
    #[serde(rename = "userId", default)]
    user_id: Option<String>,
    #[serde(rename = "userName", default)]
    user_name: Option<String>,
    #[serde(default)]
    login: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    nombre: Option<String>,
}

enum TicketError {
    Unauthorized(String),
    Transient(String),
}

#[derive(Serialize)]
struct ClientMessage {
    #[serde(rename = "id")]
    id: String,
    #[serde(rename = "name")]
    name: String,
    #[serde(rename = "message")]
    message: String,
}

/// Normaliza un host eliminando esquemas (`http://`, `https://`, `ws://`, `wss://`) y rutas residuales.
/// Retorna `(esquema_explícito, host_limpio, puerto_embebido)`.
fn parse_host_and_scheme(raw: &str) -> (Option<&'static str>, String, Option<u16>) {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();

    let (scheme, without_scheme) = if lower.starts_with("wss://") {
        (Some("wss"), &trimmed[6..])
    } else if lower.starts_with("ws://") {
        (Some("ws"), &trimmed[5..])
    } else if lower.starts_with("https://") {
        (Some("wss"), &trimmed[8..])
    } else if lower.starts_with("http://") {
        (Some("ws"), &trimmed[7..])
    } else {
        (None, trimmed)
    };

    let host_port = without_scheme.split('/').next().unwrap_or("").trim();

    // Soportar host:puerto si no es IPv6 entre corchetes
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

fn format_authority(scheme: &str, host: &str, port: u16) -> String {
    let is_default_port =
        ((scheme == "https" || scheme == "wss") && port == 443)
            || ((scheme == "http" || scheme == "ws") && port == 80);
    if is_default_port {
        format!("{}://{}", scheme, host)
    } else {
        format!("{}://{}:{}", scheme, host, port)
    }
}

/// Lee el JWT más reciente desde SQLite para soportar renovación transparente en reconexiones.
fn resolve_current_jwt(app_handle: &AppHandle, config: &WsConnectionConfig) -> Option<String> {
    if let Some(state) = app_handle.try_state::<DbState>() {
        if let Ok(conn) = state.0.lock() {
            let db_jwt: Option<String> = if let Some(cid) = config.connection_id {
                conn.query_row(
                    "SELECT jwt FROM connections WHERE id = ?1",
                    [cid],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()
                .ok()
                .flatten()
                .flatten()
            } else {
                conn.query_row(
                    "SELECT jwt FROM connections WHERE ip_address = ?1 AND port = ?2 ORDER BY id DESC LIMIT 1",
                    rusqlite::params![config.api_host, config.api_port],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()
                .ok()
                .flatten()
                .flatten()
            };

            let decrypted_jwt = crate::secret_vault::decrypt_opt_field(db_jwt);
            if let Some(j) = decrypted_jwt
                .map(|s| s.trim().to_string())
                .filter(|s| s.len() > 20 && s.contains('.'))
            {
                return Some(j);
            }
        }
    }

    let fallback = config.initial_jwt.trim();
    if fallback.len() > 20 && fallback.contains('.') {
        Some(fallback.to_string())
    } else {
        None
    }
}

/// Solicita un ticket efímero de un solo uso (TTL 30s) en `POST v1/api/sandra_ws/ticket?userId=...` protegido con JWT.
async fn request_ephemeral_ws_ticket(
    http_client: &Client,
    config: &WsConnectionConfig,
    jwt: &str,
) -> Result<WsTicketResponse, TicketError> {
    let (explicit_ws_scheme, clean_api_host, embedded_port) = parse_host_and_scheme(&config.api_host);
    let api_port = embedded_port.unwrap_or(config.api_port);

    let mut schemes_to_try: Vec<&str> = Vec::new();
    match explicit_ws_scheme {
        Some("ws") => schemes_to_try.push("http"),
        Some("wss") => schemes_to_try.push("https"),
        _ => {
            if api_port == 80 {
                schemes_to_try.push("http");
                schemes_to_try.push("https");
            } else {
                schemes_to_try.push("https");
                if api_port != 443 && api_port != 8443 {
                    schemes_to_try.push("http");
                }
            }
        }
    }

    let encoded_uid = encode(&config.client_id);
    let mut last_err = String::from("No se pudo conectar al endpoint de tickets WS");

    for http_scheme in schemes_to_try {
        let base = format_authority(http_scheme, &clean_api_host, api_port);
        let ticket_url = format!("{}/v1/api/sandra_ws/ticket?userId={}", base, encoded_uid);

        let headers = crate::commands::api::get_auth_headers(&config.secret_hash, Some(jwt.to_string()), "{}")
            .map_err(TicketError::Transient)?;

        match http_client
            .post(&ticket_url)
            .headers(headers)
            .body("{}")
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status();
                let body_text = resp.text().await.unwrap_or_default();

                if status.as_u16() == 401 || status.as_u16() == 403 {
                    return Err(TicketError::Unauthorized(format!(
                        "JWT rechazado por sandra_ws/ticket ({}): {}",
                        status.as_u16(),
                        body_text
                    )));
                }

                if !status.is_success() {
                    return Err(TicketError::Transient(format!(
                        "Error HTTP {} solicitando ticket WS: {}",
                        status.as_u16(),
                        body_text
                    )));
                }

                let parsed: WsTicketResponse = serde_json::from_str(&body_text).map_err(|e| {
                    TicketError::Transient(format!("Respuesta JSON inválida en sandra_ws/ticket: {}", e))
                })?;

                if parsed.ticket.trim().is_empty() {
                    return Err(TicketError::Transient(
                        "El servidor devolvió un ticket WebSocket vacío".to_string(),
                    ));
                }

                return Ok(parsed);
            }
            Err(net_err) => {
                last_err = format!("Fallo de red solicitando ticket en {}: {}", ticket_url, net_err);
            }
        }
    }

    Err(TicketError::Transient(last_err))
}

/// Construye la lista priorizada de destinos `(scheme, host, port)` para WS / WSS.
/// Soporta tanto puerto dedicado (`:8443`) como router principal (`:443` / `api_port`) y esquemas `ws` / `wss`.
fn build_ws_candidates(config: &WsConnectionConfig) -> Vec<(&'static str, String, u16)> {
    let raw_ws_host = config
        .wss_host
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&config.api_host);

    let (explicit_scheme, clean_host, embedded_port) = parse_host_and_scheme(raw_ws_host);
    let (_, _, embedded_api_port) = parse_host_and_scheme(&config.api_host);
    let effective_api_port = embedded_api_port.unwrap_or(config.api_port);

    let mut ports: Vec<u16> = Vec::new();
    if let Some(wp) = config.wss_port.or(embedded_port).filter(|&p| p > 0) {
        ports.push(wp);
        if effective_api_port > 0 && effective_api_port != wp {
            ports.push(effective_api_port);
        }
    } else {
        if effective_api_port > 0 {
            ports.push(effective_api_port);
        }
        if effective_api_port != 8443 {
            ports.push(8443);
        }
    }

    let mut candidates: Vec<(&'static str, String, u16)> = Vec::new();
    for p in ports {
        match explicit_scheme {
            Some(sc) => candidates.push((sc, clean_host.clone(), p)),
            None => {
                if p == 80 {
                    candidates.push(("ws", clean_host.clone(), p));
                } else {
                    candidates.push(("wss", clean_host.clone(), p));
                    if p != 443 && p != 8443 {
                        candidates.push(("ws", clean_host.clone(), p));
                    }
                }
            }
        }
    }

    candidates
}

pub async fn start_remote_listener(config: WsConnectionConfig, app_handle: AppHandle) {
    let seed_port = config.wss_port.unwrap_or(config.api_port);
    let seed_host = config
        .wss_host
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&config.api_host);
    let ws_seed_host = format!("{}:{}", seed_host, seed_port);
    let connector = crate::tls::build_ws_connector(None, &ws_seed_host)
        .unwrap_or_else(|_| Connector::NativeTls(native_tls::TlsConnector::builder().build().unwrap()));
    let http_seed_url = format!("https://{}/", ws_seed_host);
    let http_client = crate::tls::build_async_client(None, &http_seed_url, Duration::from_secs(10))
        .unwrap_or_else(|_| Client::new());

    let mut attempt_count: u32 = 0;
    let mut delay: u64 = 1;

    update_ws_status(&app_handle, "connecting");

    loop {
        // 1. Verificar que exista un JWT vigente antes de solicitar el ticket efímero
        let Some(current_jwt) = resolve_current_jwt(&app_handle, &config) else {
            println!("🔐 [WS] Sin JWT disponible para emitir ticket. Pausando listener en awaiting_auth.");
            update_ws_status(&app_handle, "awaiting_auth");
            break;
        };

        // 2. Recolectar contexto cifrado del dispositivo para el Handshake Seguro
        let machine_name = if let Some(state) = app_handle.try_state::<DbState>() {
            let conn = state.0.lock().unwrap();
            conn.query_row(
                "SELECT value FROM config WHERE key = 'machine_name'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap_or_else(|_| config.machine_name.clone())
        } else {
            config.machine_name.clone()
        };

        let stats = collect_system_stats();
        let context = serde_json::json!({
            "machine_name": machine_name,
            "os_info": stats.os_info,
            "mac_address": stats.mac_address,
            "network": stats.local_ip,
            "hash": config.secret_hash,
            "timestamp": chrono::Utc::now().to_rfc3339()
        });

        let encrypted_context =
            crate::sha256::Sha256Service::encrypt_device_context(&context, &config.secret_hash)
                .unwrap_or_else(|_| "ENCRYPTION_ERROR".to_string());
        let encoded_msg = encode(&encrypted_context);

        attempt_count += 1;
        println!(
            "🎫 [WS] Solicitando ticket efímero para Sandra Server (Intento {})...",
            attempt_count
        );

        // 3. Solicitar ticket efímero de un solo uso (TTL 30s)
        let mut ticket_data = match request_ephemeral_ws_ticket(&http_client, &config, &current_jwt).await {
            Ok(t) => t,
            Err(TicketError::Unauthorized(reason)) => {
                eprintln!("🚫 [WS] Autorización JWT expirada o inválida: {}", reason);
                clear_db_jwt(&app_handle, config.connection_id);
                set_db_disconnected(&app_handle, config.connection_id);
                update_ws_status(&app_handle, "auth_expired");
                break;
            }
            Err(TicketError::Transient(err_msg)) => {
                eprintln!("⚠️ [WS] No se pudo obtener ticket efímero: {}", err_msg);
                update_ws_status(&app_handle, "connecting");
                delay = std::cmp::min(delay * 2, 30);
                tokio::time::sleep(Duration::from_secs(delay)).await;
                continue;
            }
        };

        // 4. Probar conexión WS / WSS con el ticket efímero emitido
        let candidates = build_ws_candidates(&config);
        let mut connected_stream = None;

        for (idx, (ws_scheme, ws_host, ws_port)) in candidates.iter().enumerate() {
            if idx > 0 {
                // El ticket es de un solo uso: emitir uno fresco antes de probar el puerto/esquema alternativo
                match request_ephemeral_ws_ticket(&http_client, &config, &current_jwt).await {
                    Ok(fresh) => ticket_data = fresh,
                    Err(TicketError::Unauthorized(reason)) => {
                        eprintln!("🚫 [WS] JWT rechazado en reintento de ticket: {}", reason);
                        clear_db_jwt(&app_handle, config.connection_id);
                        set_db_disconnected(&app_handle, config.connection_id);
                        update_ws_status(&app_handle, "auth_expired");
                        return;
                    }
                    Err(TicketError::Transient(_)) => break,
                }
            }

            let resolved_uid = ticket_data
                .user_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&config.client_id);
            let resolved_uname = ticket_data
                .user_name
                .as_deref()
                .or(ticket_data.login.as_deref())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&machine_name);

            let base_ws = format_authority(ws_scheme, ws_host, *ws_port);
            let final_url = format!(
                "{}/sandra_ws?ticket={}&userId={}&userName={}&initialMessage={}&hash={}",
                base_ws,
                encode(ticket_data.ticket.trim()),
                encode(resolved_uid),
                encode(resolved_uname),
                encoded_msg,
                encode(&config.secret_hash)
            );

            println!(
                "🔌 [WS] Enlazando {}://{}:{}/sandra_ws con ticket efímero...",
                ws_scheme, ws_host, ws_port
            );

            let mut request = match final_url.as_str().into_client_request() {
                Ok(req) => req,
                Err(e) => {
                    eprintln!("Error construyendo request WS {}: {}", base_ws, e);
                    continue;
                }
            };

            if let Ok(hv) = ticket_data.ticket.trim().parse() {
                request.headers_mut().insert("X-WS-Ticket", hv);
            }

            let tls_conn = if *ws_scheme == "wss" {
                Some(connector.clone())
            } else {
                None
            };

            match connect_async_tls_with_config(request, None, false, tls_conn).await {
                Ok((ws_stream, _)) => {
                    connected_stream = Some((ws_stream, resolved_uname.to_string()));
                    break;
                }
                Err(e) => {
                    eprintln!(
                        "⚠️ [WS] Falló handshake en {}://{}:{}/sandra_ws: {}",
                        ws_scheme, ws_host, ws_port, e
                    );
                }
            }
        }

        if let Some((mut ws_stream, resolved_uname)) = connected_stream {
            println!("✅ [WS] Conectado exitosamente con ticket efímero");
            set_db_connected(&app_handle, config.connection_id);
            update_ws_status(&app_handle, "connected");
            attempt_count = 0;
            delay = 1;

            // Enviar telemetría inicial cifrada
            let stats = collect_system_stats();
            if let Ok(json_stats) = serde_json::to_string(&stats) {
                match encrypt_string(&json_stats, &config.secret_hash) {
                    Ok(encrypted_data) => {
                        let initial_payload = ClientMessage {
                            id: config.client_id.clone(),
                            name: resolved_uname,
                            message: encrypted_data,
                        };

                        if let Ok(json_str) = serde_json::to_string(&initial_payload) {
                            if let Err(e) = ws_stream.send(Message::Text(json_str.into())).await {
                                eprintln!("Error enviando mensaje inicial cifrado: {}", e);
                            }
                        }
                    }
                    Err(e) => eprintln!("Error cifrando payload inicial: {}", e),
                }
            }

            let mut heartbeat_interval = tokio::time::interval(Duration::from_secs(30));

            loop {
                tokio::select! {
                    msg = ws_stream.next() => {
                        match msg {
                            Some(Ok(Message::Text(text))) => {
                                if let Some(response) = process_command(&text, &app_handle, config.connection_id) {
                                    if let Err(e) = ws_stream.send(Message::Text(response.into())).await {
                                        eprintln!("Error enviando respuesta de comando WS: {}", e);
                                    }
                                }
                            }
                            Some(Ok(Message::Pong(_))) => {}
                            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                                println!("🔄 [WS] Conexión cerrada remotamente. Reconectando con nuevo ticket...");
                                update_ws_status(&app_handle, "connecting");
                                break;
                            }
                            _ => {}
                        }
                    }
                    _ = heartbeat_interval.tick() => {
                        if let Err(e) = ws_stream.send(Message::Ping(vec![].into())).await {
                            eprintln!("Fallo al enviar Ping (Heartbeat Zombie): {}", e);
                            update_ws_status(&app_handle, "connecting");
                            break;
                        }
                    }
                }
            }

            // Breve pausa antes de solicitar un nuevo ticket y reconectar
            tokio::time::sleep(Duration::from_secs(1)).await;
        } else {
            update_ws_status(&app_handle, "connecting");
            delay = std::cmp::min(delay * 2, 30);
            if attempt_count >= 3 {
                println!(
                    "⏳ [WS] Reintentando enlace WS con nuevo ticket en {}s...",
                    delay
                );
            }
            tokio::time::sleep(Duration::from_secs(delay)).await;
        }
    }
}

fn update_ws_status(app_handle: &AppHandle, status: &str) {
    if let Some(state) = app_handle.try_state::<crate::WsStatus>() {
        let mut ws_state = state.0.lock().unwrap();
        *ws_state = status.to_string();
    }
    let _ = app_handle.emit("connection-status", status);
}

fn set_db_connected(app_handle: &AppHandle, connection_id: Option<i64>) {
    let Some(id) = connection_id else { return };
    if let Some(state) = app_handle.try_state::<DbState>() {
        if let Ok(conn) = state.0.lock() {
            let _ = conn.execute(
                "UPDATE connections SET is_connected = 1 WHERE id = ?1",
                [id],
            );
        }
    }
}

fn clear_db_jwt(app_handle: &AppHandle, connection_id: Option<i64>) {
    let Some(id) = connection_id else { return };
    if let Some(state) = app_handle.try_state::<DbState>() {
        if let Ok(conn) = state.0.lock() {
            let _ = conn.execute(
                "UPDATE connections SET jwt = NULL WHERE id = ?1",
                [id],
            );
        }
    }
}

fn set_db_disconnected(app_handle: &AppHandle, connection_id: Option<i64>) {
    let id = match connection_id {
        Some(i) => i,
        None => return,
    };

    let state = app_handle.state::<DbState>();

    // Bloqueamos y manejamos el resultado por separado
    let lock_result = state.0.lock();

    if let Ok(conn) = lock_result {
        if let Err(e) = conn.execute(
            "UPDATE connections SET is_connected = 0 WHERE id = ?1",
            [id],
        ) {
            println!("Failed to update DB disconnection status: {}", e);
        }
    }
    // Aquí lock_result cae fuera de scope y libera el Mutex automáticamente
}

fn process_command(text: &str, app_handle: &AppHandle, connection_id: Option<i64>) -> Option<String> {
    // println!("[WS] Mensaje CRUDO recibido: {}", text);

    if let Ok(json) = serde_json::from_str::<Value>(text) {
        let msg_type = json["type"]
            .as_str()
            .or_else(|| json["Type"].as_str())
            .unwrap_or("unknown");

        match msg_type {
            "notification" | "campaign_mass" => { handle_notification_msg(app_handle, &json); None }
            "access" => { handle_access_msg(app_handle, &json, connection_id); None }
            "chat" => { handle_chat_msg(app_handle, &json); None }
            "operation" => handle_operation_msg(app_handle, &json),
            "welcome" => { handle_welcome_msg(app_handle, &json); None }
            "exec-fnx" => { handle_exec_fnx_msg(app_handle, &json); None }
            "exec-fnx-track" => { handle_exec_fnx_track_msg(app_handle, &json); None }
            "hsf" => { handle_hsf_msg(app_handle, &json); None }
            "miap_invite" | "miap_signal" => {
                let _ = app_handle.emit("miap-signaling-event", &json);
                None
            }
            "sdc_sync" => {
                let msg = json["message"].as_str().unwrap_or("");
                show_native_notification(app_handle, "Sandra Secure Mailbox", "Tienes correo pendiente por verificar en tu buzón seguro.");
                let _ = app_handle.emit("refresh-mailbox", msg);
                None
            },
            _ => { handle_legacy_msg(app_handle, &json); None }
        }
    } else {
        None
    }
}

// --- Specialized Handlers ---

fn handle_notification_msg(app_handle: &AppHandle, json: &Value) {
    let msg_field = json.get("message").or_else(|| json.get("Message"));

    let nested_title = msg_field
        .and_then(|m| m.get("title"))
        .and_then(|t| t.as_str())
        .filter(|s| !s.trim().is_empty());

    let title = nested_title
        .or_else(|| json["title"].as_str().filter(|s| !s.trim().is_empty()))
        .or_else(|| json["from"].as_str().filter(|s| !s.trim().is_empty()))
        .or_else(|| json["From"].as_str().filter(|s| !s.trim().is_empty()))
        .unwrap_or("Sandra Alert");

    let body_owned: String;
    let body: &str = if let Some(s) = msg_field.and_then(|m| m.as_str()) {
        s
    } else if let Some(b) = msg_field.and_then(|m| m.get("body")) {
        if let Some(bs) = b.as_str() {
            bs
        } else {
            body_owned = b.to_string();
            &body_owned
        }
    } else {
        "Nuevo evento detectado"
    };

    show_native_notification(app_handle, title, body);

    let normalized = serde_json::json!({
        "id": json.get("id").or_else(|| json.get("ID")).cloned().unwrap_or(Value::Null),
        "title": title,
        "message": body,
        "from": json.get("from").or_else(|| json.get("From")).cloned().unwrap_or(Value::Null),
        "raw": json,
    });
    let _ = app_handle.emit("system-notification", &normalized);
}

fn handle_access_msg(app_handle: &AppHandle, json: &Value, connection_id: Option<i64>) {
    // println!("[WS] Acceso concedido, recibiendo JWT...");
    if let Some(jwt) = json["message"].as_str() {
        if let Some(id) = connection_id {
            if let Some(state) = app_handle.try_state::<DbState>() {
                if let Ok(conn) = state.0.lock() {
                    let _ = conn.execute(
                        "UPDATE connections SET jwt = ?1 WHERE id = ?2",
                        rusqlite::params![jwt, id],
                    );
                    // println!("[WS] JWT guardado en base de datos para la conexión {}", id);
                }
            }
        }

        show_native_notification(
            app_handle,
            "Acceso Autorizado",
            "Se ha otorgado el acceso seguro a la conexión.",
        );

        let access_payload = serde_json::json!({
            "type": "chat",
            "message": "Permisos necesarios otorgados. Acceso seguro establecido.",
            "from": "Ejecución de Función",
            "jwt": jwt,
        });
        let _ = app_handle.emit("connection-authorized", json);
        let _ = app_handle.emit("chat-message", &access_payload);
    } else {
        // println!("[WS] Mensaje 'access' sin campo 'jwt'");
    }
}

fn handle_chat_msg(app_handle: &AppHandle, json: &Value) {
    // println!("[WS] Redirigiendo mensaje al sistema de Chat...");
    let _ = app_handle.emit("chat-message", json);
}

fn handle_operation_msg(app_handle: &AppHandle, json: &Value) -> Option<String> {
    // println!("[WS] Ejecutando operación de sistema...");
    let response = match json["cmd"].as_str() {
        Some("reboot") => { execute_system_reboot(); None },
        Some("status") => { /* Responder con stats */ None },
        Some("info_detail") => {
            let stats = crate::commands::monitor::collect_system_stats();
            let mut docs_count: i64 = 0;
            let mut db_size_bytes: u64 = 0;

            if let Some(state) = app_handle.try_state::<crate::storage::DbState>() {
                if let Ok(conn) = state.0.lock() {
                    docs_count = conn.query_row("SELECT COUNT(*) FROM document_history", [], |row| row.get(0)).unwrap_or(0);
                }
            }
            if let Ok(app_dir) = app_handle.path().app_data_dir() {
                let db_path = app_dir.join("sdc_secure_core.db");
                db_size_bytes = std::fs::metadata(&db_path).map(|m| m.len()).unwrap_or(0);
            }

            Some(serde_json::json!({
                "type": "operation_response",
                "cmd": "info_detail",
                "payload": {
                    "memory_total": stats.total_memory,
                    "memory_used": stats.used_memory,
                    "disk_total": stats.disk_total,
                    "disk_free": stats.disk_free,
                    "mac": stats.mac_address,
                    "ip": stats.local_ip,
                    "db_size_bytes": db_size_bytes,
                    "docs_count": docs_count,
                }
            }).to_string())
        },
        _ => { println!("Operación desconocida: {:?}", json); None },
    };
    let _ = app_handle.emit("operation-event", json);
    response
}

fn handle_welcome_msg(app_handle: &AppHandle, json: &Value) {
    // println!("[WS] Servidor dio la bienvenida");
    let _ = app_handle.emit("server-welcome", json);
}

/// Resuelve el login del usuario de la conexión activa (JWT o username) para segregación.
fn resolve_active_user_login(app_handle: &AppHandle) -> Option<String> {
    let state = app_handle.try_state::<DbState>()?;
    let conn = state.0.lock().ok()?;
    let (jwt, username): (Option<String>, Option<String>) = conn
        .query_row(
            "SELECT jwt, username FROM connections WHERE is_connected = 1 ORDER BY id DESC LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .ok()
        .flatten()?;

    if let Some(token) = jwt.filter(|t| !t.trim().is_empty()) {
        use base64::{engine::general_purpose, Engine as _};
        if let Some(payload_b64) = token.split('.').nth(1) {
            if let Ok(decoded) = general_purpose::STANDARD_NO_PAD.decode(payload_b64) {
                if let Ok(val) = serde_json::from_slice::<Value>(&decoded) {
                    let login = val["Usuario"]["usuario"]
                        .as_str()
                        .or(val["usuario"].as_str())
                        .or(val["Login"].as_str());
                    if let Some(l) = login.filter(|l| !l.trim().is_empty()) {
                        return Some(l.to_lowercase());
                    }
                }
            }
        }
    }
    username.filter(|u| !u.trim().is_empty()).map(|u| u.to_lowercase())
}

fn handle_exec_fnx_msg(app_handle: &AppHandle, json: &Value) {
    let mut safe_json = json.clone();
    let status_str = safe_json["status"].as_str().map(|s| s.to_string());

    // Notificación nativa al iniciar
    if status_str.as_deref() == Some("pending") {
        let title = "Ejecución de Tarea";
        let body = safe_json["message"].as_str().unwrap_or("Procesando comando...");
        show_native_notification(app_handle, title, body);
    } else if status_str.as_deref() == Some("error") {
        let title = "Error de Ejecución";
        let body = safe_json["message"].as_str().unwrap_or("Falló la ejecución");
        show_native_notification(app_handle, title, body);
    }

    // Si está finalizado o es un error, lo enviamos al buzón de seguridad y verificamos el payload
    if status_str.as_deref() == Some("finalizado") || status_str.as_deref() == Some("error") {
        let mut is_json = false;
        let mut is_error = status_str.as_deref() == Some("error");
        
        if let Some(payload) = safe_json.get("payload").cloned() {
            if payload.is_object() || payload.is_array() {
                is_json = true;
            } else if let Some(s) = payload.as_str() {
                if let Ok(parsed) = serde_json::from_str::<Value>(s) {
                    if parsed.is_object() || parsed.is_array() {
                        is_json = true;
                    }
                }
                if s == "ERROR" || s.to_uppercase().contains("ERROR") {
                    is_error = true;
                }
            }
            
            // Forzamos el payload a JSON string si no lo es, para prevenir SyntaxError en el cliente Angular
            if !is_json {
                let content_str = payload.as_str().unwrap_or(if is_error { "ERROR" } else { "SUCCESS" });
                let status_val = if is_error { "error" } else { status_str.as_deref().unwrap_or("finalizado") };
                let json_obj = serde_json::json!({
                    "status": status_val,
                    "message": content_str
                });
                safe_json["payload"] = serde_json::Value::String(json_obj.to_string());
                if is_error {
                    safe_json["status"] = serde_json::Value::String("error".to_string());
                    show_native_notification(app_handle, "Respuesta del Sistema", content_str);
                }
            }
        }

        let sid = safe_json["id"].as_str().or(safe_json["appId"].as_str());
        let content = safe_json["message"].as_str().unwrap_or("Sin detalle");
        let from = "Ejecución de Función";
        let detail = safe_json["payload"].to_string();
        let db_status = if is_error { "Error" } else { "Completed" };
        
        if status_str.as_deref() == Some("finalizado") && is_json {
            let body = if is_error { "Finalizado con errores" } else { &format!("Finalizado: {}", content) };
            show_native_notification(app_handle, "Ejecución de Tarea", body);
        }

        let user_login = resolve_active_user_login(app_handle);
        if let Some(state) = app_handle.try_state::<DbState>() {
            if let Ok(conn) = state.0.lock() {
                let _ = conn.execute(
                    "INSERT INTO security_mailbox (sid, content, author, status, direction, tracking_info, user_login) 
                     VALUES (?1, ?2, ?3, ?4, 'inbox', ?5, ?6)",
                    (
                        sid,
                        content,
                        Some(from),
                        Some(db_status),
                        Some(detail),
                        user_login.as_deref()
                    ),
                );
            }
        }
    }

    // Emitir para UI en tiempo real con el payload sanitizado
    let _ = app_handle.emit("background-task-event", &safe_json);
}

fn handle_exec_fnx_track_msg(app_handle: &AppHandle, json: &Value) {
    let mut safe_json = json.clone();
    let status_str = safe_json["status"].as_str().map(|s| s.to_string());
    
    if status_str.as_deref() == Some("error") {
        let content = safe_json["message"].as_str().unwrap_or("Error en ejecución");
        show_native_notification(app_handle, "Error de Ejecución", content);
    }
    
    if status_str.as_deref() == Some("finalizado") || status_str.as_deref() == Some("error") {
        let mut is_json = false;
        let mut is_error = status_str.as_deref() == Some("error");
        
        if let Some(payload) = safe_json.get("payload").cloned() {
            if payload.is_object() || payload.is_array() {
                is_json = true;
            } else if let Some(s) = payload.as_str() {
                if let Ok(parsed) = serde_json::from_str::<Value>(s) {
                    if parsed.is_object() || parsed.is_array() {
                        is_json = true;
                    }
                }
                if s == "ERROR" || s.to_uppercase().contains("ERROR") {
                    is_error = true;
                }
            }
            
            if !is_json {
                let content_str = payload.as_str().unwrap_or(if is_error { "ERROR" } else { "SUCCESS" });
                let status_val = if is_error { "error" } else { status_str.as_deref().unwrap_or("finalizado") };
                let json_obj = serde_json::json!({
                    "status": status_val,
                    "message": content_str
                });
                safe_json["payload"] = serde_json::Value::String(json_obj.to_string());
                if is_error {
                    safe_json["status"] = serde_json::Value::String("error".to_string());
                    show_native_notification(app_handle, "Respuesta del Sistema", content_str);
                }
            }
        }

        let sid = safe_json["id"].as_str().or(safe_json["appId"].as_str());
        let content = safe_json["message"].as_str().unwrap_or("Sin detalle");
        let from = "Ejecución de Función";
        let detail = safe_json["payload"].to_string();
        let db_status = if is_error { "Error" } else { "Completed" };

        let user_login = resolve_active_user_login(app_handle);
        if let Some(state) = app_handle.try_state::<DbState>() {
            if let Ok(conn) = state.0.lock() {
                let _ = conn.execute(
                    "INSERT INTO security_mailbox (sid, content, author, status, direction, tracking_info, user_login) 
                     VALUES (?1, ?2, ?3, ?4, 'inbox', ?5, ?6)",
                    (
                        sid,
                        content,
                        Some(from),
                        Some(db_status),
                        Some(detail),
                        user_login.as_deref()
                    ),
                );
            }
        }
    }
    
    // Emitir para UI en tiempo real
    let _ = app_handle.emit("background-task-event", &safe_json);
}

fn handle_hsf_msg(app_handle: &AppHandle, json: &Value) {
    // println!("[WS] Alta Seguridad Encontrada (HSF)");
    let auth_id = json["message"].as_str().unwrap_or("Desconocido");

    show_native_notification(
        app_handle,
        "Requerimiento de Alta Seguridad",
        &format!("Se solicita autorización para el Ticket: {}", auth_id),
    );

    let _ = app_handle.emit("hsf", json);
}

fn handle_legacy_msg(app_handle: &AppHandle, json: &Value) {
    // println!("[WS] Tipo desconocido o legacy. Buscando 'cmd'...");
    if let Some(cmd) = json["cmd"].as_str() {
        // println!("[WS] Comando legacy encontrado: {}", cmd);
        match cmd {
            "reboot" => execute_system_reboot(),
            "welcome" => {
                let _ = app_handle.emit("server-welcome", json);
            }
            _ => println!("Comando legacy detectado: {}", cmd),
        }
    } else {
        // println!("[WS] No se pudo determinar la acción para el mensaje");
    }
}

pub fn show_native_notification(app_handle: &AppHandle, title: &str, body: &str) {
    use tauri_plugin_notification::NotificationExt;

    // 1. Intentar ruta de recursos (Producción)
    let mut icon_path = app_handle
        .path()
        .resource_dir()
        .map(|p| p.join("icons").join("icon.png"))
        .ok();

    // 2. Si no existe, intentar ruta de desarrollo (Source)
    if icon_path.as_ref().map_or(true, |p| !p.exists()) {
        if let Ok(res_dir) = app_handle.path().resource_dir() {
            let dev_path = res_dir.join("..").join("..").join("icons").join("icon.png");
            if dev_path.exists() {
                icon_path = Some(dev_path);
            }
        }
    }

    let mut builder = app_handle.notification().builder();
    builder = builder.title(title).body(body).sound("Default");

    if let Some(path) = icon_path {
        if path.exists() {
            builder = builder.icon(path.to_string_lossy().to_string());
        }
    }

    builder
        .show()
        .unwrap_or_else(|e| println!("Error mostrando notificación: {}", e));
}

fn execute_system_reboot() {
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("shutdown").args(["/r", "/t", "0"]).spawn();
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let _ = Command::new("reboot").spawn();
    }
}
