use thiserror::Error;

pub type Result<T> = std::result::Result<T, MiapError>;

#[derive(Debug, Error)]
pub enum MiapError {
    #[error("entrada inválida: {0}")]
    InvalidInput(&'static str),
    #[error("proveedor vacío o duplicado: {0}")]
    DuplicateProvider(String),
    #[error("proveedor desconocido: {0}")]
    UnknownProvider(String),
    #[error("sin proveedores compatibles")]
    NoCommonProvider,
    #[error("sobre inválido: {0}")]
    InvalidEnvelope(&'static str),
    #[error("control inválido: {0}")]
    InvalidControl(String),
    #[error("fallo criptográfico: {0}")]
    Crypto(&'static str),
    #[error("fallo de transporte: {0}")]
    Transport(String),
}
