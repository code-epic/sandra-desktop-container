//! Comando `view-file`: descifra un archivo de texto en memoria y lo muestra estilo `bat` sin escribir en disco.

use std::path::Path;

use zeroize::Zeroizing;

use crate::cli::prompt_hidden;
use crate::crypto::aead::decrypt_blob;
use crate::domain::keys::DataKey;
use crate::error::{Result, SandraError};
use crate::storage::vault::Vault;

const RESET: &str = "\x1b[0m";
const BOLD: &str = "\x1b[1m";
const DIM: &str = "\x1b[2m";
const CYAN: &str = "\x1b[36m";
const GREEN: &str = "\x1b[32m";
const YELLOW: &str = "\x1b[33m";

/// Descifra un archivo en memoria como texto UTF-8. Reutilizable por el shell.
pub fn view_file_in_memory(
    vault: &Vault,
    dek: &DataKey,
    name: &str,
) -> Result<(String, usize, Zeroizing<String>)> {
    let (filename, size, nonce, ciphertext, _updated) = vault.get_file(name)?;
    let plain = Zeroizing::new(decrypt_blob(dek.as_bytes(), &nonce, &ciphertext)?);
    let text = String::from_utf8(plain.to_vec()).map_err(|_| {
        SandraError::Crypto(format!(
            "El archivo '{filename}' es binario; usa 'get-file' para extraerlo a disco."
        ))
    })?;
    Ok((filename, size, Zeroizing::new(text)))
}

/// Imprime el contenido estilo `bat` con cabecera, números de línea y colorizado básico.
pub fn print_bat_style(filename: &str, size: usize, text: &str) {
    let lines: Vec<&str> = text.lines().collect();
    let width = lines.len().max(1).to_string().len().max(3);
    let bar = "─".repeat(66);

    println!("  {CYAN}┌{bar}{RESET}");
    println!(
        "  {CYAN}│{RESET} {BOLD}{filename}{RESET}  {DIM}({size} bytes, {} línea(s) — solo en memoria){RESET}",
        lines.len()
    );
    println!("  {CYAN}├{bar}{RESET}");

    for (idx, line) in lines.iter().enumerate() {
        let colored = highlight_line(line);
        println!(
            "  {CYAN}│{RESET} {DIM}{:>width$}{RESET} {CYAN}│{RESET} {colored}",
            idx + 1,
            width = width
        );
    }

    println!("  {CYAN}└{bar}{RESET}");
}

fn highlight_line(line: &str) -> String {
    let trimmed = line.trim_start();
    if trimmed.starts_with('#') || trimmed.starts_with("//") {
        return format!("{DIM}{line}{RESET}");
    }
    if let Some((k, v)) = line.split_once('=') {
        if !k.contains(' ') && !k.is_empty() {
            return format!("{YELLOW}{k}{RESET}={GREEN}{v}{RESET}");
        }
    }
    if let Some((k, v)) = line.split_once(':') {
        if trimmed.starts_with('"') || (!k.trim().contains(' ') && !k.trim().is_empty()) {
            return format!("{CYAN}{k}{RESET}:{v}");
        }
    }
    line.to_string()
}

pub fn run(db: &Path, name: String) -> Result<()> {
    let vault = Vault::open(db)?;
    let pass = prompt_hidden("Contraseña maestra: ")?;
    let dek = vault.unlock(pass.as_str())?;

    let (filename, size, text) = view_file_in_memory(&vault, &dek, &name)?;
    print_bat_style(&filename, size, &text);
    Ok(())
}
