//! Comando `save-file`: cifra y guarda un archivo completo (texto, PDF, PEM, etc.) en la bóveda.

use std::path::Path;

use zeroize::Zeroizing;

use crate::cli::prompt_hidden;
use crate::crypto::aead::encrypt_blob;
use crate::domain::keys::DataKey;
use crate::error::{Result, SandraError};
use crate::storage::vault::Vault;

/// Cifra y persiste un archivo completo en la bóveda. Reutilizable por el shell.
pub fn save_file_entry(
    vault: &Vault,
    dek: &DataKey,
    name: &str,
    path: &Path,
) -> Result<(String, usize)> {
    if !path.is_file() {
        return Err(SandraError::Crypto(format!(
            "No se encontró el archivo '{}'.",
            path.display()
        )));
    }

    let filename = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("archivo.bin")
        .to_string();

    let bytes = Zeroizing::new(std::fs::read(path)?);
    let size = bytes.len();
    let (nonce, ciphertext) = encrypt_blob(dek.as_bytes(), bytes.as_slice())?;

    vault.upsert_file(name, &filename, size, &nonce, &ciphertext)?;
    Ok((filename, size))
}

pub fn run(db: &Path, name: String, file: &Path) -> Result<()> {
    let vault = Vault::open(db)?;
    let pass = prompt_hidden("Contraseña maestra: ")?;
    let dek = vault.unlock(pass.as_str())?;

    let (filename, size) = save_file_entry(&vault, &dek, &name, file)?;
    println!("[OK] Archivo cifrado y guardado | Nombre: {name} | Origen: {filename} ({size} bytes)");

    if prompt_delete_original(file)? {
        println!("[OK] Archivo original eliminado de disco: {}", file.display());
    }
    Ok(())
}

/// Pregunta al usuario si desea eliminar el archivo original de disco tras cifrarlo.
pub fn prompt_delete_original(path: &Path) -> Result<bool> {
    use std::io::{self, Write};

    print!(
        "¿Deseas eliminar el archivo original de disco '{}'? [s/N]: ",
        path.display()
    );
    io::stdout().flush()?;

    let mut answer = String::new();
    io::stdin().read_line(&mut answer)?;
    let ans = answer.trim().to_lowercase();
    if matches!(ans.as_str(), "s" | "si" | "sí" | "y" | "yes") {
        std::fs::remove_file(path)?;
        Ok(true)
    } else {
        Ok(false)
    }
}
