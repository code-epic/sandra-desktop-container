//! Motor de Contenedores de Gran Volumen: Carpetas completas (`.sdrpack`) e Inspector `.zip` en memoria.
//!
//! Funcionalidades certificadas:
//! 1. Empaquetar y cifrar árboles de directorios completos (`.sdrpack`) con compresión Zstd,
//!    streaming por bloques `XChaCha20-Poly1305` y firma única `sdr_sig_`.
//! 2. Listar y previsualizar entradas de `.sdrpack` y de archivos `.zip` estándar (Stored, Deflate, Zstd)
//!    **en memoria sin extraer nada a disco**, con protección anti *Zip-Slip* / *Tar-Slip*.
//! 3. Operaciones por lote basadas en `ScanQuery` (patrones + selectores).

use std::fs::{self, File};
use std::io::{BufWriter, Cursor, Read};
use std::os::unix::fs::PermissionsExt;
use std::path::{Component, Path, PathBuf};

use flate2::read::DeflateDecoder;
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use walkdir::WalkDir;
use zeroize::Zeroizing;

use crate::crypto::stream::{
    decrypt_container_to_writer, encrypt_file_streaming, encrypt_reader_to_container,
    verify_container, ContainerMetadata, ProtectedContainerReport,
};
use crate::domain::keys::{DataKey, SigningKey};
use crate::error::{Result, SandraError};
use crate::headers::{lock_file_header, read_file_uncloaked_in_memory};
use crate::selector::{classify_kind, scan_directory, ScanQuery};

/// Entrada listada dentro de un archivo `.zip` o contenedor de carpeta `.sdrpack`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveEntryInfo {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub compressed_bytes: u64,
    pub uncompressed_bytes: u64,
    pub crc32_hex: Option<String>,
    pub compression_method: String,
    pub kind: String,
}

/// Resumen completo al inspeccionar un archivo `.zip` o `.sdrpack`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveListing {
    pub archive_path: String,
    pub format: String,
    pub total_entries: usize,
    pub total_uncompressed_bytes: u64,
    pub signature: Option<String>,
    pub signature_valid: Option<bool>,
    pub entries: Vec<ArchiveEntryInfo>,
}

/// Resumen de ejecución en lote sobre múltiples archivos.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchOperationSummary {
    pub operation: String,
    pub processed: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub total_bytes: u64,
    pub outputs: Vec<String>,
    pub signatures: Vec<String>,
    pub errors: Vec<String>,
}

/// Valida que una ruta relativa dentro de un ZIP o TAR sea segura (anti Zip-Slip / Tar-Slip).
pub fn sanitize_relative_archive_path(raw: &str) -> Result<PathBuf> {
    let p = Path::new(raw);
    let mut clean = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(SandraError::Crypto(format!(
                    "Ruta insegura bloqueada en contenedor (anti Zip-Slip): '{raw}'"
                )));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(SandraError::Crypto("Ruta vacía en contenedor.".to_string()));
    }
    Ok(clean)
}

// ============================================================================
// 1. Carpetas Completas -> .sdrpack (TAR + Zstd + Streaming XChaCha20 + sdr_sig_)
// ============================================================================

/// Empaqueta y cifra una carpeta completa hacia un contenedor firmado `.sdrpack`.
pub fn protect_folder_to_sdrpack<F>(
    folder_path: &Path,
    out_path: &Path,
    dek: &DataKey,
    sk: &SigningKey,
    note: Option<String>,
    on_progress: F,
) -> Result<ProtectedContainerReport>
where
    F: FnMut(u64, u64),
{
    if !folder_path.is_dir() {
        return Err(SandraError::Crypto(format!(
            "'{}' no es un directorio válido.",
            folder_path.display()
        )));
    }

    let folder_name = folder_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("carpeta")
        .to_string();

    // Temporal TAR en temp_dir() (nunca dentro de la carpeta origen aunque out_path esté dentro de ella)
    let tmp_tar = std::env::temp_dir().join(format!("sandra_pack_{}.tar", Uuid::new_v4()));
    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }

    let out_canonical = fs::canonicalize(out_path).ok();

    let mut entry_count: usize = 0;
    let pack_build_res = (|| -> Result<()> {
        let tar_file = File::create(&tmp_tar)?;
        let _ = fs::set_permissions(&tmp_tar, fs::Permissions::from_mode(0o600));
        let mut builder = tar::Builder::new(BufWriter::with_capacity(256 * 1024, tar_file));
        builder.follow_symlinks(false);
        // HeaderMode::Deterministic evita leer xattrs protegidos de macOS (com.apple.macl / TCC)
        builder.mode(tar::HeaderMode::Deterministic);

        for res in WalkDir::new(folder_path).min_depth(1).follow_links(false) {
            let dent = match res {
                Ok(d) => d,
                Err(_) => continue,
            };
            let p = dent.path();
            if p == out_path {
                continue;
            }
            if let (Some(ref oc), Ok(pc)) = (&out_canonical, fs::canonicalize(p)) {
                if oc == &pc {
                    continue;
                }
            }
            let fname_str = dent.file_name().to_string_lossy();
            if fname_str.ends_with(".sdr.part") || fname_str.ends_with(".sdrtmp") {
                continue;
            }

            let rel = match p.strip_prefix(folder_path) {
                Ok(r) if !r.as_os_str().is_empty() => r,
                _ => continue,
            };
            let ft = dent.file_type();
            if ft.is_file() {
                builder.append_path_with_name(p, rel)?;
                entry_count += 1;
            } else if ft.is_dir() {
                builder.append_dir(rel, p)?;
                entry_count += 1;
            }
        }
        builder.finish()?;
        Ok(())
    })();

    if let Err(e) = pack_build_res {
        let _ = fs::remove_file(&tmp_tar);
        return Err(e);
    }

    let tar_size = fs::metadata(&tmp_tar)?.len();
    let meta = ContainerMetadata {
        original_name: folder_name,
        kind: "sdrpack".to_string(),
        original_size: tar_size,
        is_folder: true,
        entry_count,
        created_at: chrono::Utc::now().to_rfc3339(),
        note,
    };

    let reader = File::open(&tmp_tar)?;
    let res = encrypt_reader_to_container(reader, out_path, dek, sk, &meta, true, on_progress);
    let _ = fs::remove_file(&tmp_tar);
    res
}

/// Restaura de forma segura un contenedor `.sdrpack` verificando primero su firma única `sdr_sig_`.
pub fn unprotect_sdrpack_to_folder<F>(
    pack_path: &Path,
    dest_dir: &Path,
    dek: &DataKey,
    sk: &SigningKey,
    on_progress: F,
) -> Result<(PathBuf, usize, String)>
where
    F: FnMut(u64, u64),
{
    let tmp_tar = std::env::temp_dir().join(format!("sandra_untar_{}.tar", Uuid::new_v4()));

    // Si dest_dir ya existe como archivo regular (colisión de nombre), usar sufijo _carpeta
    let final_dest_dir = if dest_dir.exists() && dest_dir.is_file() {
        PathBuf::from(format!("{}_carpeta", dest_dir.display()))
    } else {
        dest_dir.to_path_buf()
    };

    if let Some(parent) = final_dest_dir.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }

    let tar_out = File::create(&tmp_tar)?;
    let _ = fs::set_permissions(&tmp_tar, fs::Permissions::from_mode(0o600));
    let tar_writer = BufWriter::with_capacity(256 * 1024, tar_out);

    let (_meta, ver) = match decrypt_container_to_writer(pack_path, tar_writer, dek, sk, on_progress) {
        Ok(ok) => ok,
        Err(e) => {
            let _ = fs::remove_file(&tmp_tar);
            return Err(e);
        }
    };

    fs::create_dir_all(&final_dest_dir)?;
    let _ = fs::set_permissions(&final_dest_dir, fs::Permissions::from_mode(0o700));

    let mut unpacked_count = 0usize;
    let unpack_res = (|| -> Result<()> {
        let mut archive = tar::Archive::new(File::open(&tmp_tar)?);
        for entry_res in archive.entries()? {
            let mut entry = entry_res?;
            let etype = entry.header().entry_type();
            if !etype.is_dir() && !etype.is_file() {
                continue;
            }
            let raw_path = entry.path()?.to_string_lossy().to_string();
            if raw_path.trim().is_empty() || raw_path.trim() == "." {
                continue;
            }
            let safe_rel = sanitize_relative_archive_path(&raw_path)?;
            let target = final_dest_dir.join(&safe_rel);

            if etype.is_dir() {
                fs::create_dir_all(&target)?;
                let _ = fs::set_permissions(&target, fs::Permissions::from_mode(0o700));
            } else if etype.is_file() {
                if let Some(p) = target.parent() {
                    fs::create_dir_all(p)?;
                }
                if target.exists() && target.is_file() {
                    let _ = fs::set_permissions(&target, fs::Permissions::from_mode(0o600));
                }
                let mut out_f = File::create(&target)?;
                std::io::copy(&mut entry, &mut out_f)?;
                let _ = fs::set_permissions(&target, fs::Permissions::from_mode(0o600));
                unpacked_count += 1;
            }
        }
        Ok(())
    })();

    let _ = fs::remove_file(&tmp_tar);
    unpack_res?;

    Ok((final_dest_dir, unpacked_count, ver.signature))
}

/// Lista las entradas internas de un `.sdrpack` cifrado **en memoria** sin extraer a disco.
pub fn list_sdrpack_entries(
    pack_path: &Path,
    dek: &DataKey,
    sk: &SigningKey,
) -> Result<ArchiveListing> {
    let ver = verify_container(pack_path, sk, Some(dek))?;
    if !ver.signature_valid {
        return Err(SandraError::BadPasskey);
    }

    let mut tar_bytes = Zeroizing::new(Vec::new());
    decrypt_container_to_writer(pack_path, &mut *tar_bytes, dek, sk, |_, _| {})?;

    let mut archive = tar::Archive::new(Cursor::new(tar_bytes.as_slice()));
    let mut entries = Vec::new();
    let mut total_uncompressed = 0u64;

    for entry_res in archive.entries()? {
        let entry = entry_res?;
        let raw_path = entry.path()?.to_string_lossy().to_string();
        let is_dir = entry.header().entry_type().is_dir();
        let size = entry.header().size().unwrap_or(0);
        total_uncompressed += size;

        let name = Path::new(&raw_path)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&raw_path)
            .to_string();
        let ext = Path::new(&raw_path)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        entries.push(ArchiveEntryInfo {
            path: raw_path,
            name,
            is_dir,
            compressed_bytes: size,
            uncompressed_bytes: size,
            crc32_hex: None,
            compression_method: "zstd+xchacha20".to_string(),
            kind: classify_kind(&ext, "generic", is_dir),
        });
    }

    Ok(ArchiveListing {
        archive_path: pack_path.to_string_lossy().to_string(),
        format: "sdrpack".to_string(),
        total_entries: entries.len(),
        total_uncompressed_bytes: total_uncompressed,
        signature: Some(ver.signature),
        signature_valid: Some(true),
        entries,
    })
}

/// Extrae una única entrada de un `.sdrpack` en memoria (`Zeroizing<Vec<u8>>`).
pub fn read_sdrpack_entry_in_memory(
    pack_path: &Path,
    target_entry: &str,
    dek: &DataKey,
    sk: &SigningKey,
) -> Result<Zeroizing<Vec<u8>>> {
    let clean_target = sanitize_relative_archive_path(target_entry)?;
    let mut tar_bytes = Zeroizing::new(Vec::new());
    decrypt_container_to_writer(pack_path, &mut *tar_bytes, dek, sk, |_, _| {})?;

    let mut archive = tar::Archive::new(Cursor::new(tar_bytes.as_slice()));
    for entry_res in archive.entries()? {
        let mut entry = entry_res?;
        let raw_path = entry.path()?.to_string_lossy().to_string();
        if let Ok(clean_p) = sanitize_relative_archive_path(&raw_path) {
            if clean_p == clean_target {
                let mut buf = Zeroizing::new(Vec::new());
                entry.read_to_end(&mut buf)?;
                return Ok(buf);
            }
        }
    }
    Err(SandraError::Crypto(format!(
        "No se encontró la entrada '{target_entry}' dentro del contenedor."
    )))
}

// ============================================================================
// 2. Motor Inspector / Lector de Archivos .ZIP en Memoria (Stored / Deflate / Zstd)
// ============================================================================

const EOCD_SIG: u32 = 0x0605_4b50;
const CEN_SIG: u32 = 0x0201_4b50;
const LOC_SIG: u32 = 0x0403_4b50;

#[derive(Debug)]
struct RawZipEntry {
    info: ArchiveEntryInfo,
    method: u16,
    expected_crc32: u32,
    local_header_offset: usize,
}

fn read_u16_le(buf: &[u8], off: usize) -> Result<u16> {
    if off + 2 > buf.len() {
        return Err(SandraError::Crypto("ZIP truncado (u16)".to_string()));
    }
    Ok(u16::from_le_bytes([buf[off], buf[off + 1]]))
}

fn read_u32_le(buf: &[u8], off: usize) -> Result<u32> {
    if off + 4 > buf.len() {
        return Err(SandraError::Crypto("ZIP truncado (u32)".to_string()));
    }
    Ok(u32::from_le_bytes([
        buf[off],
        buf[off + 1],
        buf[off + 2],
        buf[off + 3],
    ]))
}

fn parse_zip_central_directory(data: &[u8]) -> Result<Vec<RawZipEntry>> {
    if data.len() < 22 {
        return Err(SandraError::Crypto("Archivo demasiado pequeño para ser un ZIP válido.".to_string()));
    }

    // Buscar End of Central Directory (EOCD) desde el final (máximo comentario 65535 B)
    let min_eocd_pos = data.len().saturating_sub(22 + 65535);
    let mut eocd_off = None;
    for pos in (min_eocd_pos..=data.len() - 22).rev() {
        if read_u32_le(data, pos)? == EOCD_SIG {
            eocd_off = Some(pos);
            break;
        }
    }
    let eocd = eocd_off.ok_or_else(|| {
        SandraError::Crypto("No se encontró el directorio central ZIP (EOCD).".to_string())
    })?;

    let total_entries = read_u16_le(data, eocd + 10)? as usize;
    let cd_size = read_u32_le(data, eocd + 12)? as usize;
    let cd_offset = read_u32_le(data, eocd + 16)? as usize;

    if cd_offset.saturating_add(cd_size) > data.len() {
        return Err(SandraError::Crypto("Directorio central ZIP fuera de rango.".to_string()));
    }

    let mut pos = cd_offset;
    let mut out = Vec::with_capacity(total_entries);

    for _ in 0..total_entries {
        if pos + 46 > data.len() || read_u32_le(data, pos)? != CEN_SIG {
            break;
        }
        let flags = read_u16_le(data, pos + 8)?;
        let method = read_u16_le(data, pos + 10)?;
        let crc = read_u32_le(data, pos + 16)?;
        let comp_size = read_u32_le(data, pos + 20)? as u64;
        let uncomp_size = read_u32_le(data, pos + 24)? as u64;
        let name_len = read_u16_le(data, pos + 28)? as usize;
        let extra_len = read_u16_le(data, pos + 30)? as usize;
        let comment_len = read_u16_le(data, pos + 32)? as usize;
        let local_off = read_u32_le(data, pos + 42)? as usize;

        let name_end = pos + 46 + name_len;
        if name_end > data.len() {
            return Err(SandraError::Crypto("Nombre de entrada ZIP truncado.".to_string()));
        }
        let raw_name = String::from_utf8_lossy(&data[pos + 46..name_end]).to_string();
        let is_dir = raw_name.ends_with('/');
        let trimmed = raw_name.trim_end_matches('/');
        let base_name = Path::new(trimmed)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(trimmed)
            .to_string();
        let ext = Path::new(trimmed)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        let encrypted_bit = (flags & 0x01) != 0;
        let method_name = if encrypted_bit {
            "zip-encrypted"
        } else {
            match method {
                0 => "stored",
                8 => "deflate",
                93 => "zstd",
                _ => "other",
            }
        };

        out.push(RawZipEntry {
            info: ArchiveEntryInfo {
                path: raw_name,
                name: base_name,
                is_dir,
                compressed_bytes: comp_size,
                uncompressed_bytes: uncomp_size,
                crc32_hex: Some(format!("{crc:08x}")),
                compression_method: method_name.to_string(),
                kind: classify_kind(&ext, "generic", is_dir),
            },
            method,
            expected_crc32: crc,
            local_header_offset: local_off,
        });

        pos = name_end + extra_len + comment_len;
    }

    Ok(out)
}

/// Lista el contenido de un `.zip` (incluso si tiene cabecera protegida `%SDRLCK1`) o de un `.sdrpack`.
pub fn list_archive(
    archive_path: &Path,
    dek: Option<&DataKey>,
    sk: Option<&SigningKey>,
) -> Result<ArchiveListing> {
    let ext = archive_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    // Si es un .sdrpack o contenedor %SDR v2 de carpeta
    if ext == "sdrpack" {
        let dk = dek.ok_or_else(|| {
            SandraError::Crypto("Desbloquea la bóveda para inspeccionar un contenedor .sdrpack".to_string())
        })?;
        let signing = sk.ok_or_else(|| {
            SandraError::Crypto("Falta llave de firma para inspeccionar .sdrpack".to_string())
        })?;
        return list_sdrpack_entries(archive_path, dk, signing);
    }

    let raw_bytes = Zeroizing::new(read_file_uncloaked_in_memory(archive_path, dek, sk)?);
    if raw_bytes.starts_with(crate::crypto::stream::SDR_CONTAINER_MAGIC) {
        let dk = dek.ok_or_else(|| {
            SandraError::Crypto("Desbloquea la bóveda para inspeccionar este contenedor .sdr".to_string())
        })?;
        let signing = sk.ok_or_else(|| {
            SandraError::Crypto("Falta llave de firma".to_string())
        })?;
        return list_sdrpack_entries(archive_path, dk, signing);
    }

    let parsed = parse_zip_central_directory(&raw_bytes)?;
    let total_uncomp: u64 = parsed.iter().map(|e| e.info.uncompressed_bytes).sum();
    let entries: Vec<ArchiveEntryInfo> = parsed.into_iter().map(|e| e.info).collect();

    Ok(ArchiveListing {
        archive_path: archive_path.to_string_lossy().to_string(),
        format: "zip".to_string(),
        total_entries: entries.len(),
        total_uncompressed_bytes: total_uncomp,
        signature: None,
        signature_valid: None,
        entries,
    })
}

/// Lee y descomprime en memoria una entrada específica de un `.zip` o `.sdrpack` verificando CRC32.
pub fn read_archive_entry_in_memory(
    archive_path: &Path,
    entry_path: &str,
    dek: Option<&DataKey>,
    sk: Option<&SigningKey>,
) -> Result<Zeroizing<Vec<u8>>> {
    let _ = sanitize_relative_archive_path(entry_path)?;
    let ext = archive_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    if ext == "sdrpack" {
        let dk = dek.ok_or_else(|| SandraError::Crypto("Bóveda bloqueada.".to_string()))?;
        let signing = sk.ok_or_else(|| SandraError::Crypto("Bóveda bloqueada.".to_string()))?;
        return read_sdrpack_entry_in_memory(archive_path, entry_path, dk, signing);
    }

    let data = Zeroizing::new(read_file_uncloaked_in_memory(archive_path, dek, sk)?);
    if data.starts_with(crate::crypto::stream::SDR_CONTAINER_MAGIC) {
        let dk = dek.ok_or_else(|| SandraError::Crypto("Bóveda bloqueada.".to_string()))?;
        let signing = sk.ok_or_else(|| SandraError::Crypto("Bóveda bloqueada.".to_string()))?;
        return read_sdrpack_entry_in_memory(archive_path, entry_path, dk, signing);
    }

    let entries = parse_zip_central_directory(&data)?;
    let target = entries
        .into_iter()
        .find(|e| e.info.path.trim_end_matches('/') == entry_path.trim_end_matches('/'))
        .ok_or_else(|| {
            SandraError::Crypto(format!("Entrada '{entry_path}' no encontrada en el ZIP."))
        })?;

    if target.info.is_dir {
        return Err(SandraError::Crypto("La entrada seleccionada es una carpeta.".to_string()));
    }
    if target.info.uncompressed_bytes > 64 * 1024 * 1024 {
        return Err(SandraError::Crypto(
            "La entrada supera el límite de previsualización en memoria (64 MiB).".to_string(),
        ));
    }

    let loc = target.local_header_offset;
    if loc + 30 > data.len() || read_u32_le(&data, loc)? != LOC_SIG {
        return Err(SandraError::Crypto("Cabecera local ZIP inválida.".to_string()));
    }
    let loc_name_len = read_u16_le(&data, loc + 26)? as usize;
    let loc_extra_len = read_u16_le(&data, loc + 28)? as usize;
    let data_start = loc + 30 + loc_name_len + loc_extra_len;
    let data_end = data_start + (target.info.compressed_bytes as usize);
    if data_end > data.len() {
        return Err(SandraError::Crypto("Datos comprimidos del ZIP truncados.".to_string()));
    }

    let comp_slice = &data[data_start..data_end];
    let out_bytes: Zeroizing<Vec<u8>> = match target.method {
        0 => Zeroizing::new(comp_slice.to_vec()),
        8 => {
            let mut dec = DeflateDecoder::new(comp_slice);
            let mut buf = Zeroizing::new(Vec::with_capacity(target.info.uncompressed_bytes as usize));
            dec.read_to_end(&mut buf)?;
            buf
        }
        93 => Zeroizing::new(
            zstd::decode_all(comp_slice)
                .map_err(|e| SandraError::Crypto(format!("Error Zstd en ZIP: {e}")))?,
        ),
        other => {
            return Err(SandraError::Crypto(format!(
                "Método de compresión ZIP no soportado en memoria (código {other})."
            )))
        }
    };

    let actual_crc = crc32fast::hash(&out_bytes);
    if actual_crc != target.expected_crc32 {
        return Err(SandraError::Crypto(
            "Fallo de integridad CRC32 al leer entrada del ZIP.".to_string(),
        ));
    }

    Ok(out_bytes)
}

// ============================================================================
// 3. Operaciones de Gran Volumen por Lote (Selectores + Patrones)
// ============================================================================

/// Modo de protección masiva en lote.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum BatchProtectMode {
    /// Cifra cada archivo coincidente en su propio contenedor `.sdr` firmado.
    EncryptEachSdr,
    /// Bloquea en `O(1)` la cabecera mágica (`%SDRLCK1`) de cada archivo coincidente.
    LockHeadersOnly,
}

/// Ejecuta una operación masiva sobre todos los archivos que coincidan con `query`.
pub fn execute_batch_protection<F>(
    query: &ScanQuery,
    mode: BatchProtectMode,
    delete_originals: bool,
    dek: &DataKey,
    sk: &SigningKey,
    mut on_item_progress: F,
) -> Result<BatchOperationSummary>
where
    F: FnMut(usize, usize, &str),
{
    let mut scan_q = query.clone();
    scan_q.include_dirs = false;
    let (_root, matches) = scan_directory(&scan_q, Some(dek), Some(sk))?;

    let total = matches.len();
    let mut succeeded = 0usize;
    let mut failed = 0usize;
    let mut total_bytes = 0u64;
    let mut outputs = Vec::new();
    let mut signatures = Vec::new();
    let mut errors = Vec::new();

    for (idx, item) in matches.iter().enumerate() {
        on_item_progress(idx + 1, total, &item.name);
        let src = PathBuf::from(&item.path);

        match mode {
            BatchProtectMode::EncryptEachSdr => {
                if item.extension == "sdr" || item.extension == "sdrpack" {
                    continue;
                }
                let out_path = PathBuf::from(format!("{}.sdr", item.path));
                match encrypt_file_streaming(&src, &out_path, dek, sk, true, None, |_, _| {}) {
                    Ok(rep) => {
                        succeeded += 1;
                        total_bytes += rep.original_bytes;
                        outputs.push(rep.output_path);
                        signatures.push(rep.signature);
                        if delete_originals {
                            let _ = fs::remove_file(&src);
                        }
                    }
                    Err(e) => {
                        failed += 1;
                        errors.push(format!("{}: {e}", item.name));
                    }
                }
            }
            BatchProtectMode::LockHeadersOnly => {
                match lock_file_header(&src, dek, sk) {
                    Ok(ins) => {
                        succeeded += 1;
                        total_bytes += ins.file_size;
                        outputs.push(ins.path);
                        if let Some(sig) = ins.signature {
                            signatures.push(sig);
                        }
                    }
                    Err(e) => {
                        failed += 1;
                        errors.push(format!("{}: {e}", item.name));
                    }
                }
            }
        }
    }

    Ok(BatchOperationSummary {
        operation: match mode {
            BatchProtectMode::EncryptEachSdr => "encrypt_each_sdr".to_string(),
            BatchProtectMode::LockHeadersOnly => "lock_headers_only".to_string(),
        },
        processed: total,
        succeeded,
        failed,
        total_bytes,
        outputs,
        signatures,
        errors,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::DeflateEncoder, Compression};
    use std::io::Write;

    /// Construye un archivo .zip estándar (con 1 entrada Deflate) para probar el inspector en memoria.
    fn build_sample_zip(entry_name: &str, content: &[u8]) -> Vec<u8> {
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
        enc.write_all(content).unwrap();
        let comp = enc.finish().unwrap();
        let crc = crc32fast::hash(content);
        let name_b = entry_name.as_bytes();

        let mut zip = Vec::new();
        // Local File Header
        zip.extend_from_slice(&LOC_SIG.to_le_bytes());
        zip.extend_from_slice(&20u16.to_le_bytes()); // version needed
        zip.extend_from_slice(&0u16.to_le_bytes()); // flags
        zip.extend_from_slice(&8u16.to_le_bytes()); // method = deflate
        zip.extend_from_slice(&0u16.to_le_bytes()); // time
        zip.extend_from_slice(&0u16.to_le_bytes()); // date
        zip.extend_from_slice(&crc.to_le_bytes());
        zip.extend_from_slice(&(comp.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(content.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(name_b.len() as u16).to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes()); // extra len
        zip.extend_from_slice(name_b);
        zip.extend_from_slice(&comp);

        let cd_offset = zip.len() as u32;
        // Central Directory Header
        zip.extend_from_slice(&CEN_SIG.to_le_bytes());
        zip.extend_from_slice(&20u16.to_le_bytes());
        zip.extend_from_slice(&20u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&8u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&crc.to_le_bytes());
        zip.extend_from_slice(&(comp.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(content.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(name_b.len() as u16).to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u32.to_le_bytes());
        zip.extend_from_slice(&0u32.to_le_bytes()); // local offset 0
        zip.extend_from_slice(name_b);
        let cd_size = (zip.len() as u32) - cd_offset;

        // EOCD
        zip.extend_from_slice(&EOCD_SIG.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&1u16.to_le_bytes());
        zip.extend_from_slice(&1u16.to_le_bytes());
        zip.extend_from_slice(&cd_size.to_le_bytes());
        zip.extend_from_slice(&cd_offset.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip
    }

    #[test]
    fn carpeta_completa_sdrpack_listado_y_extraccion() {
        let dek = DataKey::new([44u8; 32]);
        let sk = SigningKey::derive(&dek);

        let base = std::env::temp_dir().join(format!("sdr_pack_it_{}", std::process::id()));
        let src_dir = base.join("origen");
        let sub_dir = src_dir.join("contratos");
        let pack_file = base.join("respaldo.sdrpack");
        let out_dir = base.join("restaurado");

        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&sub_dir).unwrap();
        fs::write(src_dir.join("readme.txt"), b"confidencial raiz").unwrap();
        fs::write(sub_dir.join("acta.pdf"), b"%PDF-1.7\nacta firmada\n%%EOF").unwrap();

        let rep = protect_folder_to_sdrpack(&src_dir, &pack_file, &dek, &sk, None, |_, _| {}).unwrap();
        assert!(rep.is_folder);
        assert!(rep.signature.starts_with("sdr_sig_"));

        // Listar en memoria sin extraer a disco
        let listing = list_archive(&pack_file, Some(&dek), Some(&sk)).unwrap();
        assert_eq!(listing.format, "sdrpack");
        assert!(listing.entries.iter().any(|e| e.path.ends_with("acta.pdf")));

        // Leer una entrada individual en memoria
        let mem_acta =
            read_archive_entry_in_memory(&pack_file, "contratos/acta.pdf", Some(&dek), Some(&sk))
                .unwrap();
        assert_eq!(&*mem_acta, b"%PDF-1.7\nacta firmada\n%%EOF");

        // Desempaquetar carpeta completa
        let (_, count, _) =
            unprotect_sdrpack_to_folder(&pack_file, &out_dir, &dek, &sk, |_, _| {}).unwrap();
        assert_eq!(count, 2);
        assert_eq!(
            fs::read(out_dir.join("contratos/acta.pdf")).unwrap(),
            b"%PDF-1.7\nacta firmada\n%%EOF"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn inspector_zip_en_memoria_y_con_cabecera_bloqueada() {
        let dek = DataKey::new([77u8; 32]);
        let sk = SigningKey::derive(&dek);

        let zip_path = std::env::temp_dir().join(format!("sdr_zip_{}.zip", std::process::id()));
        let content = b"Documento interno dentro del ZIP comprimido con Deflate";
        let zip_bytes = build_sample_zip("docs/interno.txt", content);
        fs::write(&zip_path, &zip_bytes).unwrap();

        // Bloqueamos cabecera del ZIP con HeaderGuard (%SDRLCK1) y aun así Sandra puede listarlo y leerlo en memoria
        lock_file_header(&zip_path, &dek, &sk).unwrap();

        let listing = list_archive(&zip_path, Some(&dek), Some(&sk)).unwrap();
        assert_eq!(listing.total_entries, 1);
        assert_eq!(listing.entries[0].path, "docs/interno.txt");

        let extracted =
            read_archive_entry_in_memory(&zip_path, "docs/interno.txt", Some(&dek), Some(&sk))
                .unwrap();
        assert_eq!(&*extracted, content);

        let _ = fs::remove_file(&zip_path);
    }
}
