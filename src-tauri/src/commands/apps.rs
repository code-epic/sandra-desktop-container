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

    tauri::WebviewWindowBuilder::new(
        &app_handle,
        &window_label,
        tauri::WebviewUrl::App(url.parse().unwrap()),
    )
    .title(format!("Sandra App: {}", folder_name))
    .inner_size(1200.0, 800.0)
    // Importante: Habilitar que la ventana hija pueda usar comandos de Tauri si es necesario
    .build()
    .map_err(|e| e.to_string())?;

    Ok(())
}

#[derive(Debug, Serialize, Deserialize)]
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
}

#[tauri::command]
pub async fn get_all_apps(state: tauri::State<'_, DbState>) -> Result<Vec<DesktopApp>, String> {
    let conn = state.0.lock().unwrap();
    let mut stmt = conn
        .prepare("SELECT id, app_id, name, icon, repo, external_url, is_installed, is_favorite, description, username, password, token, is_proxy_required, is_external_browser, base_path, is_limitless, is_csrf_sync, is_bypass FROM desktop_apps ORDER BY name ASC")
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
                password: row.get(10).unwrap_or(None),
                token: row.get(11).unwrap_or(None),
                is_proxy_required: row.get(12).unwrap_or(false),
                is_external_browser: row.get(13).unwrap_or(false),
                base_path: row.get(14).unwrap_or(None),
                is_limitless: row.get(15).unwrap_or(false),
                is_csrf_sync: row.get(16).unwrap_or(false),
                is_bypass: row.get(17).unwrap_or(false),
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
    let conn = state.0.lock().unwrap();
    conn.execute(
        "INSERT INTO desktop_apps (app_id, name, icon, repo, external_url, is_installed, is_favorite, description, username, password, token, is_proxy_required, is_external_browser, base_path, is_limitless, is_csrf_sync, is_bypass) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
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
            &app.password,
            &app.token,
            &app.is_proxy_required,
            &app.is_external_browser,
            &app.base_path,
            &app.is_limitless,
            &app.is_csrf_sync,
            &app.is_bypass,
        ],
    )
    .map_err(|e| e.to_string())?;

    Ok(conn.last_insert_rowid())
}

#[tauri::command]
pub async fn update_app(state: tauri::State<'_, DbState>, app: DesktopApp) -> Result<(), String> {
    let conn = state.0.lock().unwrap();
    conn.execute(
        "UPDATE desktop_apps SET name = ?1, icon = ?2, repo = ?3, external_url = ?4, is_installed = ?5, is_favorite = ?6, description = ?7, username = ?8, password = ?9, token = ?10, is_proxy_required = ?12, is_external_browser = ?13, base_path = ?14, is_limitless = ?15, is_csrf_sync = ?16, is_bypass = ?17 WHERE app_id = ?11",
        rusqlite::params![
            &app.name,
            &app.icon,
            &app.repo,
            &app.external_url,
            &app.is_installed,
            &app.is_favorite,
            &app.description,
            &app.username,
            &app.password,
            &app.token,
            &app.app_id,
            &app.is_proxy_required,
            &app.is_external_browser,
            &app.base_path,
            &app.is_limitless,
            &app.is_csrf_sync,
            &app.is_bypass,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn delete_app(state: tauri::State<'_, DbState>, app_id: String) -> Result<(), String> {
    let conn = state.0.lock().unwrap();
    conn.execute("DELETE FROM desktop_apps WHERE app_id = ?1", [&app_id])
        .map_err(|e| e.to_string())?;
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
pub async fn check_app_url_reachable(url: String) -> Result<serde_json::Value, String> {
    let trimmed = url.trim().to_string();
    if trimmed.is_empty() {
        return Ok(serde_json::json!({
            "reachable": false,
            "error": "URL vacía"
        }));
    }

    let client = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .timeout(std::time::Duration::from_secs(3))
        .build()
        .map_err(|e| e.to_string())?;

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
