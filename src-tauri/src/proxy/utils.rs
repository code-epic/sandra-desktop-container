use tauri::http::{header::CONTENT_TYPE, response::Builder, Response};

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
