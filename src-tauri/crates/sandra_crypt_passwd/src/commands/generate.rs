//! Comando `generate`: genera, firma y guarda una clave `sdr_`.

use std::path::Path;

use zeroize::Zeroizing;

use crate::cli::prompt_hidden;
use crate::crypto::aead::encrypt_blob;
use crate::domain::entry::{AgendaEntry, KeyFingerprint};
use crate::domain::keys::{DataKey, SdrKey, SigningKey};
use crate::error::{Result, SandraError};
use crate::storage::agenda::NewAgendaRow;
use crate::storage::vault::Vault;

/// Genera, verifica y persiste una entrada de agenda. Reutilizable por el shell.
pub fn generate_entry(
    vault: &Vault,
    dek: &DataKey,
    sk: &SigningKey,
    login: &str,
    category: &str,
    host: Option<String>,
    note: Option<String>,
) -> Result<Zeroizing<String>> {
    let sdr_key = SdrKey::generate(sk);

    let parsed = SdrKey::parse(sdr_key.as_str())?;
    if !parsed.verify_with(sk) {
        return Err(SandraError::Crypto(
            "Error interno: fallo en autoverificación de firma.".to_string(),
        ));
    }

    let fingerprint = KeyFingerprint::from_full_key(sdr_key.as_str());
    let entry = AgendaEntry {
        sdr_key: (*sdr_key).clone(),
        host,
        note,
    };
    let serialized = Zeroizing::new(serde_json::to_vec(&entry)?);
    let (nonce, ciphertext) = encrypt_blob(dek.as_bytes(), serialized.as_slice())?;

    vault.upsert_agenda(&NewAgendaRow {
        login,
        category,
        fingerprint: fingerprint.as_str(),
        nonce: &nonce,
        ciphertext: &ciphertext,
    })?;

    Ok(sdr_key)
}

pub fn run(
    db: &Path,
    login: String,
    category: String,
    host: Option<String>,
    note: Option<String>,
) -> Result<()> {
    let vault = Vault::open(db)?;
    let pass = prompt_hidden("Contraseña maestra: ")?;
    let dek = vault.unlock(pass.as_str())?;
    let sk = SigningKey::derive(&dek);

    let sdr_key = generate_entry(&vault, &dek, &sk, &login, &category, host, note)?;

    println!("[OK] Login: {login} | Categoría: {category}");
    println!("Clave generada y firmada: {}", *sdr_key);
    Ok(())
}
