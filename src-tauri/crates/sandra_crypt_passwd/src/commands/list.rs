//! Comando `list`: lista los logins guardados sin revelar claves.

use std::path::Path;

use crate::error::Result;
use crate::storage::vault::Vault;

pub fn run(db: &Path, category: Option<String>, search: Option<String>) -> Result<()> {
    let vault = Vault::open(db)?;
    let rows = vault.list_agenda()?;

    println!(
        "{:<25} {:<12} {:<18} ACTUALIZADO",
        "LOGIN", "CATEGORÍA", "HUELLA"
    );
    println!("{}", "-".repeat(78));

    for (login, cat, fingerprint, updated) in rows {
        if let Some(ref filter) = category {
            if &cat != filter {
                continue;
            }
        }
        if let Some(ref query) = search {
            if !login.to_lowercase().contains(&query.to_lowercase()) {
                continue;
            }
        }
        println!("{:<25} {:<12} {:<18} {}", login, cat, fingerprint, updated);
    }
    Ok(())
}
