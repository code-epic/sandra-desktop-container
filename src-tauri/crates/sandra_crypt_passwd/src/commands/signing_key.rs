//! Comando `export-sk`: deriva y exporta la sub-llave de firma HMAC.

use std::path::Path;

use crate::cli::prompt_hidden;
use crate::domain::keys::SigningKey;
use crate::error::Result;
use crate::storage::vault::Vault;
use crate::util::secret_file;

/// Desbloquea la bóveda, deriva `SHA256(dominio || dek)` y la escribe en `out` (0600).
pub fn run(db: &Path, out: &Path) -> Result<()> {
    let vault = Vault::open(db)?;
    let pass = prompt_hidden("Contraseña maestra: ")?;
    let dek = vault.unlock(pass.as_str())?;

    let sk = SigningKey::derive(&dek);
    let hexed = sk.to_hex();
    secret_file::write(out, hexed.as_bytes())?;

    println!("[OK] Sub-llave de firma exportada a {out:?} (0600).");
    Ok(())
}
