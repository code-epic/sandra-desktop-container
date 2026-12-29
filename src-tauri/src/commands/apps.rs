use crate::storage::DbState;
use serde::{Deserialize, Serialize};
use std::fs;
use tauri::Manager;

#[tauri::command]
pub async fn download_app_repo(
    app_handle: tauri::AppHandle,
    repo_url: String,
    folder_name: String,
) -> Result<(), String> {
    let app_data = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;
    let target_dir = app_data.join("apps").join(&folder_name);

    if target_dir.exists() {
        return Err("La aplicación ya está instalada. Intenta actualizarla.".into());
    }

    fs::create_dir_all(&target_dir).map_err(|e| e.to_string())?;

    // Ejecutamos git clone. El repo DEBE tener la carpeta dist ya compilada.
    let status = std::process::Command::new("git")
        .args(["clone", "--depth", "1", &repo_url, "."])
        .current_dir(&target_dir)
        .status()
        .map_err(|e| format!("Error al ejecutar git: {}", e))?;

    if status.success() {
        Ok(())
    } else {
        Err("Error al clonar el repositorio".into())
    }
}
#[tauri::command]
pub async fn update_app_repo(
    app_handle: tauri::AppHandle,
    folder_name: String,
) -> Result<(), String> {
    let app_data = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;
    let target_dir = app_data.join("apps").join(&folder_name);

    if !target_dir.exists() {
        return Err("La aplicación no está instalada.".into());
    }

    // Ejecutamos git pull para actualizar
    let status = std::process::Command::new("git")
        .arg("pull")
        .current_dir(&target_dir)
        .status()
        .map_err(|e| format!("Error al ejecutar git pull: {}", e))?;

    if status.success() {
        Ok(())
    } else {
        Err("Error al actualizar el repositorio".into())
    }
}

#[tauri::command]
pub async fn delete_app_repo(
    app_handle: tauri::AppHandle,
    folder_name: String,
) -> Result<(), String> {
    let app_data = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;
    let target_dir = app_data.join("apps").join(&folder_name);

    if target_dir.exists() {
        fs::remove_dir_all(&target_dir)
            .map_err(|e| format!("Error al eliminar la carpeta: {}", e))?;
    }

    Ok(())
}

#[tauri::command]
pub async fn open_app_window(
    app_handle: tauri::AppHandle,
    folder_name: String,
) -> Result<(), String> {
    let window_label = format!("app-{}", folder_name);

    // Ahora solo apuntamos a la carpeta de la app.
    // El protocolo se encarga de entrar a /dist/index.html automáticamente.
    let url = format!("sandra-app://127.0.0.1/{}/", folder_name);

    let builder = tauri::WebviewWindowBuilder::new(
        &app_handle,
        &window_label,
        tauri::WebviewUrl::App(std::path::PathBuf::from(url)),
    )
    .title(format!("Sandra App: {}", folder_name))
    .inner_size(1200.0, 800.0);
    crate::sandbox::apply_webview_isolation(builder, &app_handle, &folder_name)
        .build()
        .map_err(|e| e.to_string())?;

    Ok(())
}

fn default_sandbox_mode() -> String {
    "standard".to_string()
}

fn default_allow_downloads() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopApp {
    pub id: Option<i32>,
    pub app_id: String,
    pub name: String,
    pub icon: String,
    pub repo: Option<String>,
    pub external_url: Option<String>,
    pub is_installed: bool,
    pub is_favorite: bool,
    pub description: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub token: Option<String>,
    pub is_proxy_required: bool,
    pub is_external_browser: bool,
    pub base_path: Option<String>,
    pub is_limitless: bool,
    pub is_csrf_sync: bool,
    pub is_bypass: bool,
    #[serde(default = "default_sandbox_mode")]
    pub sandbox_mode: String,
    #[serde(default)]
    pub navigation_whitelist: Option<String>,
    #[serde(default = "default_allow_downloads")]
    pub allow_downloads: bool,
    #[serde(default)]
    pub allow_popups: bool,
    #[serde(default)]
    pub ephemeral: bool,
    #[serde(default)]
    pub private_domain: Option<String>,
    #[serde(default)]
    pub private_ip: Option<String>,
    #[serde(default)]
    pub private_port: Option<u16>,
    #[serde(default)]
    pub private_ssl_pem: Option<String>,
    #[serde(default)]
    pub private_ssl_pin_sha256: Option<String>,
    #[serde(default)]
    pub private_ssl_subject: Option<String>,
    #[serde(default)]
    pub private_ssl_expires: Option<String>,
}

fn normalize_app_private_fields(mut app: DesktopApp) -> DesktopApp {
    let clean_opt = |v: Option<String>| {
        v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    };
    app.private_ip = clean_opt(app.private_ip);
    app.private_domain = clean_opt(app.private_domain).map(|d| {
        crate::commands::connections::normalize_host_input(&d).0
    }).filter(|d| !d.is_empty());

    // Si hay IP privada o SSL privado pero no se especificó dominio, inferirlo del Endpoint (external_url)
    if app.private_domain.is_none() && (app.private_ip.is_some() || clean_opt(app.private_ssl_pem.clone()).is_some()) {
        if let Some(ref ext) = app.external_url {
            if let Ok(parsed) = url::Url::parse(ext.trim()) {
                if let Some(h) = parsed.host_str() {
                    app.private_domain = Some(h.to_ascii_lowercase());
                }
            }
        }
    }

    if app.private_ip.is_some() && app.private_port.unwrap_or(0) == 0 {
        let inferred_port = app
            .external_url
            .as_deref()
            .and_then(|u| url::Url::parse(u.trim()).ok())
            .and_then(|u| u.port_or_known_default())
            .unwrap_or(443);
        app.private_port = Some(inferred_port);
    }

    app.private_ssl_pem = clean_opt(app.private_ssl_pem);
    if let Some(ref pem) = app.private_ssl_pem {
        if let Ok(summary) = crate::tls::inspect_pem_certificate(pem) {
            if clean_opt(app.private_ssl_pin_sha256.clone()).is_none() {
                app.private_ssl_pin_sha256 = Some(summary.fingerprint_sha256);
            }
            if clean_opt(app.private_ssl_subject.clone()).is_none() {
                app.private_ssl_subject = Some(summary.subject);
            }
            if clean_opt(app.private_ssl_expires.clone()).is_none() {
                app.private_ssl_expires = summary.expires;
            }
        }
    } else {
        app.private_ssl_pin_sha256 = clean_opt(app.private_ssl_pin_sha256);
        app.private_ssl_subject = clean_opt(app.private_ssl_subject);
        app.private_ssl_expires = clean_opt(app.private_ssl_expires);
    }

    app
}

#[tauri::command]
pub async fn get_all_apps(state: tauri::State<'_, DbState>) -> Result<Vec<DesktopApp>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT id, app_id, name, icon, repo, external_url, is_installed, is_favorite, description, username, password, token, is_proxy_required, is_external_browser, base_path, is_limitless, is_csrf_sync, is_bypass, COALESCE(sandbox_mode, 'standard'), navigation_whitelist, COALESCE(allow_downloads, 1), COALESCE(allow_popups, 0), COALESCE(ephemeral, 0), private_domain, private_ip, private_port, private_ssl_pem, private_ssl_pin_sha256, private_ssl_subject, private_ssl_expires FROM desktop_apps ORDER BY name ASC")
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map([], |row| {
            Ok(DesktopApp {
                id: Some(row.get(0)?),
                app_id: row.get(1)?,
                name: row.get(2)?,
                icon: row.get(3)?,
                repo: row.get(4)?,
                external_url: row.get(5)?,
                is_installed: row.get(6)?,
                is_favorite: row.get(7)?,
                description: row.get(8).unwrap_or(None),
                username: row.get(9).unwrap_or(None),
                password: crate::secret_vault::decrypt_opt_field(row.get(10).unwrap_or(None)),
                token: crate::secret_vault::decrypt_opt_field(row.get(11).unwrap_or(None)),
                is_proxy_required: row.get(12).unwrap_or(false),
                is_external_browser: row.get(13).unwrap_or(false),
                base_path: row.get(14).unwrap_or(None),
                is_limitless: row.get(15).unwrap_or(false),
                is_csrf_sync: row.get(16).unwrap_or(false),
                is_bypass: row.get(17).unwrap_or(false),
                sandbox_mode: row.get(18).unwrap_or_else(|_| default_sandbox_mode()),
                navigation_whitelist: row.get(19).unwrap_or(None),
                allow_downloads: row.get::<_, i32>(20).map(|v| v != 0).unwrap_or(true),
                allow_popups: row.get::<_, i32>(21).map(|v| v != 0).unwrap_or(false),
                ephemeral: row.get::<_, i32>(22).map(|v| v != 0).unwrap_or(false),
                private_domain: row.get(23).unwrap_or(None),
                private_ip: row.get(24).unwrap_or(None),
                private_port: row.get::<_, Option<i32>>(25).unwrap_or(None).and_then(|p| u16::try_from(p).ok()),
                private_ssl_pem: row.get(26).unwrap_or(None),
                private_ssl_pin_sha256: row.get(27).unwrap_or(None),
                private_ssl_subject: row.get(28).unwrap_or(None),
                private_ssl_expires: row.get(29).unwrap_or(None),
            })
        })
        .map_err(|e| e.to_string())?;

    let mut apps = Vec::new();
    for row in rows {
        apps.push(row.map_err(|e| e.to_string())?);
    }

    Ok(apps)
}

#[tauri::command]
pub async fn create_app(state: tauri::State<'_, DbState>, app: DesktopApp) -> Result<i64, String> {
    let app = normalize_app_private_fields(app);
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let mode = if app.sandbox_mode.trim().is_empty() {
        default_sandbox_mode()
    } else {
        app.sandbox_mode.trim().to_string()
    };
    conn.execute(
        "INSERT INTO desktop_apps (app_id, name, icon, repo, external_url, is_installed, is_favorite, description, username, password, token, is_proxy_required, is_external_browser, base_path, is_limitless, is_csrf_sync, is_bypass, sandbox_mode, navigation_whitelist, allow_downloads, allow_popups, ephemeral, private_domain, private_ip, private_port, private_ssl_pem, private_ssl_pin_sha256, private_ssl_subject, private_ssl_expires) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29)",
        rusqlite::params![
            &app.app_id,
            &app.name,
            &app.icon,
            &app.repo,
            &app.external_url,
            &app.is_installed,
            &app.is_favorite,
            &app.description,
            &app.username,
            &crate::secret_vault::encrypt_opt_field(&app.password),
            &crate::secret_vault::encrypt_opt_field(&app.token),
            &app.is_proxy_required,
            &app.is_external_browser,
            &app.base_path,
            &app.is_limitless,
            &app.is_csrf_sync,
            &app.is_bypass,
            &mode,
            &app.navigation_whitelist,
            &app.allow_downloads,
            &app.allow_popups,
            &app.ephemeral,
            &app.private_domain,
            &app.private_ip,
            &app.private_port.map(|p| p as i32),
            &app.private_ssl_pem,
            &app.private_ssl_pin_sha256,
            &app.private_ssl_subject,
            &app.private_ssl_expires,
        ],
    )
    .map_err(|e| e.to_string())?;
    let row_id = conn.last_insert_rowid();
    drop(conn);
    crate::tls::bump_tls_route_epoch();

    Ok(row_id)
}

#[tauri::command]
pub async fn update_app(state: tauri::State<'_, DbState>, app: DesktopApp) -> Result<(), String> {
    let app = normalize_app_private_fields(app);
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let mode = if app.sandbox_mode.trim().is_empty() {
        default_sandbox_mode()
    } else {
        app.sandbox_mode.trim().to_string()
    };
    conn.execute(
        "UPDATE desktop_apps SET name = ?1, icon = ?2, repo = ?3, external_url = ?4, is_installed = ?5, is_favorite = ?6, description = ?7, username = ?8, password = ?9, token = ?10, is_proxy_required = ?12, is_external_browser = ?13, base_path = ?14, is_limitless = ?15, is_csrf_sync = ?16, is_bypass = ?17, sandbox_mode = ?18, navigation_whitelist = ?19, allow_downloads = ?20, allow_popups = ?21, ephemeral = ?22, private_domain = ?23, private_ip = ?24, private_port = ?25, private_ssl_pem = ?26, private_ssl_pin_sha256 = ?27, private_ssl_subject = ?28, private_ssl_expires = ?29 WHERE app_id = ?11",
        rusqlite::params![
            &app.name,
            &app.icon,
            &app.repo,
            &app.external_url,
            &app.is_installed,
            &app.is_favorite,
            &app.description,
            &app.username,
            &crate::secret_vault::encrypt_opt_field(&app.password),
            &crate::secret_vault::encrypt_opt_field(&app.token),
            &app.app_id,
            &app.is_proxy_required,
            &app.is_external_browser,
            &app.base_path,
            &app.is_limitless,
            &app.is_csrf_sync,
            &app.is_bypass,
            &mode,
            &app.navigation_whitelist,
            &app.allow_downloads,
            &app.allow_popups,
            &app.ephemeral,
            &app.private_domain,
            &app.private_ip,
            &app.private_port.map(|p| p as i32),
            &app.private_ssl_pem,
            &app.private_ssl_pin_sha256,
            &app.private_ssl_subject,
            &app.private_ssl_expires,
        ],
    )
    .map_err(|e| e.to_string())?;
    drop(conn);
    crate::tls::bump_tls_route_epoch();
    Ok(())
}

#[tauri::command]
pub async fn delete_app(state: tauri::State<'_, DbState>, app_id: String) -> Result<(), String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM desktop_apps WHERE app_id = ?1", [&app_id])
        .map_err(|e| e.to_string())?;
    drop(conn);
    crate::tls::bump_tls_route_epoch();
    Ok(())
}

#[tauri::command]
pub async fn verify_app_installed(
    app_handle: tauri::AppHandle,
    folder_name: String,
) -> Result<bool, String> {
    let app_dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;
    let path = app_dir
        .join("apps")
        .join(&folder_name)
        .join("dist")
        .join("index.html");

    Ok(path.exists())
}

#[tauri::command]
pub async fn check_app_url_reachable(
    app_handle: tauri::AppHandle,
    url: String,
    private_domain: Option<String>,
    private_ip: Option<String>,
    private_port: Option<u16>,
    private_ssl_pem: Option<String>,
    private_ssl_pin_sha256: Option<String>,
) -> Result<serde_json::Value, String> {
    let trimmed = url.trim().to_string();
    if trimmed.is_empty() {
        return Ok(serde_json::json!({
            "reachable": false,
            "error": "URL vacía"
        }));
    }

    let draft_override = crate::tls::PrivateAppRouteOverride::from_optional(
        &trimmed,
        private_domain,
        private_ip,
        private_port,
        private_ssl_pem,
        private_ssl_pin_sha256,
    );

    let client = crate::tls::build_async_client_with_override(
        Some(&app_handle),
        &trimmed,
        std::time::Duration::from_secs(4),
        draft_override.as_ref(),
    )?;

    match client.get(&trimmed).send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            if status == 502 || status == 503 || status == 504 {
                Ok(serde_json::json!({
                    "reachable": false,
                    "status": status,
                    "error": format!("Servicio no disponible (HTTP {})", status)
                }))
            } else {
                Ok(serde_json::json!({
                    "reachable": true,
                    "status": status
                }))
            }
        }
        Err(err) => Ok(serde_json::json!({
            "reachable": false,
            "error": err.to_string()
        })),
    }
}

/// Método 1: Conecta directamente al servidor local (`ip:port`) enviando `SNI = domain`,
/// captura el certificado X.509 presentado en el handshake y devuelve su PEM + huella SHA-256.
#[tauri::command]
pub async fn probe_private_app_certificate(
    app_handle: tauri::AppHandle,
    domain: String,
    ip: String,
    port: Option<u16>,
) -> Result<crate::tls::InspectedCertificateInfo, String> {
    let info = crate::tls::capture_remote_tls_certificate(&domain, &ip, port.unwrap_or(443)).await?;
    crate::audit_log::record_sandbox_event(
        &app_handle,
        "tls",
        "probe_private_cert",
        &format!("{} -> {}:{}", domain, ip, port.unwrap_or(443)),
        "allowed",
        Some(serde_json::json!({
            "subject": info.subject,
            "sha256": info.fingerprint_sha256
        })),
    );
    Ok(info)
}

/// Método 2: Normaliza y valida un archivo local `.pem`, `.crt` o `.cer` (texto PEM o binario DER).
#[tauri::command]
pub fn parse_local_certificate_blob(
    raw_bytes_b64: String,
    filename: Option<String>,
) -> Result<crate::tls::InspectedCertificateInfo, String> {
    use base64::{engine::general_purpose, Engine as _};
    let raw = general_purpose::STANDARD
        .decode(raw_bytes_b64.trim())
        .map_err(|e| format!("Archivo codificado inválido: {}", e))?;
    crate::tls::inspect_certificate_bytes(&raw, filename.as_deref())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SandraServerCertItem {
    pub name: String,
    pub path: String,
    pub size: i64,
    pub format: String,
    #[serde(default)]
    pub last_modified: String,
    #[serde(default)]
    pub is_key: bool,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub issuer: Option<String>,
    #[serde(default)]
    pub expires: Option<String>,
}

/// Método 3a: Lista los certificados públicos/CA publicados por el nodo Sandra Server activo (`POST /v1/api/certificate/list`).
#[tauri::command]
pub async fn list_sandra_server_certificates(
    app_handle: tauri::AppHandle,
) -> Result<Vec<SandraServerCertItem>, String> {
    let conn = crate::proxy::remote::get_active_connection(&app_handle)
        .ok_or_else(|| "Conéctese e inicie sesión en un nodo Sandra Server para consultar su catálogo SSL.".to_string())?;
    let jwt = conn
        .jwt
        .clone()
        .filter(|j| j.trim().len() > 20)
        .ok_or_else(|| "Inicie sesión JWT en Sandra Server para listar los certificados del servidor.".to_string())?;
    let hash = conn.hash.clone().unwrap_or_default();

    let scheme = if matches!(conn.port, 80 | 8080) { "http" } else { "https" };
    let url = format!("{}://{}:{}/v1/api/certificate/list", scheme, conn.ip_address, conn.port);
    let body = r#"{"include_keys":false}"#;
    let headers = crate::commands::api::get_auth_headers(&hash, Some(jwt), body)?;

    let client = crate::tls::build_async_client(
        Some(&app_handle),
        &url,
        std::time::Duration::from_secs(8),
    )?;

    let resp = client
        .post(&url)
        .headers(headers)
        .body(body.to_string())
        .send()
        .await
        .map_err(|e| format!("No se pudo consultar el catálogo SSL del servidor: {}", e))?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "Sandra Server respondió HTTP {} al listar certificados: {}",
            status.as_u16(),
            text
        ));
    }

    let items: Vec<SandraServerCertItem> = serde_json::from_str(&text)
        .map_err(|e| format!("Respuesta inválida del catálogo de certificados: {}", e))?;
    Ok(items.into_iter().filter(|i| !i.is_key).collect())
}

/// Método 3b: Descarga en formato PEM un certificado del catálogo de Sandra Server (`POST /v1/api/certificate/download`).
#[tauri::command]
pub async fn download_sandra_server_certificate(
    app_handle: tauri::AppHandle,
    cert_path: String,
) -> Result<crate::tls::InspectedCertificateInfo, String> {
    let conn = crate::proxy::remote::get_active_connection(&app_handle)
        .ok_or_else(|| "No hay conexión activa con Sandra Server.".to_string())?;
    let jwt = conn
        .jwt
        .clone()
        .filter(|j| j.trim().len() > 20)
        .ok_or_else(|| "Sesión JWT requerida para descargar certificados del servidor.".to_string())?;
    let hash = conn.hash.clone().unwrap_or_default();

    let scheme = if matches!(conn.port, 80 | 8080) { "http" } else { "https" };
    let url = format!("{}://{}:{}/v1/api/certificate/download", scheme, conn.ip_address, conn.port);
    let body_json = serde_json::json!({
        "path": cert_path,
        "format": "pem"
    });
    let raw_body = body_json.to_string();
    let headers = crate::commands::api::get_auth_headers(&hash, Some(jwt), &raw_body)?;

    let client = crate::tls::build_async_client(
        Some(&app_handle),
        &url,
        std::time::Duration::from_secs(10),
    )?;

    let resp = client
        .post(&url)
        .headers(headers)
        .body(raw_body)
        .send()
        .await
        .map_err(|e| format!("Error descargando certificado desde Sandra Server: {}", e))?;

    let status = resp.status();
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!(
            "No se pudo descargar '{}' (HTTP {}): {}",
            cert_path,
            status.as_u16(),
            String::from_utf8_lossy(&bytes)
        ));
    }

    let info = crate::tls::inspect_certificate_bytes(&bytes, Some(&cert_path))?;
    crate::audit_log::record_sandbox_event(
        &app_handle,
        "tls",
        "download_server_cert",
        &cert_path,
        "allowed",
        Some(serde_json::json!({
            "subject": info.subject,
            "sha256": info.fingerprint_sha256
        })),
    );
    Ok(info)
}
