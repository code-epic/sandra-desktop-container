use crate::storage::DbState;
use reqwest::Client;
use rusqlite;
use serde::{Deserialize, Serialize};
use serde_json;
use std::collections::HashMap;
use tauri::{AppHandle, Emitter};

/// Calcula la tripleta de seguridad obligatoria para toda invocación a Sandra Server (`v1/api/*`):
/// `(X-Device-Context, X-Timestamp, Web-API-key)`.
/// Si `hash` viene vacío (ej. durante validación previa o reto pre-login), deriva una llave
/// determinística de 32 caracteres basada en la identidad física del nodo para que ninguna
/// cabecera viaje vacía ni con clave nula.
pub(crate) fn compute_sandra_security_triplet(
    hash: &str,
) -> Result<(String, String, String), String> {
    let stats = crate::commands::monitor::collect_system_stats();
    let context_val = serde_json::json!({
        "os_info": stats.os_info,
        "mac_address": stats.mac_address,
        "network": stats.local_ip
    });

    let context_str = serde_json::to_string(&context_val).unwrap_or_default();
    use base64::{engine::general_purpose, Engine as _};
    let encoded_b64 = general_purpose::STANDARD.encode(context_str);

    let trimmed_hash = hash.trim();
    let effective_secret: String = if trimmed_hash.is_empty() {
        let fallback =
            crate::sha256::Sha256Service::hash(&format!("{}SANDRA_SDC", stats.mac_address));
        fallback[..32].to_string()
    } else if trimmed_hash.len() >= 32 {
        trimmed_hash[0..32].to_string()
    } else {
        trimmed_hash.to_string()
    };

    let encoded_device_context = crate::sha256::Sha256Service::encrypt_device_context(
        &serde_json::Value::String(encoded_b64),
        &effective_secret,
    )
    .map_err(|e| format!("Crypto error: {}", e))?;

    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| format!("Clock error: {}", e))?
        .as_millis()
        .to_string();

    Ok((encoded_device_context, timestamp, effective_secret))
}

/// Resuelve el `hash` registrado en SQLite para `(ip, port)` o conserva el provisto.
pub(crate) fn resolve_connection_hash(
    state: &DbState,
    ip: &str,
    port: u16,
    provided_hash: &str,
) -> String {
    if let Ok(conn) = state.0.lock() {
        if let Ok(Some(db_hash)) = conn.query_row(
            "SELECT hash FROM connections WHERE ip_address = ?1 AND port = ?2 ORDER BY is_connected DESC, id DESC LIMIT 1",
            rusqlite::params![ip, port],
            |row| row.get::<_, Option<String>>(0),
        ) {
            if !db_hash.trim().is_empty() {
                return db_hash;
            }
        }
    }
    provided_hash.to_string()
}

pub(crate) fn get_auth_headers(
    hash: &str,
    temp_auth_token: Option<String>,
    raw_body: &str,
) -> Result<reqwest::header::HeaderMap, String> {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        reqwest::header::CONTENT_TYPE,
        "application/json".parse().unwrap(),
    );

    let (encoded_device_context, timestamp, secret) = compute_sandra_security_triplet(hash)?;
    let sig_message = format!("{}{}", raw_body, timestamp);
    let signature = crate::sha256::Sha256Service::hmac(&sig_message, &secret)?;

    if let Ok(hv) = encoded_device_context.parse() {
        headers.insert("X-Device-Context", hv);
    }
    if let Ok(hv) = timestamp.parse() {
        headers.insert("X-Timestamp", hv);
    }
    if let Ok(hv) = secret.parse() {
        headers.insert("Web-API-key", hv);
    }
    if let Ok(hv) = signature.parse() {
        headers.insert("X-Signature", hv);
    }

    if let Some(token) = temp_auth_token.filter(|t| !t.trim().is_empty()) {
        if let Ok(hv) = format!("Bearer {}", token.trim()).parse() {
            headers.insert(reqwest::header::AUTHORIZATION, hv);
        }
    }

    Ok(headers)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CaptchaVerifyRequest {
    pub challenge: String,
    #[serde(default)]
    pub salt: String,
    #[serde(default)]
    pub sig: String,
    #[serde(default)]
    pub signature: String,
    #[serde(default)]
    pub sol: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub algorithm: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<String>,
}

/// Devuelve el mapa de cabeceras de seguridad obligatorias (`X-Device-Context`, `X-Timestamp`, `Web-API-key`)
/// para invocaciones directas `v1/api/*` (ej. subida Multipart FormData).
#[tauri::command]
pub async fn get_sandra_api_headers(
    state: tauri::State<'_, DbState>,
    ip: String,
    port: u16,
    hash: String,
    temp_auth_token: Option<String>,
) -> Result<HashMap<String, String>, String> {
    let resolved_hash = resolve_connection_hash(&state, &ip, port, &hash);
    let (device_ctx, timestamp, web_api_key) = compute_sandra_security_triplet(&resolved_hash)?;

    let mut out = HashMap::new();
    out.insert("X-Device-Context".to_string(), device_ctx);
    out.insert("X-Timestamp".to_string(), timestamp);
    out.insert("Web-API-key".to_string(), web_api_key);

    if let Some(token) = temp_auth_token.filter(|t| !t.trim().is_empty()) {
        out.insert("Authorization".to_string(), format!("Bearer {}", token.trim()));
    }

    Ok(out)
}

/// Solicita un reto criptográfico/visual a Sandra Server (`GET v1/api/captcha/challenge`).
#[tauri::command]
pub async fn sdc_captcha_challenge(
    state: tauri::State<'_, DbState>,
    ip: String,
    port: u16,
    hash: String,
) -> Result<serde_json::Value, String> {
    let clean_ip = ip.trim().to_string();
    if clean_ip.is_empty() || port == 0 {
        return Err("Dirección IP o puerto inválidos para solicitar reto.".to_string());
    }
    api_get_request(
        state,
        clean_ip,
        port,
        "v1/api/captcha/challenge".to_string(),
        hash,
        None,
    )
    .await
}

/// Verifica la respuesta del reto en Sandra Server (`POST v1/api/captcha/verify`).
#[tauri::command]
pub async fn sdc_captcha_verify(
    state: tauri::State<'_, DbState>,
    ip: String,
    port: u16,
    hash: String,
    verify_data: CaptchaVerifyRequest,
) -> Result<serde_json::Value, String> {
    let clean_ip = ip.trim().to_string();
    if clean_ip.is_empty() || port == 0 {
        return Err("Dirección IP o puerto inválidos para verificar reto.".to_string());
    }
    if verify_data.challenge.trim().is_empty()
        && verify_data
            .payload
            .as_deref()
            .unwrap_or("")
            .trim()
            .is_empty()
    {
        return Err("El identificador del reto (challenge) es obligatorio.".to_string());
    }

    let sig_val = if !verify_data.sig.trim().is_empty() {
        verify_data.sig.trim().to_string()
    } else {
        verify_data.signature.trim().to_string()
    };

    let mut body = serde_json::json!({
        "challenge": verify_data.challenge.trim(),
        "salt": verify_data.salt,
        "sig": sig_val,
        "signature": sig_val,
        "sol": verify_data.sol,
    });

    if let Some(obj) = body.as_object_mut() {
        // Compatibilidad con implementaciones Go que lean `number` además de `sol`
        if verify_data.sol.is_number() {
            obj.insert("number".to_string(), verify_data.sol.clone());
        }
        if let Some(alg) = verify_data.algorithm.filter(|a| !a.trim().is_empty()) {
            obj.insert("algorithm".to_string(), serde_json::Value::String(alg));
        }
        if let Some(pl) = verify_data.payload.filter(|p| !p.trim().is_empty()) {
            obj.insert("payload".to_string(), serde_json::Value::String(pl));
        }
    }

    api_post_request(
        state,
        clean_ip,
        port,
        "v1/api/captcha/verify".to_string(),
        body,
        hash,
        None,
    )
    .await
}

pub async fn api_post_raw_request(
    state: tauri::State<'_, DbState>,
    ip: String,
    port: u16,
    endpoint: String,
    payload: serde_json::Value,
    mut hash: String,
    temp_auth_token: Option<String>,
) -> Result<reqwest::Response, String> {
    let clean_ep = endpoint.trim_start_matches('/');
    let url = format!("https://{}:{}/{}", ip, port, clean_ep);
    hash = resolve_connection_hash(&state, &ip, port, &hash);

    let client = Client::builder()
        .danger_accept_invalid_certs(true)
        .build()
        .map_err(|e| format!("Client builder error: {}", e))?;

    let raw_body = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
    let headers = get_auth_headers(&hash, temp_auth_token, &raw_body)?;

    client
        .post(&url)
        .headers(headers)
        .body(raw_body)
        .send()
        .await
        .map_err(|e| format!("Network error: {}", e))
}

#[tauri::command]
pub async fn api_post_request(
    state: tauri::State<'_, DbState>,
    ip: String,
    port: u16,
    endpoint: String,
    payload: serde_json::Value,
    hash: String,
    temp_auth_token: Option<String>,
) -> Result<serde_json::Value, String> {
    let res = api_post_raw_request(state, ip, port, endpoint, payload, hash, temp_auth_token).await?;
    let status = res.status();
    let text = res.text().await.unwrap_or_default();

    if !status.is_success() {
        return Err(format!("HTTP Error {}: {}", status.as_u16(), text));
    }

    match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(json) => Ok(json),
        Err(_) => Ok(serde_json::Value::String(text)),
    }
}

pub async fn api_get_raw_request(
    state: tauri::State<'_, DbState>,
    ip: String,
    port: u16,
    endpoint: String,
    mut hash: String,
    temp_auth_token: Option<String>,
) -> Result<reqwest::Response, String> {
    let clean_ep = endpoint.trim_start_matches('/');
    let url = format!("https://{}:{}/{}", ip, port, clean_ep);
    hash = resolve_connection_hash(&state, &ip, port, &hash);

    let client = Client::builder()
        .danger_accept_invalid_certs(true)
        .build()
        .map_err(|e| format!("Client builder error: {}", e))?;

    let headers = get_auth_headers(&hash, temp_auth_token, "")?;

    client
        .get(&url)
        .headers(headers)
        .send()
        .await
        .map_err(|e| format!("Network error: {}", e))
}

#[tauri::command]
pub async fn api_get_request(
    state: tauri::State<'_, DbState>,
    ip: String,
    port: u16,
    endpoint: String,
    hash: String,
    temp_auth_token: Option<String>,
) -> Result<serde_json::Value, String> {
    let res = api_get_raw_request(state, ip, port, endpoint, hash, temp_auth_token).await?;
    let status = res.status();
    let text = res.text().await.unwrap_or_default();

    if !status.is_success() {
        return Err(format!("HTTP Error {}: {}", status.as_u16(), text));
    }

    match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(json) => Ok(json),
        Err(_) => Ok(serde_json::Value::String(text)),
    }
}

#[tauri::command]
pub async fn api_get_binary_request(
    state: tauri::State<'_, DbState>,
    ip: String,
    port: u16,
    endpoint: String,
    hash: String,
    temp_auth_token: Option<String>,
) -> Result<Vec<u8>, String> {
    let res = api_get_raw_request(state, ip, port, endpoint, hash, temp_auth_token).await?;
    let status = res.status();

    if !status.is_success() {
        let text = res.text().await.unwrap_or_default();
        return Err(format!("HTTP Error {}: {}", status.as_u16(), text));
    }

    let bytes = res.bytes().await.map_err(|e| format!("Error reading bytes: {}", e))?;
    Ok(bytes.to_vec())
}


#[tauri::command]
pub async fn api_post_stream_request(
    state: tauri::State<'_, DbState>,
    app_handle: AppHandle,
    ip: String,
    port: u16,
    endpoint: String,
    payload: serde_json::Value,
    mut hash: String,
    temp_auth_token: Option<String>,
    event_channel: String,
) -> Result<(), String> {
    let clean_ep = endpoint.trim_start_matches('/');
    let url = format!("https://{}:{}/{}", ip, port, clean_ep);
    hash = resolve_connection_hash(&state, &ip, port, &hash);

    let client = Client::builder()
        .danger_accept_invalid_certs(true)
        .build()
        .map_err(|e| format!("Client builder error: {}", e))?;

    let raw_body = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
    let (encoded_device_context, timestamp, secret) = compute_sandra_security_triplet(&hash)?;
    let sig_message = format!("{}{}", raw_body, timestamp);
    let signature = crate::sha256::Sha256Service::hmac(&sig_message, &secret)?;

    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        reqwest::header::CONTENT_TYPE,
        "application/x-ndjson".parse().unwrap(),
    );
    headers.insert("Transfer-Encoding", "chunked".parse().unwrap());
    headers.insert("Connection", "keep-alive".parse().unwrap());
    headers.insert("Cache-Control", "no-cache".parse().unwrap());

    if let Ok(hv) = encoded_device_context.parse() {
        headers.insert("X-Device-Context", hv);
    }
    if let Ok(hv) = timestamp.parse() {
        headers.insert("X-Timestamp", hv);
    }
    if let Ok(hv) = secret.parse() {
        headers.insert("Web-API-key", hv);
    }
    if let Ok(hv) = signature.parse() {
        headers.insert("X-Signature", hv);
    }

    if let Some(token) = temp_auth_token.filter(|t| !t.trim().is_empty()) {
        if let Ok(hv) = format!("Bearer {}", token.trim()).parse() {
            headers.insert(reqwest::header::AUTHORIZATION, hv);
        }
    }

    let mut res = client
        .post(&url)
        .headers(headers)
        .body(raw_body)
        .send()
        .await
        .map_err(|e| format!("Network error: {}", e))?;

    let status = res.status();

    if !status.is_success() {
        let text = res.text().await.unwrap_or_default();
        return Err(format!("HTTP Error {}: {}", status.as_u16(), text));
    }

    let mut buffer = Vec::new();

    while let Some(chunk) = res
        .chunk()
        .await
        .map_err(|e| format!("Stream error: {}", e))?
    {
        buffer.extend_from_slice(&chunk);

        while let Some(pos) = buffer.iter().position(|&b| b == b'\n') {
            let line = buffer.drain(..=pos).collect::<Vec<_>>();
            if let Ok(text) = String::from_utf8(line) {
                let text = text.trim();
                if !text.is_empty() {
                    let _ = app_handle.emit(&event_channel, text);
                }
            }
        }
    }

    // Process any remaining bytes
    if !buffer.is_empty() {
        if let Ok(text) = String::from_utf8(buffer) {
            text.trim().to_string();
            let text = text.trim();
            if !text.is_empty() {
                let _ = app_handle.emit(&event_channel, text);
            }
        }
    }

    let _ = app_handle.emit(&format!("{}_done", event_channel), "done");

    Ok(())
}
