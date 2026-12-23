//! Motor unificado de exploración de archivos, patrones (`glob` / `regex`) y selectores.
//!
//! Sintaxis de selectores combinables (separados por espacios):
//! - `type:pdf` | `type:zip` | `type:image` | `type:sdr` | `type:text` | `type:folder` (admite lista `type:pdf,zip`)
//! - `ext:pdf,png,sdrpack`
//! - `size:>10MB` | `size:<500KB`
//! - `header:locked` | `header:standard` | `header:sse` | `header:sdr`
//! - `sealed:true` | `sealed:false`
//! - `re:<expresion_regular>`

use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use glob::Pattern;
use regex::Regex;
use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use crate::crypto::stream::verify_container;
use crate::domain::keys::{DataKey, SigningKey};
use crate::error::{Result, SandraError};
use crate::headers::{inspect_header, HeaderProtectionState};
use crate::stego::quick_has_stego_seal;

/// Entrada escaneada del explorador local con telemetría de seguridad.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScannedEntry {
    pub name: String,
    pub path: String,
    pub rel_path: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub modified_unix: u64,
    pub extension: String,
    /// folder | pdf | zip | image | sdr | text | binary
    pub kind: String,
    pub header_state: HeaderProtectionState,
    pub detected_format: String,
    pub signature: Option<String>,
    pub signature_valid: Option<bool>,
    pub has_stego_seal: bool,
}

/// Consulta parametrizada del explorador / buscador.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanQuery {
    pub root_path: String,
    pub pattern: Option<String>,
    pub selectors: Option<String>,
    pub max_depth: usize,
    pub include_dirs: bool,
    pub include_hidden: bool,
    pub limit: usize,
}

impl Default for ScanQuery {
    fn default() -> Self {
        Self {
            root_path: ".".to_string(),
            pattern: None,
            selectors: None,
            max_depth: 1,
            include_dirs: true,
            include_hidden: false,
            limit: 1000,
        }
    }
}

/// Reglas compiladas a partir de `pattern` y `selectors`.
struct CompiledFilter {
    glob: Option<Pattern>,
    substring: Option<String>,
    regex: Option<Regex>,
    types: Vec<String>,
    exts: Vec<String>,
    min_size: Option<u64>,
    max_size: Option<u64>,
    header_filter: Option<String>,
    sealed_filter: Option<bool>,
}

impl CompiledFilter {
    fn compile(pattern: Option<&str>, selectors: Option<&str>) -> Result<Self> {
        let mut glob = None;
        let mut substring = None;

        if let Some(p) = pattern.map(str::trim).filter(|s| !s.is_empty()) {
            if p.contains('*') || p.contains('?') || p.contains('[') {
                glob = Some(
                    Pattern::new(&p.to_lowercase())
                        .map_err(|e| SandraError::Crypto(format!("Patrón glob inválido: {e}")))?,
                );
            } else {
                substring = Some(p.to_lowercase());
            }
        }

        let mut regex = None;
        let mut types = Vec::new();
        let mut exts = Vec::new();
        let mut min_size = None;
        let mut max_size = None;
        let mut header_filter = None;
        let mut sealed_filter = None;

        if let Some(sel) = selectors.map(str::trim).filter(|s| !s.is_empty()) {
            for token in sel.split_whitespace() {
                if let Some(rest) = token.strip_prefix("type:") {
                    types.extend(
                        rest.split(',')
                            .map(|s| s.trim().to_lowercase())
                            .filter(|s| !s.is_empty()),
                    );
                } else if let Some(rest) = token.strip_prefix("ext:") {
                    exts.extend(
                        rest.split(',')
                            .map(|s| s.trim().trim_start_matches('.').to_lowercase())
                            .filter(|s| !s.is_empty()),
                    );
                } else if let Some(rest) = token.strip_prefix("size:>") {
                    min_size = parse_human_size(rest);
                } else if let Some(rest) = token.strip_prefix("size:<") {
                    max_size = parse_human_size(rest);
                } else if let Some(rest) = token.strip_prefix("header:") {
                    header_filter = Some(rest.trim().to_lowercase());
                } else if let Some(rest) = token.strip_prefix("sealed:") {
                    sealed_filter = match rest.trim().to_lowercase().as_str() {
                        "true" | "1" | "yes" | "si" => Some(true),
                        "false" | "0" | "no" => Some(false),
                        _ => None,
                    };
                } else if let Some(rest) = token.strip_prefix("re:") {
                    regex = Some(
                        Regex::new(rest)
                            .map_err(|e| SandraError::Crypto(format!("Regex inválida: {e}")))?,
                    );
                } else if substring.is_none() && glob.is_none() {
                    if token.contains('*') || token.contains('?') {
                        glob = Pattern::new(&token.to_lowercase()).ok();
                    } else {
                        substring = Some(token.to_lowercase());
                    }
                }
            }
        }

        Ok(Self {
            glob,
            substring,
            regex,
            types,
            exts,
            min_size,
            max_size,
            header_filter,
            sealed_filter,
        })
    }

    fn matches(&self, entry: &ScannedEntry) -> bool {
        let lower_name = entry.name.to_lowercase();
        let lower_rel = entry.rel_path.to_lowercase();

        if let Some(ref g) = self.glob {
            if !g.matches(&lower_name) && !g.matches(&lower_rel) {
                return false;
            }
        }
        if let Some(ref sub) = self.substring {
            if !lower_name.contains(sub) && !lower_rel.contains(sub) {
                return false;
            }
        }
        if let Some(ref re) = self.regex {
            if !re.is_match(&entry.name) && !re.is_match(&entry.rel_path) {
                return false;
            }
        }
        if !self.types.is_empty() && !self.types.iter().any(|t| t == &entry.kind) {
            return false;
        }
        if !self.exts.is_empty() && !self.exts.iter().any(|e| e == &entry.extension) {
            return false;
        }
        if let Some(min) = self.min_size {
            if entry.size_bytes < min {
                return false;
            }
        }
        if let Some(max) = self.max_size {
            if entry.size_bytes > max {
                return false;
            }
        }
        if let Some(ref hf) = self.header_filter {
            let ok = match hf.as_str() {
                "locked" | "protected" => entry.header_state != HeaderProtectionState::Standard,
                "standard" | "plain" => entry.header_state == HeaderProtectionState::Standard,
                "sse" => entry.header_state == HeaderProtectionState::LockedSsePdf,
                "sdr" => {
                    entry.header_state == HeaderProtectionState::LockedSdr
                        || entry.header_state == HeaderProtectionState::EncryptedContainerSdr
                }
                _ => true,
            };
            if !ok {
                return false;
            }
        }
        if let Some(sealed) = self.sealed_filter {
            let is_sealed = entry.has_stego_seal
                || entry.signature.is_some()
                || entry.header_state != HeaderProtectionState::Standard;
            if is_sealed != sealed {
                return false;
            }
        }
        true
    }
}

fn parse_human_size(raw: &str) -> Option<u64> {
    let s = raw.trim().to_uppercase();
    let (num_part, mult) = if let Some(n) = s.strip_suffix("GB") {
        (n, 1024_u64 * 1024 * 1024)
    } else if let Some(n) = s.strip_suffix("MB") {
        (n, 1024_u64 * 1024)
    } else if let Some(n) = s.strip_suffix("KB") {
        (n, 1024_u64)
    } else if let Some(n) = s.strip_suffix('B') {
        (n, 1_u64)
    } else {
        (s.as_str(), 1_u64)
    };
    num_part.trim().parse::<u64>().ok().map(|v| v.saturating_mul(mult))
}

/// Clasifica un archivo por extensión y formato mágico detectado.
pub fn classify_kind(ext: &str, detected_format: &str, is_dir: bool) -> String {
    if is_dir {
        return "folder".to_string();
    }
    if detected_format == "sdr-container" || ext == "sdr" || ext == "sdrpack" {
        return "sdr".to_string();
    }
    if detected_format == "pdf" || detected_format == "sse-protected-pdf" || ext == "pdf" {
        return "pdf".to_string();
    }
    if detected_format == "zip" || ext == "zip" {
        return "zip".to_string();
    }
    if matches!(
        detected_format,
        "png" | "jpeg" | "webp"
    ) || matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp")
    {
        return "image".to_string();
    }
    if matches!(
        ext,
        "txt" | "md" | "json" | "toml" | "yaml" | "yml" | "csv" | "log" | "pem" | "key" | "crt" | "rs" | "ts" | "html" | "css"
    ) {
        return "text".to_string();
    }
    "binary".to_string()
}

/// Inspecciona una ruta individual construyendo su `ScannedEntry` completo.
pub fn inspect_single_entry(
    root: &Path,
    path: &Path,
    dek: Option<&DataKey>,
    sk: Option<&SigningKey>,
) -> Result<ScannedEntry> {
    let meta = fs::metadata(path)?;
    let is_dir = meta.is_dir();
    let size_bytes = if is_dir { 0 } else { meta.len() };
    let modified_unix = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    let rel_path = path
        .strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .to_string();
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    if is_dir {
        return Ok(ScannedEntry {
            name,
            path: path.to_string_lossy().to_string(),
            rel_path,
            is_dir: true,
            size_bytes: 0,
            modified_unix,
            extension,
            kind: "folder".to_string(),
            header_state: HeaderProtectionState::Standard,
            detected_format: "directory".to_string(),
            signature: None,
            signature_valid: None,
            has_stego_seal: false,
        });
    }

    let hdr = inspect_header(path, sk).unwrap_or(crate::headers::HeaderInspection {
        path: path.to_string_lossy().to_string(),
        state: HeaderProtectionState::Standard,
        detected_format: "generic".to_string(),
        file_size: size_bytes,
        signature: None,
        signature_valid: None,
    });

    let mut signature = hdr.signature;
    let mut signature_valid = hdr.signature_valid;

    // Si es un contenedor %SDR v2 y no supera 128 MiB (o si tenemos sk), leemos su firma única del trailer en O(1)
    if hdr.state == HeaderProtectionState::EncryptedContainerSdr {
        if let Some(signing_key) = sk {
            if size_bytes <= 64 * 1024 * 1024 {
                if let Ok(ver) = verify_container(path, signing_key, dek) {
                    signature = Some(ver.signature);
                    signature_valid = Some(ver.signature_valid);
                }
            } else if let Ok(sig) = read_sdr_trailer_sig_fast(path) {
                signature = Some(sig);
            }
        } else if let Ok(sig) = read_sdr_trailer_sig_fast(path) {
            signature = Some(sig);
        }
    }

    let kind = classify_kind(&extension, &hdr.detected_format, false);
    let has_stego_seal = if matches!(kind.as_str(), "pdf" | "image" | "text") && size_bytes <= 32 * 1024 * 1024 {
        quick_has_stego_seal(path)
    } else {
        false
    };

    Ok(ScannedEntry {
        name,
        path: path.to_string_lossy().to_string(),
        rel_path,
        is_dir: false,
        size_bytes,
        modified_unix,
        extension,
        kind,
        header_state: hdr.state,
        detected_format: hdr.detected_format,
        signature,
        signature_valid,
        has_stego_seal,
    })
}

/// Lee en `O(1)` los últimos 40 bytes de firma `sdr_sig_` del trailer de un contenedor `.sdr` gigante.
fn read_sdr_trailer_sig_fast(path: &Path) -> Result<String> {
    use std::io::{Read, Seek, SeekFrom};
    use crate::crypto::stream::{SDR_DOC_SIG_TOTAL_LEN, SDR_TRAILER_LEN, SDR_TRAILER_MAGIC};

    let mut f = fs::File::open(path)?;
    let len = f.metadata()?.len();
    if len < SDR_TRAILER_LEN as u64 {
        return Err(SandraError::Crypto("Contenedor corto".to_string()));
    }
    f.seek(SeekFrom::End(-(SDR_TRAILER_LEN as i64)))?;
    let mut tr = [0u8; SDR_TRAILER_LEN];
    f.read_exact(&mut tr)?;
    if &tr[0..8] != SDR_TRAILER_MAGIC {
        return Err(SandraError::Crypto("Sin trailer".to_string()));
    }
    let sig_slice = &tr[SDR_TRAILER_LEN - SDR_DOC_SIG_TOTAL_LEN..];
    Ok(String::from_utf8_lossy(sig_slice).to_string())
}

/// Escanea un directorio aplicando patrones glob, expresiones regulares y selectores de seguridad.
pub fn scan_directory(
    query: &ScanQuery,
    dek: Option<&DataKey>,
    sk: Option<&SigningKey>,
) -> Result<(PathBuf, Vec<ScannedEntry>)> {
    let root = PathBuf::from(&query.root_path);
    if !root.exists() {
        return Err(SandraError::Crypto(format!(
            "La ruta '{}' no existe.",
            root.display()
        )));
    }
    let canonical_root = fs::canonicalize(&root).unwrap_or(root);

    // Si apuntaron a un archivo directo, devolvemos ese único elemento si cumple el filtro
    if canonical_root.is_file() {
        let parent = canonical_root
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf();
        let item = inspect_single_entry(&parent, &canonical_root, dek, sk)?;
        return Ok((parent, vec![item]));
    }

    let filter = CompiledFilter::compile(query.pattern.as_deref(), query.selectors.as_deref())?;
    let depth = query.max_depth.max(1);
    let limit = query.limit.max(1);

    let mut items = Vec::new();
    let walker = WalkDir::new(&canonical_root)
        .min_depth(1)
        .max_depth(depth)
        .follow_links(false);

    for res in walker {
        let dent = match res {
            Ok(d) => d,
            Err(_) => continue,
        };
        let fname = dent.file_name().to_string_lossy();
        if !query.include_hidden && fname.starts_with('.') {
            continue;
        }
        let p = dent.path();
        if p.is_dir() && !query.include_dirs {
            continue;
        }

        if let Ok(entry) = inspect_single_entry(&canonical_root, p, dek, sk) {
            if filter.matches(&entry) {
                items.push(entry);
                if items.len() >= limit {
                    break;
                }
            }
        }
    }

    // Ordenar: carpetas primero, luego alfabético insensible a mayúsculas
    items.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok((canonical_root, items))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selectores_filtran_por_tipo_tamano_y_cabecera() {
        let dek = DataKey::new([55u8; 32]);
        let sk = SigningKey::derive(&dek);
        let dir = std::env::temp_dir().join(format!("sdr_scan_it_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let pdf_a = dir.join("informe_a.pdf");
        let pdf_b = dir.join("secreto_b.pdf");
        let txt_c = dir.join("notas.txt");

        fs::write(&pdf_a, b"%PDF-1.4\ncontenido corto\n%%EOF").unwrap();
        fs::write(&pdf_b, vec![b'A'; 20 * 1024]).unwrap();
        crate::headers::lock_file_header(&pdf_b, &dek, &sk).unwrap();
        fs::write(&txt_c, b"texto normal").unwrap();

        let q_locked = ScanQuery {
            root_path: dir.to_string_lossy().to_string(),
            pattern: None,
            selectors: Some("header:locked size:>10KB".to_string()),
            max_depth: 2,
            include_dirs: false,
            include_hidden: false,
            limit: 100,
        };
        let (_, found) = scan_directory(&q_locked, Some(&dek), Some(&sk)).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "secreto_b.pdf");

        let q_pdf = ScanQuery {
            root_path: dir.to_string_lossy().to_string(),
            pattern: Some("*.pdf".to_string()),
            selectors: Some("header:standard".to_string()),
            max_depth: 2,
            include_dirs: false,
            include_hidden: false,
            limit: 100,
        };
        let (_, found_pdf) = scan_directory(&q_pdf, Some(&dek), Some(&sk)).unwrap();
        assert_eq!(found_pdf.len(), 1);
        assert_eq!(found_pdf[0].name, "informe_a.pdf");

        let _ = fs::remove_dir_all(&dir);
    }
}
