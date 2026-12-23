//! Protección y mutación criptográfica de cabeceras (`HeaderGuard`).
//!
//! Permite inutilizar y proteger instantáneamente en `O(1)` (< 1 ms, sin importar
//! si el archivo pesa 10 KB o 50 GB) cualquier archivo local (`.pdf`, `.zip`,
//! `.png`, `.jpg`, `.docx`, etc.) cifrando sus primeros `64` magic bytes con
//! `XChaCha20-Poly1305`, estampando una cabecera de bloqueo `%SDRLCK1` en el
//! offset `0` y anexando un trailer firmado (`sdr_sig_`) al final del archivo.
//!
//! También detecta y opera de forma retrocompatible con cabeceras `%SSE` de PDFs
//! generados por Sandra Desktop Container.

use std::fs::OpenOptions;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use crate::constants::NONCE_LEN;
use crate::crypto::aead::{decrypt_blob, encrypt_blob};
use crate::crypto::base62::encode_base62;
use crate::crypto::signing::constant_time_eq;
use crate::crypto::stream::{SDR_CONTAINER_MAGIC, SDR_DOC_SIG_BODY_LEN, SDR_DOC_SIG_PREFIX};
use crate::domain::keys::{DataKey, SigningKey};
use crate::error::{Result, SandraError};

type HmacSha256 = Hmac<Sha256>;

/// Marca escrita en el offset 0 de un archivo cuya cabecera fue bloqueada por `HeaderGuard`.
pub const HEADER_CLOAK_MAGIC: &[u8; 8] = b"%SDRLCK1";

/// Marca del trailer de recuperación de cabecera al final del archivo.
pub const HEADER_TRAILER_MAGIC: &[u8; 8] = b"SDRHTRL1";

/// Máximo de magic bytes iniciales que se extraen y cifran.
pub const MAX_CLOAK_BYTES: usize = 64;

/// Tamaño exacto del ciphertext AEAD cuando el bloque plano fijo es de 64 bytes (64 + 16 tag = 80 bytes).
const CLOAK_CT_LEN: usize = MAX_CLOAK_BYTES + 16;

/// Tamaño total fijo del trailer anexado al bloquear cabecera:
/// 8 (magic) + 1 (orig_head_len) + 8 (orig_file_len) + 24 (nonce) + 80 (ciphertext) + 40 (sdr_sig_) = 161 bytes.
pub const HEADER_TRAILER_LEN: usize = 8 + 1 + 8 + NONCE_LEN + CLOAK_CT_LEN + 40;

/// Estado de la cabecera de un archivo inspeccionado.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum HeaderProtectionState {
    /// Archivo estándar sin protección de cabecera (`%PDF`, `PK`, `PNG`, etc.).
    Standard,
    /// Cabecera bloqueada criptográficamente con `HeaderGuard` (`%SDRLCK1`).
    LockedSdr,
    /// Cabecera PDF propietaria `%SSE` de Sandra Desktop Container.
    LockedSsePdf,
    /// Contenedor completo cifrado en streaming (`%SDR\x02`).
    EncryptedContainerSdr,
}

/// Diagnóstico detallado de cabecera de archivo.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeaderInspection {
    pub path: String,
    pub state: HeaderProtectionState,
    pub detected_format: String,
    pub file_size: u64,
    pub signature: Option<String>,
    pub signature_valid: Option<bool>,
}

/// Detecta el formato base a partir de sus primeros magic bytes.
pub fn detect_magic_format(head: &[u8]) -> &'static str {
    if head.starts_with(SDR_CONTAINER_MAGIC) {
        "sdr-container"
    } else if head.starts_with(HEADER_CLOAK_MAGIC) {
        "sdr-locked-header"
    } else if head.starts_with(b"%SSE") {
        "sse-protected-pdf"
    } else if head.starts_with(b"%PDF") {
        "pdf"
    } else if head.starts_with(b"PK\x03\x04") || head.starts_with(b"PK\x05\x06") {
        "zip"
    } else if head.starts_with(b"\x89PNG\r\n\x1a\n") {
        "png"
    } else if head.starts_with(b"\xFF\xD8\xFF") {
        "jpeg"
    } else if head.len() >= 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        "webp"
    } else if head.starts_with(b"\x28\xB5\x2F\xFD") {
        "zstd"
    } else {
        "generic"
    }
}

fn sign_header_trailer(
    sk: &SigningKey,
    orig_head_len: u8,
    orig_file_len: u64,
    nonce: &[u8],
    ct: &[u8],
) -> String {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(sk.raw()).expect("HMAC 32B");
    mac.update(b"SANDRA_HEADER_GUARD_V1:");
    mac.update(&[orig_head_len]);
    mac.update(&orig_file_len.to_le_bytes());
    mac.update(nonce);
    mac.update(ct);
    let raw = mac.finalize().into_bytes();
    format!(
        "{SDR_DOC_SIG_PREFIX}{}",
        encode_base62(&raw, SDR_DOC_SIG_BODY_LEN)
    )
}

/// Inspecciona en `O(1)` el estado de cabecera y valida la firma si se provee `sk`.
pub fn inspect_header(path: &Path, sk: Option<&SigningKey>) -> Result<HeaderInspection> {
    let mut file = OpenOptions::new().read(true).open(path)?;
    let file_size = file.metadata()?.len();

    let mut head = [0u8; MAX_CLOAK_BYTES];
    let n = file.read(&mut head)?;
    let head_slice = &head[..n];
    let detected = detect_magic_format(head_slice).to_string();

    if head_slice.starts_with(SDR_CONTAINER_MAGIC) {
        return Ok(HeaderInspection {
            path: path.to_string_lossy().to_string(),
            state: HeaderProtectionState::EncryptedContainerSdr,
            detected_format: detected,
            file_size,
            signature: None,
            signature_valid: None,
        });
    }

    if head_slice.starts_with(b"%SSE") {
        return Ok(HeaderInspection {
            path: path.to_string_lossy().to_string(),
            state: HeaderProtectionState::LockedSsePdf,
            detected_format: detected,
            file_size,
            signature: None,
            signature_valid: None,
        });
    }

    if head_slice.starts_with(HEADER_CLOAK_MAGIC) && file_size >= HEADER_TRAILER_LEN as u64 {
        file.seek(SeekFrom::End(-(HEADER_TRAILER_LEN as i64)))?;
        let mut tr = [0u8; HEADER_TRAILER_LEN];
        file.read_exact(&mut tr)?;
        if &tr[0..8] == HEADER_TRAILER_MAGIC {
            let orig_head_len = tr[8];
            let mut flen_bytes = [0u8; 8];
            flen_bytes.copy_from_slice(&tr[9..17]);
            let orig_file_len = u64::from_le_bytes(flen_bytes);
            let nonce = &tr[17..17 + NONCE_LEN];
            let ct = &tr[17 + NONCE_LEN..17 + NONCE_LEN + CLOAK_CT_LEN];
            let sig_str =
                String::from_utf8_lossy(&tr[17 + NONCE_LEN + CLOAK_CT_LEN..]).to_string();

            let sig_valid = sk.map(|signing_key| {
                let expected =
                    sign_header_trailer(signing_key, orig_head_len, orig_file_len, nonce, ct);
                constant_time_eq(sig_str.as_bytes(), expected.as_bytes())
            });

            return Ok(HeaderInspection {
                path: path.to_string_lossy().to_string(),
                state: HeaderProtectionState::LockedSdr,
                detected_format: detected,
                file_size,
                signature: Some(sig_str),
                signature_valid: sig_valid,
            });
        }
    }

    Ok(HeaderInspection {
        path: path.to_string_lossy().to_string(),
        state: HeaderProtectionState::Standard,
        detected_format: detected,
        file_size,
        signature: None,
        signature_valid: None,
    })
}

/// Bloquea en `O(1)` la cabecera de un archivo en sitio cifrando sus magic bytes iniciales
/// y firmando el trailer de recuperación con `sdr_sig_`.
pub fn lock_file_header(path: &Path, dek: &DataKey, sk: &SigningKey) -> Result<HeaderInspection> {
    let current = inspect_header(path, Some(sk))?;
    if current.state != HeaderProtectionState::Standard {
        return Err(SandraError::Crypto(format!(
            "La cabecera del archivo '{}' ya se encuentra protegida ({:?}).",
            path.display(),
            current.state
        )));
    }
    if current.file_size < 8 {
        return Err(SandraError::Crypto(
            "El archivo es demasiado pequeño (< 8 bytes) para bloqueo de cabecera.".to_string(),
        ));
    }

    let mut file = OpenOptions::new().read(true).write(true).open(path)?;
    let orig_file_len = file.metadata()?.len();
    let head_len = (orig_file_len.min(MAX_CLOAK_BYTES as u64)) as usize;

    let mut padded_plain = [0u8; MAX_CLOAK_BYTES];
    file.seek(SeekFrom::Start(0))?;
    file.read_exact(&mut padded_plain[..head_len])?;

    let (nonce, ct) = encrypt_blob(dek.as_bytes(), &padded_plain)?;
    debug_assert_eq!(ct.len(), CLOAK_CT_LEN);

    let sig = sign_header_trailer(sk, head_len as u8, orig_file_len, &nonce, &ct);

    // 1. Anexar trailer firmado al final primero (seguridad ante fallos)
    file.seek(SeekFrom::End(0))?;
    file.write_all(HEADER_TRAILER_MAGIC)?;
    file.write_all(&[head_len as u8])?;
    file.write_all(&orig_file_len.to_le_bytes())?;
    file.write_all(&nonce)?;
    file.write_all(&ct)?;
    file.write_all(sig.as_bytes())?;
    file.flush()?;

    // 2. Sobrescribir los primeros `head_len` bytes con máscara de bloqueo determinista
    let mut cloak_mask = [0u8; MAX_CLOAK_BYTES];
    cloak_mask[..8].copy_from_slice(HEADER_CLOAK_MAGIC);
    // Rellenar el resto con bytes de la firma para destruir por completo la firma mágica previa
    let sig_b = sig.as_bytes();
    for i in 8..head_len {
        cloak_mask[i] = sig_b[(i - 8) % sig_b.len()];
    }

    file.seek(SeekFrom::Start(0))?;
    file.write_all(&cloak_mask[..head_len])?;
    file.flush()?;
    drop(file);

    inspect_header(path, Some(sk))
}

/// Verifica la firma `sdr_sig_` y restaura en `O(1)` la cabecera original exacta del archivo.
/// Soporta también restaurar cabeceras `%SSE` a `%PDF`.
pub fn unlock_file_header(path: &Path, dek: &DataKey, sk: &SigningKey) -> Result<HeaderInspection> {
    let current = inspect_header(path, Some(sk))?;

    match current.state {
        HeaderProtectionState::Standard => Err(SandraError::Crypto(format!(
            "El archivo '{}' no tiene cabecera bloqueada.",
            path.display()
        ))),
        HeaderProtectionState::EncryptedContainerSdr => Err(SandraError::Crypto(
            "Este archivo es un contenedor cifrado completo (%SDR v2); usa 'unprotect' para descifrarlo.".to_string(),
        )),
        HeaderProtectionState::LockedSsePdf => {
            let mut file = OpenOptions::new().read(true).write(true).open(path)?;
            file.seek(SeekFrom::Start(0))?;
            file.write_all(b"%PDF")?;
            file.flush()?;
            drop(file);
            inspect_header(path, Some(sk))
        }
        HeaderProtectionState::LockedSdr => {
            let mut file = OpenOptions::new().read(true).write(true).open(path)?;
            let total_len = file.metadata()?.len();
            if total_len < HEADER_TRAILER_LEN as u64 {
                return Err(SandraError::Crypto("Trailer de cabecera corrupto.".to_string()));
            }

            file.seek(SeekFrom::End(-(HEADER_TRAILER_LEN as i64)))?;
            let mut tr = [0u8; HEADER_TRAILER_LEN];
            file.read_exact(&mut tr)?;

            if &tr[0..8] != HEADER_TRAILER_MAGIC {
                return Err(SandraError::Crypto("Marca de trailer inválida.".to_string()));
            }

            let orig_head_len = tr[8] as usize;
            if orig_head_len < 8 || orig_head_len > MAX_CLOAK_BYTES {
                return Err(SandraError::Crypto("Longitud de cabecera original inválida.".to_string()));
            }

            let mut flen_bytes = [0u8; 8];
            flen_bytes.copy_from_slice(&tr[9..17]);
            let orig_file_len = u64::from_le_bytes(flen_bytes);
            if orig_file_len + (HEADER_TRAILER_LEN as u64) != total_len {
                return Err(SandraError::Crypto(
                    "Tamaño del archivo alterado respecto al sello de cabecera.".to_string(),
                ));
            }

            let nonce = &tr[17..17 + NONCE_LEN];
            let ct = &tr[17 + NONCE_LEN..17 + NONCE_LEN + CLOAK_CT_LEN];
            let sig_stored = &tr[17 + NONCE_LEN + CLOAK_CT_LEN..];

            let expected_sig =
                sign_header_trailer(sk, orig_head_len as u8, orig_file_len, nonce, ct);
            if !constant_time_eq(sig_stored, expected_sig.as_bytes()) {
                return Err(SandraError::BadPasskey);
            }

            let plain_padded = decrypt_blob(dek.as_bytes(), nonce, ct)?;

            // Restaurar magic bytes originales y truncar trailer
            file.seek(SeekFrom::Start(0))?;
            file.write_all(&plain_padded[..orig_head_len])?;
            file.set_len(orig_file_len)?;
            file.flush()?;
            drop(file);

            inspect_header(path, Some(sk))
        }
    }
}

/// Lee en memoria un archivo restaurando al vuelo su cabecera `%SDRLCK1` o `%SSE` sin modificar el disco.
pub fn read_file_uncloaked_in_memory(
    path: &Path,
    dek: Option<&DataKey>,
    sk: Option<&SigningKey>,
) -> Result<Vec<u8>> {
    let mut raw = std::fs::read(path)?;
    if raw.starts_with(b"%SSE") && raw.len() >= 4 {
        raw[1] = b'P';
        raw[2] = b'D';
        raw[3] = b'F';
        return Ok(raw);
    }

    if raw.starts_with(HEADER_CLOAK_MAGIC) && raw.len() >= HEADER_TRAILER_LEN {
        let dk = dek.ok_or_else(|| {
            SandraError::Crypto("Se requiere bóveda desbloqueada para leer cabecera protegida.".to_string())
        })?;
        let signing = sk.ok_or_else(|| {
            SandraError::Crypto("Se requiere llave de firma para verificar cabecera.".to_string())
        })?;

        let tr_start = raw.len() - HEADER_TRAILER_LEN;
        let tr = &raw[tr_start..];
        if &tr[0..8] != HEADER_TRAILER_MAGIC {
            return Err(SandraError::Crypto("Trailer de cabecera inválido.".to_string()));
        }
        let orig_head_len = tr[8] as usize;
        let mut flen_bytes = [0u8; 8];
        flen_bytes.copy_from_slice(&tr[9..17]);
        let orig_file_len = u64::from_le_bytes(flen_bytes);

        let nonce = &tr[17..17 + NONCE_LEN];
        let ct = &tr[17 + NONCE_LEN..17 + NONCE_LEN + CLOAK_CT_LEN];
        let sig_stored = &tr[17 + NONCE_LEN + CLOAK_CT_LEN..];

        let expected_sig =
            sign_header_trailer(signing, orig_head_len as u8, orig_file_len, nonce, ct);
        if !constant_time_eq(sig_stored, expected_sig.as_bytes()) {
            return Err(SandraError::BadPasskey);
        }

        let plain_padded = decrypt_blob(dk.as_bytes(), nonce, ct)?;
        raw[..orig_head_len].copy_from_slice(&plain_padded[..orig_head_len]);
        raw.truncate(orig_file_len as usize);
    }

    Ok(raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bloqueo_y_restauracion_exacta_o1_de_cabecera() {
        let dek = DataKey::new([33u8; 32]);
        let sk = SigningKey::derive(&dek);

        let p = std::env::temp_dir().join(format!("sdr_hdr_{}.pdf", std::process::id()));
        let original = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n%%EOF".to_vec();
        std::fs::write(&p, &original).unwrap();

        let locked = lock_file_header(&p, &dek, &sk).unwrap();
        assert_eq!(locked.state, HeaderProtectionState::LockedSdr);
        assert_eq!(locked.signature_valid, Some(true));

        // En disco ya NO empieza con %PDF
        let on_disk = std::fs::read(&p).unwrap();
        assert!(on_disk.starts_with(HEADER_CLOAK_MAGIC));

        // Lectura en memoria sin tocar disco devuelve el PDF intacto
        let in_mem = read_file_uncloaked_in_memory(&p, Some(&dek), Some(&sk)).unwrap();
        assert_eq!(in_mem, original);

        // Desbloqueo en disco restaura exactamente bit por bit el archivo original
        let unlocked = unlock_file_header(&p, &dek, &sk).unwrap();
        assert_eq!(unlocked.state, HeaderProtectionState::Standard);
        assert_eq!(unlocked.detected_format, "pdf");
        assert_eq!(std::fs::read(&p).unwrap(), original);

        let _ = std::fs::remove_file(&p);
    }
}
