//! Comando `delete-file`: elimina un archivo guardado de la bóveda por su nombre.

use std::path::Path;

use crate::cli::prompt_hidden;
use crate::error::{Result, SandraError};
use crate::storage::vault::Vault;

/// Elimina un archivo guardado de la bóveda. Reutilizable por el shell.
pub fn delete_file_entry(vault: &Vault, name: &str) -> Result<()> {
    if !vault.delete_file(name)? {
        return Err(SandraError::Crypto(format!(
            "No existe el archivo '{name}' en la bóveda."
        )));
    }
    Ok(())
}

pub fn run(db: &Path, name: String) -> Result<()> {
    let vault = Vault::open(db)?;
    let pass = prompt_hidden("Contraseña maestra: ")?;
    let _dek = vault.unlock(pass.as_str())?;

    delete_file_entry(&vault, &name)?;

    println!("[OK] Archivo eliminado de la bóveda: {name}");
    Ok(())
}
