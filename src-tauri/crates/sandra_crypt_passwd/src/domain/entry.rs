//! Entradas de la agenda (registros cifrados de la bóveda).

use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

/// Registro serializado y cifrado dentro de la agenda.
#[derive(Serialize, Deserialize, Zeroize)]
#[zeroize(drop)]
pub struct AgendaEntry {
    pub sdr_key: String,
    pub host: Option<String>,
    pub note: Option<String>,
}

/// Huella pública de una clave `sdr_` (primeros y últimos tramos).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeyFingerprint(String);

impl KeyFingerprint {
    /// Deriva la huella desde la clave completa (`sdr_...`): `8 primeros...4 últimos`.
    pub fn from_full_key(key: &str) -> Self {
        if key.len() >= 36 {
            KeyFingerprint(format!("{}...{}", &key[..8], &key[32..]))
        } else {
            KeyFingerprint(key.to_string())
        }
    }

    /// Huella opaca para secretos privados guardados manualmente (no expone el valor).
    pub fn from_custom_secret() -> Self {
        KeyFingerprint("[privada]".to_string())
    }

    /// Vista de la huella.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_toma_extremos() {
        let key = "sdr_0123456789ABCDEFGHIJKLmnABCDEFGH";
        let fp = KeyFingerprint::from_full_key(key);
        assert_eq!(fp.as_str(), "sdr_0123...EFGH");
    }
}
