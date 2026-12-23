//! Ejecutores CLI de alta seguridad: explorador, protección streaming, cabeceras, ZIP, PDF y esteganografía.

use std::path::{Path, PathBuf};

use crate::archive::{
    execute_batch_protection, list_archive, protect_folder_to_sdrpack, read_archive_entry_in_memory,
    unprotect_sdrpack_to_folder, BatchProtectMode,
};
use crate::cli::prompt_hidden;
use crate::crypto::stream::{
    decrypt_container_to_file, encrypt_file_streaming, verify_container,
};
use crate::domain::keys::{DataKey, SigningKey};
use crate::error::{Result, SandraError};
use crate::headers::{inspect_header, lock_file_header, unlock_file_header};
use crate::pdf_engine::{edit_and_save_pdf, inspect_pdf, PdfEditOptions};
use crate::selector::{scan_directory, ScanQuery};
use crate::stego::{embed_stego, extract_stego, inspect_stego_capacity};
use crate::storage::vault::Vault;

fn unlock_vault_pair(db: &Path) -> Result<(Vault, DataKey, SigningKey)> {
    let vault = Vault::open(db)?;
    let pass = prompt_hidden("Contraseña maestra: ")?;
    let dek = vault.unlock(pass.as_str())?;
    let sk = SigningKey::derive(&dek);
    Ok((vault, dek, sk))
}

pub fn run_scan(
    db: &Path,
    path: &Path,
    pattern: Option<String>,
    select: Option<String>,
    depth: usize,
) -> Result<()> {
    let (dek_opt, sk_opt) = if db.exists() {
        (None, None)
    } else {
        (None, None)
    };
    let q = ScanQuery {
        root_path: path.to_string_lossy().to_string(),
        pattern,
        selectors: select,
        max_depth: depth,
        include_dirs: true,
        include_hidden: false,
        limit: 500,
    };
    let (root, entries) = scan_directory(&q, dek_opt, sk_opt)?;
    println!("Explorando: {} ({} coincidencias)", root.display(), entries.len());
    println!("{:<32} {:<10} {:<12} {:<18} {}", "NOMBRE", "TIPO", "TAMAÑO", "CABECERA", "FIRMA / SELLO");
    println!("{}", "─".repeat(92));
    for e in entries {
        let mark = if e.has_stego_seal {
            "[STEGO]".to_string()
        } else if let Some(sig) = e.signature {
            format!("{}..", &sig[..sig.len().min(16)])
        } else {
            "—".to_string()
        };
        println!(
            "{:<32} {:<10} {:<12} {:<18} {}",
            e.rel_path,
            e.kind,
            format!("{} B", e.size_bytes),
            format!("{:?}", e.header_state),
            mark
        );
    }
    Ok(())
}

pub fn run_protect(
    db: &Path,
    target: &Path,
    out: Option<PathBuf>,
    select: Option<String>,
    batch: bool,
    wipe: bool,
) -> Result<()> {
    let (vault, dek, sk) = unlock_vault_pair(db)?;
    if target.is_dir() && batch {
        let q = ScanQuery {
            root_path: target.to_string_lossy().to_string(),
            pattern: None,
            selectors: select,
            max_depth: 6,
            include_dirs: false,
            include_hidden: false,
            limit: 5000,
        };
        let summary = execute_batch_protection(
            &q,
            BatchProtectMode::EncryptEachSdr,
            wipe,
            &dek,
            &sk,
            |i, total, name| println!("  [{i}/{total}] Cifrando {name}..."),
        )?;
        let _ = vault.record_audit(
            "BATCH_PROTECT_SDR",
            &target.to_string_lossy(),
            summary.signatures.first().map(String::as_str),
            Some(&format!("ok={} fail={}", summary.succeeded, summary.failed)),
        );
        println!(
            "[OK] Lote finalizado: {} cifrados, {} errores ({} bytes).",
            summary.succeeded, summary.failed, summary.total_bytes
        );
        return Ok(());
    }

    if target.is_dir() {
        let dest = out.unwrap_or_else(|| PathBuf::from(format!("{}.sdrpack", target.display())));
        let rep = protect_folder_to_sdrpack(target, &dest, &dek, &sk, None, |_, _| {})?;
        let _ = vault.record_audit(
            "PROTECT_FOLDER",
            &rep.output_path,
            Some(&rep.signature),
            Some(&format!("chunks={}", rep.total_chunks)),
        );
        println!(
            "[OK] Carpeta protegida en {} | Firma única: {}",
            rep.output_path, rep.signature
        );
        if wipe {
            std::fs::remove_dir_all(target)?;
        }
    } else {
        let dest = out.unwrap_or_else(|| PathBuf::from(format!("{}.sdr", target.display())));
        let rep = encrypt_file_streaming(target, &dest, &dek, &sk, true, None, |_, _| {})?;
        let _ = vault.record_audit(
            "PROTECT_FILE",
            &rep.output_path,
            Some(&rep.signature),
            Some(&format!("bytes={}", rep.original_bytes)),
        );
        println!(
            "[OK] Archivo cifrado en {} | Firma única: {}",
            rep.output_path, rep.signature
        );
        if wipe {
            std::fs::remove_file(target)?;
        }
    }
    Ok(())
}

pub fn run_unprotect(
    db: &Path,
    target: &Path,
    out: Option<PathBuf>,
    verify_only: bool,
) -> Result<()> {
    let (vault, dek, sk) = unlock_vault_pair(db)?;
    let ver = verify_container(target, &sk, Some(&dek))?;
    if !ver.signature_valid {
        return Err(SandraError::BadPasskey);
    }
    if verify_only {
        println!(
            "[VÁLIDO] Firma única autenticada: {} | Bloques: {} | Tamaño original: {} B",
            ver.signature, ver.total_chunks, ver.original_bytes
        );
        return Ok(());
    }

    if ver.is_folder {
        let folder_name = ver
            .metadata
            .as_ref()
            .map(|m| m.original_name.clone())
            .unwrap_or_else(|| "carpeta_restaurada".to_string());
        let dest = out.unwrap_or_else(|| {
            target
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join(folder_name)
        });
        let (written, count, sig) =
            unprotect_sdrpack_to_folder(target, &dest, &dek, &sk, |_, _| {})?;
        let _ = vault.record_audit("UNPROTECT_FOLDER", &written.to_string_lossy(), Some(&sig), None);
        println!(
            "[OK] Carpeta restaurada en {} ({} archivos) | Firma: {}",
            written.display(),
            count,
            sig
        );
    } else {
        let (written, meta, ver_out) =
            decrypt_container_to_file(target, out.as_deref(), &dek, &sk, |_, _| {})?;
        let _ = vault.record_audit(
            "UNPROTECT_FILE",
            &written.to_string_lossy(),
            Some(&ver_out.signature),
            None,
        );
        println!(
            "[OK] Archivo restaurado en {} ({} B) | Firma: {}",
            written.display(),
            meta.original_size,
            ver_out.signature
        );
    }
    Ok(())
}

pub fn run_header(
    db: &Path,
    action: &str,
    target: &Path,
    select: Option<String>,
) -> Result<()> {
    match action.to_lowercase().as_str() {
        "inspect" => {
            let sk_opt = if db.exists() { None } else { None };
            let info = inspect_header(target, sk_opt)?;
            println!(
                "Archivo: {} | Estado: {:?} | Formato: {} | Firma: {}",
                info.path,
                info.state,
                info.detected_format,
                info.signature.as_deref().unwrap_or("—")
            );
            Ok(())
        }
        "lock" => {
            let (vault, dek, sk) = unlock_vault_pair(db)?;
            if target.is_dir() {
                let q = ScanQuery {
                    root_path: target.to_string_lossy().to_string(),
                    pattern: None,
                    selectors: select,
                    max_depth: 4,
                    include_dirs: false,
                    include_hidden: false,
                    limit: 5000,
                };
                let sum = execute_batch_protection(
                    &q,
                    BatchProtectMode::LockHeadersOnly,
                    false,
                    &dek,
                    &sk,
                    |_, _, _| {},
                )?;
                println!("[OK] Cabeceras bloqueadas en lote: {} archivos.", sum.succeeded);
            } else {
                let ins = lock_file_header(target, &dek, &sk)?;
                let _ = vault.record_audit(
                    "HEADER_LOCK",
                    &ins.path,
                    ins.signature.as_deref(),
                    None,
                );
                println!(
                    "[OK] Cabecera bloqueada: {} | Firma: {}",
                    ins.path,
                    ins.signature.unwrap_or_default()
                );
            }
            Ok(())
        }
        "unlock" => {
            let (vault, dek, sk) = unlock_vault_pair(db)?;
            let ins = unlock_file_header(target, &dek, &sk)?;
            let _ = vault.record_audit("HEADER_UNLOCK", &ins.path, None, None);
            println!(
                "[OK] Cabecera restaurada: {} (formato: {})",
                ins.path, ins.detected_format
            );
            Ok(())
        }
        other => Err(SandraError::Crypto(format!(
            "Acción de cabecera desconocida '{other}'. Usa: lock | unlock | inspect"
        ))),
    }
}

pub fn run_zip(db: &Path, action: &str, archive: &Path, entry: Option<String>) -> Result<()> {
    let ext = archive
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let hdr = inspect_header(archive, None)?;
    let needs_unlock = ext == "sdrpack"
        || hdr.state != crate::headers::HeaderProtectionState::Standard;

    let pair = if needs_unlock {
        Some(unlock_vault_pair(db)?)
    } else {
        None
    };
    let dek_ref = pair.as_ref().map(|p| &p.1);
    let sk_ref = pair.as_ref().map(|p| &p.2);

    match action.to_lowercase().as_str() {
        "ls" | "list" => {
            let listing = list_archive(archive, dek_ref, sk_ref)?;
            let filter = entry.map(|s| s.to_lowercase());
            println!(
                "Contenedor: {} [{}] ({} entradas, {} B sin comprimir)",
                listing.archive_path,
                listing.format,
                listing.total_entries,
                listing.total_uncompressed_bytes
            );
            for item in listing.entries {
                if let Some(ref f) = filter {
                    if !item.path.to_lowercase().contains(f) {
                        continue;
                    }
                }
                println!(
                    "  {:<44} {:>10} B  [{}]",
                    item.path, item.uncompressed_bytes, item.compression_method
                );
            }
            Ok(())
        }
        "cat" | "view" => {
            let target_entry = entry.ok_or_else(|| {
                SandraError::Crypto("Especifica la ruta interna dentro del ZIP/sdrpack.".to_string())
            })?;
            let bytes = read_archive_entry_in_memory(archive, &target_entry, dek_ref, sk_ref)?;
            match std::str::from_utf8(&bytes) {
                Ok(text) => crate::commands::view_file::print_bat_style(
                    &target_entry,
                    bytes.len(),
                    text,
                ),
                Err(_) => println!(
                    "[BINARIO] Entrada '{}' leída en memoria ({} bytes, CRC32 verificado).",
                    target_entry,
                    bytes.len()
                ),
            }
            Ok(())
        }
        other => Err(SandraError::Crypto(format!(
            "Acción ZIP desconocida '{other}'. Usa: ls | cat"
        ))),
    }
}

#[allow(clippy::too_many_arguments)]
pub fn run_pdf(
    db: &Path,
    action: &str,
    file: &Path,
    out: Option<PathBuf>,
    title: Option<String>,
    author: Option<String>,
    watermark: Option<String>,
    delete_pages: Option<String>,
    rotate: Option<i64>,
    no_print: bool,
    lock_header: bool,
) -> Result<()> {
    match action.to_lowercase().as_str() {
        "info" | "inspect" => {
            let hdr = inspect_header(file, None)?;
            let pair = if hdr.state == crate::headers::HeaderProtectionState::LockedSdr
                || hdr.state == crate::headers::HeaderProtectionState::EncryptedContainerSdr
            {
                Some(unlock_vault_pair(db)?)
            } else {
                None
            };
            let info = inspect_pdf(
                file,
                pair.as_ref().map(|p| &p.1),
                pair.as_ref().map(|p| &p.2),
            )?;
            println!("PDF: {} (v{}) | Páginas: {}", info.path, info.version, info.page_count);
            println!("  Título     : {}", info.title.as_deref().unwrap_or("—"));
            println!("  Autor      : {}", info.author.as_deref().unwrap_or("—"));
            println!("  Cabecera   : {:?}", info.header_state);
            println!("  No-Print   : {}", info.no_print_governance);
            println!("  Sello SDC  : {}", info.sdc_seal.as_deref().unwrap_or("—"));
            Ok(())
        }
        "edit" => {
            let (vault, dek, sk) = unlock_vault_pair(db)?;
            let dest = out.unwrap_or_else(|| file.to_path_buf());
            let del_vec: Vec<u32> = delete_pages
                .unwrap_or_default()
                .split(',')
                .filter_map(|s| s.trim().parse::<u32>().ok())
                .collect();

            let opts = PdfEditOptions {
                title,
                author: author.clone(),
                subject: None,
                keywords: None,
                delete_pages: del_vec,
                rotate_degrees: rotate,
                rotate_pages: Vec::new(),
                watermark_text: watermark,
                apply_no_print_governance: no_print,
                signer_identity: author,
                save_as_sse_header: false,
                lock_header_sdr: lock_header,
            };
            let res = edit_and_save_pdf(file, &dest, &opts, Some(&dek), Some(&sk))?;
            let _ = vault.record_audit(
                "PDF_EDIT",
                &res.path,
                res.sdr_signature.as_deref(),
                Some(&format!("pages={} noprint={}", res.page_count, res.no_print_governance)),
            );
            println!(
                "[OK] PDF editado y certificado en {} ({} páginas) | Firma: {}",
                res.path,
                res.page_count,
                res.sdr_signature.unwrap_or_default()
            );
            Ok(())
        }
        other => Err(SandraError::Crypto(format!(
            "Acción PDF desconocida '{other}'. Usa: info | edit"
        ))),
    }
}

pub fn run_stego(
    db: &Path,
    action: &str,
    file: &Path,
    out: Option<PathBuf>,
    message: Option<String>,
    author: &str,
) -> Result<()> {
    match action.to_lowercase().as_str() {
        "capacity" => {
            let cap = inspect_stego_capacity(file, None, None)?;
            println!(
                "Portador: {} [{}] | Capacidad oculta máxima: {} bytes | Sellado: {}",
                cap.path, cap.carrier_format, cap.max_payload_bytes, cap.currently_sealed
            );
            Ok(())
        }
        "embed" => {
            let (vault, dek, sk) = unlock_vault_pair(db)?;
            let dest = out.ok_or_else(|| {
                SandraError::Crypto("Especifica --out <ruta_salida> para guardar el portador esteganografiado.".to_string())
            })?;
            let msg = message.unwrap_or_else(|| "Sello de trazabilidad Sandra".to_string());
            let rep = embed_stego(file, &dest, author, &msg, &dek, &sk)?;
            let _ = vault.record_audit(
                "STEGO_EMBED",
                &rep.output_path,
                Some(&rep.signature),
                Some(&format!("format={}", rep.carrier_format)),
            );
            println!(
                "[OK] Esteganografía incrustada en {} | Firma: {} | PSNR: {} dB",
                rep.output_path,
                rep.signature,
                rep.psnr_db.map(|v| format!("{v:.2}")).unwrap_or_else(|| "N/A".to_string())
            );
            Ok(())
        }
        "verify" | "extract" => {
            let (_vault, dek, sk) = unlock_vault_pair(db)?;
            let rep = extract_stego(file, Some(&dek), Some(&sk))?;
            if !rep.found {
                println!("[NO ENCONTRADO] El archivo no contiene sello esteganográfico.");
            } else if rep.signature_valid {
                let p = rep.payload.unwrap();
                println!(
                    "[VÁLIDO] Firma esteganográfica auténtica: {}\n  Autor   : {}\n  Fecha   : {}\n  Mensaje : {}",
                    rep.signature.unwrap_or_default(),
                    p.author,
                    p.timestamp,
                    p.secret_message
                );
            } else {
                println!(
                    "[AVISO] Sello detectado pero firma criptográfica no verificada con esta bóveda: {}",
                    rep.legacy_seal.or(rep.signature).unwrap_or_default()
                );
            }
            Ok(())
        }
        other => Err(SandraError::Crypto(format!(
            "Acción esteganográfica desconocida '{other}'. Usa: capacity | embed | verify"
        ))),
    }
}
