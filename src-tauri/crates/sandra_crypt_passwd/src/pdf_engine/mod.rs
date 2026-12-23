//! Motor PDF Certificado (`lopdf`): Inspección, Apertura en Memoria, Edición y Gobernanza.
//!
//! Cumple con Security Skill & Governance Skill:
//! - Gobernanza `No-Print` por defecto y lista blanca de permisos (`['copy', 'modify', 'annot-forms']`).
//! - Soporte transparente para PDFs estándar (`%PDF`), PDFs con cabecera `%SSE` (retrocompatible con SDC),
//!   PDFs con cabecera bloqueada `%SDRLCK1` y contenedores `.sdr`.
//! - Edición estructural: metadatos (`Title`, `Author`, `Subject`, `Keywords`), rotación/eliminación de páginas,
//!   estampado de marca de agua institucional y sellado `SDC-Seal` firmado con `sdr_sig_`.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use hmac::{Hmac, Mac};
use lopdf::{
    content::{Content, Operation},
    Dictionary, Document, Object, ObjectId, StringFormat,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::crypto::base62::encode_base62;
use crate::crypto::stream::{decrypt_container_to_writer, SDR_CONTAINER_MAGIC, SDR_DOC_SIG_BODY_LEN, SDR_DOC_SIG_PREFIX};
use crate::domain::keys::{DataKey, SigningKey};
use crate::error::{Result, SandraError};
use crate::headers::{inspect_header, lock_file_header, read_file_uncloaked_in_memory, HeaderProtectionState};

type HmacSha256 = Hmac<Sha256>;

/// Radiografía estructural y de seguridad de un documento PDF.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PdfInspection {
    pub path: String,
    pub version: String,
    pub page_count: usize,
    pub title: Option<String>,
    pub author: Option<String>,
    pub subject: Option<String>,
    pub keywords: Option<String>,
    pub sdc_seal: Option<String>,
    pub sdr_signature: Option<String>,
    pub signature_valid: Option<bool>,
    pub header_state: HeaderProtectionState,
    pub has_ocg_censorship: bool,
    pub no_print_governance: bool,
    pub allowed_permissions: Vec<String>,
}

/// Solicitud de edición y certificación de un documento PDF.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PdfEditOptions {
    pub title: Option<String>,
    pub author: Option<String>,
    pub subject: Option<String>,
    pub keywords: Option<String>,
    /// Páginas 1-based a eliminar (ej. `[2, 4]`).
    pub delete_pages: Vec<u32>,
    /// Rotación a aplicar (`90`, `180`, `270`) sobre `rotate_pages` (vacío = todas).
    pub rotate_degrees: Option<i64>,
    pub rotate_pages: Vec<u32>,
    /// Texto de marca de agua visible diagonal en todas las páginas.
    pub watermark_text: Option<String>,
    /// Aplica gobernanza Sandra (No-Print + whitelist `['copy', 'modify', 'annot-forms']` + firma `sdr_sig_`).
    pub apply_no_print_governance: bool,
    /// Autor o identificador institucional para el sello `SDC-Seal`.
    pub signer_identity: Option<String>,
    /// Guardar con cabecera `%SSE` de SDC.
    pub save_as_sse_header: bool,
    /// Bloquear cabecera con `HeaderGuard` (`%SDRLCK1`).
    pub lock_header_sdr: bool,
}

fn sign_pdf_seal(sk: &SigningKey, signer: &str, page_count: usize, doc_sha256: &[u8; 32]) -> String {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(sk.raw()).expect("HMAC 32B");
    mac.update(b"SANDRA_PDF_GOVERNANCE_V2:");
    mac.update(signer.as_bytes());
    mac.update(&(page_count as u64).to_le_bytes());
    mac.update(doc_sha256);
    let raw = mac.finalize().into_bytes();
    format!(
        "{SDR_DOC_SIG_PREFIX}{}",
        encode_base62(&raw, SDR_DOC_SIG_BODY_LEN)
    )
}

/// Carga los bytes limpios `%PDF` en memoria desde cualquier variante protegida (`%PDF`, `%SSE`, `%SDRLCK1`, `.sdr`).
pub fn load_clean_pdf_bytes(
    path: &Path,
    dek: Option<&DataKey>,
    sk: Option<&SigningKey>,
    unlock_sse_pin: Option<&str>,
) -> Result<Zeroizing<Vec<u8>>> {
    let first_head = {
        let mut f = fs::File::open(path)?;
        use std::io::Read;
        let mut b = [0u8; 8];
        let n = f.read(&mut b)?;
        b[..n].to_vec()
    };

    let mut pdf_bytes = if first_head.starts_with(SDR_CONTAINER_MAGIC) {
        let dk = dek.ok_or_else(|| {
            SandraError::Crypto("Bóveda bloqueada: necesaria para abrir contenedor PDF .sdr".to_string())
        })?;
        let signing = sk.ok_or_else(|| SandraError::Crypto("Bóveda bloqueada".to_string()))?;
        let mut buf = Zeroizing::new(Vec::new());
        decrypt_container_to_writer(path, &mut *buf, dk, signing, |_, _| {})?;
        if buf.starts_with(b"%SSE") && buf.len() >= 4 {
            buf[1] = b'P';
            buf[2] = b'D';
            buf[3] = b'F';
        }
        buf
    } else {
        Zeroizing::new(read_file_uncloaked_in_memory(path, dek, sk)?)
    };

    // Si se proporcionó PIN para desbloquear capas OCG de un PDF %SSE de SDC, aplicamos desbloqueo en memoria
    if let Some(pin) = unlock_sse_pin.filter(|p| !p.is_empty()) {
        if let Ok(unlocked) = unlock_sse_ocg_in_memory(&pdf_bytes, pin) {
            pdf_bytes = Zeroizing::new(unlocked);
        }
    }

    if !pdf_bytes.starts_with(b"%PDF") {
        return Err(SandraError::Crypto(
            "El contenido resultante no tiene estructura PDF válida (%PDF).".to_string(),
        ));
    }

    Ok(pdf_bytes)
}

/// Desbloquea en memoria un PDF protegido con capas OCG (`Censura` / `Contenido`) de SDC validando su PIN.
fn unlock_sse_ocg_in_memory(data: &[u8], user_pin: &str) -> Result<Vec<u8>> {
    let mut doc = Document::load_mem(data)
        .map_err(|e| SandraError::Crypto(format!("Error cargando PDF: {e}")))?;

    let mut ph: i32 = 0;
    for c in user_pin.chars() {
        ph = ph.wrapping_shl(5).wrapping_sub(ph).wrapping_add(c as i32);
    }

    let mut stored_hash: Option<i32> = None;
    for (_, object) in doc.objects.iter() {
        if let Ok(dict) = object.as_dict() {
            if let Ok(Ok(t_str)) = dict.get(b"T").map(|o| o.as_str()) {
                if t_str == b"UnlockBtn" {
                    if let Ok(dict_a) = dict.get(b"A").and_then(|o| o.as_dict()) {
                        if let Ok(Ok(js_code)) = dict_a.get(b"JS").map(|o| o.as_str()) {
                            let js = String::from_utf8_lossy(js_code);
                            if let Some(idx) = js.find("if (_h === ") {
                                let rest = &js[idx + 11..];
                                if let Some(end_idx) = rest.find(')') {
                                    if let Ok(num) = rest[..end_idx].trim().parse::<i32>() {
                                        stored_hash = Some(num);
                                    }
                                }
                            }
                        }
                    }
                    break;
                }
            }
        }
    }

    if let Some(target_hash) = stored_hash {
        if target_hash != ph {
            return Err(SandraError::Crypto("PIN de documento %SSE incorrecto.".to_string()));
        }
    } else {
        return Ok(data.to_vec());
    }

    let mut censura_id = None;
    let mut contenido_id = None;
    for (id, object) in doc.objects.iter() {
        if let Ok(dict) = object.as_dict() {
            if let Ok(type_name) = dict.get(b"Type").and_then(|o| o.as_name_str()) {
                if type_name == "OCG" {
                    if let Ok(Ok(name_str)) = dict.get(b"Name").map(|o| o.as_str()) {
                        if name_str == b"Censura" {
                            censura_id = Some(*id);
                        } else if name_str == b"Contenido" {
                            contenido_id = Some(*id);
                        }
                    }
                }
            }
        }
    }

    if let (Some(cid), Some(tid)) = (censura_id, contenido_id) {
        if let Ok(catalog_ref) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
            if let Ok(cat_dict) = doc.get_object_mut(catalog_ref).and_then(|o| o.as_dict_mut()) {
                if let Ok(Object::Dictionary(oc_props)) = cat_dict.get_mut(b"OCProperties") {
                    if let Ok(Object::Dictionary(d_config)) = oc_props.get_mut(b"D") {
                        d_config.set("OFF", Object::Array(vec![Object::Reference(cid)]));
                        d_config.set("ON", Object::Array(vec![Object::Reference(tid)]));
                    }
                }
            }
        }
    }

    if doc.get_pages().len() > 1 {
        doc.delete_pages(&[1]);
    }
    doc.prune_objects();

    let mut out = Vec::new();
    doc.save_to(&mut out)
        .map_err(|e| SandraError::Crypto(format!("Error serializando PDF: {e}")))?;
    Ok(out)
}

fn read_dict_str(dict: &Dictionary, key: &[u8]) -> Option<String> {
    dict.get(key)
        .ok()
        .and_then(|o| o.as_str().ok())
        .map(|b| String::from_utf8_lossy(b).to_string())
}

/// Inspecciona la estructura interna, metadatos, sellos y políticas de gobernanza de un PDF.
pub fn inspect_pdf(
    path: &Path,
    dek: Option<&DataKey>,
    sk: Option<&SigningKey>,
) -> Result<PdfInspection> {
    let hdr = inspect_header(path, sk)?;
    let bytes = load_clean_pdf_bytes(path, dek, sk, None)?;
    let doc = Document::load_mem(&bytes)
        .map_err(|e| SandraError::Crypto(format!("Error analizando estructura PDF: {e}")))?;

    let page_count = doc.get_pages().len();
    let version = doc.version.clone();

    let mut title = None;
    let mut author = None;
    let mut subject = None;
    let mut keywords = None;
    let mut sdc_seal = None;
    let mut sdr_signature = hdr.signature.clone();
    let mut no_print_governance = false;
    let mut allowed_permissions = Vec::new();

    if let Ok(info_ref) = doc.trailer.get(b"Info").and_then(|o| o.as_reference()) {
        if let Ok(info_dict) = doc.get_object(info_ref).and_then(|o| o.as_dict()) {
            title = read_dict_str(info_dict, b"Title");
            author = read_dict_str(info_dict, b"Author");
            subject = read_dict_str(info_dict, b"Subject");
            keywords = read_dict_str(info_dict, b"Keywords");
            sdc_seal = read_dict_str(info_dict, b"SDC-Seal");
            if let Some(sig) = read_dict_str(info_dict, b"SDR-Signature") {
                sdr_signature = Some(sig);
            }
            if let Some(gov) = read_dict_str(info_dict, b"SDC-Governance") {
                if gov.contains("no-print") {
                    no_print_governance = true;
                }
            }
        }
    }

    let mut has_ocg_censorship = false;
    for (_, obj) in doc.objects.iter() {
        if let Ok(d) = obj.as_dict() {
            if let Ok(Ok(t)) = d.get(b"T").map(|o| o.as_str()) {
                if t == b"UnlockBtn" {
                    has_ocg_censorship = true;
                    break;
                }
            }
        }
    }

    if let Ok(cat_ref) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
        if let Ok(cat) = doc.get_object(cat_ref).and_then(|o| o.as_dict()) {
            if let Ok(vp) = cat.get(b"ViewerPreferences").and_then(|o| o.as_dict()) {
                if let Ok(ps) = vp.get(b"PrintScaling").and_then(|o| o.as_name_str()) {
                    if ps == "None" {
                        no_print_governance = true;
                    }
                }
            }
        }
    }

    if no_print_governance {
        allowed_permissions = vec![
            "copy".to_string(),
            "modify".to_string(),
            "annot-forms".to_string(),
        ];
    }

    Ok(PdfInspection {
        path: path.to_string_lossy().to_string(),
        version,
        page_count,
        title,
        author,
        subject,
        keywords,
        sdc_seal,
        sdr_signature,
        signature_valid: hdr.signature_valid,
        header_state: hdr.state,
        has_ocg_censorship,
        no_print_governance,
        allowed_permissions,
    })
}

fn ensure_info_dict(doc: &mut Document) -> ObjectId {
    if let Ok(r) = doc.trailer.get(b"Info").and_then(|o| o.as_reference()) {
        if doc.objects.contains_key(&r) {
            return r;
        }
    }
    let id = doc.add_object(Dictionary::new());
    doc.trailer.set("Info", Object::Reference(id));
    id
}

/// Edita, marca, aplica gobernanza (`No-Print` + firma única `sdr_sig_`) y guarda un PDF certificado.
pub fn edit_and_save_pdf(
    src_path: &Path,
    out_path: &Path,
    opts: &PdfEditOptions,
    dek: Option<&DataKey>,
    sk: Option<&SigningKey>,
) -> Result<PdfInspection> {
    let clean_bytes = load_clean_pdf_bytes(src_path, dek, sk, None)?;
    let mut doc = Document::load_mem(&clean_bytes)
        .map_err(|e| SandraError::Crypto(format!("No se pudo cargar el PDF: {e}")))?;

    // 1. Eliminación de páginas (1-based)
    if !opts.delete_pages.is_empty() {
        let total = doc.get_pages().len();
        if opts.delete_pages.len() >= total {
            return Err(SandraError::Crypto(
                "No se pueden eliminar todas las páginas del PDF.".to_string(),
            ));
        }
        doc.delete_pages(&opts.delete_pages);
        doc.prune_objects();
    }

    // 2. Rotación de páginas
    if let Some(deg) = opts.rotate_degrees {
        let normalized = deg.rem_euclid(360);
        let pages = doc.get_pages();
        for (pnum, pid) in pages {
            if opts.rotate_pages.is_empty() || opts.rotate_pages.contains(&pnum) {
                if let Ok(pd) = doc.get_object_mut(pid).and_then(|o| o.as_dict_mut()) {
                    let prev = pd.get(b"Rotate").and_then(|o| o.as_i64()).unwrap_or(0);
                    pd.set("Rotate", Object::Integer((prev + normalized).rem_euclid(360)));
                }
            }
        }
    }

    // 3. Marca de agua vectorial en cada página
    if let Some(ref wm) = opts.watermark_text.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        stamp_watermark_on_all_pages(&mut doc, wm)?;
    }

    // 4. Edición de diccionario Info y Gobernanza Security Skill
    let info_id = ensure_info_dict(&mut doc);
    if let Ok(info) = doc.get_object_mut(info_id).and_then(|o| o.as_dict_mut()) {
        if let Some(ref t) = opts.title {
            info.set("Title", Object::string_literal(t.as_str()));
        }
        if let Some(ref a) = opts.author {
            info.set("Author", Object::string_literal(a.as_str()));
        }
        if let Some(ref s) = opts.subject {
            info.set("Subject", Object::string_literal(s.as_str()));
        }
        if let Some(ref k) = opts.keywords {
            info.set("Keywords", Object::string_literal(k.as_str()));
        }
        if opts.apply_no_print_governance {
            info.set(
                "SDC-Governance",
                Object::string_literal("AES-256;no-print;allow=copy,modify,annot-forms"),
            );
        }
    }

    if opts.apply_no_print_governance {
        if let Ok(cat_ref) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
            if let Ok(cat) = doc.get_object_mut(cat_ref).and_then(|o| o.as_dict_mut()) {
                let vp = Dictionary::from_iter(vec![
                    ("PrintScaling", Object::Name(b"None".to_vec())),
                    ("HideToolbar", Object::Boolean(true)),
                    ("HideMenubar", Object::Boolean(true)),
                    ("FitWindow", Object::Boolean(true)),
                ]);
                cat.set("ViewerPreferences", Object::Dictionary(vp));
            }
        }
    }

    // 5. Firma única sdr_sig_ y Sello SDC-Seal
    let signer = opts
        .signer_identity
        .as_deref()
        .unwrap_or("Sandra Crypt Vault");
    let page_count = doc.get_pages().len();

    let mut pre_buf = Vec::new();
    doc.save_to(&mut pre_buf)
        .map_err(|e| SandraError::Crypto(format!("Error preparando serialización PDF: {e}")))?;
    let digest: [u8; 32] = Sha256::digest(&pre_buf).into();

    if let Some(signing_key) = sk {
        let sig = sign_pdf_seal(signing_key, signer, page_count, &digest);
        if let Ok(info) = doc.get_object_mut(info_id).and_then(|o| o.as_dict_mut()) {
            info.set(
                "SDC-Seal",
                Object::string_literal(format!(
                    "Firmado por {} | {} | {}",
                    signer,
                    chrono::Utc::now().to_rfc3339(),
                    sig
                )),
            );
            info.set("SDR-Signature", Object::string_literal(sig));
        }
    }

    let mut final_buf = Vec::new();
    doc.save_to(&mut final_buf)
        .map_err(|e| SandraError::Crypto(format!("Error guardando PDF editado: {e}")))?;

    if opts.save_as_sse_header && final_buf.len() > 4 {
        final_buf[1] = b'S';
        final_buf[2] = b'S';
        final_buf[3] = b'E';
    }

    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    fs::write(out_path, &final_buf)?;
    let _ = fs::set_permissions(out_path, fs::Permissions::from_mode(0o600));

    if opts.lock_header_sdr && !opts.save_as_sse_header {
        let dk = dek.ok_or_else(|| {
            SandraError::Crypto("Se requiere bóveda desbloqueada para aplicar HeaderGuard al PDF".to_string())
        })?;
        let signing = sk.ok_or_else(|| SandraError::Crypto("Falta llave de firma".to_string()))?;
        lock_file_header(out_path, dk, signing)?;
    }

    inspect_pdf(out_path, dek, sk)
}

fn stamp_watermark_on_all_pages(doc: &mut Document, watermark: &str) -> Result<()> {
    let font_id = doc.add_object(Dictionary::from_iter(vec![
        ("Type", Object::Name(b"Font".to_vec())),
        ("Subtype", Object::Name(b"Type1".to_vec())),
        ("BaseFont", Object::Name(b"Helvetica-Bold".to_vec())),
    ]));

    let page_ids: Vec<ObjectId> = doc.get_pages().values().copied().collect();
    for pid in page_ids {
        // Asegurar fuente /SdrWmFont en Resources de la página
        let res_ref_opt = doc
            .get_object(pid)
            .and_then(|o| o.as_dict())
            .and_then(|d| d.get(b"Resources"))
            .ok()
            .and_then(|o| o.as_reference().ok());

        if let Some(res_id) = res_ref_opt {
            if let Ok(res_dict) = doc.get_object_mut(res_id).and_then(|o| o.as_dict_mut()) {
                if let Ok(Object::Dictionary(fonts)) = res_dict.get_mut(b"Font") {
                    fonts.set("SdrWmFont", Object::Reference(font_id));
                } else {
                    let mut fonts = Dictionary::new();
                    fonts.set("SdrWmFont", Object::Reference(font_id));
                    res_dict.set("Font", Object::Dictionary(fonts));
                }
            }
        } else if let Ok(pd) = doc.get_object_mut(pid).and_then(|o| o.as_dict_mut()) {
            if let Ok(Object::Dictionary(res_dict)) = pd.get_mut(b"Resources") {
                if let Ok(Object::Dictionary(fonts)) = res_dict.get_mut(b"Font") {
                    fonts.set("SdrWmFont", Object::Reference(font_id));
                } else {
                    let mut fonts = Dictionary::new();
                    fonts.set("SdrWmFont", Object::Reference(font_id));
                    res_dict.set("Font", Object::Dictionary(fonts));
                }
            } else {
                let mut fonts = Dictionary::new();
                fonts.set("SdrWmFont", Object::Reference(font_id));
                let mut res_dict = Dictionary::new();
                res_dict.set("Font", Object::Dictionary(fonts));
                pd.set("Resources", Object::Dictionary(res_dict));
            }
        }

        let existing = doc.get_page_content(pid).unwrap_or_default();
        let mut decoded = Content::decode(&existing).unwrap_or(Content {
            operations: Vec::new(),
        });

        // Estampa diagonal gris clara centrada
        decoded.operations.push(Operation::new("q", vec![]));
        decoded.operations.push(Operation::new(
            "rg",
            vec![0.78.into(), 0.82.into(), 0.80.into()],
        ));
        decoded.operations.push(Operation::new("BT", vec![]));
        decoded.operations.push(Operation::new(
            "Tf",
            vec![Object::Name(b"SdrWmFont".to_vec()), 32.into()],
        ));
        // Matriz de rotación ~35 grados en (140, 320)
        decoded.operations.push(Operation::new(
            "Tm",
            vec![
                0.82.into(),
                0.57.into(),
                (-0.57).into(),
                0.82.into(),
                130.into(),
                300.into(),
            ],
        ));
        decoded.operations.push(Operation::new(
            "Tj",
            vec![Object::String(
                watermark.as_bytes().to_vec(),
                StringFormat::Literal,
            )],
        ));
        decoded.operations.push(Operation::new("ET", vec![]));
        decoded.operations.push(Operation::new("Q", vec![]));

        if let Ok(encoded) = decoded.encode() {
            let _ = doc.change_page_content(pid, encoded);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Construye un PDF válido de 2 páginas en memoria con `lopdf`.
    fn create_two_page_pdf() -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let content1 = doc.add_object(lopdf::Stream::new(
            Dictionary::new(),
            b"BT /F1 12 Tf 72 720 Td (Pagina 1) Tj ET".to_vec(),
        ));
        let content2 = doc.add_object(lopdf::Stream::new(
            Dictionary::new(),
            b"BT /F1 12 Tf 72 720 Td (Pagina 2) Tj ET".to_vec(),
        ));
        let p1 = doc.add_object(Dictionary::from_iter(vec![
            ("Type", "Page".into()),
            ("Parent", pages_id.into()),
            ("Contents", content1.into()),
            ("MediaBox", vec![0.into(), 0.into(), 595.into(), 842.into()].into()),
        ]));
        let p2 = doc.add_object(Dictionary::from_iter(vec![
            ("Type", "Page".into()),
            ("Parent", pages_id.into()),
            ("Contents", content2.into()),
            ("MediaBox", vec![0.into(), 0.into(), 595.into(), 842.into()].into()),
        ]));
        let pages = Dictionary::from_iter(vec![
            ("Type", "Pages".into()),
            ("Kids", vec![p1.into(), p2.into()].into()),
            ("Count", 2.into()),
        ]);
        doc.objects.insert(pages_id, Object::Dictionary(pages));
        let catalog_id = doc.add_object(Dictionary::from_iter(vec![
            ("Type", "Catalog".into()),
            ("Pages", pages_id.into()),
        ]));
        doc.trailer.set("Root", catalog_id);
        let mut buf = Vec::new();
        doc.save_to(&mut buf).unwrap();
        buf
    }

    #[test]
    fn edicion_pdf_metadatos_paginas_marca_y_gobernanza() {
        let dek = DataKey::new([61u8; 32]);
        let sk = SigningKey::derive(&dek);

        let src = std::env::temp_dir().join(format!("sdr_pdf_src_{}.pdf", std::process::id()));
        let dst = std::env::temp_dir().join(format!("sdr_pdf_dst_{}.pdf", std::process::id()));
        fs::write(&src, create_two_page_pdf()).unwrap();

        let opts = PdfEditOptions {
            title: Some("Contrato Alta Seguridad".to_string()),
            author: Some("Sandra Core".to_string()),
            subject: Some("Gobernanza".to_string()),
            keywords: Some("sdr,aes256".to_string()),
            delete_pages: vec![2],
            rotate_degrees: Some(90),
            rotate_pages: vec![],
            watermark_text: Some("CONFIDENCIAL SANDRA".to_string()),
            apply_no_print_governance: true,
            signer_identity: Some("admin@sandra".to_string()),
            save_as_sse_header: false,
            lock_header_sdr: true,
        };

        let info = edit_and_save_pdf(&src, &dst, &opts, Some(&dek), Some(&sk)).unwrap();
        assert_eq!(info.page_count, 1);
        assert_eq!(info.title.as_deref(), Some("Contrato Alta Seguridad"));
        assert!(info.no_print_governance);
        assert_eq!(info.header_state, HeaderProtectionState::LockedSdr);
        assert!(info.sdc_seal.unwrap_or_default().contains("sdr_sig_"));

        let _ = fs::remove_file(&src);
        let _ = fs::remove_file(&dst);
    }
}
