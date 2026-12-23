//! Comando `get`: descifra y muestra la clave asociada a un login.

use std::path::Path;

use crate::cli::prompt_hidden;
use crate::crypto::aead::decrypt_blob;
use crate::domain::entry::AgendaEntry;
use crate::domain::keys::{DataKey, SdrKey, SigningKey};
use crate::error::Result;
use crate::storage::vault::Vault;

/// Descifra y devuelve la entrada de agenda de `login`. Reutilizable por el shell.
pub fn fetch_entry(
    vault: &Vault,
    dek: &DataKey,
    login: &str,
) -> Result<(String, String, AgendaEntry)> {
    let (category, nonce, ciphertext, updated) = vault.get_agenda(login)?;
    let plain = decrypt_blob(dek.as_bytes(), &nonce, &ciphertext)?;
    let entry: AgendaEntry = serde_json::from_slice(plain.as_slice())?;
    Ok((category, updated, entry))
}

pub fn run(db: &Path, login: String) -> Result<()> {
    let vault = Vault::open(db)?;
    let pass = prompt_hidden("Contraseña maestra: ")?;
    let dek = vault.unlock(pass.as_str())?;

    let (category, updated, entry) = fetch_entry(&vault, &dek, &login)?;

    let estado = if entry.sdr_key.starts_with("sdr_") {
        let sk = SigningKey::derive(&dek);
        let valid = SdrKey::parse(&entry.sdr_key)
            .map(|k| k.verify_with(&sk))
            .unwrap_or(false);
        if valid { "FIRMA OK" } else { "FIRMA ALTERADA" }
    } else {
        "CLAVE PRIVADA"
    };

    eprintln!("Login:     {login} [{category}] ({estado})");
    if let Some(host) = &entry.host {
        eprintln!("Host/URL:  {host}");
    }
    if let Some(note) = &entry.note {
        eprintln!("Nota:      {note}");
    }
    eprintln!("Actualiz.: {updated}");
    println!("{}", entry.sdr_key);
    Ok(())
}
