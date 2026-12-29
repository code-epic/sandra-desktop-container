use crate::remote_control;
use crate::storage::DbState;
use futures_util::future::join_all;
use local_ip_address::local_ip;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Connection {
    pub id: Option<i32>,
    pub name: String,
    pub ip_address: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
    pub last_connected: Option<String>,
    pub wss_host: Option<String>,
    pub wss_port: Option<u16>,
    pub is_connected: Option<bool>,
    pub jwt: Option<String>,
    pub hash: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct PortProbeResult {
    pub port: u16,
    pub service_role: String,
    pub recommended_use: String, // "api" | "wss" | "custom"
    pub open: bool,
    pub latency_ms: Option<u64>,
    pub protocol_hint: String,
    pub http_status: Option<u16>,
    pub detail: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct MiapProbeStatus {
    pub detected: bool,
    pub enabled: bool,
    pub protocol: String,
    pub status: String, // "READY" | "DISABLED" | "UNSUPPORTED" | "UNREACHABLE"
    pub handshake_verb: Option<String>,
    pub transports: Vec<String>,
    pub suites: Vec<String>,
    pub ws_path: Option<String>,
    pub max_envelope_bytes: Option<u64>,
    pub latency_ms: Option<u64>,
    pub detail: String,
}

#[derive(Deserialize, Debug, Default)]
struct MiapHelloJson {
    #[serde(default)]
    protocol: Option<String>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    handshake_verb: Option<String>,
    #[serde(default)]
    transports: Vec<String>,
    #[serde(default)]
    suites: Vec<String>,
    #[serde(default)]
    ws_path: Option<String>,
    #[serde(default)]
    max_envelope_bytes: Option<u64>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct PortScanReport {
    pub host: String,
    pub resolved_ips: Vec<String>,
    pub is_private_lan: bool,
    pub ports: Vec<PortProbeResult>,
    pub recommended_api_port: Option<u16>,
    pub recommended_wss_port: Option<u16>,
    pub miap: Option<MiapProbeStatus>,
    pub total_duration_ms: u64,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ConnectionTraceStep {
    pub step: u8,
    pub stage: String,
    pub target: String,
    pub status: String, // "ok" | "warn" | "fail" | "skip"
    pub latency_ms: u64,
    pub detail: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ConnectionTraceReport {
    pub host: String,
    pub api_port: u16,
    pub wss_host: String,
    pub wss_port: u16,
    pub resolved_ips: Vec<String>,
    pub is_private_lan: bool,
    pub overall_ok: bool,
    pub total_duration_ms: u64,
    pub summary: String,
    pub miap: Option<MiapProbeStatus>,
    pub steps: Vec<ConnectionTraceStep>,
}

/// Calcula el hash determinístico de 32 caracteres de identidad para una conexión Sandra.
pub fn compute_connection_identity_hash(name: &str, username: Option<&str>) -> String {
    let stats = crate::commands::monitor::collect_system_stats();
    let account = username
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| name.trim());
    let to_hash = format!("{}{}", stats.mac_address, account);
    let mut hash = crate::sha256::Sha256Service::hash(&to_hash);
    if hash.len() > 32 {
        hash.truncate(32);
    }
    hash
}

/// Limpia un host introducido por el usuario (remueve `https://`, `http://`, `wss://`, rutas `/...` y extrae puerto embebido).
pub fn normalize_host_input(raw: &str) -> (String, Option<u16>) {
    let mut s = raw.trim();
    for prefix in ["https://", "http://", "wss://", "ws://"] {
        if s.len() >= prefix.len() && s[..prefix.len()].eq_ignore_ascii_case(prefix) {
            s = &s[prefix.len()..];
            break;
        }
    }
    let host_port = s.split('/').next().unwrap_or("").trim();
    if host_port.starts_with('[') {
        if let Some(end_bracket) = host_port.find(']') {
            let ipv6 = &host_port[1..end_bracket];
            let rest = &host_port[end_bracket + 1..];
            let port = rest
                .strip_prefix(':')
                .and_then(|p| p.parse::<u16>().ok());
            return (ipv6.to_ascii_lowercase(), port);
        }
    }
    if let Some((h, p_str)) = host_port.rsplit_once(':') {
        if !h.contains(':') {
            if let Ok(p) = p_str.parse::<u16>() {
                return (h.trim().to_ascii_lowercase(), Some(p));
            }
        }
    }
    (host_port.to_ascii_lowercase(), None)
}

fn format_socket_target(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{}]:{}", host, port)
    } else {
        format!("{}:{}", host, port)
    }
}

fn describe_port_role(port: u16) -> (&'static str, &'static str) {
    match port {
        80 => ("HTTP / Consola & Redirección Sandra", "api"),
        443 => ("HTTPS / Sandra REST API (/v1/api/)", "api"),
        8443 => ("WSS / Control Tiempo Real & MIAP", "wss"),
        8080 => ("HTTP / Gateway Alterno", "api"),
        _ => ("Puerto Personalizado", "custom"),
    }
}

#[tauri::command]
pub async fn get_or_create_client_id(state: tauri::State<'_, DbState>) -> Result<String, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;

    let existing: Option<String> = conn
        .query_row(
            "SELECT value FROM config WHERE key = 'client_id'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    if let Some(uuid) = existing {
        return Ok(uuid);
    }

    let new_uuid = Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO config (key, value) VALUES ('client_id', ?1)",
        [&new_uuid],
    )
    .map_err(|e| e.to_string())?;

    Ok(new_uuid)
}

#[tauri::command]
pub async fn get_local_ip() -> Result<String, String> {
    match local_ip() {
        Ok(ip) => Ok(ip.to_string()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn verify_connection_status(ip: String, port: u16) -> Result<bool, String> {
    let (clean_host, embedded_port) = normalize_host_input(&ip);
    if clean_host.is_empty() {
        return Ok(false);
    }
    let effective_port = embedded_port.unwrap_or(port);
    let addr = format_socket_target(&clean_host, effective_port);
    let result = tauri::async_runtime::spawn_blocking(move || {
        if let Ok(addrs) = addr.to_socket_addrs() {
            for socket_addr in addrs {
                if TcpStream::connect_timeout(&socket_addr, Duration::from_millis(1600)).is_ok() {
                    return true;
                }
            }
        }
        false
    })
    .await
    .map_err(|e| e.to_string())?;

    Ok(result)
}

async fn resolve_host_socket_addrs(host: &str, port: u16) -> Result<Vec<SocketAddr>, String> {
    let target = format_socket_target(host, port);
    tokio::net::lookup_host(target)
        .await
        .map(|iter| iter.collect::<Vec<_>>())
        .map_err(|e| format!("No se pudo resolver '{}': {}", host, e))
}

async fn tcp_connect_first(addrs: &[SocketAddr], timeout_ms: u64) -> Result<(SocketAddr, u64), String> {
    let mut last_err = "Sin direcciones resueltas".to_string();
    for addr in addrs {
        let start = Instant::now();
        match tokio::time::timeout(
            Duration::from_millis(timeout_ms),
            tokio::net::TcpStream::connect(addr),
        )
        .await
        {
            Ok(Ok(_stream)) => {
                let elapsed = start.elapsed().as_millis() as u64;
                return Ok((*addr, elapsed.max(1)));
            }
            Ok(Err(e)) => {
                last_err = e.to_string();
            }
            Err(_) => {
                last_err = format!("Timeout tras {}ms", timeout_ms);
            }
        }
    }
    Err(last_err)
}

async fn probe_single_port(
    app_handle: AppHandle,
    clean_host: String,
    base_ips: Vec<std::net::IpAddr>,
    port: u16,
) -> PortProbeResult {
    let (role, rec_use) = describe_port_role(port);
    let sock_addrs: Vec<SocketAddr> = base_ips
        .iter()
        .map(|ip| SocketAddr::new(*ip, port))
        .collect();

    let Ok((_connected_addr, tcp_ms)) = tcp_connect_first(&sock_addrs, 1500).await else {
        return PortProbeResult {
            port,
            service_role: role.to_string(),
            recommended_use: rec_use.to_string(),
            open: false,
            latency_ms: None,
            protocol_hint: "Cerrado / Filtrado".to_string(),
            http_status: None,
            detail: format!("Puerto {} sin respuesta TCP", port),
        };
    };

    // Sonda ligera de protocolo en puertos abiertos
    let prefer_https = matches!(port, 443 | 8443 | 9443);
    let schemes: &[&str] = if prefer_https {
        &["https", "http"]
    } else {
        &["http", "https"]
    };

    for scheme in schemes {
        let probe_url = if (*scheme == "https" && port == 443) || (*scheme == "http" && port == 80)
        {
            format!("{}://{}/", scheme, clean_host)
        } else {
            format!("{}://{}:{}/", scheme, clean_host, port)
        };

        if let Ok(client) =
            crate::tls::build_async_client(Some(&app_handle), &probe_url, Duration::from_millis(1800))
        {
            if let Ok(resp) = client.get(&probe_url).send().await {
                let code = resp.status().as_u16();
                let proto = if *scheme == "https" {
                    if port == 8443 {
                        "WSS / HTTPS (TLS 1.2+)"
                    } else {
                        "HTTPS (TLS 1.2+)"
                    }
                } else {
                    "HTTP Activo"
                };
                return PortProbeResult {
                    port,
                    service_role: role.to_string(),
                    recommended_use: rec_use.to_string(),
                    open: true,
                    latency_ms: Some(tcp_ms),
                    protocol_hint: proto.to_string(),
                    http_status: Some(code),
                    detail: format!("{} · HTTP {} ({} ms)", proto, code, tcp_ms),
                };
            }
        }
    }

    let fallback_proto = if port == 8443 {
        "TCP / Socket WSS Abierto"
    } else if port == 443 {
        "TCP / TLS Abierto"
    } else {
        "TCP Abierto"
    };

    PortProbeResult {
        port,
        service_role: role.to_string(),
        recommended_use: rec_use.to_string(),
        open: true,
        latency_ms: Some(tcp_ms),
        protocol_hint: fallback_proto.to_string(),
        http_status: None,
        detail: format!("Socket TCP abierto ({} ms)", tcp_ms),
    }
}

/// Escanea en paralelo los puertos clave del ecosistema Sandra (`80`, `443`, `8443`) y puertos adicionales.
#[tauri::command]
pub async fn scan_connection_ports(
    app_handle: AppHandle,
    host: String,
    extra_ports: Option<Vec<u16>>,
) -> Result<PortScanReport, String> {
    let total_start = Instant::now();
    let (clean_host, embedded_port) = normalize_host_input(&host);
    if clean_host.is_empty() {
        return Err("Ingrese una dirección IP o dominio válido para escanear.".to_string());
    }

    let mut target_ports: Vec<u16> = vec![80, 443, 8443];
    if let Some(ep) = embedded_port {
        if ep > 0 && !target_ports.contains(&ep) {
            target_ports.push(ep);
        }
    }
    if let Some(extras) = extra_ports {
        for p in extras {
            if p > 0 && !target_ports.contains(&p) && target_ports.len() < 8 {
                target_ports.push(p);
            }
        }
    }

    let resolved_sockets = resolve_host_socket_addrs(&clean_host, 443).await?;
    let mut unique_ips: Vec<std::net::IpAddr> = Vec::new();
    for sa in &resolved_sockets {
        if !unique_ips.contains(&sa.ip()) {
            unique_ips.push(sa.ip());
        }
    }
    let resolved_ips: Vec<String> = unique_ips.iter().map(|ip| ip.to_string()).collect();
    let is_private_lan = crate::tls::is_private_or_loopback_host(&clean_host)
        || unique_ips
            .first()
            .map(|ip| crate::tls::is_private_or_loopback_host(&ip.to_string()))
            .unwrap_or(false);

    let futures = target_ports.into_iter().map(|port| {
        probe_single_port(
            app_handle.clone(),
            clean_host.clone(),
            unique_ips.clone(),
            port,
        )
    });

    let ports = join_all(futures).await;

    let recommended_api_port = [443u16, 80, 8080]
        .into_iter()
        .find(|cand| ports.iter().any(|p| p.port == *cand && p.open))
        .or_else(|| {
            ports
                .iter()
                .find(|p| p.open && p.port != 8443)
                .map(|p| p.port)
        });

    let recommended_wss_port = [8443u16, 443]
        .into_iter()
        .find(|cand| ports.iter().any(|p| p.port == *cand && p.open));

    let miap = if let Some(api_p) = recommended_api_port {
        Some(probe_miap_channel(&app_handle, &clean_host, api_p).await)
    } else {
        None
    };

    let total_duration_ms = total_start.elapsed().as_millis() as u64;

    crate::audit_log::record_sandbox_event(
        &app_handle,
        "network",
        "port_scan",
        &clean_host,
        "allowed",
        Some(serde_json::json!({
            "open_ports": ports.iter().filter(|p| p.open).map(|p| p.port).collect::<Vec<_>>(),
            "miap_status": miap.as_ref().map(|m| m.status.clone()),
            "duration_ms": total_duration_ms
        })),
    );

    Ok(PortScanReport {
        host: clean_host,
        resolved_ips,
        is_private_lan,
        ports,
        recommended_api_port,
        recommended_wss_port,
        miap,
        total_duration_ms,
    })
}

/// Sonda pre-login del canal MIAP/1.0 (`GET /v1/api/miap/hello`) sin reservar sesiones ni requerir JWT.
pub async fn probe_miap_channel(app_handle: &AppHandle, clean_host: &str, port: u16) -> MiapProbeStatus {
    let prefer_http = matches!(port, 80 | 90 | 8080);
    let schemes: &[&str] = if prefer_http {
        &["http", "https"]
    } else {
        &["https", "http"]
    };

    for scheme in schemes {
        let hello_url = if (*scheme == "https" && port == 443) || (*scheme == "http" && port == 80) {
            format!("{}://{}/v1/api/miap/hello", scheme, clean_host)
        } else {
            format!("{}://{}:{}/v1/api/miap/hello", scheme, clean_host, port)
        };

        let Ok(client) =
            crate::tls::build_async_client(Some(app_handle), &hello_url, Duration::from_millis(2400))
        else {
            continue;
        };

        let started = Instant::now();
        let Ok(resp) = client.get(&hello_url).send().await else {
            continue;
        };
        let rtt_ms = started.elapsed().as_millis() as u64;
        let status_code = resp.status().as_u16();
        let header_proto = resp
            .headers()
            .get("x-miap-protocol")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string());
        let body_text = resp.text().await.unwrap_or_default();

        if let Ok(parsed) = serde_json::from_str::<MiapHelloJson>(&body_text) {
            let proto = parsed
                .protocol
                .or(header_proto.clone())
                .unwrap_or_else(|| "MIAP/1.0".to_string());
            if proto.starts_with("MIAP/") || parsed.enabled.is_some() || parsed.status.is_some() {
                let enabled = parsed.enabled.unwrap_or(false)
                    || parsed
                        .status
                        .as_deref()
                        .map(|s| s.eq_ignore_ascii_case("READY"))
                        .unwrap_or(false);
                let status_str = parsed.status.unwrap_or_else(|| {
                    if enabled {
                        "READY".to_string()
                    } else {
                        "DISABLED".to_string()
                    }
                });
                let detail = if enabled {
                    let tr = if parsed.transports.is_empty() {
                        "wss, sse".to_string()
                    } else {
                        parsed.transports.join(", ")
                    };
                    let su = parsed
                        .suites
                        .first()
                        .cloned()
                        .unwrap_or_else(|| "classic-x25519-aesgcm".to_string());
                    format!("{} READY · Transportes: {} · Suite: {} ({} ms)", proto, tr, su, rtt_ms)
                } else {
                    format!("{} detectado pero deshabilitado en el nodo ({} ms)", proto, rtt_ms)
                };

                return MiapProbeStatus {
                    detected: true,
                    enabled,
                    protocol: proto,
                    status: status_str,
                    handshake_verb: parsed.handshake_verb,
                    transports: parsed.transports,
                    suites: parsed.suites,
                    ws_path: parsed.ws_path,
                    max_envelope_bytes: parsed.max_envelope_bytes,
                    latency_ms: Some(rtt_ms.max(1)),
                    detail,
                };
            }
        }

        if let Some(proto_hdr) = header_proto {
            let enabled = status_code == 200 && !body_text.to_uppercase().contains("DISABLED");
            return MiapProbeStatus {
                detected: true,
                enabled,
                protocol: proto_hdr.clone(),
                status: if enabled { "READY" } else { "DISABLED" }.to_string(),
                handshake_verb: None,
                transports: vec![],
                suites: vec![],
                ws_path: Some("/miap".to_string()),
                max_envelope_bytes: None,
                latency_ms: Some(rtt_ms.max(1)),
                detail: format!("Cabecera {} detectada (HTTP {} · {} ms)", proto_hdr, status_code, rtt_ms),
            };
        }

        return MiapProbeStatus {
            detected: false,
            enabled: false,
            protocol: "MIAP/1.0".to_string(),
            status: "UNSUPPORTED".to_string(),
            handshake_verb: None,
            transports: vec![],
            suites: vec![],
            ws_path: None,
            max_envelope_bytes: None,
            latency_ms: Some(rtt_ms.max(1)),
            detail: format!("El servidor no expone /v1/api/miap/hello (HTTP {})", status_code),
        };
    }

    MiapProbeStatus {
        detected: false,
        enabled: false,
        protocol: "MIAP/1.0".to_string(),
        status: "UNREACHABLE".to_string(),
        handshake_verb: None,
        transports: vec![],
        suites: vec![],
        ws_path: None,
        max_envelope_bytes: None,
        latency_ms: None,
        detail: "Sin respuesta HTTP al verificar canal MIAP/1.0".to_string(),
    }
}

#[tauri::command]
pub async fn probe_miap_hello(
    app_handle: AppHandle,
    host: String,
    port: Option<u16>,
) -> Result<MiapProbeStatus, String> {
    let (clean_host, embedded_port) = normalize_host_input(&host);
    if clean_host.is_empty() {
        return Err("Host vacío para verificación MIAP/1.0".to_string());
    }
    let effective_port = embedded_port.or(port.filter(|&p| p > 0)).unwrap_or(443);
    Ok(probe_miap_channel(&app_handle, &clean_host, effective_port).await)
}

/// Ejecuta una traza completa de extremo a extremo (DNS -> TCP API -> TLS -> Sonda API Sandra -> Canal WSS).
#[tauri::command]
pub async fn trace_connection_route(
    app_handle: AppHandle,
    host: String,
    api_port: u16,
    wss_host: Option<String>,
    wss_port: Option<u16>,
) -> Result<ConnectionTraceReport, String> {
    let total_start = Instant::now();
    let (clean_host, embedded_api_port) = normalize_host_input(&host);
    if clean_host.is_empty() {
        return Err("Ingrese un host o dirección IP para iniciar la traza.".to_string());
    }
    let effective_api_port = embedded_api_port.unwrap_or(if api_port == 0 { 443 } else { api_port });

    let (raw_wss, embedded_wss_port) = wss_host
        .as_deref()
        .map(normalize_host_input)
        .filter(|(h, _)| !h.is_empty())
        .unwrap_or_else(|| (clean_host.clone(), None));
    let effective_wss_host = raw_wss;
    let effective_wss_port = embedded_wss_port
        .or(wss_port.filter(|&p| p > 0))
        .unwrap_or(8443);

    let mut steps: Vec<ConnectionTraceStep> = Vec::new();

    // PASO 1: Resolución DNS / Red
    let dns_start = Instant::now();
    let api_addrs = match resolve_host_socket_addrs(&clean_host, effective_api_port).await {
        Ok(addrs) if !addrs.is_empty() => addrs,
        Ok(_) => {
            steps.push(ConnectionTraceStep {
                step: 1,
                stage: "Resolución DNS / Host".to_string(),
                target: clean_host.clone(),
                status: "fail".to_string(),
                latency_ms: dns_start.elapsed().as_millis() as u64,
                detail: "El host no devolvió direcciones IP.".to_string(),
            });
            return Ok(ConnectionTraceReport {
                host: clean_host,
                api_port: effective_api_port,
                wss_host: effective_wss_host,
                wss_port: effective_wss_port,
                resolved_ips: vec![],
                is_private_lan: false,
                overall_ok: false,
                total_duration_ms: total_start.elapsed().as_millis() as u64,
                summary: "Fallo en resolución DNS del servidor.".to_string(),
                miap: None,
                steps,
            });
        }
        Err(err) => {
            steps.push(ConnectionTraceStep {
                step: 1,
                stage: "Resolución DNS / Host".to_string(),
                target: clean_host.clone(),
                status: "fail".to_string(),
                latency_ms: dns_start.elapsed().as_millis() as u64,
                detail: err.clone(),
            });
            return Ok(ConnectionTraceReport {
                host: clean_host,
                api_port: effective_api_port,
                wss_host: effective_wss_host,
                wss_port: effective_wss_port,
                resolved_ips: vec![],
                is_private_lan: false,
                overall_ok: false,
                total_duration_ms: total_start.elapsed().as_millis() as u64,
                summary: "No se pudo resolver el dominio o dirección IP.".to_string(),
                miap: None,
                steps,
            });
        }
    };
    let dns_ms = dns_start.elapsed().as_millis() as u64;

    let mut resolved_ips: Vec<String> = Vec::new();
    for sa in &api_addrs {
        let s = sa.ip().to_string();
        if !resolved_ips.contains(&s) {
            resolved_ips.push(s);
        }
    }
    let is_private_lan = crate::tls::is_private_or_loopback_host(&clean_host)
        || resolved_ips
            .first()
            .map(|ip| crate::tls::is_private_or_loopback_host(ip))
            .unwrap_or(false);

    steps.push(ConnectionTraceStep {
        step: 1,
        stage: "Resolución DNS / Topología".to_string(),
        target: clean_host.clone(),
        status: "ok".to_string(),
        latency_ms: dns_ms,
        detail: format!(
            "{} [{}]",
            resolved_ips.join(", "),
            if is_private_lan {
                "Red Interna LAN / Loopback"
            } else {
                "Red Pública WAN"
            }
        ),
    });

    // PASO 2: Handshake TCP al puerto API principal
    let api_target_label = format!("{}:{}", clean_host, effective_api_port);
    let mut api_tcp_ok = false;
    match tcp_connect_first(&api_addrs, 2200).await {
        Ok((connected_sa, tcp_ms)) => {
            api_tcp_ok = true;
            steps.push(ConnectionTraceStep {
                step: 2,
                stage: "Transporte TCP (API)".to_string(),
                target: api_target_label.clone(),
                status: "ok".to_string(),
                latency_ms: tcp_ms,
                detail: format!("Handshake TCP establecido con {} ({} ms)", connected_sa, tcp_ms),
            });
        }
        Err(err) => {
            steps.push(ConnectionTraceStep {
                step: 2,
                stage: "Transporte TCP (API)".to_string(),
                target: api_target_label.clone(),
                status: "fail".to_string(),
                latency_ms: 2200,
                detail: format!("Puerto {} inaccesible: {}", effective_api_port, err),
            });
        }
    }

    // PASO 3 & 4: Postura TLS + Sonda HTTP/HTTPS hacia capa Sandra Server
    let prefer_http_plain = matches!(effective_api_port, 80 | 90 | 8080);
    let primary_scheme = if prefer_http_plain { "http" } else { "https" };
    let primary_url = if (primary_scheme == "https" && effective_api_port == 443)
        || (primary_scheme == "http" && effective_api_port == 80)
    {
        format!("{}://{}/", primary_scheme, clean_host)
    } else {
        format!("{}://{}:{}/", primary_scheme, clean_host, effective_api_port)
    };

    let tls_assessment = crate::tls::assess_tls_target(Some(&app_handle), &primary_url);
    if primary_scheme == "https" {
        steps.push(ConnectionTraceStep {
            step: 3,
            stage: "Política TLS / Certificados".to_string(),
            target: primary_url.clone(),
            status: "ok".to_string(),
            latency_ms: 0,
            detail: tls_assessment.mode_label.clone(),
        });
    } else {
        steps.push(ConnectionTraceStep {
            step: 3,
            stage: "Política TLS / Certificados".to_string(),
            target: primary_url.clone(),
            status: "warn".to_string(),
            latency_ms: 0,
            detail: format!(
                "Puerto {} opera sobre HTTP sin cifrado TLS de transporte",
                effective_api_port
            ),
        });
    }

    let mut api_http_ok = false;
    if api_tcp_ok {
        let http_start = Instant::now();
        match crate::tls::build_async_client(
            Some(&app_handle),
            &primary_url,
            Duration::from_millis(3200),
        ) {
            Ok(client) => match client.get(&primary_url).send().await {
                Ok(resp) => {
                    let http_ms = http_start.elapsed().as_millis() as u64;
                    let code = resp.status().as_u16();
                    let server_hdr = resp
                        .headers()
                        .get("server")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("Sandra/HTTP");
                    api_http_ok = code < 502;
                    steps.push(ConnectionTraceStep {
                        step: 4,
                        stage: "Sonda Servicio Sandra / HTTP".to_string(),
                        target: primary_url.clone(),
                        status: if api_http_ok { "ok" } else { "warn" }.to_string(),
                        latency_ms: http_ms,
                        detail: format!(
                            "Respuesta HTTP {} · Servidor: {} ({} ms)",
                            code, server_hdr, http_ms
                        ),
                    });
                }
                Err(err) => {
                    let http_ms = http_start.elapsed().as_millis() as u64;
                    // Si falló HTTPS en un puerto no-443, probar fallback HTTP informativo
                    let hint = if err.is_connect() || err.to_string().to_lowercase().contains("certificate") || err.to_string().to_lowercase().contains("tls") {
                        format!("Error negociando TLS/HTTPS: {}", err)
                    } else {
                        format!("Sin respuesta HTTP: {}", err)
                    };
                    steps.push(ConnectionTraceStep {
                        step: 4,
                        stage: "Sonda Servicio Sandra / HTTP".to_string(),
                        target: primary_url.clone(),
                        status: "warn".to_string(),
                        latency_ms: http_ms,
                        detail: hint,
                    });
                }
            },
            Err(e) => {
                steps.push(ConnectionTraceStep {
                    step: 4,
                    stage: "Sonda Servicio Sandra / HTTP".to_string(),
                    target: primary_url.clone(),
                    status: "fail".to_string(),
                    latency_ms: 0,
                    detail: e,
                });
            }
        }
    } else {
        steps.push(ConnectionTraceStep {
            step: 4,
            stage: "Sonda Servicio Sandra / HTTP".to_string(),
            target: primary_url,
            status: "skip".to_string(),
            latency_ms: 0,
            detail: "Omitido porque el puerto TCP principal no respondió.".to_string(),
        });
    }

    // PASO 5: Alcance Canal Tiempo Real WSS (8443 o personalizado)
    let wss_target_label = format!("{}:{}", effective_wss_host, effective_wss_port);
    let mut wss_ok = false;
    match resolve_host_socket_addrs(&effective_wss_host, effective_wss_port).await {
        Ok(wss_addrs) if !wss_addrs.is_empty() => match tcp_connect_first(&wss_addrs, 2000).await {
            Ok((_sa, wss_ms)) => {
                wss_ok = true;
                steps.push(ConnectionTraceStep {
                    step: 5,
                    stage: "Canal Tiempo Real WSS".to_string(),
                    target: wss_target_label,
                    status: "ok".to_string(),
                    latency_ms: wss_ms,
                    detail: format!(
                        "Puerto WebSocket {} alcanzable ({} ms)",
                        effective_wss_port, wss_ms
                    ),
                });
            }
            Err(err) => {
                steps.push(ConnectionTraceStep {
                    step: 5,
                    stage: "Canal Tiempo Real WSS".to_string(),
                    target: wss_target_label,
                    status: "warn".to_string(),
                    latency_ms: 2000,
                    detail: format!(
                        "Puerto WSS {} no respondió ({}). El API REST puede operar sin push en vivo.",
                        effective_wss_port, err
                    ),
                });
            }
        },
        _ => {
            steps.push(ConnectionTraceStep {
                step: 5,
                stage: "Canal Tiempo Real WSS".to_string(),
                target: wss_target_label,
                status: "warn".to_string(),
                latency_ms: 0,
                detail: "No se pudo resolver el host configurado para WSS.".to_string(),
            });
        }
    }

    // PASO 6: Validación Pre-Login del Canal MIAP/1.0 (/v1/api/miap/hello)
    let miap_target_label = format!("{}:{}/v1/api/miap/hello", clean_host, effective_api_port);
    let miap_probe = if api_tcp_ok {
        let m = probe_miap_channel(&app_handle, &clean_host, effective_api_port).await;
        let step_status = if m.enabled {
            "ok"
        } else if m.detected {
            "warn"
        } else {
            "skip"
        };
        steps.push(ConnectionTraceStep {
            step: 6,
            stage: "Canal Criptográfico MIAP/1.0".to_string(),
            target: miap_target_label,
            status: step_status.to_string(),
            latency_ms: m.latency_ms.unwrap_or(0),
            detail: m.detail.clone(),
        });
        Some(m)
    } else {
        steps.push(ConnectionTraceStep {
            step: 6,
            stage: "Canal Criptográfico MIAP/1.0".to_string(),
            target: miap_target_label,
            status: "skip".to_string(),
            latency_ms: 0,
            detail: "Omitido porque el puerto API principal no respondió.".to_string(),
        });
        None
    };

    let total_duration_ms = total_start.elapsed().as_millis() as u64;
    let overall_ok = api_tcp_ok;
    let miap_suffix = match miap_probe.as_ref() {
        Some(m) if m.enabled => " · MIAP/1.0 READY",
        Some(m) if m.detected => " · MIAP/1.0 DISABLED",
        _ => "",
    };
    let summary = if api_tcp_ok && api_http_ok && wss_ok {
        format!(
            "Enlace óptimo: API ({}:{}) y canal WSS ({}:{}) operativos en {} ms{}.",
            clean_host, effective_api_port, effective_wss_host, effective_wss_port, total_duration_ms, miap_suffix
        )
    } else if api_tcp_ok {
        format!(
            "Servidor alcanzable en {}:{}, con observaciones en sondas secundarias ({} ms){}.",
            clean_host, effective_api_port, total_duration_ms, miap_suffix
        )
    } else {
        format!(
            "No hay conectividad TCP hacia {}:{}. Ejecute el escaneo 80 / 443 / 8443 para detectar puertos activos.",
            clean_host, effective_api_port
        )
    };

    crate::audit_log::record_sandbox_event(
        &app_handle,
        "network",
        "connection_trace",
        &api_target_label,
        if overall_ok { "allowed" } else { "error" },
        Some(serde_json::json!({
            "api_tcp_ok": api_tcp_ok,
            "api_http_ok": api_http_ok,
            "wss_ok": wss_ok,
            "miap_status": miap_probe.as_ref().map(|m| m.status.clone()),
            "duration_ms": total_duration_ms
        })),
    );

    Ok(ConnectionTraceReport {
        host: clean_host,
        api_port: effective_api_port,
        wss_host: effective_wss_host,
        wss_port: effective_wss_port,
        resolved_ips,
        is_private_lan,
        overall_ok,
        total_duration_ms,
        summary,
        miap: miap_probe,
        steps,
    })
}

#[tauri::command]
pub async fn save_connection(
    state: tauri::State<'_, DbState>,
    conn_data: Connection,
) -> Result<i32, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let (clean_ip, embedded_port) = normalize_host_input(&conn_data.ip_address);
    let effective_ip = if clean_ip.is_empty() {
        conn_data.ip_address.trim().to_string()
    } else {
        clean_ip
    };
    let effective_port = embedded_port.unwrap_or(conn_data.port);
    let clean_wss_host = conn_data
        .wss_host
        .as_deref()
        .map(|h| normalize_host_input(h).0)
        .filter(|h| !h.is_empty());

    let existing_id_by_name: Option<i32> = conn
        .query_row(
            "SELECT id FROM connections WHERE name = ?1",
            [&conn_data.name],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    if let Some(exist_id) = existing_id_by_name {
        if let Some(current_id) = conn_data.id {
            if exist_id != current_id {
                return Err(format!("El perfil '{}' ya existe.", conn_data.name));
            }
        }
    }

    let connected_int = if conn_data.is_connected.unwrap_or(false) {
        1
    } else {
        0
    };

    let mut hash_val = conn_data
        .hash
        .clone()
        .filter(|h| !h.trim().is_empty())
        .unwrap_or_else(|| {
            compute_connection_identity_hash(&conn_data.name, conn_data.username.as_deref())
        });

    if hash_val.len() > 32 {
        hash_val.truncate(32);
    }

    if let Some(id) = conn_data.id.or(existing_id_by_name) {
        conn.execute(
            "UPDATE connections SET name=?1, ip_address=?2, port=?3, username=?4, password=?5, wss_host=?6, wss_port=?7, is_connected=?8, jwt=?9, hash=?10 WHERE id=?11",
            rusqlite::params![
                conn_data.name,
                effective_ip,
                effective_port,
                conn_data.username,
                crate::secret_vault::encrypt_opt_field(&conn_data.password),
                clean_wss_host,
                conn_data.wss_port,
                connected_int,
                crate::secret_vault::encrypt_opt_field(&conn_data.jwt),
                crate::secret_vault::encrypt_field(&hash_val).unwrap_or(hash_val),
                id
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(id)
    } else {
        conn.execute(
            "INSERT INTO connections (name, ip_address, port, username, password, wss_host, wss_port, is_connected, jwt, hash) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            rusqlite::params![
                conn_data.name,
                effective_ip,
                effective_port,
                conn_data.username,
                crate::secret_vault::encrypt_opt_field(&conn_data.password),
                clean_wss_host,
                conn_data.wss_port,
                connected_int,
                crate::secret_vault::encrypt_opt_field(&conn_data.jwt),
                crate::secret_vault::encrypt_field(&hash_val).unwrap_or(hash_val)
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(conn.last_insert_rowid() as i32)
    }
}

#[tauri::command]
pub async fn update_connection_auth(
    state: tauri::State<'_, DbState>,
    ip: String,
    port: u16,
    token: String,
) -> Result<(), String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;

    let _ = conn.execute(
        "UPDATE connections SET jwt = ?1 WHERE ip_address = ?2 AND port = ?3",
        rusqlite::params![
            crate::secret_vault::encrypt_field(&token).unwrap_or(token),
            ip,
            port
        ],
    );

    Ok(())
}

#[tauri::command]
pub async fn get_connections(state: tauri::State<'_, DbState>) -> Result<Vec<Connection>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT id, name, ip_address, port, username, password, last_connected, wss_host, wss_port, is_connected, jwt, hash FROM connections ORDER BY id DESC")
        .map_err(|e| e.to_string())?;

    let mut repairs: Vec<(i32, String)> = Vec::new();
    let rows = stmt
        .query_map([], |row| {
            let id: i32 = row.get(0)?;
            let name: String = row.get(1)?;
            let username: Option<String> = row.get(4)?;
            let is_connected_val: Option<i32> = row.get(9).ok();
            let is_connected = matches!(is_connected_val, Some(1));

            let decrypted_hash = crate::secret_vault::decrypt_opt_field(row.get(11).ok())
                .filter(|h| !h.trim().is_empty());
            let final_hash = match decrypted_hash {
                Some(h) => h,
                None => {
                    let healed = compute_connection_identity_hash(&name, username.as_deref());
                    repairs.push((id, healed.clone()));
                    healed
                }
            };

            Ok(Connection {
                id: Some(id),
                name,
                ip_address: row.get(2)?,
                port: row.get(3)?,
                username,
                password: crate::secret_vault::decrypt_opt_field(row.get(5).ok()),
                last_connected: row.get(6)?,
                wss_host: row.get(7).ok(),
                wss_port: row.get(8).ok(),
                is_connected: Some(is_connected),
                jwt: crate::secret_vault::decrypt_opt_field(row.get(10).ok()),
                hash: Some(final_hash),
            })
        })
        .map_err(|e| e.to_string())?;

    let mut list = Vec::new();
    for r in rows {
        list.push(r.map_err(|e| e.to_string())?);
    }
    drop(stmt);

    // Auto-curar en SQLite cualquier hash legado que haya quedado ilegible tras desactivar el llavero del SO
    for (id, healed_hash) in repairs {
        let stored = crate::secret_vault::encrypt_field(&healed_hash).unwrap_or(healed_hash);
        let _ = conn.execute(
            "UPDATE connections SET hash = ?1 WHERE id = ?2",
            rusqlite::params![stored, id],
        );
    }

    Ok(list)
}

#[tauri::command]
pub async fn delete_connection(state: tauri::State<'_, DbState>, id: i32) -> Result<(), String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM connections WHERE id = ?1", [id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn get_setup_status(
    state: tauri::State<'_, DbState>,
) -> Result<serde_json::Value, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let is_done: String = conn
        .query_row(
            "SELECT value FROM config WHERE key = 'setup_done'",
            [],
            |row| row.get(0),
        )
        .unwrap_or_else(|_| "0".to_string());

    let name: String = conn
        .query_row(
            "SELECT value FROM config WHERE key = 'machine_name'",
            [],
            |row| row.get(0),
        )
        .unwrap_or_default();

    let area: String = conn
        .query_row(
            "SELECT value FROM config WHERE key = 'machine_area'",
            [],
            |row| row.get(0),
        )
        .unwrap_or_default();

    let description: String = conn
        .query_row(
            "SELECT value FROM config WHERE key = 'machine_description'",
            [],
            |row| row.get(0),
        )
        .unwrap_or_default();

    Ok(serde_json::json!({
        "is_done": is_done == "1",
        "machine_name": name,
        "machine_area": area,
        "machine_description": description
    }))
}

#[tauri::command]
pub async fn save_setup_data(
    state: tauri::State<'_, DbState>,
    name: String,
    description: String,
    area: String,
) -> Result<(), String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR REPLACE INTO config (key, value) VALUES ('setup_done', '1')",
        [],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR REPLACE INTO config (key, value) VALUES ('machine_name', ?1)",
        [&name],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR REPLACE INTO config (key, value) VALUES ('machine_description', ?1)",
        [&description],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR REPLACE INTO config (key, value) VALUES ('machine_area', ?1)",
        [&area],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn connect_to_server(
    state: tauri::State<'_, DbState>,
    conn_task: tauri::State<'_, crate::ConnectionTask>,
    ws_status_state: tauri::State<'_, crate::WsStatus>,
    app_handle: AppHandle,
    conn_data: Connection,
    client_id: String,
) -> Result<(), String> {
    {
        let mut handle_guard = conn_task.0.lock().map_err(|e| e.to_string())?;
        if let Some(handle) = handle_guard.take() {
            handle.abort();
        }
    }

    let mut db_hash_opt: Option<String> = None;
    let mut db_jwt_opt: Option<String> = None;
    let passed_jwt = conn_data
        .jwt
        .clone()
        .map(|t| t.trim().to_string())
        .filter(|t| t.len() > 20 && t.contains('.'));

    let (clean_ip, embedded_port) = normalize_host_input(&conn_data.ip_address);
    let effective_ip = if clean_ip.is_empty() {
        conn_data.ip_address.clone()
    } else {
        clean_ip
    };
    let effective_port = embedded_port.unwrap_or(conn_data.port);

    let machine_name: String = {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        let m_name = conn
            .query_row(
                "SELECT value FROM config WHERE key = 'machine_name'",
                [],
                |row| row.get(0),
            )
            .unwrap_or_else(|_| "SDC-Node".to_string());

        let _ = conn.execute("UPDATE connections SET is_connected = 0", []);

        if let Some(id) = conn_data.id {
            let _ = conn.execute(
                "UPDATE connections SET is_connected = 1, last_connected = CURRENT_TIMESTAMP WHERE id = ?1",
                [id],
            );
            if let Some(ref jwt_val) = passed_jwt {
                let _ = conn.execute(
                    "UPDATE connections SET jwt = ?1 WHERE id = ?2",
                    rusqlite::params![
                        crate::secret_vault::encrypt_field(jwt_val)
                            .unwrap_or_else(|_| jwt_val.clone()),
                        id
                    ],
                );
            }
            if let Ok((h, j)) = conn.query_row(
                "SELECT hash, jwt FROM connections WHERE id = ?1",
                [id],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                    ))
                },
            ) {
                db_hash_opt = crate::secret_vault::decrypt_opt_field(h);
                db_jwt_opt = crate::secret_vault::decrypt_opt_field(j);
            }
        } else {
            let _ = conn.execute(
                "UPDATE connections SET is_connected = 1, last_connected = CURRENT_TIMESTAMP WHERE ip_address = ?1 AND port = ?2",
                rusqlite::params![effective_ip, effective_port],
            );
            if let Some(ref jwt_val) = passed_jwt {
                let _ = conn.execute(
                    "UPDATE connections SET jwt = ?1 WHERE ip_address = ?2 AND port = ?3",
                    rusqlite::params![
                        crate::secret_vault::encrypt_field(jwt_val)
                            .unwrap_or_else(|_| jwt_val.clone()),
                        effective_ip,
                        effective_port
                    ],
                );
            }
            if let Ok((h, j)) = conn.query_row(
                "SELECT hash, jwt FROM connections WHERE ip_address = ?1 AND port = ?2 ORDER BY id DESC LIMIT 1",
                rusqlite::params![effective_ip, effective_port],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                    ))
                },
            ) {
                db_hash_opt = crate::secret_vault::decrypt_opt_field(h);
                db_jwt_opt = crate::secret_vault::decrypt_opt_field(j);
            }
        }

        m_name
    };

    let effective_jwt = passed_jwt.or_else(|| {
        db_jwt_opt
            .map(|t| t.trim().to_string())
            .filter(|t| t.len() > 20 && t.contains('.'))
    });

    let Some(initial_jwt) = effective_jwt else {
        if let Ok(mut st) = ws_status_state.0.lock() {
            *st = "awaiting_auth".to_string();
        }
        let _ = app_handle.emit("connection-status", "awaiting_auth");
        return Ok(());
    };

    let conn_id_i64 = conn_data.id.map(|n| n as i64);

    let secret_hash = db_hash_opt
        .filter(|h| !h.is_empty())
        .or_else(|| conn_data.hash.clone().filter(|h| !h.is_empty()))
        .unwrap_or_else(|| {
            compute_connection_identity_hash(&conn_data.name, conn_data.username.as_deref())
        });

    let ws_config = remote_control::WsConnectionConfig {
        api_host: effective_ip,
        api_port: effective_port,
        wss_host: conn_data.wss_host.clone().filter(|s| !s.trim().is_empty()),
        wss_port: conn_data.wss_port.filter(|&p| p > 0),
        connection_id: conn_id_i64,
        client_id,
        secret_hash,
        initial_jwt,
        machine_name,
    };

    let handle = tauri::async_runtime::spawn(async move {
        remote_control::start_remote_listener(ws_config, app_handle).await;
    });

    {
        let mut task_guard = conn_task.0.lock().map_err(|e| e.to_string())?;
        *task_guard = Some(handle);
    }

    Ok(())
}

#[tauri::command]
pub async fn disconnect_from_server(
    state: tauri::State<'_, DbState>,
    conn_task: tauri::State<'_, crate::ConnectionTask>,
    app_handle: AppHandle,
    conn_data: Connection,
    client_id: String,
) -> Result<(), String> {
    {
        let mut task_guard = conn_task.0.lock().map_err(|e| e.to_string())?;
        if let Some(handle) = task_guard.take() {
            handle.abort();
        }
    }

    let host = conn_data
        .wss_host
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| conn_data.ip_address.clone());
    let port = conn_data.wss_port.unwrap_or(8443);
    let url = format!("https://{}:{}/logout:{}", host, port, client_id);

    {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        if let Some(id) = conn_data.id {
            let _ = conn.execute(
                "UPDATE connections SET is_connected = 0 WHERE id = ?1",
                [id],
            );
        }
        let _ = conn.execute("UPDATE connections SET jwt = NULL", []);
    }

    let url_clone = url.clone();
    tauri::async_runtime::spawn(async move {
        if let Ok(c) = crate::tls::build_async_client(None, &url_clone, Duration::from_secs(5)) {
            let _ = c.get(&url_clone).send().await;
        }
    });

    let _ = app_handle.emit("connection-status", "disconnected");
    Ok(())
}

#[tauri::command]
pub async fn get_hash_preview(account_name: String) -> Result<String, String> {
    Ok(compute_connection_identity_hash(&account_name, Some(&account_name)))
}

#[tauri::command]
pub async fn get_ws_status(state: tauri::State<'_, crate::WsStatus>) -> Result<String, String> {
    let status = state.0.lock().map_err(|e| e.to_string())?;
    Ok(status.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_hosts_with_schemes_paths_and_ports() {
        assert_eq!(
            normalize_host_input("https://Code-Epic.com:8443/consola/login"),
            ("code-epic.com".to_string(), Some(8443))
        );
        assert_eq!(
            normalize_host_input("192.168.1.50:90"),
            ("192.168.1.50".to_string(), Some(90))
        );
        assert_eq!(
            normalize_host_input("http://sandrad.local/v1/api"),
            ("sandrad.local".to_string(), None)
        );
        assert_eq!(
            normalize_host_input("[::1]:443"),
            ("::1".to_string(), Some(443))
        );
    }
}
