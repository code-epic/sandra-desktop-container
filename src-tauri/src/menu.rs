use crate::audit_log::{build_sanitized_audit_export, record_sandbox_event};
use crate::sandbox;
use crate::secret_vault;
use crate::storage::DbState;
use crate::KeysSession;
use std::fs;
use tauri::menu::{MenuBuilder, MenuItem, PredefinedMenuItem, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Manager};

pub fn build_native_menu(app: &AppHandle) -> Result<(), String> {
    let archivo = SubmenuBuilder::new(app, "Archivo")
        .item(&MenuItem::with_id(app, "menu:export-audit", "Exportar auditoría saneada (JSON)", true, None::<&str>).map_err(|e| e.to_string())?)
        .item(&MenuItem::with_id(app, "menu:export-audit-text", "Exportar auditoría saneada (Texto)", true, None::<&str>).map_err(|e| e.to_string())?)
        .separator()
        .item(&PredefinedMenuItem::close_window(app, Some("Cerrar ventana")).map_err(|e| e.to_string())?)
        .item(&MenuItem::with_id(app, "menu:exit", "Salir de SandraDC", true, None::<&str>).map_err(|e| e.to_string())?)
        .build()
        .map_err(|e| e.to_string())?;

    let editar = SubmenuBuilder::new(app, "Editar")
        .item(&PredefinedMenuItem::undo(app, None).map_err(|e| e.to_string())?)
        .item(&PredefinedMenuItem::redo(app, None).map_err(|e| e.to_string())?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None).map_err(|e| e.to_string())?)
        .item(&PredefinedMenuItem::copy(app, None).map_err(|e| e.to_string())?)
        .item(&PredefinedMenuItem::paste(app, None).map_err(|e| e.to_string())?)
        .item(&PredefinedMenuItem::select_all(app, None).map_err(|e| e.to_string())?)
        .build()
        .map_err(|e| e.to_string())?;

    let ver = SubmenuBuilder::new(app, "Ver")
        .item(&MenuItem::with_id(app, "menu:reload", "Recargar consola", true, None::<&str>).map_err(|e| e.to_string())?)
        .item(&MenuItem::with_id(app, "menu:devtools", "Abrir herramientas de desarrollo", true, None::<&str>).map_err(|e| e.to_string())?)
        .separator()
        .item(&PredefinedMenuItem::fullscreen(app, None).map_err(|e| e.to_string())?)
        .build()
        .map_err(|e| e.to_string())?;

    let seguridad = SubmenuBuilder::new(app, "Seguridad")
        .item(&MenuItem::with_id(app, "menu:lock-vault", "Bloquear bóveda y limpiar memoria", true, None::<&str>).map_err(|e| e.to_string())?)
        .item(&MenuItem::with_id(app, "menu:cleanup", "Purgar datos efímeros del sandbox", true, None::<&str>).map_err(|e| e.to_string())?)
        .item(&MenuItem::with_id(app, "menu:sandbox-status", "Ver estado de TLS y Sandbox", true, None::<&str>).map_err(|e| e.to_string())?)
        .separator()
        .item(&MenuItem::with_id(app, "menu:open-monitor", "Abrir Sandra Analytics (Monitor)", true, None::<&str>).map_err(|e| e.to_string())?)
        .item(&MenuItem::with_id(app, "menu:open-vault", "Abrir gestión de llaves", true, None::<&str>).map_err(|e| e.to_string())?)
        .build()
        .map_err(|e| e.to_string())?;

    let ventana = SubmenuBuilder::new(app, "Ventana")
        .item(&PredefinedMenuItem::minimize(app, None).map_err(|e| e.to_string())?)
        .item(&PredefinedMenuItem::maximize(app, None).map_err(|e| e.to_string())?)
        .separator()
        .item(&PredefinedMenuItem::close_window(app, None).map_err(|e| e.to_string())?)
        .build()
        .map_err(|e| e.to_string())?;

    let ayuda = SubmenuBuilder::new(app, "Ayuda")
        .item(&MenuItem::with_id(app, "menu:about", "Acerca de Sandra Desktop Container", true, None::<&str>).map_err(|e| e.to_string())?)
        .build()
        .map_err(|e| e.to_string())?;

    let menu = MenuBuilder::new(app)
        .items(&[&archivo, &editar, &ver, &seguridad, &ventana, &ayuda])
        .build()
        .map_err(|e| e.to_string())?;

    app.set_menu(menu).map_err(|e| e.to_string())?;
    Ok(())
}

fn export_audit_report(app: &AppHandle, format: &str) {
    let content = {
        let Some(state) = app.try_state::<DbState>() else {
            return;
        };
        let Ok(conn) = state.0.lock() else {
            return;
        };
        build_sanitized_audit_export(&conn, format, 2000)
    };
    let Ok(content) = content else {
        return;
    };
    let timestamp = chrono::Utc::now().format("%Y%m%d_%H%M%S");
    let ext = if format.eq_ignore_ascii_case("text") { "txt" } else { "json" };
    if let Ok(dir) = app.path().app_data_dir() {
        let _ = fs::create_dir_all(&dir);
        let path = dir.join(format!("auditoria_sdc_saneada_{}.{}", timestamp, ext));
        if fs::write(&path, content.as_bytes()).is_ok() {
            record_sandbox_event(
                app,
                "menu",
                "export_audit",
                path.to_string_lossy().as_ref(),
                "allowed",
                Some(serde_json::json!({ "format": format, "redacted": true })),
            );
            let _ = app.emit("sandbox:notice", serde_json::json!({
                "level": "info",
                "message": format!("Reporte saneado exportado: {}", path.display())
            }));
        }
    }
}

pub fn handle_menu_event(app: &AppHandle, id: &str) {
    match id {
        "menu:export-audit" => export_audit_report(app, "json"),
        "menu:export-audit-text" => export_audit_report(app, "text"),
        "menu:exit" => {
            sandbox::cleanup_ephemeral_state(app);
            app.exit(0);
        }
        "menu:reload" => {
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.reload();
            }
        }
        "menu:devtools" => {
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.open_devtools();
            }
        }
        "menu:lock-vault" => {
            if let Some(keys) = app.try_state::<KeysSession>() {
                if let Ok(mut guard) = keys.0.lock() {
                    let _ = guard.take();
                }
            }
            secret_vault::purge_cached_master_key();
            record_sandbox_event(app, "menu", "lock_vault", "session", "allowed", None);
            let _ = app.emit("sandbox:notice", serde_json::json!({
                "level": "info",
                "message": "Bóveda bloqueada y llaves eliminadas de memoria"
            }));
        }
        "menu:cleanup" => {
            sandbox::cleanup_ephemeral_state(app);
            record_sandbox_event(app, "menu", "cleanup_ephemeral", "webviews", "allowed", None);
            let _ = app.emit("sandbox:notice", serde_json::json!({
                "level": "info",
                "message": "Datos efímeros del sandbox purgados"
            }));
        }
        "menu:sandbox-status" => {
            let tls = crate::tls::assess_tls_target(Some(app), "https://localhost/");
            record_sandbox_event(
                app,
                "menu",
                "security_status",
                "runtime",
                "allowed",
                Some(serde_json::json!({ "tls_mode": tls.mode_label })),
            );
            let _ = app.emit("sandbox:notice", serde_json::json!({
                "level": "info",
                "message": format!("TLS: {} | Sandbox activo", tls.mode_label)
            }));
        }
        "menu:open-monitor" => {
            let _ = app.emit("menu:navigate", serde_json::json!({ "route": "monitor" }));
        }
        "menu:open-vault" => {
            let _ = app.emit("menu:navigate", serde_json::json!({ "route": "keys" }));
        }
        "menu:about" => {
            let _ = app.emit("sandbox:notice", serde_json::json!({
                "level": "info",
                "message": format!("Sandra Desktop Container v{}", env!("CARGO_PKG_VERSION"))
            }));
        }
        _ => {}
    }
}
