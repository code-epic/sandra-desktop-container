//! Comando `get-file`: descifra un archivo guardado y lo escribe en disco con permisos 0600.

use std::path::{Path, PathBuf};

use crate::cli::prompt_hidden;
use crate::crypto::aead::decrypt_blob;
use crate::domain::keys::DataKey;
use crate::error::Result;
use crate::storage::vault::Vault;
use crate::util::secret_file;

/// Descifra y escribe en disco un archivo guardado en la bóveda. Reutilizable por el shell.
pub fn get_file_entry(
    vault: &Vault,
    dek: &DataKey,
    name: &str,
    out: Option<&Path>,
) -> Result<(PathBuf, usize, String)> {
    let (filename, size, nonce, ciphertext, updated) = vault.get_file(name)?;
    let plain = decrypt_blob(dek.as_bytes(), &nonce, &ciphertext)?;

    let dest = out
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(&filename));
    secret_file::write(&dest, plain.as_slice())?;

    Ok((dest, size, updated))
}

pub fn run(db: &Path, name: String, out: Option<PathBuf>) -> Result<()> {
    let vault = Vault::open(db)?;
    let pass = prompt_hidden("Contraseña maestra: ")?;
    let dek = vault.unlock(pass.as_str())?;

    let (dest, size, updated) = get_file_entry(&vault, &dek, &name, out.as_deref())?;
    println!(
        "[OK] Archivo descifrado: {} ({size} bytes, actualiz. {updated})",
        dest.display()
    );
    Ok(())
}
