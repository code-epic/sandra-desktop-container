//! Cifrado AEAD con XChaCha20-Poly1305.

use chacha20poly1305::{
    aead::{Aead, KeyInit},
    XChaCha20Poly1305, XNonce,
};
use rand::{rngs::OsRng, RngCore};
use zeroize::Zeroizing;

use crate::constants::NONCE_LEN;
use crate::error::{Result, SandraError};

/// Cifra `plaintext` con `key`, generando un nonce aleatorio.
///
/// Devuelve `(nonce, ciphertext)`.
pub fn encrypt_blob(key: &[u8; 32], plaintext: &[u8]) -> Result<(Vec<u8>, Vec<u8>)> {
    let mut nonce_bytes = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce_bytes);
    let cipher = XChaCha20Poly1305::new(key.into());
    let ciphertext = cipher
        .encrypt(XNonce::from_slice(&nonce_bytes), plaintext)
        .map_err(|_| SandraError::Crypto("Error en cifrado AEAD".to_string()))?;
    Ok((nonce_bytes.to_vec(), ciphertext))
}

/// Descifra `ciphertext` con `key` y `nonce`.
pub fn decrypt_blob(key: &[u8; 32], nonce: &[u8], ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    if nonce.len() != NONCE_LEN {
        return Err(SandraError::InvalidNonce);
    }
    let cipher = XChaCha20Poly1305::new(key.into());
    let plain = cipher
        .decrypt(XNonce::from_slice(nonce), ciphertext)
        .map_err(|_| SandraError::BadPasskey)?;
    Ok(Zeroizing::new(plain))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_cifra_y_descifra() {
        let key = [9u8; 32];
        let msg = b"secreto de prueba";
        let (nonce, ct) = encrypt_blob(&key, msg).unwrap();
        let plain = decrypt_blob(&key, &nonce, &ct).unwrap();
        assert_eq!(&*plain, msg);
    }

    #[test]
    fn clave_incorrecta_falla() {
        let key = [9u8; 32];
        let (nonce, ct) = encrypt_blob(&key, b"hola").unwrap();
        let otra = [1u8; 32];
        assert!(decrypt_blob(&otra, &nonce, &ct).is_err());
    }
}
