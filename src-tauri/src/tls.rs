use crate::storage::DbState;
use base64::{engine::general_purpose, Engine as _};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, TrustAnchor, UnixTime};
use rustls::{DigitallySignedStruct, Error as RustlsError, RootCertStore, SignatureScheme};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use url::Url;

static GLOBAL_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
static TLS_ROUTE_EPOCH: AtomicU64 = AtomicU64::new(1);

pub fn register_app_handle(app_handle: AppHandle) {
    let _ = GLOBAL_APP_HANDLE.set(app_handle);
}

fn resolve_app_handle(explicit: Option<&AppHandle>) -> Option<&AppHandle> {
    explicit.or_else(|| GLOBAL_APP_HANDLE.get())
}

/// Contador de generación para invalidar en caliente clientes HTTP cacheados en los proxies
/// cada vez que cambia una ruta privada, dominio local o certificado SSL.
pub fn tls_route_epoch() -> u64 {
    TLS_ROUTE_EPOCH.load(Ordering::SeqCst)
}

pub fn bump_tls_route_epoch() {
    TLS_ROUTE_EPOCH.fetch_add(1, Ordering::SeqCst);
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TlsChannelAssessment {
    pub url: String,
    pub host: String,
    pub is_https: bool,
    pub strict_verification: bool,
    pub corporate_ca_count: usize,
    pub lan_self_signed_fallback: bool,
    pub mode_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InspectedCertificateInfo {
    pub pem: String,
    pub fingerprint_sha256: String,
    pub subject: String,
    pub issuer: String,
    pub expires: Option<String>,
    pub sans: Vec<String>,
    pub cert_count: usize,
    pub source_label: String,
}

#[derive(Debug, Clone)]
pub struct PrivateAppRoute {
    pub app_id: String,
    pub domain: String,
    pub socket_addr: Option<SocketAddr>,
    pub target_ip: Option<IpAddr>,
    pub port: u16,
    pub ssl_pems: Vec<Vec<u8>>,
    pub pins_sha256: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct PrivateAppRouteOverride {
    pub domain: String,
    pub socket_addr: Option<SocketAddr>,
    pub ssl_pems: Vec<Vec<u8>>,
    pub pins_sha256: Vec<String>,
}

impl PrivateAppRouteOverride {
    pub fn from_optional(
        url: &str,
        private_domain: Option<String>,
        private_ip: Option<String>,
        private_port: Option<u16>,
        private_ssl_pem: Option<String>,
        private_ssl_pin_sha256: Option<String>,
    ) -> Option<Self> {
        let clean_ip = private_ip.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let clean_pem = private_ssl_pem.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let clean_pin = private_ssl_pin_sha256
            .map(|s| normalize_sha256_hex(&s))
            .filter(|s| !s.is_empty());

        if clean_ip.is_none() && clean_pem.is_none() && clean_pin.is_none() {
            return None;
        }

        let inferred_host = Url::parse(url.trim())
            .ok()
            .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()));
        let domain = private_domain
            .map(|d| crate::commands::connections::normalize_host_input(&d).0)
            .filter(|d| !d.is_empty())
            .or(inferred_host)?;

        let port = private_port
            .filter(|&p| p > 0)
            .or_else(|| {
                Url::parse(url.trim())
                    .ok()
                    .and_then(|u| u.port_or_known_default())
            })
            .unwrap_or(443);

        let socket_addr = clean_ip.as_deref().and_then(|ip_raw| {
            ip_raw
                .parse::<IpAddr>()
                .ok()
                .map(|ip| SocketAddr::new(ip, port))
                .or_else(|| {
                    format!("{}:{}", ip_raw, port)
                        .to_socket_addrs()
                        .ok()
                        .and_then(|mut it| it.next())
                })
        });

        let mut ssl_pems = Vec::new();
        let mut pins_sha256 = Vec::new();
        if let Some(ref pem_str) = clean_pem {
            ssl_pems = split_pem_blocks(pem_str);
            for der in extract_ders_from_pem(pem_str) {
                pins_sha256.push(sha256_hex(&der));
            }
        }
        if let Some(pin) = clean_pin {
            if !pins_sha256.contains(&pin) {
                pins_sha256.push(pin);
            }
        }

        Some(Self {
            domain,
            socket_addr,
            ssl_pems,
            pins_sha256,
        })
    }
}

#[derive(Debug, Clone, Default)]
pub struct TlsRuntimeSettings {
    pub custom_ca_pems: Vec<Vec<u8>>,
    pub allow_lan_self_signed: bool,
    pub private_routes: Vec<PrivateAppRoute>,
}

pub fn normalize_sha256_hex(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_hexdigit())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Determina si un host corresponde a loopback o red privada interna (RFC1918 / `.local` / `.lan`).
pub fn is_private_or_loopback_host(host: &str) -> bool {
    let clean = host
        .trim()
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    if clean == "localhost"
        || clean.ends_with(".localhost")
        || clean.ends_with(".local")
        || clean.ends_with(".lan")
        || clean.ends_with(".internal")
    {
        return true;
    }

    if let Ok(ip) = clean.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
            IpAddr::V6(v6) => v6.is_loopback() || v6.is_unique_local(),
        };
    }

    false
}

pub fn split_pem_blocks(pem_bundle: &str) -> Vec<Vec<u8>> {
    const BEGIN_TAG: &str = "-----BEGIN CERTIFICATE-----";
    const END_TAG: &str = "-----END CERTIFICATE-----";

    let mut blocks = Vec::new();
    let mut cursor = pem_bundle;
    while let Some(start) = cursor.find(BEGIN_TAG) {
        let after_start = &cursor[start..];
        if let Some(end_rel) = after_start.find(END_TAG) {
            let block_end = end_rel + END_TAG.len();
            let full_block = after_start[..block_end].trim();
            blocks.push(full_block.as_bytes().to_vec());
            cursor = &after_start[block_end..];
        } else {
            break;
        }
    }
    blocks
}

pub fn extract_ders_from_pem(pem_bundle: &str) -> Vec<Vec<u8>> {
    const BEGIN_TAG: &str = "-----BEGIN CERTIFICATE-----";
    const END_TAG: &str = "-----END CERTIFICATE-----";

    let mut ders = Vec::new();
    let mut cursor = pem_bundle;
    while let Some(start) = cursor.find(BEGIN_TAG) {
        let after_begin = &cursor[start + BEGIN_TAG.len()..];
        if let Some(end_rel) = after_begin.find(END_TAG) {
            let b64_clean: String = after_begin[..end_rel]
                .chars()
                .filter(|c| !c.is_whitespace())
                .collect();
            if let Ok(der) = general_purpose::STANDARD.decode(b64_clean) {
                if !der.is_empty() {
                    ders.push(der);
                }
            }
            cursor = &after_begin[end_rel + END_TAG.len()..];
        } else {
            break;
        }
    }
    ders
}

pub fn encode_der_to_pem(der: &[u8]) -> String {
    let b64 = general_purpose::STANDARD.encode(der);
    let mut out = String::from("-----BEGIN CERTIFICATE-----\n");
    for chunk in b64.as_bytes().chunks(64) {
        out.push_str(&String::from_utf8_lossy(chunk));
        out.push('\n');
    }
    out.push_str("-----END CERTIFICATE-----");
    out
}

fn collect_ca_pems_from_dir(certs_dir: &PathBuf, out: &mut Vec<Vec<u8>>) {
    if !certs_dir.exists() {
        let _ = fs::create_dir_all(certs_dir);
        return;
    }
    if let Ok(entries) = fs::read_dir(certs_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if matches!(ext.as_str(), "pem" | "crt" | "cer") {
                if let Ok(text) = fs::read_to_string(&path) {
                    out.extend(split_pem_blocks(&text));
                }
            }
        }
    }
}

/// Carga certificados CA corporativos y las rutas de dominio privado / SSL por cada `SandraApp`.
pub fn load_tls_settings(app_handle: Option<&AppHandle>) -> TlsRuntimeSettings {
    let app_handle = resolve_app_handle(app_handle);
    let mut pems = Vec::new();
    let mut allow_lan_self_signed = true;
    let mut private_routes = Vec::new();

    if let Ok(env_path) = std::env::var("SANDRA_CA_CERT_PATH") {
        if !env_path.trim().is_empty() {
            if let Ok(text) = fs::read_to_string(env_path.trim()) {
                pems.extend(split_pem_blocks(&text));
            }
        }
    }

    if let Some(app) = app_handle {
        if let Ok(app_dir) = app.path().app_data_dir() {
            collect_ca_pems_from_dir(&app_dir.join("certs"), &mut pems);
        }

        if let Some(db_state) = app.try_state::<DbState>() {
            if let Ok(conn) = db_state.0.lock() {
                if let Ok((ca_pem_opt, allow_lan_opt)) = conn.query_row(
                    "SELECT custom_ca_pem, allow_lan_self_signed FROM security_config LIMIT 1",
                    [],
                    |row| {
                        Ok((
                            row.get::<_, Option<String>>(0).unwrap_or(None),
                            row.get::<_, Option<bool>>(1).unwrap_or(Some(true)),
                        ))
                    },
                ) {
                    if let Some(pem_text) = ca_pem_opt {
                        pems.extend(split_pem_blocks(&pem_text));
                    }
                    if let Some(flag) = allow_lan_opt {
                        allow_lan_self_signed = flag;
                    }
                }

                if let Ok(mut stmt) = conn.prepare(
                    "SELECT app_id, external_url, private_domain, private_ip, COALESCE(private_port, 443), private_ssl_pem, private_ssl_pin_sha256
                     FROM desktop_apps
                     WHERE (private_ip IS NOT NULL AND TRIM(private_ip) != '')
                        OR (private_ssl_pem IS NOT NULL AND TRIM(private_ssl_pem) != '')
                        OR (private_ssl_pin_sha256 IS NOT NULL AND TRIM(private_ssl_pin_sha256) != '')",
                ) {
                    let rows = stmt
                        .query_map([], |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, Option<String>>(1).unwrap_or(None),
                                row.get::<_, Option<String>>(2).unwrap_or(None),
                                row.get::<_, Option<String>>(3).unwrap_or(None),
                                row.get::<_, i32>(4).unwrap_or(443),
                                row.get::<_, Option<String>>(5).unwrap_or(None),
                                row.get::<_, Option<String>>(6).unwrap_or(None),
                            ))
                        })
                        .ok();

                    if let Some(iter) = rows {
                        for item in iter.flatten() {
                            let (app_id, ext_url, priv_dom, priv_ip, priv_port_i32, ssl_pem, ssl_pin) = item;
                            let port = u16::try_from(priv_port_i32).ok().filter(|&p| p > 0).unwrap_or(443);

                            let domain_opt = priv_dom
                                .map(|d| crate::commands::connections::normalize_host_input(&d).0)
                                .filter(|d| !d.is_empty())
                                .or_else(|| {
                                    ext_url
                                        .as_deref()
                                        .and_then(|u| Url::parse(u.trim()).ok())
                                        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
                                });

                            let Some(domain) = domain_opt else {
                                continue;
                            };

                            let clean_ip_str = priv_ip.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
                            let target_ip = clean_ip_str.as_deref().and_then(|s| s.parse::<IpAddr>().ok());
                            let socket_addr = target_ip
                                .map(|ip| SocketAddr::new(ip, port))
                                .or_else(|| {
                                    clean_ip_str.as_deref().and_then(|raw| {
                                        format!("{}:{}", raw, port)
                                            .to_socket_addrs()
                                            .ok()
                                            .and_then(|mut it| it.next())
                                    })
                                });

                            let mut route_pems = Vec::new();
                            let mut pins = Vec::new();
                            if let Some(ref pem_str) = ssl_pem {
                                route_pems = split_pem_blocks(pem_str);
                                for der in extract_ders_from_pem(pem_str) {
                                    pins.push(sha256_hex(&der));
                                }
                            }
                            if let Some(pin_raw) = ssl_pin {
                                let norm = normalize_sha256_hex(&pin_raw);
                                if !norm.is_empty() && !pins.contains(&norm) {
                                    pins.push(norm);
                                }
                            }

                            private_routes.push(PrivateAppRoute {
                                app_id,
                                domain,
                                socket_addr,
                                target_ip: socket_addr.map(|sa| sa.ip()).or(target_ip),
                                port,
                                ssl_pems: route_pems,
                                pins_sha256: pins,
                            });
                        }
                    }
                }
            }
        }
    }

    TlsRuntimeSettings {
        custom_ca_pems: pems,
        allow_lan_self_signed,
        private_routes,
    }
}

/// Si `host` es un dominio virtual configurado en alguna `SandraApp`, devuelve su IP destino en la red local.
pub fn resolve_private_domain_ip(app_handle: Option<&AppHandle>, host: &str) -> Option<IpAddr> {
    let clean = host.trim().trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if clean.is_empty() {
        return None;
    }
    let settings = load_tls_settings(app_handle);
    settings
        .private_routes
        .into_iter()
        .find(|r| r.domain.eq_ignore_ascii_case(&clean))
        .and_then(|r| r.target_ip)
}

/// Evalúa la postura TLS aplicable para una URL dada (incluyendo dominios privados de `SandraApps`).
pub fn assess_tls_target(app_handle: Option<&AppHandle>, target_url: &str) -> TlsChannelAssessment {
    let app_handle = resolve_app_handle(app_handle);
    let settings = load_tls_settings(app_handle);
    let parsed = Url::parse(target_url).ok();
    let is_https = parsed
        .as_ref()
        .map(|u| matches!(u.scheme(), "https" | "wss"))
        .unwrap_or_else(|| target_url.starts_with("https://") || target_url.starts_with("wss://"));
    let host = parsed
        .as_ref()
        .and_then(|u| u.host_str().map(|s| s.to_ascii_lowercase()))
        .unwrap_or_default();

    let matching_route = settings
        .private_routes
        .iter()
        .find(|r| !host.is_empty() && r.domain.eq_ignore_ascii_case(&host));
    let has_route_ssl = matching_route
        .map(|r| !r.ssl_pems.is_empty() || !r.pins_sha256.is_empty())
        .unwrap_or(false);

    let is_lan = !host.is_empty()
        && (is_private_or_loopback_host(&host)
            || matching_route
                .and_then(|r| r.target_ip)
                .map(|ip| is_private_or_loopback_host(&ip.to_string()))
                .unwrap_or(false));

    let total_ca_count = settings.custom_ca_pems.len()
        + settings
            .private_routes
            .iter()
            .map(|r| r.ssl_pems.len().max(usize::from(!r.pins_sha256.is_empty())))
            .sum::<usize>();

    let lan_fallback = is_https
        && is_lan
        && settings.allow_lan_self_signed
        && settings.custom_ca_pems.is_empty()
        && !has_route_ssl;
    let strict_verification = is_https && !lan_fallback;

    let mode_label = if !is_https {
        "Canal sin TLS (HTTP/Local)".to_string()
    } else if has_route_ssl {
        if let Some(r) = matching_route {
            if let Some(sa) = r.socket_addr {
                format!("SSL Privado Autorizado ({} → {})", r.domain, sa)
            } else {
                format!("SSL Privado Autorizado ({})", r.domain)
            }
        } else {
            "SSL Privado Autorizado".to_string()
        }
    } else if strict_verification && !settings.custom_ca_pems.is_empty() {
        format!(
            "TLS Verificado (Sistema + {} CA Corporativa/mkcert)",
            settings.custom_ca_pems.len()
        )
    } else if strict_verification {
        "TLS Verificado Estricto (CA del Sistema)".to_string()
    } else {
        "TLS Red Interna LAN (Autofirmado Local Auditado)".to_string()
    };

    TlsChannelAssessment {
        url: target_url.to_string(),
        host,
        is_https,
        strict_verification,
        corporate_ca_count: total_ca_count,
        lan_self_signed_fallback: lan_fallback,
        mode_label,
    }
}

/// Verificador X.509 híbrido (`rustls`):
/// 1) Valida cadenas completas con `WebPkiServerVerifier` (CA del sistema + Mozilla + CA privadas `.pem`).
/// 2) Valida *Certificate Pinning* SHA-256 vinculado estrictamente al `private_domain` de una `SandraApp`
///    (permite certificados de hoja autofirmados privados sin abrir `danger_accept_invalid_certs`).
/// 3) Permite fallback LAN solo cuando el destino es IP privada sin pin/CA y la política LAN está activa.
#[derive(Debug)]
struct SandraPrivateTlsVerifier {
    webpki: Arc<dyn ServerCertVerifier>,
    provider: Arc<rustls::crypto::CryptoProvider>,
    pinned_domains: HashMap<String, Vec<String>>,
    allow_lan_fallback_for_target: bool,
}

impl ServerCertVerifier for SandraPrivateTlsVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        if let Ok(ok) = self.webpki.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        ) {
            return Ok(ok);
        }

        let sni_host = match server_name {
            ServerName::DnsName(dns) => dns.as_ref().to_ascii_lowercase(),
            ServerName::IpAddress(ip) => std::net::IpAddr::from(*ip).to_string(),
            _ => String::new(),
        };

        if let Some(allowed_pins) = self.pinned_domains.get(&sni_host) {
            let presented_pin = sha256_hex(end_entity.as_ref());
            if allowed_pins.iter().any(|p| p.eq_ignore_ascii_case(&presented_pin)) {
                return Ok(ServerCertVerified::assertion());
            }
            return Err(RustlsError::General(format!(
                "Certificado SSL de '{}' no coincide con el pin SHA-256 autorizado ({})",
                sni_host, presented_pin
            )));
        }

        if self.allow_lan_fallback_for_target && is_private_or_loopback_host(&sni_host) {
            return Ok(ServerCertVerified::assertion());
        }

        self.webpki.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        )
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn build_rustls_client_config(
    settings: &TlsRuntimeSettings,
    lan_fallback: bool,
    draft_override: Option<&PrivateAppRouteOverride>,
) -> Result<rustls::ClientConfig, String> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut root_store = RootCertStore::empty();

    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());

    let native_certs = rustls_native_certs::load_native_certs();
    for cert in native_certs.certs {
        let _ = root_store.add(cert);
    }

    let mut add_pem_bundle = |pems: &[Vec<u8>]| {
        for pem_block in pems {
            if let Ok(pem_str) = std::str::from_utf8(pem_block) {
                for der in extract_ders_from_pem(pem_str) {
                    let _ = root_store.add(CertificateDer::from(der));
                }
            }
        }
    };

    add_pem_bundle(&settings.custom_ca_pems);

    let mut pinned_domains: HashMap<String, Vec<String>> = HashMap::new();
    for route in &settings.private_routes {
        add_pem_bundle(&route.ssl_pems);
        if !route.pins_sha256.is_empty() {
            let entry = pinned_domains.entry(route.domain.clone()).or_default();
            for pin in &route.pins_sha256 {
                if !entry.contains(pin) {
                    entry.push(pin.clone());
                }
            }
        }
    }

    if let Some(ov) = draft_override {
        add_pem_bundle(&ov.ssl_pems);
        if !ov.pins_sha256.is_empty() {
            let entry = pinned_domains.entry(ov.domain.clone()).or_default();
            for pin in &ov.pins_sha256 {
                if !entry.contains(pin) {
                    entry.push(pin.clone());
                }
            }
        }
    }

    // Garantizar al menos los roots de Mozilla incluso en entornos aislados
    if root_store.is_empty() {
        let anchors: Vec<TrustAnchor<'static>> = webpki_roots::TLS_SERVER_ROOTS.to_vec();
        root_store.extend(anchors);
    }

    let webpki = rustls::client::WebPkiServerVerifier::builder_with_provider(
        Arc::new(root_store),
        provider.clone(),
    )
    .build()
    .map_err(|e| format!("Error inicializando verificador X.509: {}", e))?;

    let verifier = Arc::new(SandraPrivateTlsVerifier {
        webpki,
        provider: provider.clone(),
        pinned_domains,
        allow_lan_fallback_for_target: lan_fallback,
    });

    let cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .map_err(|e| format!("Error configurando protocolos TLS 1.2/1.3: {}", e))?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();

    Ok(cfg)
}

/// Construye un `reqwest::Client` asíncrono con DNS virtual por `SandraApp` + verificador X.509/Pinning.
pub fn build_async_client(
    app_handle: Option<&AppHandle>,
    target_url: &str,
    timeout: Duration,
) -> Result<reqwest::Client, String> {
    build_async_client_with_override(app_handle, target_url, timeout, None)
}

pub fn build_async_client_with_override(
    app_handle: Option<&AppHandle>,
    target_url: &str,
    timeout: Duration,
    draft_override: Option<&PrivateAppRouteOverride>,
) -> Result<reqwest::Client, String> {
    let settings = load_tls_settings(app_handle);
    let assessment = assess_tls_target(app_handle, target_url);
    let rustls_cfg = build_rustls_client_config(
        &settings,
        assessment.lan_self_signed_fallback,
        draft_override,
    )?;

    let mut builder = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
        .timeout(timeout)
        .tls_backend_preconfigured(rustls_cfg);

    for route in &settings.private_routes {
        if let Some(addr) = route.socket_addr {
            builder = builder.resolve_to_addrs(&route.domain, &[addr]);
        }
    }
    if let Some(ov) = draft_override {
        if let Some(addr) = ov.socket_addr {
            builder = builder.resolve_to_addrs(&ov.domain, &[addr]);
        }
    }

    builder
        .build()
        .map_err(|e| format!("Error construyendo cliente HTTPS: {}", e))
}

/// Construye un `reqwest::blocking::Client` para el protocolo `sandra-app://` y proxies con DNS virtual + SSL privado.
pub fn build_blocking_client(
    app_handle: Option<&AppHandle>,
    target_url: &str,
    timeout: Duration,
    enable_cookie_store: bool,
    redirect_policy: Option<reqwest::redirect::Policy>,
) -> Result<reqwest::blocking::Client, String> {
    let settings = load_tls_settings(app_handle);
    let assessment = assess_tls_target(app_handle, target_url);
    let rustls_cfg =
        build_rustls_client_config(&settings, assessment.lan_self_signed_fallback, None)?;

    let mut builder = reqwest::blocking::Client::builder()
        .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
        .timeout(timeout)
        .cookie_store(enable_cookie_store)
        .tls_backend_preconfigured(rustls_cfg);

    if let Some(policy) = redirect_policy {
        builder = builder.redirect(policy);
    }

    for route in &settings.private_routes {
        if let Some(addr) = route.socket_addr {
            builder = builder.resolve_to_addrs(&route.domain, &[addr]);
        }
    }

    builder
        .build()
        .map_err(|e| format!("Error construyendo cliente HTTPS blocking: {}", e))
}

/// Construye un `tokio_tungstenite::Connector` para WSS con CAs corporativas / privadas y TLS >= 1.2.
pub fn build_ws_connector(
    app_handle: Option<&AppHandle>,
    target_host: &str,
) -> Result<tokio_tungstenite::Connector, String> {
    let settings = load_tls_settings(app_handle);
    let synthetic_url = format!("wss://{}/", target_host);
    let assessment = assess_tls_target(app_handle, &synthetic_url);

    let mut tls_builder = native_tls::TlsConnector::builder();
    tls_builder.min_protocol_version(Some(native_tls::Protocol::Tlsv12));
    tls_builder.danger_accept_invalid_certs(assessment.lan_self_signed_fallback);

    for pem in &settings.custom_ca_pems {
        if let Ok(cert) = native_tls::Certificate::from_pem(pem) {
            tls_builder.add_root_certificate(cert);
        }
    }
    for route in &settings.private_routes {
        for pem in &route.ssl_pems {
            if let Ok(cert) = native_tls::Certificate::from_pem(pem) {
                tls_builder.add_root_certificate(cert);
            }
        }
    }

    let connector = tls_builder
        .build()
        .map_err(|e| format!("Error construyendo conector WSS TLS: {}", e))?;
    Ok(tokio_tungstenite::Connector::NativeTls(connector))
}

// ============================================================================
// INSPECCIÓN X.509 DER/PEM Y CAPTURA REMOTA DE CERTIFICADO SSL CON SNI
// ============================================================================

#[derive(Debug)]
struct CertChainCaptureVerifier {
    captured: Arc<Mutex<Vec<Vec<u8>>>>,
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl ServerCertVerifier for CertChainCaptureVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        if let Ok(mut guard) = self.captured.lock() {
            guard.clear();
            guard.push(end_entity.as_ref().to_vec());
            for inter in intermediates {
                guard.push(inter.as_ref().to_vec());
            }
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// Conecta por TCP a `ip_or_host:port`, negocia TLS enviando `SNI = domain` y captura la cadena X.509 del servidor.
pub async fn capture_remote_tls_certificate(
    domain: &str,
    ip_or_host: &str,
    port: u16,
) -> Result<InspectedCertificateInfo, String> {
    let clean_domain = crate::commands::connections::normalize_host_input(domain).0;
    let clean_target = crate::commands::connections::normalize_host_input(ip_or_host).0;
    let connect_host = if !clean_target.is_empty() {
        clean_target.clone()
    } else if !clean_domain.is_empty() {
        clean_domain.clone()
    } else {
        return Err("Especifique el dominio o la IP del servidor local para capturar su certificado SSL.".to_string());
    };
    let sni_target = if !clean_domain.is_empty() {
        clean_domain
    } else {
        connect_host.clone()
    };
    let effective_port = if port == 0 { 443 } else { port };

    let socket_target = if connect_host.contains(':') && !connect_host.starts_with('[') {
        format!("[{}]:{}", connect_host, effective_port)
    } else {
        format!("{}:{}", connect_host, effective_port)
    };

    let tcp = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::TcpStream::connect(&socket_target),
    )
    .await
    .map_err(|_| format!("Timeout conectando a {}", socket_target))?
    .map_err(|e| format!("No se pudo abrir conexión TCP hacia {}: {}", socket_target, e))?;

    let server_name = ServerName::try_from(sni_target.clone())
        .map_err(|_| format!("Nombre de servidor SNI inválido: '{}'", sni_target))?;

    let captured = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let verifier = Arc::new(CertChainCaptureVerifier {
        captured: captured.clone(),
        provider: provider.clone(),
    });

    let cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();

    let connector = tokio_rustls::TlsConnector::from(Arc::new(cfg));
    let _tls_stream = tokio::time::timeout(Duration::from_secs(5), connector.connect(server_name, tcp))
        .await
        .map_err(|_| format!("Timeout durante el handshake TLS con {} (SNI {})", socket_target, sni_target))?
        .map_err(|e| format!("Fallo en handshake TLS hacia {} (SNI {}): {}", socket_target, sni_target, e))?;

    let ders = captured
        .lock()
        .map_err(|e| e.to_string())?
        .clone();
    if ders.is_empty() {
        return Err("El servidor completó TLS sin presentar certificados X.509.".to_string());
    }

    let pem_bundle = ders
        .iter()
        .map(|d| encode_der_to_pem(d))
        .collect::<Vec<_>>()
        .join("\n");

    let mut info = inspect_der_chain(&ders, pem_bundle)?;
    info.source_label = format!("Capturado desde {} (SNI: {})", socket_target, sni_target);
    Ok(info)
}

pub fn inspect_pem_certificate(pem_text: &str) -> Result<InspectedCertificateInfo, String> {
    let ders = extract_ders_from_pem(pem_text);
    if ders.is_empty() {
        return Err("El texto no contiene ningún bloque -----BEGIN CERTIFICATE----- válido.".to_string());
    }
    let normalized_pem = ders
        .iter()
        .map(|d| encode_der_to_pem(d))
        .collect::<Vec<_>>()
        .join("\n");
    inspect_der_chain(&ders, normalized_pem)
}

pub fn inspect_certificate_bytes(
    raw: &[u8],
    source_hint: Option<&str>,
) -> Result<InspectedCertificateInfo, String> {
    if raw.is_empty() {
        return Err("El archivo de certificado está vacío.".to_string());
    }
    if let Ok(as_utf8) = std::str::from_utf8(raw) {
        if as_utf8.contains("-----BEGIN CERTIFICATE-----") {
            let mut info = inspect_pem_certificate(as_utf8)?;
            if let Some(h) = source_hint {
                info.source_label = h.to_string();
            }
            return Ok(info);
        }
    }
    // Si no es PEM en texto, verificar si es un certificado X.509 en formato binario DER (empieza con ASN.1 SEQUENCE 0x30)
    if raw[0] != 0x30 || raw.len() < 64 {
        return Err("Formato de certificado no reconocido (se esperaba PEM o DER X.509).".to_string());
    }
    let pem = encode_der_to_pem(raw);
    let mut info = inspect_der_chain(&[raw.to_vec()], pem)?;
    if let Some(h) = source_hint {
        info.source_label = h.to_string();
    }
    Ok(info)
}

// Lector ASN.1 DER minimalista, sin `unsafe` ni `unwrap`, para extraer CN/O, vigencia y SANs de un X.509
fn read_der_tlv(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    if input.len() < 2 {
        return None;
    }
    let tag = input[0];
    let first_len = input[1];
    let (header_len, len) = if (first_len & 0x80) == 0 {
        (2usize, first_len as usize)
    } else {
        let num_bytes = (first_len & 0x7F) as usize;
        if num_bytes == 0 || num_bytes > 4 || input.len() < 2 + num_bytes {
            return None;
        }
        let mut l = 0usize;
        for &b in &input[2..2 + num_bytes] {
            l = (l << 8) | (b as usize);
        }
        (2 + num_bytes, l)
    };
    if input.len() < header_len + len {
        return None;
    }
    let val = &input[header_len..header_len + len];
    let rest = &input[header_len + len..];
    Some((tag, val, rest))
}

fn extract_dn_display(name_seq: &[u8]) -> Option<String> {
    // OID CommonName = 55 04 03, Organization = 55 04 0A
    const OID_CN: &[u8] = &[0x55, 0x04, 0x03];
    const OID_ORG: &[u8] = &[0x55, 0x04, 0x0A];

    let mut cn: Option<String> = None;
    let mut org: Option<String> = None;
    let mut rem = name_seq;

    while let Some((tag, rdn_set, next_rem)) = read_der_tlv(rem) {
        rem = next_rem;
        if tag != 0x31 {
            continue;
        }
        let mut set_rem = rdn_set;
        while let Some((at_tag, atv, next_set)) = read_der_tlv(set_rem) {
            set_rem = next_set;
            if at_tag != 0x30 {
                continue;
            }
            if let Some((oid_tag, oid_bytes, val_rem)) = read_der_tlv(atv) {
                if oid_tag == 0x06 {
                    if let Some((_vtag, str_bytes, _)) = read_der_tlv(val_rem) {
                        let text = String::from_utf8_lossy(str_bytes).trim().to_string();
                        if !text.is_empty() {
                            if oid_bytes == OID_CN && cn.is_none() {
                                cn = Some(text);
                            } else if oid_bytes == OID_ORG && org.is_none() {
                                org = Some(text);
                            }
                        }
                    }
                }
            }
        }
    }

    match (cn, org) {
        (Some(c), Some(o)) if c != o => Some(format!("{} ({})", c, o)),
        (Some(c), _) => Some(c),
        (None, Some(o)) => Some(o),
        _ => None,
    }
}

fn format_asn1_time(tag: u8, bytes: &[u8]) -> Option<String> {
    let raw = std::str::from_utf8(bytes).ok()?.trim();
    if tag == 0x17 && raw.len() >= 12 {
        // UTCTime: YYMMDDHHMMSSZ
        let yy: u32 = raw[0..2].parse().ok()?;
        let year = if yy >= 50 { 1900 + yy } else { 2000 + yy };
        return Some(format!(
            "{:04}-{}-{} {}:{} UTC",
            year,
            &raw[2..4],
            &raw[4..6],
            &raw[6..8],
            &raw[8..10]
        ));
    }
    if tag == 0x18 && raw.len() >= 14 {
        // GeneralizedTime: YYYYMMDDHHMMSSZ
        return Some(format!(
            "{}-{}-{} {}:{} UTC",
            &raw[0..4],
            &raw[4..6],
            &raw[6..8],
            &raw[8..10],
            &raw[10..12]
        ));
    }
    None
}

fn extract_sans_from_tbs(mut rem: &[u8]) -> Vec<String> {
    const OID_SAN: &[u8] = &[0x55, 0x1D, 0x11];
    let mut sans = Vec::new();

    while let Some((tag, val, next)) = read_der_tlv(rem) {
        rem = next;
        // Extensions en X.509 v3 tienen tag explícito [3] (0xA3)
        if tag == 0xA3 {
            if let Some((0x30, mut ext_seq, _)) = read_der_tlv(val) {
                while let Some((0x30, ext_item, next_ext)) = read_der_tlv(ext_seq) {
                    ext_seq = next_ext;
                    if let Some((0x06, oid, mut after_oid)) = read_der_tlv(ext_item) {
                        if oid == OID_SAN {
                            while let Some((t, v, n)) = read_der_tlv(after_oid) {
                                after_oid = n;
                                if t == 0x04 {
                                    if let Some((0x30, mut gn_seq, _)) = read_der_tlv(v) {
                                        while let Some((gn_tag, gn_val, gn_next)) =
                                            read_der_tlv(gn_seq)
                                        {
                                            gn_seq = gn_next;
                                            // dNSName [2] = 0x82, iPAddress [7] = 0x87
                                            if gn_tag == 0x82 {
                                                let d = String::from_utf8_lossy(gn_val)
                                                    .trim()
                                                    .to_string();
                                                if !d.is_empty() && !sans.contains(&d) {
                                                    sans.push(d);
                                                }
                                            } else if gn_tag == 0x87 && gn_val.len() == 4 {
                                                let ip = format!(
                                                    "{}.{}.{}.{}",
                                                    gn_val[0], gn_val[1], gn_val[2], gn_val[3]
                                                );
                                                if !sans.contains(&ip) {
                                                    sans.push(ip);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    sans
}

fn inspect_der_chain(ders: &[Vec<u8>], pem: String) -> Result<InspectedCertificateInfo, String> {
    let leaf = ders
        .first()
        .ok_or_else(|| "Cadena de certificados vacía".to_string())?;
    let fingerprint_sha256 = sha256_hex(leaf);

    let mut subject = "Certificado X.509 Privado".to_string();
    let mut issuer = "CA Privada / Autofirmado".to_string();
    let mut expires: Option<String> = None;
    let mut sans: Vec<String> = Vec::new();

    if let Some((0x30, cert_seq, _)) = read_der_tlv(leaf) {
        if let Some((0x30, tbs, _)) = read_der_tlv(cert_seq) {
            let mut cursor = tbs;
            // Optional version [0] (0xA0)
            if let Some((tag, _v, rest)) = read_der_tlv(cursor) {
                if tag == 0xA0 {
                    cursor = rest;
                }
            }
            // serialNumber (0x02), signature AlgorithmIdentifier (0x30)
            if let Some((_, _, rest)) = read_der_tlv(cursor) {
                cursor = rest;
            }
            if let Some((_, _, rest)) = read_der_tlv(cursor) {
                cursor = rest;
            }
            // issuer Name (0x30)
            if let Some((0x30, issuer_bytes, rest)) = read_der_tlv(cursor) {
                if let Some(parsed_issuer) = extract_dn_display(issuer_bytes) {
                    issuer = parsed_issuer;
                }
                cursor = rest;
            }
            // validity (0x30: notBefore, notAfter)
            if let Some((0x30, validity_bytes, rest)) = read_der_tlv(cursor) {
                if let Some((_nb_tag, _nb, after_nb)) = read_der_tlv(validity_bytes) {
                    if let Some((na_tag, na_bytes, _)) = read_der_tlv(after_nb) {
                        expires = format_asn1_time(na_tag, na_bytes);
                    }
                }
                cursor = rest;
            }
            // subject Name (0x30)
            if let Some((0x30, subject_bytes, rest)) = read_der_tlv(cursor) {
                if let Some(parsed_subject) = extract_dn_display(subject_bytes) {
                    subject = parsed_subject;
                }
                cursor = rest;
            }
            // subjectPublicKeyInfo (0x30) -> rest contains extensions [3]
            if let Some((_, _, rest)) = read_der_tlv(cursor) {
                sans = extract_sans_from_tbs(rest);
            }
        }
    }

    if subject == "Certificado X.509 Privado" {
        if let Some(first_san) = sans.first() {
            subject = first_san.clone();
        }
    }

    Ok(InspectedCertificateInfo {
        pem,
        fingerprint_sha256,
        subject,
        issuer,
        expires,
        sans,
        cert_count: ders.len(),
        source_label: "Certificado Local".to_string(),
    })
}

#[tauri::command]
pub fn get_tls_status(app_handle: AppHandle) -> Vec<TlsChannelAssessment> {
    let settings = load_tls_settings(Some(&app_handle));
    let mut out = vec![
        assess_tls_target(Some(&app_handle), "https://localhost/"),
        assess_tls_target(Some(&app_handle), "https://code-epic.com/consola/"),
    ];
    for route in settings.private_routes.iter().take(6) {
        let url = if route.port == 443 {
            format!("https://{}/", route.domain)
        } else {
            format!("https://{}:{}/", route.domain, route.port)
        };
        out.push(assess_tls_target(Some(&app_handle), &url));
    }
    out
}

#[tauri::command]
pub fn assess_tls_url(app_handle: AppHandle, url: String) -> TlsChannelAssessment {
    assess_tls_target(Some(&app_handle), url.trim())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_domains_always_enforce_strict_tls_verification() {
        let assessment = assess_tls_target(None, "https://code-epic.com/consola/");
        assert!(assessment.is_https);
        assert!(assessment.strict_verification);
        assert!(!assessment.lan_self_signed_fallback);

        let gov = assess_tls_target(None, "https://sssifanb.ipsfa.gob.ve/login");
        assert!(gov.strict_verification);
        assert!(!gov.lan_self_signed_fallback);
    }

    #[test]
    fn detects_private_and_loopback_hosts_accurately() {
        assert!(is_private_or_loopback_host("127.0.0.1"));
        assert!(is_private_or_loopback_host("localhost"));
        assert!(is_private_or_loopback_host("192.168.1.25"));
        assert!(is_private_or_loopback_host("10.0.0.8"));
        assert!(is_private_or_loopback_host("sandrad.local"));
        assert!(!is_private_or_loopback_host("code-epic.com"));
        assert!(!is_private_or_loopback_host("8.8.8.8"));
    }

    #[test]
    fn splits_multiple_pem_blocks_and_bumps_epoch_cleanly() {
        let bundle = "
-----BEGIN CERTIFICATE-----
MIIB
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIC
-----END CERTIFICATE-----
";
        let blocks = split_pem_blocks(bundle);
        assert_eq!(blocks.len(), 2);

        let e1 = tls_route_epoch();
        bump_tls_route_epoch();
        assert!(tls_route_epoch() > e1);
    }

    #[test]
    fn builds_private_route_override_with_virtual_dns_and_pin() {
        let pem = encode_der_to_pem(&[0x30, 0x03, 0x02, 0x01, 0x05]);
        let ov = PrivateAppRouteOverride::from_optional(
            "https://sandra.app.consola/login",
            None,
            Some("192.168.0.12".to_string()),
            Some(443),
            Some(pem),
            None,
        )
        .expect("override must be created");

        assert_eq!(ov.domain, "sandra.app.consola");
        assert_eq!(
            ov.socket_addr,
            Some("192.168.0.12:443".parse::<SocketAddr>().unwrap())
        );
        assert_eq!(ov.pins_sha256.len(), 1);
    }
}
