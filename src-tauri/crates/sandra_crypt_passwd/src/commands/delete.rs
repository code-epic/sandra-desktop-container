//! Comando `delete`: elimina una entrada de la agenda por login.

use std::path::Path;

use crate::cli::prompt_hidden;
use crate::error::{Result, SandraError};
use crate::storage::vault::Vault;

/// Elimina una entrada de la agenda. Reutilizable por el shell.
pub fn delete_entry(vault: &Vault, login: &str) -> Result<()> {
    if !vault.delete_agenda(login)? {
        return Err(SandraError::Crypto(format!(
            "No existe el login '{login}' en la agenda."
        )));
    }
    Ok(())
}

pub fn run(db: &Path, login: String) -> Result<()> {
    let vault = Vault::open(db)?;
    let pass = prompt_hidden("Contraseña maestra: ")?;
    let _dek = vault.unlock(pass.as_str())?;

    delete_entry(&vault, &login)?;

    println!("[OK] Entrada eliminada de la agenda: {login}");
    Ok(())
}
