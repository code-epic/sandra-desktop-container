use serde::Serialize;
use std::collections::HashMap;
use tauri::{AppHandle, Emitter};

#[derive(Serialize, Clone)]
pub struct NetworkEventPayload {
    pub app_id: String,
    pub log_type: String, // "FETCH", "XHR", etc.
    pub message: String,
    pub details: NetworkEventDetails,
}

#[derive(Serialize, Clone)]
pub struct NetworkEventDetails {
    pub url: String,
    pub method: String,
    pub status: u16,
    pub request_headers: HashMap<String, String>,
    pub response_body: String,
    pub source: String,
}

pub fn emit_network_log(app_handle: &AppHandle, mut payload: NetworkEventPayload) {
    payload.message = crate::audit_log::redact_sensitive_text(&payload.message);
    payload.details.url = crate::audit_log::redact_sensitive_text(&payload.details.url);
    payload.details.request_headers =
        crate::audit_log::redact_headers_map(&payload.details.request_headers);
    payload.details.response_body =
        crate::audit_log::redact_sensitive_text(&payload.details.response_body);
    let _ = app_handle.emit("app:log_network", payload);
}
