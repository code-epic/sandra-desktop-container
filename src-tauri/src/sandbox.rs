use crate::audit_log::record_sandbox_event;
use crate::proxy::remote::get_active_connection;
use crate::secret_vault;
use crate::storage::DbState;
use crate::KeysSession;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use tauri::plugin::{Builder as PluginBuilder, TauriPlugin};
use tauri::{AppHandle, Emitter, Manager};
use url::Url;

static WEBVIEW_APP_MAP: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn webview_app_registry() -> &'static Mutex<HashMap<String, String>> {
    WEBVIEW_APP_MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn register_webview_app(label: &str, app_id: &str) {
    if label.is_empty() || app_id.is_empty() {
        return;
    }
    if let Ok(mut map) = webview_app_registry().lock() {
        map.insert(label.to_string(), app_id.to_string());
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SandboxAppPolicy {
    pub sandbox_mode: String,
    pub navigation_whitelist: Vec<String>,
    pub allow_downloads: bool,
    pub allow_popups: bool,
    pub ephemeral: bool,
    pub is_external_browser: bool,
    pub external_host: Option<String>,
}

impl Default for SandboxAppPolicy {
    fn default() -> Self {
        Self {
            sandbox_mode: "standard".to_string(),
            navigation_whitelist: Vec::new(),
            allow_downloads: true,
            allow_popups: false,
            ephemeral: false,
            is_external_browser: false,
            external_host: None,
        }
    }
}

pub const PRELOAD_SCRIPT: &str = r#"
(() => {
  if (window.__SANDRA_SANDBOX__) return;
  const descriptor = { configurable: false, enumerable: false, writable: false, value: Object.freeze({ vendor: 'SandraDC', isolation: 'sandra-app', version: 1 }) };
  Object.defineProperty(window, '__SANDRA_SANDBOX__', descriptor);
  const nativeOpen = window.open ? window.open.bind(window) : null;
  function openInlineOverlay(url) {
    try {
      const prev = document.getElementById('sdc-blob-viewer-overlay');
      if (prev) prev.remove();
      const overlay = document.createElement('div');
      overlay.id = 'sdc-blob-viewer-overlay';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(15,23,42,0.88);backdrop-filter:blur(6px);display:flex;flex-direction:column;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;';
      const bar = document.createElement('div');
      bar.style.cssText = 'height:44px;padding:0 16px;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid rgba(255,255,255,0.12);flex-shrink:0;';
      const title = document.createElement('span');
      title.textContent = 'Visor de Documento';
      title.style.cssText = 'font-size:13px;font-weight:600;letter-spacing:0.2px;';
      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;align-items:center;gap:8px;';
      const dl = document.createElement('a');
      dl.href = url.split('#')[0];
      dl.download = 'documento';
      dl.textContent = 'Descargar';
      dl.style.cssText = 'padding:6px 12px;border-radius:6px;background:#10b981;color:#fff;font-size:12px;font-weight:600;text-decoration:none;cursor:pointer;';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = 'Cerrar';
      closeBtn.style.cssText = 'padding:6px 12px;border-radius:6px;background:#334155;color:#f8fafc;border:none;font-size:12px;font-weight:600;cursor:pointer;';
      const frame = document.createElement('iframe');
      frame.src = url;
      frame.style.cssText = 'flex:1;width:100%;height:100%;border:none;background:#525659;';
      const closeFn = function () {
        document.removeEventListener('keydown', onEsc);
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      };
      const onEsc = function (ev) {
        if (ev.key === 'Escape') closeFn();
      };
      closeBtn.onclick = closeFn;
      document.addEventListener('keydown', onEsc);
      actions.appendChild(dl);
      actions.appendChild(closeBtn);
      bar.appendChild(title);
      bar.appendChild(actions);
      overlay.appendChild(bar);
      overlay.appendChild(frame);
      (document.body || document.documentElement).appendChild(overlay);
      return { closed: false, close: closeFn, focus: function () {} };
    } catch (err) {
      console.warn('[SandraDC Sandbox] Error abriendo visor inline:', err);
      return null;
    }
  }
  function dispatchOpenTab(payload) {
    return fetch('sandra-app://localhost/__sdc_open_tab', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }
  window.open = function (url, target, features) {
    const raw = String(url || '');
    if (/^(blob:|data:)/.test(raw)) {
      const fragment = raw.indexOf('#') !== -1 ? raw.slice(raw.indexOf('#')) : '';
      fetch(raw)
        .then(function (res) { return res.blob(); })
        .then(function (blob) {
          return new Promise(function (resolve, reject) {
            const reader = new FileReader();
            reader.onloadend = function () { resolve({ dataUrl: reader.result, mimeType: blob.type || '' }); };
            reader.onerror = reject;
            reader.readAsDataURL(blob);
          });
        })
        .then(function (info) {
          return dispatchOpenTab({
            dataUrl: info.dataUrl,
            mimeType: info.mimeType,
            fragment: fragment,
            title: document.title || 'Documento'
          });
        })
        .catch(function () {
          openInlineOverlay(raw);
        });
      return { closed: false, close: function () {}, focus: function () {} };
    }
    const isAllowed =
      !raw ||
      /^(sandra-app:|tauri:|https?:\/\/(127\.0\.0\.1|localhost|sandra-app\.localhost))/.test(raw);
    if (!isAllowed) {
      console.warn('[SandraDC Sandbox] window.open bloqueado hacia:', raw);
      return null;
    }
    if (raw && (!target || target === '_blank')) {
      dispatchOpenTab({ url: raw, mimeType: 'text/html', title: raw }).catch(function () {
        if (nativeOpen) nativeOpen(url, target, features);
      });
      return { closed: false, close: function () {}, focus: function () {} };
    }
    return nativeOpen ? nativeOpen(url, target, features) : null;
  };

  // En WebViews hijos aislados (window.parent === window), reenviar logs XHR/Fetch y SDC_LOG al contenedor principal
  if (window.parent === window) {
    const childAppId = window.__SANDRA_APP_ID__ || 'external-app';
    function sendChildLog(logType, message, details) {
      try {
        fetch('sandra-app://localhost/__sdc_log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            app_id: childAppId,
            log_type: logType,
            message: message,
            details: details || null
          })
        }).catch(function () {});
      } catch (_) {}
    }

    window.addEventListener('message', function (ev) {
      if (ev && ev.data && ev.data.type === 'SDC_LOG' && ev.data.payload) {
        const p = ev.data.payload;
        sendChildLog(p.log_type || 'INFO', p.message || '', p.details || { source: 'Bridge' });
      }
    });

    const origFetch = window.fetch ? window.fetch.bind(window) : null;
    if (origFetch) {
      window.fetch = function (resource, init) {
        const urlStr = typeof resource === 'string' ? resource : (resource && resource.url ? resource.url : String(resource || ''));
        if (urlStr.indexOf('/__sdc_log') !== -1 || urlStr.indexOf('/__sdc_open_tab') !== -1) {
          return origFetch(resource, init);
        }
        const method = (init && init.method) ? String(init.method).toUpperCase() : 'GET';
        return origFetch(resource, init).then(function (resp) {
          sendChildLog('FETCH', method + ' ' + urlStr + ' -> ' + resp.status, {
            url: urlStr,
            method: method,
            status: resp.status,
            source: 'Child WebView'
          });
          return resp;
        }).catch(function (err) {
          sendChildLog('FETCH', method + ' ' + urlStr + ' -> ERROR', {
            url: urlStr,
            method: method,
            error: err && err.message ? err.message : String(err),
            source: 'Child WebView'
          });
          throw err;
        });
      };
    }

    if (window.XMLHttpRequest && window.XMLHttpRequest.prototype) {
      const origXhrOpen = window.XMLHttpRequest.prototype.open;
      const origXhrSend = window.XMLHttpRequest.prototype.send;
      window.XMLHttpRequest.prototype.open = function (method, url) {
        this.__sdcMethod = String(method || 'GET').toUpperCase();
        this.__sdcUrl = String(url || '');
        return origXhrOpen.apply(this, arguments);
      };
      window.XMLHttpRequest.prototype.send = function () {
        const xhr = this;
        const urlStr = xhr.__sdcUrl || '';
        if (urlStr.indexOf('/__sdc_log') === -1 && urlStr.indexOf('/__sdc_open_tab') === -1) {
          xhr.addEventListener('loadend', function () {
            sendChildLog('XHR', (xhr.__sdcMethod || 'GET') + ' ' + urlStr + ' -> ' + xhr.status, {
              url: urlStr,
              method: xhr.__sdcMethod || 'GET',
              status: xhr.status,
              source: 'Child WebView'
            });
          });
        }
        return origXhrSend.apply(this, arguments);
      };
    }
  }
})();
"#;

pub fn app_id_from_url(url: &Url) -> String {
    if url.scheme() == "sandra-app" {
        let mut parts = url.path().trim_start_matches('/').split('/');
        let first = parts.next().unwrap_or("");
        if matches!(
            first,
            "external-proxy" | "bypass-proxy" | "csrf-sync-proxy" | "limitless-proxy"
        ) {
            parts.next().unwrap_or("").to_string()
        } else {
            first.to_string()
        }
    } else {
        String::new()
    }
}

pub fn resolve_app_id_for_webview(webview_label: &str, url: &Url) -> String {
    if let Ok(map) = webview_app_registry().lock() {
        if let Some(app_id) = map.get(webview_label) {
            return app_id.clone();
        }
    }
    if let Some(stripped) = webview_label.strip_prefix("app-") {
        if !stripped.is_empty() {
            return stripped.to_string();
        }
    }
    app_id_from_url(url)
}

pub fn load_app_policy(app_handle: &AppHandle, app_id: &str) -> SandboxAppPolicy {
    let default_policy = SandboxAppPolicy::default();
    if app_id.is_empty() {
        return default_policy;
    }
    let Some(state) = app_handle.try_state::<DbState>() else {
        return default_policy;
    };
    let Ok(conn) = state.0.lock() else {
        return default_policy;
    };
    let Ok((mode, whitelist_raw, downloads, popups, ephemeral, is_ext, ext_url)) = conn.query_row(
        "SELECT COALESCE(sandbox_mode,'standard'), navigation_whitelist, COALESCE(allow_downloads,1), COALESCE(allow_popups,0), COALESCE(ephemeral,0), COALESCE(is_external_browser,0), external_url
         FROM desktop_apps WHERE app_id = ?1",
        [app_id],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, i32>(2)?,
                row.get::<_, i32>(3)?,
                row.get::<_, i32>(4)?,
                row.get::<_, i32>(5).unwrap_or(0),
                row.get::<_, Option<String>>(6).unwrap_or(None),
            ))
        },
    ) else {
        return default_policy;
    };

    let navigation_whitelist = whitelist_raw
        .unwrap_or_default()
        .split([',', ';', '\n'])
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    let external_host = ext_url
        .as_deref()
        .and_then(|u| Url::parse(u.trim()).ok())
        .and_then(|parsed| parsed.host_str().map(|h| h.to_ascii_lowercase()));

    SandboxAppPolicy {
        sandbox_mode: mode,
        navigation_whitelist,
        allow_downloads: downloads != 0,
        allow_popups: popups != 0,
        ephemeral: ephemeral != 0,
        is_external_browser: is_ext != 0,
        external_host,
    }
}

fn host_allowed_by_whitelist(host: &str, whitelist: &[String]) -> bool {
    whitelist.iter().any(|entry| {
        if entry == "*" {
            return true;
        }
        if let Some(suffix) = entry.strip_prefix("*.") {
            host == suffix || host.ends_with(&format!(".{}", suffix))
        } else {
            host == entry || host.ends_with(&format!(".{}", entry))
        }
    })
}

fn origin_allowed_with_context(
    app_handle: &AppHandle,
    explicit_app_id: Option<&str>,
    url: &Url,
) -> bool {
    let scheme = url.scheme().to_ascii_lowercase();
    if matches!(
        scheme.as_str(),
        "tauri" | "sandra-app" | "about" | "chrome-extension" | "devtools"
    ) {
        return true;
    }
    if scheme == "data" || scheme == "blob" {
        return true;
    }
    if !matches!(scheme.as_str(), "http" | "https" | "ws" | "wss") {
        return false;
    }

    let host = url
        .host_str()
        .map(|h| h.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase())
        .unwrap_or_default();
    if host.is_empty() {
        return false;
    }

    let resolved_id = explicit_app_id
        .filter(|id| !id.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| app_id_from_url(url));
    let policy = load_app_policy(app_handle, &resolved_id);
    let mode = policy.sandbox_mode.trim().to_ascii_lowercase();

    // Modo permisivo o Navegación Libre sin lista blanca estricta: permite navegación externa auditada
    if mode == "permissive"
        || (policy.is_external_browser
            && mode != "strict"
            && policy.navigation_whitelist.is_empty())
    {
        return true;
    }

    if host == "127.0.0.1" || host == "localhost" || host.ends_with(".localhost") {
        return true;
    }

    if crate::tls::resolve_private_domain_ip(Some(app_handle), &host).is_some() {
        return true;
    }

    if mode != "strict" && crate::tls::is_private_or_loopback_host(&host) {
        return true;
    }

    if let Some(ref own_host) = policy.external_host {
        if own_host.eq_ignore_ascii_case(&host) {
            return true;
        }
    }

    if host_allowed_by_whitelist(&host, &policy.navigation_whitelist) {
        return true;
    }

    if let Some(conn) = get_active_connection(app_handle) {
        if conn.ip_address.eq_ignore_ascii_case(&host) {
            return true;
        }
    }

    // En modo estándar (no estricto), permitir dominios configurados en el catálogo local de desktop_apps
    // (o listas blancas globales cuando la navegación ocurre dentro de un iframe del Shell `main`).
    if mode != "strict" {
        if let Some(state) = app_handle.try_state::<DbState>() {
            if let Ok(conn) = state.0.lock() {
                let rows: Vec<(Option<String>, Option<String>)> = conn
                    .prepare("SELECT external_url, navigation_whitelist FROM desktop_apps")
                    .ok()
                    .and_then(|mut stmt| {
                        stmt.query_map([], |row| Ok((row.get(0).ok(), row.get(1).ok())))
                            .ok()
                            .map(|it| it.filter_map(|r| r.ok()).collect())
                    })
                    .unwrap_or_default();
                for (ext_opt, wl_opt) in rows {
                    if let Some(raw) = ext_opt {
                        if let Ok(parsed) = Url::parse(raw.trim()) {
                            if parsed
                                .host_str()
                                .map(|h| h.eq_ignore_ascii_case(&host))
                                .unwrap_or(false)
                            {
                                return true;
                            }
                        }
                    }
                    if resolved_id.is_empty() {
                        if let Some(wl_raw) = wl_opt {
                            let wl: Vec<String> = wl_raw
                                .split([',', ';', '\n'])
                                .map(|s| s.trim().to_ascii_lowercase())
                                .filter(|s| !s.is_empty())
                                .collect();
                            if host_allowed_by_whitelist(&host, &wl) {
                                return true;
                            }
                        }
                    }
                }
            }
        }
    }

    false
}

pub fn evaluate_navigation(app_handle: &AppHandle, url: &Url) -> bool {
    evaluate_navigation_for_app(app_handle, None, url)
}

pub fn evaluate_navigation_for_app(
    app_handle: &AppHandle,
    app_id: Option<&str>,
    url: &Url,
) -> bool {
    if origin_allowed_with_context(app_handle, app_id, url) {
        return true;
    }
    record_sandbox_event(
        app_handle,
        "sandbox",
        "navigation",
        url.as_str(),
        "blocked",
        Some(serde_json::json!({
            "reason": "not-in-navigation-whitelist",
            "host": url.host_str(),
            "app_id": app_id.unwrap_or("")
        })),
    );
    false
}

pub fn evaluate_new_window<R: tauri::Runtime>(
    app_handle: &AppHandle,
    app_id: Option<&str>,
    url: Url,
    policy: &SandboxAppPolicy,
) -> tauri::webview::NewWindowResponse<R> {
    if policy.allow_popups && origin_allowed_with_context(app_handle, app_id, &url) {
        record_sandbox_event(
            app_handle,
            "sandbox",
            "new_window",
            url.as_str(),
            "allowed",
            None,
        );
        return tauri::webview::NewWindowResponse::Allow;
    }
    record_sandbox_event(
        app_handle,
        "sandbox",
        "new_window",
        url.as_str(),
        "blocked",
        Some(serde_json::json!({
            "reason": "popups-disabled-or-host-not-allowed",
            "app_id": app_id.unwrap_or("")
        })),
    );
    tauri::webview::NewWindowResponse::Deny
}

pub fn evaluate_download(app_handle: &AppHandle, url: &str, policy: &SandboxAppPolicy) -> bool {
    let decision = if policy.allow_downloads {
        "allowed"
    } else {
        "blocked"
    };
    record_sandbox_event(
        app_handle,
        "sandbox",
        "download",
        url,
        decision,
        Some(serde_json::json!({ "app_policy": policy.sandbox_mode })),
    );
    policy.allow_downloads
}

pub fn data_store_identifier_for_app(app_id: &str) -> [u8; 16] {
    let digest = Sha256::digest(format!("sdc.webview.isolation.v1:{}", app_id).as_bytes());
    let mut id = [0u8; 16];
    id.copy_from_slice(&digest[..16]);
    id
}

fn sanitize_profile_segment(app_id: &str) -> String {
    let clean: String = app_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if clean.is_empty() {
        "default".to_string()
    } else {
        clean
    }
}

fn resolve_webview_data_directory(
    app_handle: &AppHandle,
    app_id: &str,
    ephemeral: bool,
) -> Option<PathBuf> {
    let safe_id = sanitize_profile_segment(app_id);
    if ephemeral {
        let temp_dir = std::env::temp_dir().join(format!("sdc-ephemeral-{}", safe_id));
        let _ = fs::create_dir_all(&temp_dir);
        return Some(temp_dir);
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Ok(app_dir) = app_handle.path().app_data_dir() {
            let profile_dir = app_dir.join("webview_profiles").join(safe_id);
            let _ = fs::create_dir_all(&profile_dir);
            return Some(profile_dir);
        }
    }
    #[cfg(target_os = "macos")]
    let _ = app_handle;
    None
}

pub fn apply_webview_isolation<'a, R: tauri::Runtime, M: tauri::Manager<R>>(
    builder: tauri::WebviewWindowBuilder<'a, R, M>,
    app_handle: &AppHandle,
    app_id: &str,
) -> tauri::WebviewWindowBuilder<'a, R, M> {
    let window_label = format!("app-{}", app_id);
    register_webview_app(&window_label, app_id);

    let policy = load_app_policy(app_handle, app_id);
    let store_seed = if policy.ephemeral {
        format!("{}:ephemeral:{}", app_id, std::process::id())
    } else {
        app_id.to_string()
    };

    let mut builder = builder
        .initialization_script(PRELOAD_SCRIPT)
        .data_store_identifier(data_store_identifier_for_app(&store_seed));

    if let Some(dir) = resolve_webview_data_directory(app_handle, app_id, policy.ephemeral) {
        builder = builder.data_directory(dir);
    }

    let ah_for_nav = app_handle.clone();
    let app_for_nav = app_id.to_string();
    builder = builder.on_navigation(move |url| {
        evaluate_navigation_for_app(&ah_for_nav, Some(&app_for_nav), url)
    });

    let ah_for_window = app_handle.clone();
    let app_for_window = app_id.to_string();
    let policy_for_window = policy.clone();
    builder = builder.on_new_window(move |url, _features| {
        evaluate_new_window(&ah_for_window, Some(&app_for_window), url, &policy_for_window)
    });

    let ah_for_download = app_handle.clone();
    builder = builder.on_download(move |_webview, event| {
        let (url, is_request) = match event {
            tauri::webview::DownloadEvent::Requested { url, .. } => (url.to_string(), true),
            tauri::webview::DownloadEvent::Finished { url, .. } => (url.to_string(), false),
            _ => (String::new(), false),
        };
        if is_request {
            evaluate_download(&ah_for_download, &url, &policy)
        } else {
            true
        }
    });

    builder
}

/// Crea un Child Webview aislado dentro de la ventana principal (`main`) para pestañas
/// en modo Navegador Nativo (`is_external_browser`), aplicando `SandboxAppPolicy` en
/// Windows (WebView2), Linux (WebKitGTK) y macOS (WKWebView).
#[tauri::command]
pub fn create_isolated_child_webview(
    app_handle: AppHandle,
    label: String,
    app_id: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<String, String> {
    let parsed_url = Url::parse(url.trim()).map_err(|e| format!("URL inválida: {}", e))?;
    let main_window = app_handle
        .get_window("main")
        .ok_or_else(|| "Ventana principal 'main' no encontrada".to_string())?;

    register_webview_app(&label, &app_id);
    let policy = load_app_policy(&app_handle, &app_id);
    let store_seed = if policy.ephemeral {
        format!("{}:ephemeral:{}", app_id, std::process::id())
    } else {
        app_id.clone()
    };

    let init_script = format!(
        "window.__SANDRA_APP_ID__ = {};\n{}",
        serde_json::to_string(&app_id).unwrap_or_else(|_| "\"\"".to_string()),
        PRELOAD_SCRIPT
    );

    let mut builder = tauri::webview::WebviewBuilder::new(
        &label,
        tauri::WebviewUrl::External(parsed_url),
    )
    .initialization_script(&init_script)
    .data_store_identifier(data_store_identifier_for_app(&store_seed));

    if let Some(dir) = resolve_webview_data_directory(&app_handle, &app_id, policy.ephemeral) {
        builder = builder.data_directory(dir);
    }

    let ah_for_nav = app_handle.clone();
    let app_for_nav = app_id.clone();
    builder = builder.on_navigation(move |nav_url| {
        evaluate_navigation_for_app(&ah_for_nav, Some(&app_for_nav), nav_url)
    });

    let ah_for_window = app_handle.clone();
    let app_for_window = app_id.clone();
    let policy_for_window = policy.clone();
    builder = builder.on_new_window(move |win_url, _features| {
        evaluate_new_window(
            &ah_for_window,
            Some(&app_for_window),
            win_url,
            &policy_for_window,
        )
    });

    let ah_for_download = app_handle.clone();
    let policy_for_download = policy.clone();
    builder = builder.on_download(move |_webview, event| {
        let (dl_url, is_request) = match event {
            tauri::webview::DownloadEvent::Requested { url, .. } => (url.to_string(), true),
            tauri::webview::DownloadEvent::Finished { url, .. } => (url.to_string(), false),
            _ => (String::new(), false),
        };
        if is_request {
            evaluate_download(&ah_for_download, &dl_url, &policy_for_download)
        } else {
            true
        }
    });

    main_window
        .add_child(
            builder,
            tauri::LogicalPosition::new(x, y),
            tauri::LogicalSize::new(width, height),
        )
        .map_err(|e| format!("Error creando child webview aislado: {}", e))?;

    record_sandbox_event(
        &app_handle,
        "sandbox",
        "create_child_webview",
        &url,
        "allowed",
        Some(serde_json::json!({
            "label": label,
            "app_id": app_id,
            "mode": policy.sandbox_mode,
            "ephemeral": policy.ephemeral
        })),
    );

    Ok(label)
}

#[tauri::command]
pub fn dispatch_child_webview_context(
    app_handle: AppHandle,
    label: String,
    messages_json: String,
) -> Result<(), String> {
    let webview = app_handle
        .get_webview(&label)
        .ok_or_else(|| format!("Webview '{}' no encontrado", label))?;
    let parsed: serde_json::Value =
        serde_json::from_str(&messages_json).map_err(|e| format!("JSON inválido: {}", e))?;
    let serialized = serde_json::to_string(&parsed).map_err(|e| e.to_string())?;
    let script = format!(
        "(function(){{ try {{ var msgs = {}; if (Array.isArray(msgs)) {{ msgs.forEach(function(m) {{ window.postMessage(m, '*'); }}); }} }} catch(e) {{}} }})();",
        serialized
    );
    webview.eval(&script).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn purge_sandbox_ephemeral(app_handle: AppHandle) -> Result<(), String> {
    cleanup_ephemeral_state(&app_handle);
    record_sandbox_event(
        &app_handle,
        "sandbox",
        "cleanup_ephemeral",
        "webviews",
        "allowed",
        None,
    );
    let _ = app_handle.emit(
        "sandbox:notice",
        serde_json::json!({
            "level": "info",
            "message": "Datos efímeros del sandbox purgados"
        }),
    );
    Ok(())
}

#[tauri::command]
pub fn lock_vault_session(app_handle: AppHandle) -> Result<(), String> {
    if let Some(keys) = app_handle.try_state::<KeysSession>() {
        if let Ok(mut guard) = keys.0.lock() {
            let _ = guard.take();
        }
    }
    secret_vault::purge_cached_master_key();
    record_sandbox_event(
        &app_handle,
        "vault",
        "lock_vault",
        "session",
        "allowed",
        None,
    );
    let _ = app_handle.emit(
        "sandbox:notice",
        serde_json::json!({
            "level": "info",
            "message": "Bóveda bloqueada y llaves eliminadas de memoria RAM"
        }),
    );
    Ok(())
}

/// Plugin global de sandbox: intercepta navegación de todas las webviews y
/// inyecta el preload mínimo sin usar scripts arbitrarios.
pub fn sandbox_plugin() -> TauriPlugin<tauri::Wry> {
    PluginBuilder::new("sdc-sandbox")
        .js_init_script(PRELOAD_SCRIPT)
        .on_navigation(|webview, url| {
            let app_id = resolve_app_id_for_webview(webview.label(), url);
            let app_opt = if app_id.is_empty() {
                None
            } else {
                Some(app_id.as_str())
            };
            evaluate_navigation_for_app(webview.app_handle(), app_opt, url)
        })
        .build()
}

pub fn cleanup_ephemeral_state(app_handle: &AppHandle) {
    if let Some(keys) = app_handle.try_state::<KeysSession>() {
        if let Ok(mut guard) = keys.0.lock() {
            let _ = guard.take();
        }
    }
    secret_vault::purge_cached_master_key();

    for (label, webview) in app_handle.webviews() {
        // Nunca borrar localStorage/sesión de la consola Shell `main` ni `splashscreen`;
        // limpiar únicamente webviews hijas / efímeras (`app-*`, `webview-*`).
        if label != "main" && label != "splashscreen" {
            let _ = webview.clear_all_browsing_data();
        }
    }

    if let Ok(temp_root) = std::env::temp_dir().read_dir() {
        for entry in temp_root.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("sdc-ephemeral-") {
                let path: PathBuf = entry.path();
                if path.is_dir() {
                    let _ = fs::remove_dir_all(path);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_app_id_from_direct_and_proxied_sandra_app_urls() {
        let direct = Url::parse("sandra-app://127.0.0.1/sandra.app.consola/index.html").unwrap();
        assert_eq!(app_id_from_url(&direct), "sandra.app.consola");

        let bypassed =
            Url::parse("sandra-app://127.0.0.1/bypass-proxy/sandra.app.gdoc/?target=https%3A%2F%2Fhost")
                .unwrap();
        assert_eq!(app_id_from_url(&bypassed), "sandra.app.gdoc");
    }

    #[test]
    fn matches_wildcard_and_exact_navigation_whitelist() {
        let wl = vec!["*.ipsfa.gob.ve".to_string(), "code-epic.com".to_string()];
        assert!(host_allowed_by_whitelist("sssifanb.ipsfa.gob.ve", &wl));
        assert!(host_allowed_by_whitelist("ipsfa.gob.ve", &wl));
        assert!(host_allowed_by_whitelist("code-epic.com", &wl));
        assert!(host_allowed_by_whitelist("api.code-epic.com", &wl));
        assert!(!host_allowed_by_whitelist("evil-ipsfa.gob.ve.attacker.com", &wl));
    }

    #[test]
    fn generates_distinct_deterministic_store_identifiers() {
        let a = data_store_identifier_for_app("sandra.app.consola");
        let b = data_store_identifier_for_app("sandra.app.gdoc");
        assert_eq!(a, data_store_identifier_for_app("sandra.app.consola"));
        assert_ne!(a, b);
    }
}
