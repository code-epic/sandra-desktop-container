//! Errores tipados del crate.

use thiserror::Error;

/// Error de dominio de `sandra_crypt_passwd`.
#[derive(Error, Debug)]
pub enum SandraError {
    #[error("La bóveda no está inicializada. Ejecuta 'init' primero.")]
    VaultNotInitialized,

    #[error("Autenticación fallida: contraseña incorrecta o datos alterados")]
    BadPasskey,

    #[error("Longitud de nonce inválida")]
    InvalidNonce,

    #[error("Clave sdr_ inválida: {0}")]
    InvalidSdrKey(String),

    #[error("Error criptográfico: {0}")]
    Crypto(String),

    #[error("Error derivando llave Argon2id: {0}")]
    Kdf(String),

    #[error("El archivo ya existe en esa ruta: {0}")]
    AlreadyExists(String),

    #[error("Error de base de datos: {0}")]
    Db(#[from] rusqlite::Error),

    #[error("Error de E/S: {0}")]
    Io(#[from] std::io::Error),

    #[error("Error de serialización: {0}")]
    Json(#[from] serde_json::Error),
}

/// Alias de resultado del crate.
pub type Result<T> = std::result::Result<T, SandraError>;
