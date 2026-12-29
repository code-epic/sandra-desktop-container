use url::Url;
use std::collections::HashMap;
use tauri::http::{header::CONTENT_TYPE, response::Builder, Response};
use tauri::AppHandle;

pub const SANDRA_CONTAINER_ORIGIN: &str = "sandra-app://localhost";

/// Añade cabeceras estándar para que el servidor identifique peticiones del contenedor Sandra.
pub fn apply_sandra_upstream_headers(
    mut req: reqwest::blocking::RequestBuilder,
    remote_url: &str,
    app_id: &str,
) -> reqwest::blocking::RequestBuilder {
    req = req.header("X-Sandra-Container", SANDRA_CONTAINER_ORIGIN);
    if !app_id.is_empty() {
        req = req.header("X-Sandra-App-Id", app_id);
    }
    if remote_url.starts_with("https://") {
        req = req.header("X-Forwarded-Proto", "https");
    }
    req
}

/// Premisa global de seguridad: toda invocación proxy que apunte a `v1/api/*`
/// lleva garantizadas las cabeceras `X-Device-Context`, `X-Timestamp` y `Web-API-key`
/// (más `Authorization: Bearer <jwt>` si la petición entrante aún no incluye `Authorization`).
pub fn apply_sandra_v1_api_headers(
    mut req: reqwest::blocking::RequestBuilder,
    app_handle: &AppHandle,
    remote_url: &str,
    explicit_hash: Option<&str>,
    explicit_jwt: Option<&str>,
    audit_headers: &mut HashMap<String, String>,
) -> reqwest::blocking::RequestBuilder {
    if !remote_url.to_ascii_lowercase().contains("/v1/api/") {
        return req;
    }

    let active_conn = if explicit_hash.is_none() || explicit_jwt.is_none() {
        super::remote::get_active_connection(app_handle)
    } else {
        None
    };

    // Política de menor privilegio: solo se inyectan credenciales Sandra al host
    // de la conexión activa (o a loopback cuando la conexión activa también es local).
    // Esto preserva el flujo JWT de los iframes `sandra-app://` y evita filtrar el
    // token hacia dominios arbitrarios en modos external/bypass/csrf-sync/limitless.
    if active_conn.is_some() {
        let parsed_host = Url::parse(remote_url)
            .ok()
            .and_then(|u| u.host_str().map(|h| h.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase()));
        let allowed = parsed_host.as_deref().map(|host| {
            let conn_host = active_conn
                .as_ref()
                .map(|c| c.ip_address.trim().to_ascii_lowercase())
                .unwrap_or_default();
            let mapped_ip_str = crate::tls::resolve_private_domain_ip(Some(app_handle), host)
                .map(|ip| ip.to_string());
            let same_host = host == conn_host
                || mapped_ip_str
                    .as_deref()
                    .map(|ip| ip.eq_ignore_ascii_case(&conn_host))
                    .unwrap_or(false);
            let host_is_private = crate::tls::is_private_or_loopback_host(host)
                || mapped_ip_str
                    .as_deref()
                    .map(crate::tls::is_private_or_loopback_host)
                    .unwrap_or(false);
            let both_loopback =
                host_is_private && crate::tls::is_private_or_loopback_host(&conn_host);
            same_host || both_loopback
        }).unwrap_or(false);
        if !allowed {
            crate::audit_log::record_sandbox_event(
                app_handle,
                "proxy",
                "v1_api_credential_injection",
                remote_url,
                "blocked",
                Some(serde_json::json!({ "reason": "host-not-allowlisted" })),
            );
            return req;
        }
    }

    let resolved_hash = explicit_hash
        .filter(|h| !h.trim().is_empty())
        .map(|h| h.to_string())
        .or_else(|| {
            active_conn
                .as_ref()
                .and_then(|c| c.hash.clone())
                .filter(|h| !h.trim().is_empty())
        })
        .unwrap_or_default();

    if let Ok((device_ctx, timestamp, web_api_key)) =
        crate::commands::api::compute_sandra_security_triplet(&resolved_hash)
    {
        req = req
            .header("X-Device-Context", &device_ctx)
            .header("X-Timestamp", &timestamp)
            .header("Web-API-key", &web_api_key);
        audit_headers.insert("X-Device-Context".to_string(), device_ctx);
        audit_headers.insert("X-Timestamp".to_string(), timestamp);
        audit_headers.insert("Web-API-key".to_string(), web_api_key);
    }

    let has_auth = audit_headers
        .keys()
        .any(|k| k.eq_ignore_ascii_case("authorization"));

    if !has_auth {
        let resolved_jwt = explicit_jwt
            .filter(|j| !j.trim().is_empty())
            .map(|j| j.trim().to_string())
            .or_else(|| {
                active_conn
                    .as_ref()
                    .and_then(|c| c.jwt.clone())
                    .map(|j| j.trim().to_string())
                    .filter(|j| !j.is_empty())
            });

        if let Some(jwt) = resolved_jwt {
            let bearer = format!("Bearer {}", jwt);
            req = req.header("Authorization", &bearer);
            audit_headers.insert("Authorization".to_string(), bearer);
        }
    }

    req
}

/// Cabeceras de respuesta del servidor remoto que deben filtrarse para evitar bloqueos en iframe/CORS.
pub fn is_blocked_upstream_response_header(name_lower: &str) -> bool {
    matches!(
        name_lower,
        "set-cookie"
            | "content-security-policy"
            | "content-security-policy-report-only"
            | "x-frame-options"
            | "cross-origin-embedder-policy"
            | "cross-origin-opener-policy"
            | "cross-origin-resource-policy"
            | "access-control-allow-origin"
            | "access-control-allow-credentials"
            | "access-control-allow-methods"
            | "access-control-allow-headers"
            | "access-control-expose-headers"
            | "content-encoding"
            | "content-length"
            | "transfer-encoding"
    )
}

/// Aplica cabeceras uniformes para permitir embeber la app bajo sandra-app://localhost y Tauri.
pub fn apply_sandra_iframe_headers(builder: Builder) -> Builder {
    builder
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Credentials", "true")
        .header(
            "Access-Control-Allow-Methods",
            "GET, POST, OPTIONS, PUT, DELETE, PATCH",
        )
        .header("Access-Control-Allow-Headers", "*")
        .header("Access-Control-Expose-Headers", "*")
        .header("X-Frame-Options", "ALLOWALL")
        .header("Referrer-Policy", "unsafe-url")
        .header(
            "Content-Security-Policy",
            "default-src * 'unsafe-inline' 'unsafe-eval' data: blob: sandra-app: ws: wss:; frame-ancestors 'self' sandra-app: tauri: http://localhost:* https://tauri.localhost;",
        )
}

pub fn create_response(status: u16, content_type: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, content_type)
        .header("Access-Control-Allow-Origin", "*")
        .body(body)
        .unwrap()
}

pub fn create_error_response(status: u16, msg: &str) -> Response<Vec<u8>> {
    create_response(status, "text/plain", msg.to_string().into_bytes())
}
