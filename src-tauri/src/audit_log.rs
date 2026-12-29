use crate::storage::DbState;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SandboxAuditEntry {
    pub id: Option<i64>,
    pub category: String,
    pub action: String,
    pub target: String,
    pub decision: String,
    pub details: Option<Value>,
    pub created_at: String,
}

/// Determina si el nombre de una cabecera o propiedad JSON contiene material sensible.
pub fn is_sensitive_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "authorization"
            | "proxy-authorization"
            | "web-api-key"
            | "x-api-key"
            | "api-key"
            | "apikey"
            | "x-device-context"
            | "x-signature"
            | "cookie"
            | "set-cookie"
            | "jwt"
            | "token"
            | "access_token"
            | "refresh_token"
            | "id_token"
            | "password"
            | "passwd"
            | "secret"
            | "secret_key"
            | "private_key"
            | "dek_hex"
            | "encrypted_credentials"
            | "hash"
    )
}

fn is_b64url_char(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'-' || c == b'_'
}

/// Redacta tokens JWT (`eyJ...`), esquemas `Bearer <token>` y parámetros sensibles en URLs/texto libre.
pub fn redact_sensitive_text(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }

    // 1. Redactar `Bearer <token>` (case-insensitive)
    let mut current = redact_bearer_tokens(input);

    // 2. Redactar tokens JWT inline (`eyJ<seg1>.eyJ<seg2>.<seg3>`)
    current = redact_inline_jwts(&current);

    // 3. Redactar query params sensibles (`token=`, `jwt=`, `password=`, `api_key=`, `ticket=`)
    current = redact_query_params(&current);

    current
}

fn is_utf8_char_boundary_byte(b: u8) -> bool {
    // Not a UTF-8 continuation byte (10xxxxxx)
    (b & 0b1100_0000) != 0b1000_0000
}

fn advance_to_char_boundary(s: &str, mut i: usize) -> usize {
    let bytes = s.as_bytes();
    while i < bytes.len() && !is_utf8_char_boundary_byte(bytes[i]) {
        i += 1;
    }
    i
}

fn redact_bearer_tokens(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if !input.is_char_boundary(i) {
            i = advance_to_char_boundary(input, i);
            continue;
        }
        // Comparación por bytes para evitar panic por slicing UTF-8 en límites no válidos.
        if i + 7 <= bytes.len() && bytes[i..i + 7].eq_ignore_ascii_case(b"bearer ") {
            out.push_str("Bearer ");
            i += 7;
            while i < bytes.len() && bytes[i] == b' ' {
                i += 1;
            }
            let start = i;
            while i < bytes.len()
                && !bytes[i].is_ascii_whitespace()
                && bytes[i] != b'"'
                && bytes[i] != b'\''
                && bytes[i] != b','
                && bytes[i] != b';'
            {
                // Avanzar por carácter completo (soporta UTF-8 multibyte sin romper boundaries).
                let ch_len = input[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
                i += ch_len;
            }
            if i > start {
                out.push_str("***[REDACTED]***");
            }
        } else {
            let Some(ch) = input[i..].chars().next() else {
                break;
            };
            out.push(ch);
            i += ch.len_utf8();
        }
    }

    out
}

fn redact_inline_jwts(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if !input.is_char_boundary(i) {
            i = advance_to_char_boundary(input, i);
            continue;
        }
        if i + 10 <= bytes.len() && &bytes[i..i + 3] == b"eyJ" {
            let mut p1 = i;
            while p1 < bytes.len() && is_b64url_char(bytes[p1]) {
                p1 += 1;
            }
            if p1 > i + 4 && p1 + 4 < bytes.len() && bytes[p1] == b'.' && &bytes[p1 + 1..p1 + 4] == b"eyJ" {
                let mut p2 = p1 + 1;
                while p2 < bytes.len() && is_b64url_char(bytes[p2]) {
                    p2 += 1;
                }
                if p2 > p1 + 4 && p2 < bytes.len() && bytes[p2] == b'.' {
                    let mut p3 = p2 + 1;
                    while p3 < bytes.len() && is_b64url_char(bytes[p3]) {
                        p3 += 1;
                    }
                    if p3 > p2 + 4 {
                        out.push_str("eyJ***[JWT-REDACTED]***");
                        i = p3;
                        continue;
                    }
                }
            }
        }
        let Some(ch) = input[i..].chars().next() else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn redact_query_params(input: &str) -> String {
    const SENSITIVE_PARAMS: &[&str] = &[
        "token=",
        "jwt=",
        "access_token=",
        "password=",
        "api_key=",
        "apikey=",
        "secret=",
        "ticket=",
    ];

    let mut result = input.to_string();
    for param in SENSITIVE_PARAMS {
        let mut search_from = 0;
        loop {
            if search_from > result.len() {
                break;
            }
            search_from = advance_to_char_boundary(&result, search_from.min(result.len()));
            let lower = result.to_ascii_lowercase();
            let Some(rel_idx) = lower.get(search_from..).and_then(|s| s.find(param)) else {
                break;
            };
            let idx = search_from + rel_idx;
            if !result.is_char_boundary(idx) {
                search_from = idx + param.len();
                continue;
            }
            let valid_boundary = idx == 0
                || matches!(
                    result.as_bytes().get(idx - 1).copied().unwrap_or(b' '),
                    b'?' | b'&' | b' ' | b'"' | b'\''
                );
            if !valid_boundary {
                search_from = idx + param.len();
                continue;
            }
            let val_start = idx + param.len();
            let mut val_end = val_start;
            while val_end < result.len() {
                if !result.is_char_boundary(val_end) {
                    val_end = advance_to_char_boundary(&result, val_end);
                    if val_end >= result.len() {
                        break;
                    }
                }
                let Some(b) = result.as_bytes().get(val_end).copied() else {
                    break;
                };
                if matches!(b, b'&' | b' ' | b'"' | b'\'' | b'#' | b'\n' | b'\r') {
                    break;
                }
                let ch_len = result[val_end..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
                val_end += ch_len;
            }
            if val_end > val_start && result.get(val_start..val_end) != Some("***[REDACTED]***") {
                if result.is_char_boundary(val_start) && result.is_char_boundary(val_end) {
                    result.replace_range(val_start..val_end, "***[REDACTED]***");
                    search_from = val_start + "***[REDACTED]***".len();
                } else {
                    search_from = val_end.min(result.len());
                }
            } else {
                search_from = val_end.min(result.len());
            }
            if search_from >= result.len() {
                break;
            }
        }
    }
    result
}

/// Redacta un mapa de cabeceras HTTP preservando nombres de cabecera para diagnóstico SRE.
pub fn redact_headers_map(headers: &HashMap<String, String>) -> HashMap<String, String> {
    let mut sanitized = HashMap::with_capacity(headers.len());
    for (k, v) in headers {
        if is_sensitive_key(k) {
            if v.trim_start().to_ascii_lowercase().starts_with("bearer ") {
                sanitized.insert(k.clone(), "Bearer ***[REDACTED]***".to_string());
            } else {
                sanitized.insert(k.clone(), "***[REDACTED]***".to_string());
            }
        } else {
            sanitized.insert(k.clone(), redact_sensitive_text(v));
        }
    }
    sanitized
}

/// Redacta recursivamente un valor JSON (`Object`, `Array`, `String`).
pub fn redact_json_value(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut clean = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                if is_sensitive_key(k) {
                    clean.insert(k.clone(), Value::String("***[REDACTED]***".to_string()));
                } else if let Value::String(raw_str) = v {
                    // Si la cadena misma es JSON anidado (ej. `details` serializado), intentar sanearlo también
                    if (raw_str.trim_start().starts_with('{') || raw_str.trim_start().starts_with('['))
                        && serde_json::from_str::<Value>(raw_str).is_ok()
                    {
                        if let Ok(parsed) = serde_json::from_str::<Value>(raw_str) {
                            let sanitized_inner = redact_json_value(&parsed);
                            clean.insert(
                                k.clone(),
                                Value::String(
                                    serde_json::to_string(&sanitized_inner)
                                        .unwrap_or_else(|_| redact_sensitive_text(raw_str)),
                                ),
                            );
                            continue;
                        }
                    }
                    clean.insert(k.clone(), Value::String(redact_sensitive_text(raw_str)));
                } else {
                    clean.insert(k.clone(), redact_json_value(v));
                }
            }
            Value::Object(clean)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(redact_json_value).collect()),
        Value::String(s) => Value::String(redact_sensitive_text(s)),
        other => other.clone(),
    }
}

/// Registra un evento estructurado de seguridad/sandbox en `tracing`, SQLite y bus IPC del Shell.
pub fn record_sandbox_event(
    app_handle: &AppHandle,
    category: &str,
    action: &str,
    target: &str,
    decision: &str,
    details: Option<Value>,
) {
    let clean_target = redact_sensitive_text(target);
    let clean_details = details.map(|d| redact_json_value(&d));
    let now = chrono::Utc::now().to_rfc3339();

    if matches!(decision, "blocked" | "denied" | "error" | "quarantined") {
        tracing::warn!(
            target: "sdc::sandbox",
            category = category,
            action = action,
            resource = %clean_target,
            decision = decision,
            details = ?clean_details,
            "Evento de seguridad en Sandbox"
        );
    } else {
        tracing::info!(
            target: "sdc::sandbox",
            category = category,
            action = action,
            resource = %clean_target,
            decision = decision,
            "Evento auditado en Sandbox"
        );
    }

    let mut inserted_id: Option<i64> = None;
    if let Some(db_state) = app_handle.try_state::<DbState>() {
        if let Ok(conn) = db_state.0.lock() {
            let details_str = clean_details.as_ref().map(|v| v.to_string());
            if conn
                .execute(
                    "INSERT INTO sandbox_audit_log (category, action, target, decision, details, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    rusqlite::params![
                        category,
                        action,
                        &clean_target,
                        decision,
                        details_str,
                        &now
                    ],
                )
                .is_ok()
            {
                inserted_id = Some(conn.last_insert_rowid());
            }
        }
    }

    let entry = SandboxAuditEntry {
        id: inserted_id,
        category: category.to_string(),
        action: action.to_string(),
        target: clean_target,
        decision: decision.to_string(),
        details: clean_details,
        created_at: now,
    };

    let _ = app_handle.emit_to("main", "sandbox:audit-event", &entry);
}

/// Construye un reporte consolidado y 100% saneado de auditoría (JSON o texto plano).
pub fn build_sanitized_audit_export(
    conn: &rusqlite::Connection,
    format: &str,
    limit: usize,
) -> Result<String, String> {
    let effective_limit = limit.clamp(10, 5000);

    // 1. Eventos del Sandbox
    let mut sandbox_events = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id, category, action, target, decision, details, created_at
         FROM sandbox_audit_log ORDER BY id DESC LIMIT ?1",
    ) {
        if let Ok(rows) = stmt.query_map([effective_limit as i64], |row| {
            let raw_details: Option<String> = row.get(5)?;
            let parsed_details = raw_details
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .map(|v| redact_json_value(&v));
            Ok(SandboxAuditEntry {
                id: Some(row.get(0)?),
                category: row.get(1)?,
                action: row.get(2)?,
                target: redact_sensitive_text(&row.get::<_, String>(3)?),
                decision: row.get(4)?,
                details: parsed_details,
                created_at: row.get(6)?,
            })
        }) {
            for r in rows.flatten() {
                sandbox_events.push(r);
            }
        }
    }

    // 2. Logs de red / aplicaciones saneados
    let mut network_logs = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id, app_id, log_type, message, details, source, timestamp, user_login
         FROM app_logs ORDER BY id DESC LIMIT ?1",
    ) {
        if let Ok(rows) = stmt.query_map([effective_limit as i64], |row| {
            let raw_details: Option<String> = row.get(4)?;
            let clean_details = raw_details.map(|s| {
                if let Ok(v) = serde_json::from_str::<Value>(&s) {
                    redact_json_value(&v)
                } else {
                    Value::String(redact_sensitive_text(&s))
                }
            });
            Ok(json!({
                "id": row.get::<_, i64>(0)?,
                "app_id": row.get::<_, String>(1)?,
                "log_type": row.get::<_, String>(2)?,
                "message": redact_sensitive_text(&row.get::<_, String>(3)?),
                "details": clean_details,
                "source": row.get::<_, Option<String>>(5)?,
                "timestamp": row.get::<_, Option<String>>(6)?,
                "user_login": row.get::<_, Option<String>>(7)?,
            }))
        }) {
            for r in rows.flatten() {
                network_logs.push(r);
            }
        }
    }

    // 3. Bitácora de correo seguro saneada
    let mut mail_logs = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id, guid, action, user_login, details, created_at
         FROM mail_audit_log ORDER BY id DESC LIMIT ?1",
    ) {
        if let Ok(rows) = stmt.query_map([effective_limit as i64], |row| {
            let raw_details: Option<String> = row.get(4)?;
            Ok(json!({
                "id": row.get::<_, i64>(0)?,
                "guid": row.get::<_, Option<String>>(1)?,
                "action": row.get::<_, String>(2)?,
                "user_login": row.get::<_, String>(3)?,
                "details": raw_details.map(|d| redact_sensitive_text(&d)),
                "created_at": row.get::<_, Option<String>>(5)?,
            }))
        }) {
            for r in rows.flatten() {
                mail_logs.push(r);
            }
        }
    }

    let exported_at = chrono::Utc::now().to_rfc3339();
    if format.eq_ignore_ascii_case("text") || format.eq_ignore_ascii_case("txt") {
        let mut out = String::new();
        out.push_str("====================================================================\n");
        out.push_str("SANDRA DESKTOP CONTAINER — REPORTE DE AUDITORÍA SANEADO\n");
        out.push_str(&format!("Versión SDC: {} | Generado: {}\n", env!("CARGO_PKG_VERSION"), exported_at));
        out.push_str("Nota: Tokens JWT, cabeceras Authorization, cookies y secretos fueron redactados.\n");
        out.push_str("====================================================================\n\n");

        out.push_str(&format!("[1] EVENTOS DE SANDBOX Y SEGURIDAD ({})\n", sandbox_events.len()));
        out.push_str("--------------------------------------------------------------------\n");
        for ev in &sandbox_events {
            out.push_str(&format!(
                "{} | [{}:{}] decision={} target={}\n",
                ev.created_at, ev.category, ev.action, ev.decision, ev.target
            ));
        }

        out.push_str(&format!("\n[2] EVENTOS DE RED Y APLICACIONES ({})\n", network_logs.len()));
        out.push_str("--------------------------------------------------------------------\n");
        for log in &network_logs {
            out.push_str(&format!(
                "{} | [{}] ({}) {}\n",
                log["timestamp"].as_str().unwrap_or("-"),
                log["app_id"].as_str().unwrap_or("-"),
                log["log_type"].as_str().unwrap_or("-"),
                log["message"].as_str().unwrap_or("-")
            ));
        }

        out.push_str(&format!("\n[3] AUDITORÍA DE BUZÓN SEGURO ({})\n", mail_logs.len()));
        out.push_str("--------------------------------------------------------------------\n");
        for m in &mail_logs {
            out.push_str(&format!(
                "{} | user={} action={} guid={}\n",
                m["created_at"].as_str().unwrap_or("-"),
                m["user_login"].as_str().unwrap_or("-"),
                m["action"].as_str().unwrap_or("-"),
                m["guid"].as_str().unwrap_or("-")
            ));
        }
        Ok(out)
    } else {
        let report = json!({
            "schema": "sdc.sanitized_audit_export.v1",
            "version": env!("CARGO_PKG_VERSION"),
            "exported_at": exported_at,
            "redaction_policy": "strict-zero-secret",
            "counts": {
                "sandbox_events": sandbox_events.len(),
                "app_and_network_logs": network_logs.len(),
                "mail_audit_logs": mail_logs.len()
            },
            "sandbox_events": sandbox_events,
            "app_and_network_logs": network_logs,
            "mail_audit_logs": mail_logs
        });
        serde_json::to_string_pretty(&report).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_bearer_and_inline_jwt_tokens() {
        let sample_jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwidXN1YXJpbyI6ImNhcmxvcyJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
        let raw = format!(
            "Header Authorization: Bearer {} y backup={}",
            sample_jwt, sample_jwt
        );
        let clean = redact_sensitive_text(&raw);
        assert!(!clean.contains("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"));
        assert!(!clean.contains("eyJzdWIi"));
        assert!(clean.contains("Bearer ***[REDACTED]***"));
        assert!(clean.contains("eyJ***[JWT-REDACTED]***"));
    }

    #[test]
    fn redacts_sensitive_headers_and_json_fields() {
        let mut headers = HashMap::new();
        headers.insert(
            "Authorization".to_string(),
            "Bearer secret-jwt-value".to_string(),
        );
        headers.insert("Web-API-key".to_string(), "my-api-key-123".to_string());
        headers.insert("Content-Type".to_string(), "application/json".to_string());

        let clean_headers = redact_headers_map(&headers);
        assert_eq!(
            clean_headers.get("Authorization").unwrap(),
            "Bearer ***[REDACTED]***"
        );
        assert_eq!(clean_headers.get("Web-API-key").unwrap(), "***[REDACTED]***");
        assert_eq!(clean_headers.get("Content-Type").unwrap(), "application/json");

        let payload = json!({
            "url": "https://sandrad.local/v1/api/test?token=supersecret123&page=1",
            "password": "PlainPassword!",
            "nested": {
                "dek_hex": "0123456789abcdef",
                "status": "ok"
            }
        });
        let clean_json = redact_json_value(&payload);
        let serialized = clean_json.to_string();
        assert!(!serialized.contains("supersecret123"));
        assert!(!serialized.contains("PlainPassword!"));
        assert!(!serialized.contains("0123456789abcdef"));
        assert!(serialized.contains("page=1"));
        assert!(serialized.contains("\"status\":\"ok\""));
    }

    #[test]
    fn handles_multibyte_utf8_without_panicking_in_redaction() {
        let sample_jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c3VhcmlvIjoiY2FybG9zX3Blw7FhIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
        let utf8_heavy = format!(
            "¡Atención señor Peña! 🔐 Sesión activa — Authorization: Bearer token_con_ñ_áéíóú_🚀, url=https://nodo.local/ruta/niño?token=clave_ñ_123&nombre=José%20Peña&jwt={}&extra=日本語テスト",
            sample_jwt
        );
        let clean = redact_sensitive_text(&utf8_heavy);
        assert!(clean.contains("¡Atención señor Peña! 🔐"));
        assert!(clean.contains("Bearer ***[REDACTED]***"));
        assert!(!clean.contains("token_con_ñ_áéíóú_🚀"));
        assert!(!clean.contains("clave_ñ_123"));
        assert!(!clean.contains("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"));
        assert!(clean.contains("日本語テスト"));
    }
}

#[tauri::command]
pub fn export_sanitized_audit(
    state: tauri::State<'_, DbState>,
    format: Option<String>,
    limit: Option<usize>,
) -> Result<String, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    build_sanitized_audit_export(&conn, format.as_deref().unwrap_or("json"), limit.unwrap_or(1000))
}

#[tauri::command]
pub fn list_sandbox_audit_events(
    state: tauri::State<'_, DbState>,
    limit: Option<i64>,
) -> Result<Vec<SandboxAuditEntry>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let cap = limit.unwrap_or(100).clamp(1, 1000);
    let mut stmt = conn
        .prepare(
            "SELECT id, category, action, target, decision, details, created_at
             FROM sandbox_audit_log ORDER BY id DESC LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([cap], |row| {
            let raw_details: Option<String> = row.get(5)?;
            let parsed = raw_details
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .map(|v| redact_json_value(&v));
            Ok(SandboxAuditEntry {
                id: Some(row.get(0)?),
                category: row.get(1)?,
                action: row.get(2)?,
                target: redact_sensitive_text(&row.get::<_, String>(3)?),
                decision: row.get(4)?,
                details: parsed,
                created_at: row.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}
