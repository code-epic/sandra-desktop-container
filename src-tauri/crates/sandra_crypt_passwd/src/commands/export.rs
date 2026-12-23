//! Comando `export`: copia íntegra de la bóveda para otro equipo.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use crate::cli::prompt_hidden;
use crate::error::Result;
use crate::storage::vault::Vault;

pub fn run(db: &Path, out: &Path) -> Result<()> {
    let vault = Vault::open(db)?;
    let pass = prompt_hidden("Contraseña maestra para autorizar exportación: ")?;
    let _ = vault.unlock(pass.as_str())?;

    vault.checkpoint_truncate()?;
    fs::copy(db, out)?;
    fs::set_permissions(out, fs::Permissions::from_mode(0o600))?;

    println!("[OK] Base de datos cifrada exportada a {out:?} (permisos 0600).");
    Ok(())
}
