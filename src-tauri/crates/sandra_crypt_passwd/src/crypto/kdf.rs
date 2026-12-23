//! Derivación de llave con Argon2id.
//!
//! Usa `Argon2::default()` (Argon2id v0x13, m=19456 KiB, t=2, p=1, salida 32 B),
//! idéntico al esquema original. No cambiar estos parámetros: invalidaría las
//! bóvedas existentes.

use argon2::Argon2;
use zeroize::Zeroizing;

use crate::error::{Result, SandraError};

/// Deriva la KEK (32 bytes) a partir de `secret` (con `trim`) y `salt` (16 B).
pub fn derive_kek(secret: &str, salt: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
    let mut kek = Zeroizing::new([0u8; 32]);
    Argon2::default()
        .hash_password_into(secret.trim().as_bytes(), salt, &mut *kek)
        .map_err(|e| SandraError::Kdf(e.to_string()))?;
    Ok(kek)
}
