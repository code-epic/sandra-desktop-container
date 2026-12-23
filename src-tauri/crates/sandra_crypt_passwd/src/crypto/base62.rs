//! Codificación Base62 del esquema `sdr_`.
//!
//! No es una conversión numérica: es un mapeo determinista byte-a-carácter
//! (`(byte + i*31) % 62`). Debe replicarse exactamente para conservar la
//! compatibilidad de firmas ya emitidas.

use crate::constants::BASE62_ALPHABET;

/// Codifica `bytes` en `out_len` caracteres Base62.
pub fn encode_base62(bytes: &[u8], out_len: usize) -> String {
    let mut result = String::with_capacity(out_len);
    for i in 0..out_len {
        let b = bytes[i % bytes.len()] as usize;
        let idx = (b.wrapping_add(i * 31)) % BASE62_ALPHABET.len();
        result.push(BASE62_ALPHABET[idx] as char);
    }
    result
}

/// Indica si `b` pertenece al alfabeto Base62.
pub fn is_base62_byte(b: u8) -> bool {
    BASE62_ALPHABET.contains(&b)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_base62_determinista_con_ceros() {
        // Para bytes en cero: idx = (i*31) % 62 → 0,31,0,31,...
        assert_eq!(encode_base62(&[0u8; 24], 8), "0V0V0V0V");
    }

    #[test]
    fn encode_base62_longitud_correcta() {
        assert_eq!(encode_base62(&[7u8; 24], 24).len(), 24);
        assert_eq!(encode_base62(&[7u8; 32], 8).len(), 8);
    }

    #[test]
    fn is_base62_byte_reconoce_alfabeto() {
        assert!(is_base62_byte(b'0'));
        assert!(is_base62_byte(b'A'));
        assert!(is_base62_byte(b'z'));
        assert!(!is_base62_byte(b'_'));
        assert!(!is_base62_byte(b'-'));
    }
}
