//! Constantes compartidas del crate.

/// Longitud del salt de la bóveda (bytes).
pub const SALT_LEN: usize = 16;

/// Longitud del nonce de XChaCha20-Poly1305 (bytes).
pub const NONCE_LEN: usize = 24;

/// Alfabeto Base62 usado por el esquema `sdr_`.
pub const BASE62_ALPHABET: &[u8] =
    b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/// Dominio de separación para derivar la sub-llave de firma HMAC.
pub const SIGNING_DOMAIN: &[u8] = b"SANDRA_SIGNING_DOMAIN_V1:";

/// Prefijo identificador de las claves del ecosistema Sandra.
pub const SDR_PREFIX: &str = "sdr_";

/// Longitud del cuerpo aleatorio (caracteres Base62) de una clave `sdr_`.
pub const SDR_PAYLOAD_LEN: usize = 24;

/// Longitud de la firma HMAC truncada (caracteres Base62) de una clave `sdr_`.
pub const SDR_SIG_LEN: usize = 8;

/// Longitud total de una clave `sdr_` (`sdr_` + payload + firma).
pub const SDR_TOTAL_LEN: usize = 4 + SDR_PAYLOAD_LEN + SDR_SIG_LEN;
