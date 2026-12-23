//! Comando `save`: guarda una clave o secreto privado elegido por el usuario (sin generar `sdr_`).

use std::path::Path;

use zeroize::Zeroizing;

use crate::cli::prompt_hidden;
use crate::crypto::aead::encrypt_blob;
use crate::domain::entry::{AgendaEntry, KeyFingerprint};
use crate::domain::keys::DataKey;
use crate::error::{Result, SandraError};
use crate::storage::agenda::NewAgendaRow;
use crate::storage::vault::Vault;

/// Cifra y persiste un secreto privado proporcionado por el usuario. Reutilizable por el shell.
pub fn save_entry(
    vault: &Vault,
    dek: &DataKey,
    login: &str,
    secret: &str,
    category: &str,
    host: Option<String>,
    note: Option<String>,
) -> Result<()> {
    if secret.is_empty() {
        return Err(SandraError::Crypto(
            "El secreto o clave privada no puede estar vacío.".to_string(),
        ));
    }

    let fingerprint = KeyFingerprint::from_custom_secret();
    let entry = AgendaEntry {
        sdr_key: secret.to_string(),
        host,
        note,
    };
    let serialized = Zeroizing::new(serde_json::to_vec(&entry)?);
    let (nonce, ciphertext) = encrypt_blob(dek.as_bytes(), serialized.as_slice())?;

    vault.upsert_agenda(&NewAgendaRow {
        login,
        category,
        fingerprint: fingerprint.as_str(),
        nonce: &nonce,
        ciphertext: &ciphertext,
    })?;

    Ok(())
}

pub fn run(
    db: &Path,
    login: String,
    secret: Option<String>,
    category: String,
    host: Option<String>,
    note: Option<String>,
) -> Result<()> {
    let vault = Vault::open(db)?;
    let pass = prompt_hidden("Contraseña maestra: ")?;
    let dek = vault.unlock(pass.as_str())?;

    let secret_val = match secret {
        Some(s) => Zeroizing::new(s),
        None => prompt_hidden("Clave o secreto privado a guardar: ")?,
    };

    save_entry(&vault, &dek, &login, secret_val.as_str(), &category, host, note)?;

    println!("[OK] Secreto privado guardado | Login: {login} | Categoría: {category}");
    Ok(())
}
