//! Protocolo "Alquimia Invisible" 2.0: Esteganografía Certificada para Imágenes (`PNG`, `JPEG`) y `PDF`.
//!
//! Seguridad por diseño:
//! - El payload oculto **nunca** viaja en claro: se cifra con `XChaCha20-Poly1305(DEK)`
//!   y se autentica con una firma única `sdr_sig_` (`HMAC-SHA256(SigningKey, ...)`).
//! - **Imágenes PNG (y conversión Lossless)**: inserción LSB (Least Significant Bit)
//!   dispersa pseudo-aleatoriamente en los canales RGB según una permutación criptográfica
//!   sembrada por `SigningKey`, manteniendo PSNR > 55 dB (indistinguible al ojo humano y
//!   resistente al escaneo secuencial de LSB).
//! - **Imágenes JPEG (cuando la salida conserva `.jpg`/`.jpeg`)**: segmento `COM` autenticado
//!   para no perder bits por cuantización DCT, o exportación directa a `.png` lossless.
//! - **Documentos PDF**: doble capa (objeto `SDC-Stego-V2` + `SDC-Seal` en Trailer `Info`
//!   y secuencia invisible Zero-Width Unicode `U+FEFF..U+200B` en comentario estructural).

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use hmac::{Hmac, Mac};
use image::{ImageBuffer, ImageFormat, Rgba};
use lopdf::{Dictionary, Document, Object};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::constants::NONCE_LEN;
use crate::crypto::aead::{decrypt_blob, encrypt_blob};
use crate::crypto::base62::encode_base62;
use crate::crypto::signing::constant_time_eq;
use crate::crypto::stream::{SDR_DOC_SIG_BODY_LEN, SDR_DOC_SIG_PREFIX};
use crate::domain::keys::{DataKey, SigningKey};
use crate::error::{Result, SandraError};
use crate::headers::read_file_uncloaked_in_memory;

type HmacSha256 = Hmac<Sha256>;

const STEGO_ENVELOPE_MAGIC: &[u8; 8] = b"SDRSTG2!";

/// Payload interno cifrado dentro del sobre esteganográfico.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StegoSecretPayload {
    pub author: String,
    pub secret_message: String,
    pub timestamp: String,
    pub carrier_kind: String,
}

/// Capacidad esteganográfica calculada para un archivo portador.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StegoCapacity {
    pub path: String,
    pub carrier_format: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub max_payload_bytes: usize,
    pub currently_sealed: bool,
}

/// Resultado certificado tras inyectar esteganografía en una imagen o PDF.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StegoEmbedReport {
    pub output_path: String,
    pub carrier_format: String,
    pub signature: String,
    pub embedded_bytes: usize,
    pub psnr_db: Option<f64>,
}

/// Resultado de extracción y verificación forense de esteganografía.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StegoExtractReport {
    pub found: bool,
    pub signature_valid: bool,
    pub signature: Option<String>,
    pub legacy_seal: Option<String>,
    pub payload: Option<StegoSecretPayload>,
}

fn sign_stego_envelope(sk: &SigningKey, nonce: &[u8], ct: &[u8]) -> String {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(sk.raw()).expect("HMAC 32B");
    mac.update(b"SANDRA_STEGO_ENVELOPE_V2:");
    mac.update(nonce);
    mac.update(&(ct.len() as u32).to_le_bytes());
    mac.update(ct);
    let raw = mac.finalize().into_bytes();
    format!(
        "{SDR_DOC_SIG_PREFIX}{}",
        encode_base62(&raw, SDR_DOC_SIG_BODY_LEN)
    )
}

/// Empaqueta, cifra y firma el sobre binario esteganográfico (`8 + 24 + 4 + ct + 40` bytes).
fn build_stego_envelope(
    payload: &StegoSecretPayload,
    dek: &DataKey,
    sk: &SigningKey,
) -> Result<(Vec<u8>, String)> {
    let json = serde_json::to_vec(payload)?;
    let (nonce, ct) = encrypt_blob(dek.as_bytes(), &json)?;
    let sig = sign_stego_envelope(sk, &nonce, &ct);

    let mut env = Vec::with_capacity(8 + NONCE_LEN + 4 + ct.len() + 40);
    env.extend_from_slice(STEGO_ENVELOPE_MAGIC);
    env.extend_from_slice(&nonce);
    env.extend_from_slice(&(ct.len() as u32).to_le_bytes());
    env.extend_from_slice(&ct);
    env.extend_from_slice(sig.as_bytes());
    Ok((env, sig))
}

/// Verifica la firma única `sdr_sig_` y descifra un sobre binario esteganográfico.
fn open_stego_envelope(
    env: &[u8],
    dek: Option<&DataKey>,
    sk: Option<&SigningKey>,
) -> Result<StegoExtractReport> {
    if env.len() < 8 + NONCE_LEN + 4 + 16 + 40 || &env[0..8] != STEGO_ENVELOPE_MAGIC {
        return Ok(StegoExtractReport {
            found: false,
            signature_valid: false,
            signature: None,
            legacy_seal: None,
            payload: None,
        });
    }

    let nonce = &env[8..8 + NONCE_LEN];
    let ct_len = u32::from_le_bytes([
        env[8 + NONCE_LEN],
        env[8 + NONCE_LEN + 1],
        env[8 + NONCE_LEN + 2],
        env[8 + NONCE_LEN + 3],
    ]) as usize;

    let ct_start = 8 + NONCE_LEN + 4;
    let sig_start = ct_start + ct_len;
    if sig_start + 40 > env.len() {
        return Err(SandraError::Crypto("Sobre esteganográfico truncado.".to_string()));
    }

    let ct = &env[ct_start..sig_start];
    let sig_str = String::from_utf8_lossy(&env[sig_start..sig_start + 40]).to_string();

    let mut sig_valid = false;
    if let Some(signing) = sk {
        let expected = sign_stego_envelope(signing, nonce, ct);
        sig_valid = constant_time_eq(sig_str.as_bytes(), expected.as_bytes());
    }

    let payload = if let (true, Some(dk)) = (sig_valid, dek) {
        let plain = decrypt_blob(dk.as_bytes(), nonce, ct)?;
        Some(serde_json::from_slice::<StegoSecretPayload>(&plain)?)
    } else {
        None
    };

    Ok(StegoExtractReport {
        found: true,
        signature_valid: sig_valid,
        signature: Some(sig_str),
        legacy_seal: None,
        payload,
    })
}

// ============================================================================
// Dispersión Criptográfica LSB en Canales RGB
// ============================================================================

/// Genera una secuencia determinista de posiciones de canal RGB (saltando Alpha)
/// usando hashing encadenado con `SigningKey` para dispersar los bits ocultos.
fn generate_scattered_positions(
    sk: &SigningKey,
    width: u32,
    height: u32,
    bits_needed: usize,
) -> Result<Vec<usize>> {
    let total_pixels = (width as usize).saturating_mul(height as usize);
    let total_rgb_slots = total_pixels.saturating_mul(3);
    if bits_needed > total_rgb_slots {
        return Err(SandraError::Crypto(format!(
            "La imagen ({width}x{height}) no tiene capacidad LSB suficiente ({total_rgb_slots} bits disponibles, {bits_needed} requeridos)."
        )));
    }

    // Cabecera de longitud fija (32 bits) va en los primeros 32 slots derivados; el cuerpo en los siguientes.
    let mut used = vec![false; total_rgb_slots];
    let mut positions = Vec::with_capacity(bits_needed);
    let mut counter: u64 = 0;

    while positions.len() < bits_needed {
        let mut hasher = Sha256::new();
        hasher.update(b"SANDRA_LSB_SCATTER_V2:");
        hasher.update(sk.raw());
        hasher.update(width.to_le_bytes());
        hasher.update(height.to_le_bytes());
        hasher.update(counter.to_le_bytes());
        let block = hasher.finalize();
        counter += 1;

        for chunk in block.chunks_exact(4) {
            if positions.len() >= bits_needed {
                break;
            }
            let raw_idx = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]) as usize;
            let mut slot = raw_idx % total_rgb_slots;
            while used[slot] {
                slot = (slot + 1) % total_rgb_slots;
            }
            used[slot] = true;
            // Convertir slot RGB (0..3*N) a índice real en buffer RGBA8 (saltando canal A cada 4 bytes)
            let pixel_idx = slot / 3;
            let channel = slot % 3;
            positions.push(pixel_idx * 4 + channel);
        }
    }

    Ok(positions)
}

fn calculate_psnr(orig: &[u8], modified: &[u8]) -> f64 {
    if orig.len() != modified.len() || orig.is_empty() {
        return 99.0;
    }
    let mut mse_sum: f64 = 0.0;
    for (&a, &b) in orig.iter().zip(modified.iter()) {
        let diff = (a as f64) - (b as f64);
        mse_sum += diff * diff;
    }
    let mse = mse_sum / (orig.len() as f64);
    if mse == 0.0 {
        return 99.9;
    }
    10.0 * ((255.0_f64 * 255.0_f64) / mse).log10()
}

// ============================================================================
// Codificación Zero-Width Unicode para PDF / Texto ("Alquimia Invisible")
// ============================================================================

fn encode_zero_width(data: &[u8]) -> String {
    let mut out = String::from("\u{FEFF}");
    for &b in data {
        for bit in (0..8).rev() {
            if (b >> bit) & 1 == 1 {
                out.push('\u{200D}');
            } else {
                out.push('\u{200C}');
            }
        }
    }
    out.push('\u{200B}');
    out
}

fn decode_zero_width(text: &str) -> Option<Vec<u8>> {
    let start = text.find('\u{FEFF}')?;
    let rest = &text[start + '\u{FEFF}'.len_utf8()..];
    let end = rest.find('\u{200B}')?;
    let body = &rest[..end];

    let mut out = Vec::new();
    let mut cur = 0u8;
    let mut bits = 0u8;
    for c in body.chars() {
        match c {
            '\u{200D}' => {
                cur = (cur << 1) | 1;
                bits += 1;
            }
            '\u{200C}' => {
                cur <<= 1;
                bits += 1;
            }
            _ => continue,
        }
        if bits == 8 {
            out.push(cur);
            cur = 0;
            bits = 0;
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Detección rápida (`O(1)` / escaneo ligero) para saber si un archivo posee sello esteganográfico Sandra.
pub fn quick_has_stego_seal(path: &Path) -> bool {
    let Ok(bytes) = fs::read(path) else {
        return false;
    };
    if bytes.windows(8).any(|w| w == STEGO_ENVELOPE_MAGIC || w == b"SDC-Seal") {
        return true;
    }
    if bytes.windows(3).any(|w| w == "\u{FEFF}".as_bytes())
        && bytes.windows(3).any(|w| w == "\u{200B}".as_bytes())
    {
        return true;
    }
    false
}

/// Calcula la capacidad máxima de bytes secretos que puede alojar una imagen (`PNG`/`JPEG`) o `PDF`.
pub fn inspect_stego_capacity(
    carrier_path: &Path,
    dek: Option<&DataKey>,
    sk: Option<&SigningKey>,
) -> Result<StegoCapacity> {
    let raw = read_file_uncloaked_in_memory(carrier_path, dek, sk)?;
    let ext = carrier_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let currently_sealed = quick_has_stego_seal(carrier_path)
        || (sk.is_some()
            && extract_stego(carrier_path, dek, sk)
                .map(|r| r.found)
                .unwrap_or(false));

    if raw.starts_with(b"%PDF") || ext == "pdf" {
        return Ok(StegoCapacity {
            path: carrier_path.to_string_lossy().to_string(),
            carrier_format: "pdf".to_string(),
            width: None,
            height: None,
            max_payload_bytes: 64 * 1024, // 64 KiB seguros en estructura PDF + Zero-Width
            currently_sealed,
        });
    }

    let img = image::load_from_memory(&raw)
        .map_err(|e| SandraError::Crypto(format!("Formato portador no soportado para esteganografía: {e}")))?;
    let (w, h) = (img.width(), img.height());
    let total_bytes_lsb = ((w as usize) * (h as usize) * 3) / 8;
    let max_payload = total_bytes_lsb.saturating_sub(120);

    Ok(StegoCapacity {
        path: carrier_path.to_string_lossy().to_string(),
        carrier_format: if ext.is_empty() { "png".to_string() } else { ext },
        width: Some(w),
        height: Some(h),
        max_payload_bytes: max_payload,
        currently_sealed,
    })
}

/// Incrusta un mensaje secreto cifrado y firmado (`sdr_sig_`) en una imagen (`PNG`/`JPEG`) o `PDF`.
pub fn embed_stego(
    carrier_path: &Path,
    out_path: &Path,
    author: &str,
    secret_message: &str,
    dek: &DataKey,
    sk: &SigningKey,
) -> Result<StegoEmbedReport> {
    let raw = read_file_uncloaked_in_memory(carrier_path, Some(dek), Some(sk))?;
    let out_ext = out_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("png")
        .to_ascii_lowercase();

    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }

    // Caso 1: Portador PDF (doble capa: Objeto PDF Info + Comentario Zero-Width Unicode)
    if raw.starts_with(b"%PDF") {
        let payload = StegoSecretPayload {
            author: author.to_string(),
            secret_message: secret_message.to_string(),
            timestamp: chrono::Utc::now().to_rfc3339(),
            carrier_kind: "pdf".to_string(),
        };
        let (env, sig) = build_stego_envelope(&payload, dek, sk)?;
        let env_b64 = B64.encode(&env);

        let mut doc = Document::load_mem(&raw)
            .map_err(|e| SandraError::Crypto(format!("Error cargando PDF portador: {e}")))?;

        let info_id = if let Ok(r) = doc.trailer.get(b"Info").and_then(|o| o.as_reference()) {
            r
        } else {
            let id = doc.add_object(Dictionary::new());
            doc.trailer.set("Info", Object::Reference(id));
            id
        };

        if let Ok(info) = doc.get_object_mut(info_id).and_then(|o| o.as_dict_mut()) {
            info.set("SDC-Stego-V2", Object::string_literal(env_b64));
            info.set(
                "SDC-Seal",
                Object::string_literal(format!("Firmado por {author} ({sig})>>")),
            );
        }

        let mut pdf_out = Vec::new();
        doc.save_to(&mut pdf_out)
            .map_err(|e| SandraError::Crypto(format!("Error guardando PDF esteganografiado: {e}")))?;

        // Segunda capa invisible Zero-Width en comentario estructural PDF
        let zw = encode_zero_width(&env);
        pdf_out.extend_from_slice(format!("\n% {zw}\n").as_bytes());

        fs::write(out_path, &pdf_out)?;
        let _ = fs::set_permissions(out_path, fs::Permissions::from_mode(0o600));

        return Ok(StegoEmbedReport {
            output_path: out_path.to_string_lossy().to_string(),
            carrier_format: "pdf".to_string(),
            signature: sig,
            embedded_bytes: env.len(),
            psnr_db: None,
        });
    }

    // Caso 2: Portador Imagen
    let payload = StegoSecretPayload {
        author: author.to_string(),
        secret_message: secret_message.to_string(),
        timestamp: chrono::Utc::now().to_rfc3339(),
        carrier_kind: "image".to_string(),
    };
    let (env, sig) = build_stego_envelope(&payload, dek, sk)?;

    // Si el archivo origen y salida son JPEG puros, inyectamos segmento JPEG COM (0xFF 0xFE) antes de EOI (0xFF 0xD9)
    if (out_ext == "jpg" || out_ext == "jpeg") && raw.starts_with(b"\xFF\xD8") && raw.len() >= 4 {
        if env.len() + 2 > 65530 {
            return Err(SandraError::Crypto(
                "Payload excede segmento JPEG COM; exporta a .png para mayor capacidad LSB.".to_string(),
            ));
        }
        let insert_at = if &raw[raw.len() - 2..] == b"\xFF\xD9" {
            raw.len() - 2
        } else {
            raw.len()
        };
        let seg_len = (env.len() + 2) as u16;
        let mut jpg_out = Vec::with_capacity(raw.len() + env.len() + 6);
        jpg_out.extend_from_slice(&raw[..insert_at]);
        jpg_out.extend_from_slice(b"\xFF\xFE");
        jpg_out.extend_from_slice(&seg_len.to_be_bytes());
        jpg_out.extend_from_slice(&env);
        jpg_out.extend_from_slice(&raw[insert_at..]);

        fs::write(out_path, &jpg_out)?;
        let _ = fs::set_permissions(out_path, fs::Permissions::from_mode(0o600));

        return Ok(StegoEmbedReport {
            output_path: out_path.to_string_lossy().to_string(),
            carrier_format: "jpeg".to_string(),
            signature: sig,
            embedded_bytes: env.len(),
            psnr_db: Some(99.9),
        });
    }

    // Esteganografía LSB dispersa sobre píxeles RGBA -> guardado lossless PNG
    let img = image::load_from_memory(&raw)
        .map_err(|e| SandraError::Crypto(format!("No se pudo decodificar imagen portadora: {e}")))?
        .to_rgba8();
    let (w, h) = (img.width(), img.height());
    let orig_pixels = img.as_raw().clone();
    let mut mod_pixels = orig_pixels.clone();

    // Empaquetamos: [u32_le length][env bytes]
    let mut bit_stream_bytes = Vec::with_capacity(4 + env.len());
    bit_stream_bytes.extend_from_slice(&(env.len() as u32).to_le_bytes());
    bit_stream_bytes.extend_from_slice(&env);

    let total_bits = bit_stream_bytes.len() * 8;
    let positions = generate_scattered_positions(sk, w, h, total_bits)?;

    for (bit_idx, &byte_pos) in positions.iter().enumerate() {
        let b = bit_stream_bytes[bit_idx / 8];
        let shift = 7 - (bit_idx % 8);
        let bit = (b >> shift) & 1;
        mod_pixels[byte_pos] = (mod_pixels[byte_pos] & 0xFE) | bit;
    }

    let psnr = calculate_psnr(&orig_pixels, &mod_pixels);
    let out_img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::from_raw(w, h, mod_pixels)
        .ok_or_else(|| SandraError::Crypto("Error reconstruyendo buffer RGBA".to_string()))?;

    let mut out_file = fs::File::create(out_path)?;
    out_img
        .write_to(&mut out_file, ImageFormat::Png)
        .map_err(|e| SandraError::Crypto(format!("Error codificando PNG esteganografiado: {e}")))?;
    let _ = fs::set_permissions(out_path, fs::Permissions::from_mode(0o600));

    Ok(StegoEmbedReport {
        output_path: out_path.to_string_lossy().to_string(),
        carrier_format: "png".to_string(),
        signature: sig,
        embedded_bytes: env.len(),
        psnr_db: Some((psnr * 100.0).round() / 100.0),
    })
}

/// Extrae y verifica criptográficamente el sello/mensaje esteganográfico de una imagen o PDF.
pub fn extract_stego(
    carrier_path: &Path,
    dek: Option<&DataKey>,
    sk: Option<&SigningKey>,
) -> Result<StegoExtractReport> {
    let raw = read_file_uncloaked_in_memory(carrier_path, dek, sk)?;

    // 1. Verificar PDF (SDC-Stego-V2 + Zero-Width + legacy SDC-Seal)
    if raw.starts_with(b"%PDF") {
        let mut legacy_seal = None;
        if let Ok(doc) = Document::load_mem(&raw) {
            if let Ok(info_ref) = doc.trailer.get(b"Info").and_then(|o| o.as_reference()) {
                if let Ok(info) = doc.get_object(info_ref).and_then(|o| o.as_dict()) {
                    if let Ok(Ok(s)) = info.get(b"SDC-Seal").map(|o| o.as_str()) {
                        legacy_seal = Some(String::from_utf8_lossy(s).to_string());
                    }
                    if let Ok(Ok(b64_bytes)) = info.get(b"SDC-Stego-V2").map(|o| o.as_str()) {
                        if let Ok(env) = B64.decode(b64_bytes) {
                            let mut rep = open_stego_envelope(&env, dek, sk)?;
                            rep.legacy_seal = legacy_seal.clone();
                            if rep.found {
                                return Ok(rep);
                            }
                        }
                    }
                }
            }
        }
        // Fallback a capa Zero-Width Unicode en el flujo binario
        let lossy = String::from_utf8_lossy(&raw);
        if let Some(zw_bytes) = decode_zero_width(&lossy) {
            if zw_bytes.starts_with(STEGO_ENVELOPE_MAGIC) {
                let mut rep = open_stego_envelope(&zw_bytes, dek, sk)?;
                rep.legacy_seal = legacy_seal;
                return Ok(rep);
            }
            if let Ok(txt) = String::from_utf8(zw_bytes) {
                return Ok(StegoExtractReport {
                    found: true,
                    signature_valid: false,
                    signature: None,
                    legacy_seal: Some(txt),
                    payload: None,
                });
            }
        }
        if legacy_seal.is_some() {
            return Ok(StegoExtractReport {
                found: true,
                signature_valid: false,
                signature: None,
                legacy_seal,
                payload: None,
            });
        }
        return Ok(StegoExtractReport {
            found: false,
            signature_valid: false,
            signature: None,
            legacy_seal: None,
            payload: None,
        });
    }

    // 2. Verificar segmento directo SDRSTG2! (JPEG COM u otros)
    if let Some(pos) = raw.windows(8).position(|w| w == STEGO_ENVELOPE_MAGIC) {
        return open_stego_envelope(&raw[pos..], dek, sk);
    }

    // 3. Extraer LSB disperso de imagen PNG si se dispone de SigningKey
    if let Some(signing) = sk {
        if let Ok(img) = image::load_from_memory(&raw) {
            let rgba = img.to_rgba8();
            let (w, h) = (rgba.width(), rgba.height());
            let pixels = rgba.as_raw();

            if let Ok(len_positions) = generate_scattered_positions(signing, w, h, 32) {
                let mut len_bytes = [0u8; 4];
                for (bit_idx, &byte_pos) in len_positions.iter().enumerate() {
                    let bit = pixels[byte_pos] & 1;
                    len_bytes[bit_idx / 8] = (len_bytes[bit_idx / 8] << 1) | bit;
                }
                let env_len = u32::from_le_bytes(len_bytes) as usize;
                let max_bytes = ((w as usize) * (h as usize) * 3) / 8;

                if (76..=max_bytes.saturating_sub(4)).contains(&env_len) {
                    let total_bits = (4 + env_len) * 8;
                    if let Ok(all_pos) = generate_scattered_positions(signing, w, h, total_bits) {
                        let mut env = vec![0u8; env_len];
                        for (i, &byte_pos) in all_pos[32..].iter().enumerate() {
                            let bit = pixels[byte_pos] & 1;
                            env[i / 8] = (env[i / 8] << 1) | bit;
                        }
                        if env.starts_with(STEGO_ENVELOPE_MAGIC) {
                            return open_stego_envelope(&env, dek, Some(signing));
                        }
                    }
                }
            }
        }
    }

    // 4. Fallback Zero-Width en archivos de texto
    let lossy = String::from_utf8_lossy(&raw);
    if let Some(zw) = decode_zero_width(&lossy) {
        if let Ok(txt) = String::from_utf8(zw) {
            return Ok(StegoExtractReport {
                found: true,
                signature_valid: false,
                signature: None,
                legacy_seal: Some(txt),
                payload: None,
            });
        }
    }

    Ok(StegoExtractReport {
        found: false,
        signature_valid: false,
        signature: None,
        legacy_seal: None,
        payload: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn esteganografia_lsb_dispersa_en_imagen_png_cifrada_y_firmada() {
        let dek = DataKey::new([88u8; 32]);
        let sk = SigningKey::derive(&dek);

        let src = std::env::temp_dir().join(format!("sdr_stego_src_{}.png", std::process::id()));
        let dst = std::env::temp_dir().join(format!("sdr_stego_dst_{}.png", std::process::id()));

        // Imagen 64x64 RGBA
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_fn(64, 64, |x, y| Rgba([(x * 3) as u8, (y * 3) as u8, 140, 255]));
        img.save(&src).unwrap();

        let cap = inspect_stego_capacity(&src, Some(&dek), Some(&sk)).unwrap();
        assert!(cap.max_payload_bytes > 1200);

        let rep = embed_stego(
            &src,
            &dst,
            "carlos@sandra",
            "Coordenadas del activo soberano #409",
            &dek,
            &sk,
        )
        .unwrap();
        assert!(rep.signature.starts_with("sdr_sig_"));
        assert!(rep.psnr_db.unwrap_or(0.0) > 50.0);

        let ext = extract_stego(&dst, Some(&dek), Some(&sk)).unwrap();
        assert!(ext.found);
        assert!(ext.signature_valid);
        let p = ext.payload.unwrap();
        assert_eq!(p.author, "carlos@sandra");
        assert_eq!(p.secret_message, "Coordenadas del activo soberano #409");

        // Otra llave no puede extraer ni validar la permutación LSB
        let wrong_sk = SigningKey::derive(&DataKey::new([1u8; 32]));
        let wrong_ext = extract_stego(&dst, Some(&dek), Some(&wrong_sk)).unwrap();
        assert!(!wrong_ext.signature_valid);

        let _ = fs::remove_file(&src);
        let _ = fs::remove_file(&dst);
    }
}
