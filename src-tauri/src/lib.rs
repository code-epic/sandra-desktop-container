pub mod audit_log;
pub mod commands;
pub mod crypto;
pub mod menu;
pub mod miap_channel;
pub mod proxy;
pub mod remote_control;
pub mod sandbox;
pub mod secret_vault;
pub mod sha256;
pub mod storage;
pub mod tls;

use crate::storage::DbState;
use std::sync::Mutex;
use tauri::async_runtime::JoinHandle;
use tauri::Manager;

pub struct ConnectionTask(pub Mutex<Option<JoinHandle<()>>>);
pub struct WsStatus(pub Mutex<String>);
pub struct LoaderReady(pub std::sync::Mutex<bool>);
pub struct UpdatingState(pub std::sync::Mutex<bool>);

/// DEK desbloqueada de la bóveda `sandra_crypt_passwd`.
///
/// Vive **solo** en Rust en memoria; nunca se expone al frontend. Al bloquear
/// se hace `take()` y `Zeroizing`/`ZeroizeOnDrop` limpia el contenido.
pub struct KeysSession(pub std::sync::Mutex<Option<zeroize::Zeroizing<[u8; 32]>>>);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // .plugin(tauri_plugin_fs::init())
        .register_uri_scheme_protocol("sandra-app", |app_handle, request| {
            let ah = app_handle.app_handle().clone();
            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                proxy::handle_request(&ah, &request)
            })) {
                Ok(resp) => resp,
                Err(_) => {
                    eprintln!("❌ [sandra-app] Panic capturado en url_scheme_handler para {:?}", request.uri());
                    tauri::http::Response::builder()
                        .status(500)
                        .header("Content-Type", "text/plain")
                        .header("Access-Control-Allow-Origin", "*")
                        .body(b"Internal proxy handler error".to_vec())
                        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
                }
            }
        })
        // .plugin(tauri_plugin_shell::init())
        // .plugin(tauri_plugin_dialog::init())
        // .setup(move |app| {
        //     println!("🚀 [Tauri] Iniciando setup...");
        //     let conn = storage::initialize_db(&app.handle()).expect("Error al inicializar SQLite");
        //     app.manage(DbState(Mutex::new(conn)));
        //     app.manage(ConnectionTask(Mutex::new(None)));
        //     // Asegurar que splash esté visible y top
        //     /* if let Some(splash) = app.get_webview_window("splashscreen") {
        //          splash.show().unwrap();
        //          splash.set_focus().unwrap();
        //     } */
        //     println!("✅ [Tauri] Setup finalizado correctamente.");
        //     Ok(())
        // })
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.show();
                let _ = main.set_focus();
            }
        }))
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(tauri_plugin_log::log::LevelFilter::Info)
                .build(),
        )
        .setup(move |app| {
            let conn = storage::initialize_db(&app.handle()).expect("Error al inicializar SQLite");
            tls::register_app_handle(app.handle().clone());
            menu::build_native_menu(&app.handle())?;
            secret_vault::init_vault_context(app.handle().path().app_data_dir()?, Some(app.handle().clone()));
            app.manage(DbState(Mutex::new(conn)));
            app.manage(ConnectionTask(Mutex::new(None)));
            app.manage(WsStatus(Mutex::new("disconnected".to_string())));
            app.manage(LoaderReady(std::sync::Mutex::new(false)));
            app.manage(UpdatingState(std::sync::Mutex::new(false)));
            app.manage(KeysSession(std::sync::Mutex::new(None)));

            // FALLBACK DE SEGURIDAD PARA WINDOWS:
            // Si por alguna razón el frontend falla al cerrar el splash, 
            // lo cerramos nosotros después de un tiempo prudencial para no bloquear al usuario.
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(20)).await;
                
                let is_updating = if let Some(updating_state) = app_handle.try_state::<UpdatingState>() {
                    updating_state.0.lock().map(|g| *g).unwrap_or(false)
                } else {
                    false
                };

                if !is_updating {
                    if let Some(splash) = app_handle.get_webview_window("splashscreen") {
                        let _ = splash.close();
                    }
                    if let Some(main) = app_handle.get_webview_window("main") {
                        let _ = main.show();
                        let _ = main.set_focus();
                    }
                }
            });

            Ok(())
        })
        .plugin(sandbox::sandbox_plugin())
        .on_menu_event(|app, event| {
            menu::handle_menu_event(app, event.id().as_ref());
        })
        .invoke_handler(tauri::generate_handler![
            commands::monitor::get_system_telemetry,
            commands::system::get_network_info,
            commands::system::get_build_info,
            audit_log::export_sanitized_audit,
            audit_log::list_sandbox_audit_events,
            tls::get_tls_status,
            tls::assess_tls_url,
            sandbox::create_isolated_child_webview,
            sandbox::dispatch_child_webview_context,
            sandbox::purge_sandbox_ephemeral,
            sandbox::lock_vault_session,
            commands::system::remote_reboot,
            commands::system::export_database,
            commands::system::reset_database,
            commands::system::run_network_diagnostics,
            commands::apps::download_app_repo,
            commands::apps::open_app_window,
            commands::apps::update_app_repo,
            commands::apps::delete_app_repo,
            commands::apps::verify_app_installed,
            commands::apps::check_app_url_reachable,
            commands::apps::probe_private_app_certificate,
            commands::apps::parse_local_certificate_blob,
            commands::apps::list_sandra_server_certificates,
            commands::apps::download_sandra_server_certificate,
            commands::apps::get_all_apps,
            commands::apps::create_app,
            commands::apps::update_app,
            commands::apps::delete_app,
            commands::handler_error::save_app_log,
            commands::handler_error::get_app_logs,
            commands::handler_error::clear_app_logs,
            commands::handler_error::get_db_stats,
            commands::handler_error::get_table_columns,
            commands::connections::get_or_create_client_id,
            commands::connections::get_setup_status,
            commands::connections::save_setup_data,
            commands::connections::get_local_ip,
            commands::connections::verify_connection_status,
            commands::connections::scan_connection_ports,
            commands::connections::trace_connection_route,
            commands::connections::probe_miap_hello,
            commands::connections::save_connection,
            commands::connections::get_connections,
            commands::connections::delete_connection,
            commands::connections::get_hash_preview,
            commands::connections::get_ws_status,
            commands::api::api_post_request,
            commands::api::api_get_request,
            commands::api::api_get_binary_request,
            commands::api::api_post_stream_request,
            commands::api::get_sandra_api_headers,
            commands::api::sdc_captcha_challenge,
            commands::api::sdc_captcha_verify,
            commands::file_upload::process_and_upload,
            commands::connections::update_connection_auth,
            commands::connections::connect_to_server,
            commands::connections::disconnect_from_server,
            commands::window::close_splash,
            commands::window::emit_splash_status,
            commands::window::exit_app,
            commands::window::open_devtools,
            commands::pdf::save_protected_pdf,
            commands::pdf::load_sse_document,
            commands::pdf::print_pdf_direct,
            commands::pdf::prepare_sse_preview,
            commands::history::add_document_history,
            commands::history::get_document_history,
            commands::history::delete_document_history,
            commands::history::delete_document_group,
            commands::history::save_chat_messages,
            commands::history::get_chat_history,
            commands::history::refresh_document_history_signal,
            // Mailbox Module
            commands::mailbox::mailbox_download_attachment,
            commands::mailbox::get_mailbox_messages,
            commands::mailbox::sync_mailbox,
            commands::mailbox::create_mailbox_message,
            commands::mailbox::update_mailbox_status,
            commands::mailbox::update_mailbox_full,
            commands::mailbox::update_mailbox_full_by_sid,
            commands::mailbox::delete_mailbox_message,
            commands::mailbox::ingest_secure_package,
            commands::mailbox::generate_secure_package,
            commands::mailbox::set_mailbox_read,
            commands::mailbox::set_mailbox_quarantine,
            commands::mailbox::get_mailbox_index,
            commands::mailbox::upsert_mailbox_message,
            commands::mailbox::save_mail_draft,
            commands::mailbox::list_mail_drafts,
            commands::mailbox::delete_mail_draft,
            // Mail Guard / Audit (Fase A correo seguro)
            commands::mail_guard::inspect_document_header,
            commands::mail_guard::scan_file_threats,
            commands::mail_audit::record_mail_audit,
            commands::mail_audit::list_mail_audit,
            commands::mail_audit::purge_mail_audit,
            commands::mail_audit::get_mail_audit_actions,
            // MIAP/1.0
            commands::miap::miap_active_connection,
            commands::miap::miap_connect_relay,
            commands::miap::miap_disconnect_relay,
            commands::miap::miap_send_control,
            commands::miap::miap_send_envelope,
            commands::miap::miap_create_session,
            commands::miap::miap_status,
            commands::miap::miap_close_session,
            commands::miap::miap_build_hello,
            commands::miap::miap_parse_control,
            commands::miap::miap_seal_envelope,
            commands::miap::miap_open_envelope,
            commands::miap::miap_generate_local_public,
            commands::miap::miap_regenerate_local_public,
            commands::miap::miap_rotate_epoch,
            commands::miap::miap_encrypt_bucket_payload,
            commands::miap::miap_decrypt_bucket_payload,
            commands::miap::miap_upload_bucket_bytes,
            commands::miap::miap_download_bucket_bytes,
            commands::miap::miap_secure_copy_ttl,
            // Security Module
            commands::security::get_security_config,
            commands::security::update_security_config,
            commands::security::get_proxy_routes,
            commands::security::create_proxy_route,
            commands::security::delete_proxy_route,
            commands::security::sha256_hash,
            commands::security::sha256_hash_file,
            commands::security::hmac_sha256,
            commands::security::encrypt_device_context,
            commands::security::register_authorization_ticket,
            commands::security::get_authorization_tickets,
            commands::security::get_authorization_ticket_by_id,
            commands::security::delete_authorization_ticket,
            commands::security::update_authorization_ticket_status,
            commands::security::process_hsf_authorization,
            commands::cifrado::aplicar_capa_seguridad,
            commands::cifrado::remover_capa_seguridad,
            commands::gpg::encrypt_gpg_symmetric_raw,
            commands::gpg::decrypt_gpg_symmetric_file_raw,
            commands::file_upload::verify_file_seal,
            commands::file_upload::apply_alquimia_seal,
            commands::secure_download::procesar_descarga_segura,
            commands::loader::start_loader_sequence,
            commands::loader::is_loader_ready,
            // Biometrics Module
            commands::biometrics::save_biometric_vault,
            commands::biometrics::get_biometric_profile,
            commands::biometrics::verify_and_unlock_vault,
            commands::biometrics::toggle_biometric_enabled,
            commands::biometrics::delete_biometric_profile,
            commands::biometrics::get_all_biometric_profiles,
            commands::biometrics::get_biometric_clean_photo,
            commands::biometrics::migrate_biometric_template,
            commands::biometrics::clear_biometric_vault,
            // Keys / Vault Module (sandra_crypt_passwd)
            commands::keys::keys_vault_status,
            commands::keys::keys_vault_init,
            commands::keys::keys_vault_unlock,
            commands::keys::keys_vault_lock,
            commands::keys::keys_list,
            commands::keys::keys_generate,
            commands::keys::keys_save,
            commands::keys::keys_get,
            commands::keys::keys_delete,
            commands::keys::keys_verify,
            commands::keys::keys_save_file,
            commands::keys::keys_extract_file,
            commands::keys::keys_view_file,
            commands::keys::keys_delete_file,
            commands::keys::keys_export_vault,
            commands::keys::keys_export_signing_key,
            commands::keys::keys_import_vault,
            commands::keys::keys_recover,
            commands::keys::keys_explorer_roots,
            commands::keys::keys_explorer_scan,
            commands::keys::keys_explorer_protect,
            commands::keys::keys_explorer_batch_protect,
            commands::keys::keys_explorer_unprotect,
            commands::keys::keys_explorer_header,
            commands::keys::keys_explorer_preview_local,
            commands::keys::keys_explorer_archive_list,
            commands::keys::keys_explorer_pdf_inspect,
            commands::keys::keys_explorer_pdf_edit,
            commands::keys::keys_explorer_stego_capacity,
            commands::keys::keys_explorer_stego_embed,
            commands::keys::keys_explorer_stego_extract,
            commands::keys::keys_explorer_audit_list,
            commands::keys::keys_explorer_forensic_manifest,
            commands::keys::keys_export_share_key,
            commands::keys::keys_external_list,
            commands::keys::keys_external_import,
            commands::keys::keys_external_delete,
            commands::keys::keys_external_test_decrypt,
            commands::keys::keys_recent_encrypted_list,
            commands::keys::keys_explorer_delete_file,
            commands::keys::keys_list_storage_drives,
            commands::keys::keys_transfer_to_external_drive
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if matches!(event, tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit) {
                sandbox::cleanup_ephemeral_state(app_handle);
                audit_log::record_sandbox_event(
                    app_handle,
                    "sandbox",
                    "shutdown_cleanup",
                    "session",
                    "allowed",
                    Some(serde_json::json!({ "vault_cache": "purged", "ephemeral_webviews": "cleared" })),
                );
            }
        });
}
