//! Escritura atómica de archivos secretos con permisos 0600.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;

use crate::error::Result;

/// Escribe `data` en `path` de forma atómica y con permisos `0600`.
///
/// Crea el archivo temporal con modo `0600` desde el `open` (sin ventana
/// world-readable), lo sincroniza y lo renombra sobre el destino.
pub fn write(path: &Path, data: &[u8]) -> Result<()> {
    if let Some(dir) = path.parent() {
        if !dir.as_os_str().is_empty() {
            fs::create_dir_all(dir)?;
        }
    }

    let tmp = path.with_extension("tmp");
    {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(data)?;
        file.sync_all()?;
    }

    fs::rename(&tmp, path)?;
    // Garantiza 0600 incluso si el temporal ya existía con otros permisos.
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escribe_con_permisos_0600() {
        let dir = std::env::temp_dir().join(format!("sandra_secret_test_{}", std::process::id()));
        let path = dir.join("sk.hex");
        write(&path, b"deadbeef").unwrap();
        let meta = fs::metadata(&path).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::read(&path).unwrap(), b"deadbeef");
        let _ = fs::remove_dir_all(&dir);
    }
}
