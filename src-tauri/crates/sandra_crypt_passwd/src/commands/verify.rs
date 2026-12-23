//! Comando `verify`: valida la firma HMAC de una clave `sdr_`.

use std::path::Path;

use crate::cli::prompt_hidden;
use crate::domain::entry::KeyFingerprint;
use crate::domain::keys::{SdrKey, SigningKey};
use crate::error::{Result, SandraError};
use crate::storage::vault::Vault;

pub fn run(db: &Path, key: String) -> Result<()> {
    let vault = Vault::open(db)?;
    let pass = prompt_hidden("Contraseña maestra: ")?;
    let dek = vault.unlock(pass.as_str())?;
    let sk = SigningKey::derive(&dek);

    let valid = SdrKey::parse(&key)
        .map(|parsed| parsed.verify_with(&sk))
        .unwrap_or(false);

    if !valid {
        return Err(SandraError::InvalidSdrKey(
            "La llave NO coincide con la firma criptográfica de esta bóveda.".to_string(),
        ));
    }

    println!("[VÁLIDA] Firma HMAC auténtica: esta llave fue generada por tu bóveda.");
    let fingerprint = KeyFingerprint::from_full_key(&key);
    if let Some((login, category, updated)) = vault.find_by_fingerprint(fingerprint.as_str())? {
        println!(
            "Asociada en agenda -> Login: '{login}' | Categoría: {category} | Fecha: {updated}"
        );
    }
    Ok(())
}
