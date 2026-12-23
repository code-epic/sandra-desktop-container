//! Firma HMAC-SHA256 y derivación de la sub-llave de firma.

use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

use crate::constants::{SDR_PREFIX, SDR_SIG_LEN, SIGNING_DOMAIN};
use crate::crypto::base62::encode_base62;

type HmacSha256 = Hmac<Sha256>;

/// Deriva la sub-llave de firma: `SHA256(dominio || dek)`.
pub fn derive_signing_key(dek: &[u8; 32]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(SIGNING_DOMAIN);
    hasher.update(dek);
    let res = hasher.finalize();
    let mut sk = [0u8; 32];
    sk.copy_from_slice(&res);
    sk
}

/// Calcula `HMAC-SHA256(sk, "sdr_" || payload)`.
pub fn sign_payload(sk: &[u8; 32], payload: &str) -> Vec<u8> {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(sk).expect("HMAC acepta llave de 32B");
    mac.update(SDR_PREFIX.as_bytes());
    mac.update(payload.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

/// Verifica `provided_sig` (8 chars Base62) contra la firma esperada de `payload`.
pub fn verify_signature(sk: &[u8; 32], payload: &str, provided_sig: &str) -> bool {
    let sig_bytes = sign_payload(sk, payload);
    let expected = encode_base62(&sig_bytes, SDR_SIG_LEN);
    constant_time_eq(provided_sig.as_bytes(), expected.as_bytes())
}

/// Comparación en tiempo constante byte a byte.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn firma_y_verificacion_consistentes() {
        let sk = derive_signing_key(&[3u8; 32]);
        let payload = "0123456789ABCDEFGHIJKLmn";
        let sig = sign_payload(&sk, payload);
        let sig_str = encode_base62(&sig, SDR_SIG_LEN);
        assert!(verify_signature(&sk, payload, &sig_str));
        assert!(!verify_signature(&sk, payload, "00000000"));
    }
}
