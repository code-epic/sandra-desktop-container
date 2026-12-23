//! Comando `recover`: restaura la contraseña maestra con la frase de recuperación.

use std::path::Path;

use rand::{rngs::OsRng, RngCore};

use crate::cli::prompt_hidden;
use crate::constants::SALT_LEN;
use crate::crypto::aead::{decrypt_blob, encrypt_blob};
use crate::crypto::kdf::derive_kek;
use crate::error::{Result, SandraError};
use crate::storage::vault::Vault;

pub fn run(db: &Path) -> Result<()> {
    let vault = Vault::open(db)?;
    let phrase = prompt_hidden("Introduce tu frase de recuperación de 12 palabras: ")?;

    let slot = vault.read_recovery_slot()?;
    let recovery_kek = derive_kek(phrase.as_str(), &slot.salt)?;
    let dek_plain = decrypt_blob(&recovery_kek, &slot.nonce, &slot.enc_dek)
        .map_err(|_| SandraError::Crypto("Frase de recuperación incorrecta.".to_string()))?;

    let new_pass1 = prompt_hidden("Nueva contraseña maestra: ")?;
    let new_pass2 = prompt_hidden("Confirma nueva contraseña maestra: ")?;
    if *new_pass1 != *new_pass2 || new_pass1.len() < 8 {
        return Err(SandraError::Crypto(
            "Las contraseñas no coinciden o son muy cortas.".to_string(),
        ));
    }

    let mut new_salt = [0u8; SALT_LEN];
    OsRng.fill_bytes(&mut new_salt);
    let new_kek = derive_kek(new_pass1.as_str(), &new_salt)?;
    let (new_nonce, new_enc_dek) = encrypt_blob(&new_kek, dek_plain.as_slice())?;

    vault.update_master_slot(&new_salt, &new_nonce, &new_enc_dek)?;

    println!("[OK] Acceso restaurado. Tu contraseña maestra ha sido actualizada.");
    Ok(())
}
