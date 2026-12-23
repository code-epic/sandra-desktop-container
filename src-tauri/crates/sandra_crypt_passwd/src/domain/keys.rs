//! Tipos del dominio criptográfico: llaves y claves `sdr_`.
//!
//! Los secretos usan `Zeroize`/`ZeroizeOnDrop` para limpiar memoria al salir de
//! alcance. La criptografía subyacente vive en [`crate::crypto`].

use rand::{rngs::OsRng, RngCore};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::constants::{SDR_PAYLOAD_LEN, SDR_PREFIX, SDR_SIG_LEN, SDR_TOTAL_LEN};
use crate::crypto::base62::{encode_base62, is_base62_byte};
use crate::crypto::signing;
use crate::error::{Result, SandraError};

/// Clave de datos (DEK) de la bóveda.
#[derive(Zeroize, ZeroizeOnDrop)]
pub struct DataKey([u8; 32]);

impl DataKey {
    /// Construye una DEK a partir de 32 bytes.
    pub fn new(bytes: [u8; 32]) -> Self {
        DataKey(bytes)
    }

    /// Vista de la DEK como bytes.
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

/// Sub-llave de firma HMAC, derivada de la DEK.
#[derive(Zeroize, ZeroizeOnDrop)]
pub struct SigningKey([u8; 32]);

impl SigningKey {
    /// Deriva la sub-llave de firma a partir de la DEK.
    pub fn derive(dek: &DataKey) -> Self {
        SigningKey(signing::derive_signing_key(dek.as_bytes()))
    }

    /// Representación hexadecimal (64 caracteres).
    pub fn to_hex(&self) -> Zeroizing<String> {
        Zeroizing::new(hex::encode(self.0))
    }

    /// Verifica una clave `sdr_` contra esta sub-llave.
    pub fn verify(&self, key: &SdrKey) -> bool {
        key.verify_with(self)
    }

    /// Acceso interno a los bytes de la sub-llave.
    pub(crate) fn raw(&self) -> &[u8; 32] {
        &self.0
    }
}

/// Clave `sdr_` estructurada: cuerpo aleatorio + firma Base62.
pub struct SdrKey {
    payload: String,
    signature: String,
}

impl SdrKey {
    /// Genera una nueva clave `sdr_` firmada por `sk`.
    pub fn generate(sk: &SigningKey) -> Zeroizing<String> {
        let mut random_bytes = [0u8; SDR_PAYLOAD_LEN];
        OsRng.fill_bytes(&mut random_bytes);
        let payload = encode_base62(&random_bytes, SDR_PAYLOAD_LEN);
        let sig_bytes = signing::sign_payload(sk.raw(), &payload);
        let sig_str = encode_base62(&sig_bytes, SDR_SIG_LEN);
        Zeroizing::new(format!("{SDR_PREFIX}{payload}{sig_str}"))
    }

    /// Parsea y valida la forma de una clave `sdr_` (prefijo, largo y alfabeto).
    pub fn parse(candidate: &str) -> Result<Self> {
        if !candidate.starts_with(SDR_PREFIX) || candidate.len() != SDR_TOTAL_LEN {
            return Err(SandraError::InvalidSdrKey(
                "prefijo o longitud inválidos".to_string(),
            ));
        }
        let body = &candidate[SDR_PREFIX.len()..];
        if !body.bytes().all(is_base62_byte) {
            return Err(SandraError::InvalidSdrKey(
                "caracteres fuera del alfabeto Base62".to_string(),
            ));
        }
        let payload = body[..SDR_PAYLOAD_LEN].to_string();
        let signature = body[SDR_PAYLOAD_LEN..SDR_PAYLOAD_LEN + SDR_SIG_LEN].to_string();
        Ok(SdrKey { payload, signature })
    }

    /// Verifica la firma HMAC contra `sk` (comparación en tiempo constante).
    pub fn verify_with(&self, sk: &SigningKey) -> bool {
        signing::verify_signature(sk.raw(), &self.payload, &self.signature)
    }

    /// Reconstruye la clave completa `sdr_...`.
    pub fn full(&self) -> Zeroizing<String> {
        Zeroizing::new(format!("{}{}{}", SDR_PREFIX, self.payload, self.signature))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signing_key() -> SigningKey {
        SigningKey::derive(&DataKey::new([42u8; 32]))
    }

    #[test]
    fn generate_y_verify() {
        let sk = signing_key();
        let raw = SdrKey::generate(&sk);
        let parsed = SdrKey::parse(&raw).expect("clave válida");
        assert!(parsed.verify_with(&sk));
        assert_eq!(parsed.full().as_str(), raw.as_str());
    }

    #[test]
    fn clave_alterada_falla() {
        let sk = signing_key();
        let raw = SdrKey::generate(&sk);
        let mut tampered: Vec<u8> = raw.as_bytes().to_vec();
        // Alterar el último carácter de la firma.
        let last = tampered.len() - 1;
        tampered[last] = if tampered[last] == b'0' { b'1' } else { b'0' };
        let tampered = String::from_utf8(tampered).unwrap();
        let parsed = SdrKey::parse(&tampered).expect("forma válida");
        assert!(!parsed.verify_with(&sk));
    }

    #[test]
    fn parse_rechaza_forma_invalida() {
        assert!(SdrKey::parse("sdr_corto").is_err());
        assert!(SdrKey::parse(&format!("sdr_{}", "!".repeat(32))).is_err());
    }

    #[test]
    fn signing_key_hex_mide_64() {
        let sk = signing_key();
        assert_eq!(sk.to_hex().len(), 64);
    }
}
