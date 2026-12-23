//! Motor de cifrado en streaming por bloques (`%SDR\x02`) con firma única `sdr_sig_`.
//!
//! Diseñado para operaciones de gran volumen (documentos pesados, contenedores `.zip`,
//! carpetas empaquetadas `.sdrpack`) manteniendo huella de memoria constante (< 4 MiB)
//! y verificación criptográfica de integridad/origen **antes** de desencriptar a disco.

use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    XChaCha20Poly1305, XNonce,
};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::constants::NONCE_LEN;
use crate::crypto::base62::encode_base62;
use crate::crypto::signing::constant_time_eq;
use crate::domain::keys::{DataKey, SigningKey};
use crate::error::{Result, SandraError};

type HmacSha256 = Hmac<Sha256>;

/// Magic bytes del contenedor de streaming Sandra v2.
pub const SDR_CONTAINER_MAGIC: &[u8; 5] = b"%SDR\x02";

/// Magic bytes del trailer de certificación al final del contenedor.
pub const SDR_TRAILER_MAGIC: &[u8; 8] = b"SDR2END!";

/// Prefijo público de firma única de documento/contenedor (`sdr_sig_` + 32 chars Base62 = 40 bytes).
pub const SDR_DOC_SIG_PREFIX: &str = "sdr_sig_";
pub const SDR_DOC_SIG_BODY_LEN: usize = 32;
pub const SDR_DOC_SIG_TOTAL_LEN: usize = 8 + SDR_DOC_SIG_BODY_LEN;

/// Tamaño fijo del trailer en bytes:
/// 8 (magic) + 8 (total_chunks) + 8 (total_plain_bytes) + 32 (merkle_root) + 40 (sdr_sig_) = 96 bytes.
pub const SDR_TRAILER_LEN: usize = 8 + 8 + 8 + 32 + SDR_DOC_SIG_TOTAL_LEN;

/// Tamaño por defecto de cada bloque en streaming (256 KiB).
pub const DEFAULT_CHUNK_SIZE: u32 = 256 * 1024;

/// Flags de contenedor.
pub const FLAG_ZSTD: u8 = 0b0000_0001;
pub const FLAG_FOLDER_PACK: u8 = 0b0000_0010;

/// Metadatos cifrados en la cabecera del contenedor `.sdr` / `.sdrpack`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContainerMetadata {
    pub original_name: String,
    pub kind: String,
    pub original_size: u64,
    pub is_folder: bool,
    pub entry_count: usize,
    pub created_at: String,
    pub note: Option<String>,
}

/// Resultado certificado tras cifrar un archivo o contenedor en streaming.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProtectedContainerReport {
    pub output_path: String,
    pub file_uuid: String,
    pub signature: String,
    pub merkle_root_hex: String,
    pub total_chunks: u64,
    pub original_bytes: u64,
    pub encrypted_bytes: u64,
    pub compressed_zstd: bool,
    pub is_folder: bool,
}

/// Resultado de verificación criptográfica de firma única (`verify_container`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContainerVerification {
    pub valid_format: bool,
    pub signature_valid: bool,
    pub merkle_valid: bool,
    pub signature: String,
    pub file_uuid: String,
    pub total_chunks: u64,
    pub original_bytes: u64,
    pub compressed_zstd: bool,
    pub is_folder: bool,
    pub metadata: Option<ContainerMetadata>,
}

/// Deriva una sub-llave de 32 bytes exclusiva para un contenedor específico usando HKDF-SHA256.
fn derive_file_subkey(
    dek: &DataKey,
    file_salt: &[u8; 16],
    file_uuid: &[u8; 16],
) -> Result<Zeroizing<[u8; 32]>> {
    let hk = Hkdf::<Sha256>::new(Some(file_salt), dek.as_bytes());
    let mut info = Vec::with_capacity(34);
    info.extend_from_slice(b"SANDRA_STREAM_SUBKEY_V2:");
    info.extend_from_slice(file_uuid);

    let mut out = Zeroizing::new([0u8; 32]);
    hk.expand(&info, out.as_mut())
        .map_err(|_| SandraError::Crypto("Error expandiendo sub-llave HKDF".to_string()))?;
    Ok(out)
}

/// Calcula la firma única `sdr_sig_<32_base62>` sobre cabecera + raíz Merkle + métricas.
pub fn compute_container_signature(
    sk: &SigningKey,
    header_hash: &[u8; 32],
    merkle_root: &[u8; 32],
    total_chunks: u64,
    total_plain_bytes: u64,
) -> String {
    let mut mac =
        <HmacSha256 as Mac>::new_from_slice(sk.raw()).expect("HMAC acepta llave de 32 bytes");
    mac.update(b"SANDRA_CONTAINER_SIG_V2:");
    mac.update(header_hash);
    mac.update(merkle_root);
    mac.update(&total_chunks.to_le_bytes());
    mac.update(&total_plain_bytes.to_le_bytes());
    let raw = mac.finalize().into_bytes();
    let encoded = encode_base62(&raw, SDR_DOC_SIG_BODY_LEN);
    format!("{SDR_DOC_SIG_PREFIX}{encoded}")
}

/// Construye el AAD de la cabecera autenticada.
fn build_meta_aad(flags: u8, chunk_size: u32, uuid: &[u8; 16], salt: &[u8; 16]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(48);
    aad.extend_from_slice(b"SDR2_META:");
    aad.push(flags);
    aad.extend_from_slice(&chunk_size.to_le_bytes());
    aad.extend_from_slice(uuid);
    aad.extend_from_slice(salt);
    aad
}

/// Construye el AAD de cada bloque de datos para impedir reordenamiento o truncamiento.
fn build_chunk_aad(uuid: &[u8; 16], chunk_idx: u64, is_final: bool) -> [u8; 35] {
    let mut aad = [0u8; 35];
    aad[..10].copy_from_slice(b"SDR2_CHNK:");
    aad[10..26].copy_from_slice(uuid);
    aad[26..34].copy_from_slice(&chunk_idx.to_le_bytes());
    aad[34] = if is_final { 0xFF } else { 0x00 };
    aad
}

/// Cifra cualquier flujo `Read` hacia un archivo contenedor `.sdr` / `.sdrpack` con firma única.
pub fn encrypt_reader_to_container<R, F>(
    mut reader: R,
    out_path: &Path,
    dek: &DataKey,
    sk: &SigningKey,
    metadata: &ContainerMetadata,
    compress_zstd: bool,
    mut on_progress: F,
) -> Result<ProtectedContainerReport>
where
    R: Read,
    F: FnMut(u64, u64),
{
    let uuid_val = Uuid::new_v4();
    let file_uuid = *uuid_val.as_bytes();
    let mut file_salt = [0u8; 16];
    OsRng.fill_bytes(&mut file_salt);

    let subkey = derive_file_subkey(dek, &file_salt, &file_uuid)?;
    let cipher = XChaCha20Poly1305::new((&*subkey).into());

    let mut flags: u8 = 0;
    if compress_zstd {
        flags |= FLAG_ZSTD;
    }
    if metadata.is_folder {
        flags |= FLAG_FOLDER_PACK;
    }
    let chunk_size = DEFAULT_CHUNK_SIZE;

    let meta_json = Zeroizing::new(serde_json::to_vec(metadata)?);
    let mut meta_nonce = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut meta_nonce);
    let meta_aad = build_meta_aad(flags, chunk_size, &file_uuid, &file_salt);

    let meta_ct = cipher
        .encrypt(
            XNonce::from_slice(&meta_nonce),
            Payload {
                msg: meta_json.as_slice(),
                aad: &meta_aad,
            },
        )
        .map_err(|_| SandraError::Crypto("Fallo cifrando metadatos de cabecera".to_string()))?;

    let tmp_name = format!(
        ".{}.sdr-{}.part",
        out_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("out"),
        uuid_val
    );
    let tmp_path = out_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .join(tmp_name);
    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }

    let raw_file = File::create(&tmp_path)?;
    let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
    let mut writer = BufWriter::with_capacity(chunk_size as usize * 2, raw_file);

    // 1. Escribir y hashear cabecera pública + metadatos cifrados
    let mut header_hasher = Sha256::new();
    let meta_len = meta_ct.len() as u32;

    writer.write_all(SDR_CONTAINER_MAGIC)?;
    writer.write_all(&[flags])?;
    writer.write_all(&chunk_size.to_le_bytes())?;
    writer.write_all(&file_uuid)?;
    writer.write_all(&file_salt)?;
    writer.write_all(&meta_len.to_le_bytes())?;
    writer.write_all(&meta_nonce)?;
    writer.write_all(&meta_ct)?;

    header_hasher.update(SDR_CONTAINER_MAGIC);
    header_hasher.update([flags]);
    header_hasher.update(chunk_size.to_le_bytes());
    header_hasher.update(file_uuid);
    header_hasher.update(file_salt);
    header_hasher.update(meta_len.to_le_bytes());
    header_hasher.update(meta_nonce);
    header_hasher.update(&meta_ct);
    let header_hash: [u8; 32] = header_hasher.finalize().into();

    // 2. Streaming por bloques con lookahead para marcar con exactitud el bloque final
    let mut buf_cur = Zeroizing::new(vec![0u8; chunk_size as usize]);
    let mut buf_next = Zeroizing::new(vec![0u8; chunk_size as usize]);
    let mut cur_len = read_full_chunk(&mut reader, &mut buf_cur)?;

    let mut merkle_chain = [0u8; 32];
    let mut chunk_idx: u64 = 0;
    let mut total_plain_bytes: u64 = 0;
    let expected_total = metadata.original_size;

    loop {
        let next_len = if cur_len > 0 {
            read_full_chunk(&mut reader, &mut buf_next)?
        } else {
            0
        };
        let is_final = next_len == 0;

        let plain_slice = &buf_cur[..cur_len];
        total_plain_bytes += cur_len as u64;

        let to_encrypt: Zeroizing<Vec<u8>> = if compress_zstd && !plain_slice.is_empty() {
            Zeroizing::new(
                zstd::encode_all(plain_slice, 3)
                    .map_err(|e| SandraError::Crypto(format!("Error compresión Zstd: {e}")))?,
            )
        } else {
            Zeroizing::new(plain_slice.to_vec())
        };

        let mut chunk_nonce = [0u8; NONCE_LEN];
        OsRng.fill_bytes(&mut chunk_nonce);
        let aad = build_chunk_aad(&file_uuid, chunk_idx, is_final);

        let ct = cipher
            .encrypt(
                XNonce::from_slice(&chunk_nonce),
                Payload {
                    msg: to_encrypt.as_slice(),
                    aad: &aad,
                },
            )
            .map_err(|_| SandraError::Crypto("Fallo cifrando bloque en streaming".to_string()))?;

        let ct_len = ct.len() as u32;
        writer.write_all(&ct_len.to_le_bytes())?;
        writer.write_all(&chunk_nonce)?;
        writer.write_all(&ct)?;

        // Encadenamiento Merkle sobre el bloque cifrado
        let mut step_hasher = Sha256::new();
        step_hasher.update(merkle_chain);
        step_hasher.update(chunk_idx.to_le_bytes());
        step_hasher.update([if is_final { 0xFF } else { 0x00 }]);
        step_hasher.update(ct_len.to_le_bytes());
        step_hasher.update(chunk_nonce);
        step_hasher.update(&ct);
        merkle_chain = step_hasher.finalize().into();

        chunk_idx += 1;
        on_progress(total_plain_bytes, expected_total.max(total_plain_bytes));

        if is_final {
            break;
        }

        std::mem::swap(&mut buf_cur, &mut buf_next);
        cur_len = next_len;
    }

    // 3. Escribir Trailer de certificación con Firma Única sdr_sig_
    let signature = compute_container_signature(
        sk,
        &header_hash,
        &merkle_chain,
        chunk_idx,
        total_plain_bytes,
    );
    debug_assert_eq!(signature.len(), SDR_DOC_SIG_TOTAL_LEN);

    writer.write_all(SDR_TRAILER_MAGIC)?;
    writer.write_all(&chunk_idx.to_le_bytes())?;
    writer.write_all(&total_plain_bytes.to_le_bytes())?;
    writer.write_all(&merkle_chain)?;
    writer.write_all(signature.as_bytes())?;
    writer.flush()?;
    drop(writer);

    if out_path.exists() && out_path.is_file() {
        let _ = fs::set_permissions(out_path, fs::Permissions::from_mode(0o600));
    }
    if let Err(e) = fs::rename(&tmp_path, out_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(SandraError::Io(e));
    }
    let _ = fs::set_permissions(out_path, fs::Permissions::from_mode(0o600));
    let encrypted_bytes = fs::metadata(out_path)?.len();

    Ok(ProtectedContainerReport {
        output_path: out_path.to_string_lossy().to_string(),
        file_uuid: uuid_val.to_string(),
        signature,
        merkle_root_hex: hex::encode(merkle_chain),
        total_chunks: chunk_idx,
        original_bytes: total_plain_bytes,
        encrypted_bytes,
        compressed_zstd: compress_zstd,
        is_folder: metadata.is_folder,
    })
}

/// Cifra un archivo local en streaming generando un contenedor `.sdr` firmado.
pub fn encrypt_file_streaming<F>(
    src_path: &Path,
    out_path: &Path,
    dek: &DataKey,
    sk: &SigningKey,
    compress_zstd: bool,
    note: Option<String>,
    on_progress: F,
) -> Result<ProtectedContainerReport>
where
    F: FnMut(u64, u64),
{
    if !src_path.is_file() {
        return Err(SandraError::Crypto(format!(
            "No existe el archivo origen '{}'",
            src_path.display()
        )));
    }
    let meta_fs = fs::metadata(src_path)?;
    let original_name = src_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("documento.bin")
        .to_string();
    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("bin")
        .to_ascii_lowercase();

    let meta = ContainerMetadata {
        original_name,
        kind: ext,
        original_size: meta_fs.len(),
        is_folder: false,
        entry_count: 1,
        created_at: chrono::Utc::now().to_rfc3339(),
        note,
    };

    let reader = BufReader::with_capacity(DEFAULT_CHUNK_SIZE as usize, File::open(src_path)?);
    encrypt_reader_to_container(reader, out_path, dek, sk, &meta, compress_zstd, on_progress)
}

/// Cabecera parseada internamente para verificación y descifrado.
struct ParsedContainerHeader {
    flags: u8,
    chunk_size: u32,
    file_uuid: [u8; 16],
    file_salt: [u8; 16],
    meta_nonce: [u8; NONCE_LEN],
    meta_ct: Vec<u8>,
    header_hash: [u8; 32],
    chunks_start_offset: u64,
}

fn read_container_header(reader: &mut BufReader<File>) -> Result<ParsedContainerHeader> {
    let mut magic = [0u8; 5];
    reader.read_exact(&mut magic)?;
    if &magic != SDR_CONTAINER_MAGIC {
        return Err(SandraError::Crypto(
            "El archivo no tiene cabecera de contenedor Sandra (%SDR v2).".to_string(),
        ));
    }

    let mut flag_buf = [0u8; 1];
    reader.read_exact(&mut flag_buf)?;
    let flags = flag_buf[0];

    let mut cs_buf = [0u8; 4];
    reader.read_exact(&mut cs_buf)?;
    let chunk_size = u32::from_le_bytes(cs_buf);
    if chunk_size == 0 || chunk_size > 64 * 1024 * 1024 {
        return Err(SandraError::Crypto("Tamaño de bloque inválido en cabecera.".to_string()));
    }

    let mut file_uuid = [0u8; 16];
    let mut file_salt = [0u8; 16];
    reader.read_exact(&mut file_uuid)?;
    reader.read_exact(&mut file_salt)?;

    let mut ml_buf = [0u8; 4];
    reader.read_exact(&mut ml_buf)?;
    let meta_len = u32::from_le_bytes(ml_buf) as usize;
    if meta_len > 1024 * 1024 {
        return Err(SandraError::Crypto("Metadatos de cabecera exceden límite seguro.".to_string()));
    }

    let mut meta_nonce = [0u8; NONCE_LEN];
    reader.read_exact(&mut meta_nonce)?;
    let mut meta_ct = vec![0u8; meta_len];
    reader.read_exact(&mut meta_ct)?;

    let mut header_hasher = Sha256::new();
    header_hasher.update(magic);
    header_hasher.update([flags]);
    header_hasher.update(cs_buf);
    header_hasher.update(file_uuid);
    header_hasher.update(file_salt);
    header_hasher.update(ml_buf);
    header_hasher.update(meta_nonce);
    header_hasher.update(&meta_ct);

    let chunks_start_offset = reader.stream_position()?;

    Ok(ParsedContainerHeader {
        flags,
        chunk_size,
        file_uuid,
        file_salt,
        meta_nonce,
        meta_ct,
        header_hash: header_hasher.finalize().into(),
        chunks_start_offset,
    })
}

/// Verifica la firma única `sdr_sig_` y la cadena Merkle de todos los bloques **sin desencriptar datos**.
/// Si se provee `dek`, también descifra y devuelve los metadatos de cabecera.
pub fn verify_container(
    container_path: &Path,
    sk: &SigningKey,
    dek: Option<&DataKey>,
) -> Result<ContainerVerification> {
    let file_len = fs::metadata(container_path)?.len();
    if file_len < (5 + 1 + 4 + 16 + 16 + 4 + NONCE_LEN + SDR_TRAILER_LEN) as u64 {
        return Err(SandraError::Crypto("Contenedor truncado o demasiado pequeño.".to_string()));
    }

    let mut reader = BufReader::new(File::open(container_path)?);
    let hdr = read_container_header(&mut reader)?;

    // Leer el trailer desde el final
    let chunks_end_offset = file_len - SDR_TRAILER_LEN as u64;
    reader.seek(SeekFrom::Start(chunks_end_offset))?;

    let mut tr_magic = [0u8; 8];
    reader.read_exact(&mut tr_magic)?;
    if &tr_magic != SDR_TRAILER_MAGIC {
        return Err(SandraError::Crypto("Trailer de certificación ausente o corrupto.".to_string()));
    }

    let mut u64_buf = [0u8; 8];
    reader.read_exact(&mut u64_buf)?;
    let expected_chunks = u64::from_le_bytes(u64_buf);
    reader.read_exact(&mut u64_buf)?;
    let total_plain_bytes = u64::from_le_bytes(u64_buf);

    let mut expected_merkle = [0u8; 32];
    reader.read_exact(&mut expected_merkle)?;

    let mut sig_bytes = [0u8; SDR_DOC_SIG_TOTAL_LEN];
    reader.read_exact(&mut sig_bytes)?;
    let stored_sig = String::from_utf8_lossy(&sig_bytes).to_string();

    // Recorrer bloques cifrados verificando la raíz Merkle sin seeks intermedios
    reader.seek(SeekFrom::Start(hdr.chunks_start_offset))?;
    let mut merkle_chain = [0u8; 32];
    let mut consumed_bytes: u64 = 0;
    let expected_stream_bytes = chunks_end_offset.saturating_sub(hdr.chunks_start_offset);

    for idx in 0..expected_chunks {
        let mut len_buf = [0u8; 4];
        reader.read_exact(&mut len_buf)?;
        let ct_len = u32::from_le_bytes(len_buf) as usize;
        if ct_len > (hdr.chunk_size as usize) * 2 + 4096 {
            return Err(SandraError::Crypto("Longitud de bloque cifrado corrupta.".to_string()));
        }

        let mut chunk_nonce = [0u8; NONCE_LEN];
        reader.read_exact(&mut chunk_nonce)?;
        let mut ct = vec![0u8; ct_len];
        reader.read_exact(&mut ct)?;

        consumed_bytes += 4 + (NONCE_LEN as u64) + (ct_len as u64);

        let is_final = idx + 1 == expected_chunks;
        let mut step_hasher = Sha256::new();
        step_hasher.update(merkle_chain);
        step_hasher.update(idx.to_le_bytes());
        step_hasher.update([if is_final { 0xFF } else { 0x00 }]);
        step_hasher.update(len_buf);
        step_hasher.update(chunk_nonce);
        step_hasher.update(&ct);
        merkle_chain = step_hasher.finalize().into();
    }

    let merkle_valid = consumed_bytes == expected_stream_bytes
        && constant_time_eq(&merkle_chain, &expected_merkle);
    let expected_sig = compute_container_signature(
        sk,
        &hdr.header_hash,
        &expected_merkle,
        expected_chunks,
        total_plain_bytes,
    );
    let signature_valid = merkle_valid && constant_time_eq(stored_sig.as_bytes(), expected_sig.as_bytes());

    let metadata = if let (true, Some(dk)) = (signature_valid, dek) {
        let subkey = derive_file_subkey(dk, &hdr.file_salt, &hdr.file_uuid)?;
        let cipher = XChaCha20Poly1305::new((&*subkey).into());
        let meta_aad = build_meta_aad(hdr.flags, hdr.chunk_size, &hdr.file_uuid, &hdr.file_salt);
        if let Ok(plain_meta) = cipher.decrypt(
            XNonce::from_slice(&hdr.meta_nonce),
            Payload {
                msg: &hdr.meta_ct,
                aad: &meta_aad,
            },
        ) {
            serde_json::from_slice::<ContainerMetadata>(&plain_meta).ok()
        } else {
            None
        }
    } else {
        None
    };

    Ok(ContainerVerification {
        valid_format: true,
        signature_valid,
        merkle_valid,
        signature: stored_sig,
        file_uuid: Uuid::from_bytes(hdr.file_uuid).to_string(),
        total_chunks: expected_chunks,
        original_bytes: total_plain_bytes,
        compressed_zstd: (hdr.flags & FLAG_ZSTD) != 0,
        is_folder: (hdr.flags & FLAG_FOLDER_PACK) != 0,
        metadata,
    })
}

/// Verifica la firma única y descifra en streaming un contenedor `.sdr`/`.sdrpack` hacia cualquier `Write`.
pub fn decrypt_container_to_writer<W, F>(
    container_path: &Path,
    mut writer: W,
    dek: &DataKey,
    sk: &SigningKey,
    mut on_progress: F,
) -> Result<(ContainerMetadata, ContainerVerification)>
where
    W: Write,
    F: FnMut(u64, u64),
{
    // Paso 1: Zero-Trust — validar firma única y cadena Merkle ANTES de emitir un solo byte plano
    let verification = verify_container(container_path, sk, Some(dek))?;
    if !verification.merkle_valid || !verification.signature_valid {
        return Err(SandraError::BadPasskey);
    }
    let metadata = verification.metadata.clone().ok_or_else(|| {
        SandraError::Crypto("No se pudieron autenticar los metadatos del contenedor.".to_string())
    })?;

    let mut reader = BufReader::with_capacity(DEFAULT_CHUNK_SIZE as usize * 2, File::open(container_path)?);
    let hdr = read_container_header(&mut reader)?;
    let subkey = derive_file_subkey(dek, &hdr.file_salt, &hdr.file_uuid)?;
    let cipher = XChaCha20Poly1305::new((&*subkey).into());
    let compressed = (hdr.flags & FLAG_ZSTD) != 0;

    let mut written_bytes: u64 = 0;

    for idx in 0..verification.total_chunks {
        let mut len_buf = [0u8; 4];
        reader.read_exact(&mut len_buf)?;
        let ct_len = u32::from_le_bytes(len_buf) as usize;

        let mut chunk_nonce = [0u8; NONCE_LEN];
        reader.read_exact(&mut chunk_nonce)?;
        let mut ct = vec![0u8; ct_len];
        reader.read_exact(&mut ct)?;

        let is_final = idx + 1 == verification.total_chunks;
        let aad = build_chunk_aad(&hdr.file_uuid, idx, is_final);

        let decrypted = Zeroizing::new(
            cipher
                .decrypt(
                    XNonce::from_slice(&chunk_nonce),
                    Payload { msg: &ct, aad: &aad },
                )
                .map_err(|_| SandraError::BadPasskey)?,
        );

        if compressed && !decrypted.is_empty() {
            let decompressed = Zeroizing::new(
                zstd::decode_all(decrypted.as_slice())
                    .map_err(|e| SandraError::Crypto(format!("Error descomprimiendo Zstd: {e}")))?,
            );
            writer.write_all(&decompressed)?;
            written_bytes += decompressed.len() as u64;
        } else {
            writer.write_all(&decrypted)?;
            written_bytes += decrypted.len() as u64;
        }

        on_progress(written_bytes, verification.original_bytes.max(written_bytes));
    }

    writer.flush()?;
    Ok((metadata, verification))
}

/// Descifra en streaming un contenedor `.sdr` hacia un archivo en disco con permisos `0600`.
pub fn decrypt_container_to_file<F>(
    container_path: &Path,
    dest_path: Option<&Path>,
    dek: &DataKey,
    sk: &SigningKey,
    on_progress: F,
) -> Result<(std::path::PathBuf, ContainerMetadata, ContainerVerification)>
where
    F: FnMut(u64, u64),
{
    let ver = verify_container(container_path, sk, Some(dek))?;
    if !ver.signature_valid {
        return Err(SandraError::BadPasskey);
    }
    let meta = ver
        .metadata
        .ok_or_else(|| SandraError::Crypto("Metadatos inválidos".to_string()))?;

    let mut final_dest = match dest_path {
        Some(p) => p.to_path_buf(),
        None => container_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(&meta.original_name),
    };

    // Evitar colisión si el destino coincide con una carpeta existente o con el propio contenedor .sdr
    if final_dest.is_dir() || final_dest == container_path {
        let stem = Path::new(&meta.original_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("restaurado");
        let ext = Path::new(&meta.original_name)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("");
        let alt_name = if ext.is_empty() {
            format!("{stem}_restaurado")
        } else {
            format!("{stem}_restaurado.{ext}")
        };
        final_dest = container_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(alt_name);
    }

    if let Some(parent) = final_dest.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }

    let tmp_name = format!(
        ".{}.sdrdec-{}.part",
        final_dest
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("dec"),
        Uuid::new_v4()
    );
    let tmp_out = final_dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .join(tmp_name);

    let out_file = File::create(&tmp_out)?;
    let _ = fs::set_permissions(&tmp_out, fs::Permissions::from_mode(0o600));
    let writer = BufWriter::with_capacity(DEFAULT_CHUNK_SIZE as usize * 2, out_file);

    let (meta_out, ver_out) = match decrypt_container_to_writer(container_path, writer, dek, sk, on_progress) {
        Ok(res) => res,
        Err(e) => {
            let _ = fs::remove_file(&tmp_out);
            return Err(e);
        }
    };

    // Si ya existe un archivo previo en el destino (ej. solo lectura 0444), asegurar permisos de escritura antes de reemplazar
    if final_dest.exists() && final_dest.is_file() {
        let _ = fs::set_permissions(&final_dest, fs::Permissions::from_mode(0o600));
    }

    if let Err(e) = fs::rename(&tmp_out, &final_dest) {
        let _ = fs::remove_file(&tmp_out);
        return Err(SandraError::Io(e));
    }
    let _ = fs::set_permissions(&final_dest, fs::Permissions::from_mode(0o600));

    Ok((final_dest, meta_out, ver_out))
}

/// Lee hasta llenar `buf` o llegar a EOF.
fn read_full_chunk<R: Read>(reader: &mut R, buf: &mut [u8]) -> Result<usize> {
    let mut total = 0;
    while total < buf.len() {
        match reader.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(SandraError::Io(e)),
        }
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streaming_multi_chunk_y_verificacion_firma_unica() {
        let dek = DataKey::new([21u8; 32]);
        let sk = SigningKey::derive(&dek);

        let dir = std::env::temp_dir();
        let src = dir.join(format!("sdr_stream_src_{}.bin", std::process::id()));
        let enc = dir.join(format!("sdr_stream_enc_{}.sdr", std::process::id()));
        let dec = dir.join(format!("sdr_stream_dec_{}.bin", std::process::id()));

        // 650 KiB -> fuerza 3 chunks de 256 KiB
        let payload: Vec<u8> = (0..(650 * 1024)).map(|i| ((i * 31) % 251) as u8).collect();
        fs::write(&src, &payload).unwrap();

        let report =
            encrypt_file_streaming(&src, &enc, &dek, &sk, true, Some("lote".into()), |_, _| {})
                .unwrap();
        assert!(report.signature.starts_with("sdr_sig_"));
        assert_eq!(report.total_chunks, 3);

        // Verificación sin DEK (solo llave de firma)
        let ver_only = verify_container(&enc, &sk, None).unwrap();
        assert!(ver_only.signature_valid);
        assert!(ver_only.merkle_valid);

        // Descifrado completo
        let (out_path, meta, _) =
            decrypt_container_to_file(&enc, Some(&dec), &dek, &sk, |_, _| {}).unwrap();
        assert_eq!(out_path, dec);
        assert_eq!(meta.original_size, payload.len() as u64);
        assert_eq!(fs::read(&dec).unwrap(), payload);

        // Adulterar 1 bit en mitad del archivo invalida la firma única ANTES de descifrar
        let mut raw_enc = fs::read(&enc).unwrap();
        let mid = raw_enc.len() / 2;
        raw_enc[mid] ^= 0x01;
        fs::write(&enc, &raw_enc).unwrap();

        let ver_bad = verify_container(&enc, &sk, None).unwrap();
        assert!(!ver_bad.signature_valid);
        assert!(decrypt_container_to_file(&enc, Some(&dec), &dek, &sk, |_, _| {}).is_err());

        let _ = fs::remove_file(&src);
        let _ = fs::remove_file(&enc);
        let _ = fs::remove_file(&dec);
    }
}
