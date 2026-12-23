//! Comando `init`: crea la bóveda y muestra la frase de recuperación.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use rand::{rngs::OsRng, RngCore};

use crate::cli::prompt_hidden;
use crate::constants::SALT_LEN;
use crate::crypto::aead::encrypt_blob;
use crate::crypto::kdf::derive_kek;
use crate::error::{Result, SandraError};
use crate::recovery::generate_phrase;
use crate::storage::vault::Vault;

pub fn run(db: &Path) -> Result<()> {
    if db.exists() {
        return Err(SandraError::AlreadyExists(format!("{db:?}")));
    }

    let pass1 = prompt_hidden("Establece contraseña maestra: ")?;
    let pass2 = prompt_hidden("Confirma contraseña maestra: ")?;
    if *pass1 != *pass2 || pass1.len() < 8 {
        return Err(SandraError::Crypto(
            "Las contraseñas no coinciden o tienen menos de 8 caracteres.".to_string(),
        ));
    }

    let vault = Vault::init(db)?;
    fs::set_permissions(db, fs::Permissions::from_mode(0o600))?;

    let mut dek = [0u8; 32];
    let mut master_salt = [0u8; SALT_LEN];
    let mut recovery_salt = [0u8; SALT_LEN];
    OsRng.fill_bytes(&mut dek);
    OsRng.fill_bytes(&mut master_salt);
    OsRng.fill_bytes(&mut recovery_salt);

    let master_kek = derive_kek(pass1.as_str(), &master_salt)?;
    let (master_nonce, master_enc_dek) = encrypt_blob(&master_kek, &dek)?;

    let recovery_phrase = generate_phrase();
    let recovery_kek = derive_kek(recovery_phrase.as_str(), &recovery_salt)?;
    let (recovery_nonce, recovery_enc_dek) = encrypt_blob(&recovery_kek, &dek)?;

    vault.insert_header(
        &master_salt,
        &master_nonce,
        &master_enc_dek,
        &recovery_salt,
        &recovery_nonce,
        &recovery_enc_dek,
    )?;

    println!("\n[OK] Bóveda SQLite inicializada en {db:?}");
    println!("==================================================================");
    println!("FRASE DE RECUPERACIÓN (GUÁRDALA EN UN LUGAR FÍSICO Y SEGURO):");
    println!("  {}", *recovery_phrase);
    println!("==================================================================");
    println!("Si olvidas tu contraseña maestra o migras de equipo, usa 'recover'.");
    Ok(())
}
