//! Prueba de integración end-to-end: sellar bóveda, generar, recuperar y verificar.

use std::path::PathBuf;

use sandra_crypt_passwd::commands::delete::delete_entry;
use sandra_crypt_passwd::commands::delete_file::delete_file_entry;
use sandra_crypt_passwd::commands::generate::generate_entry;
use sandra_crypt_passwd::commands::get::fetch_entry;
use sandra_crypt_passwd::commands::get_file::get_file_entry;
use sandra_crypt_passwd::commands::save::save_entry;
use sandra_crypt_passwd::commands::save_file::save_file_entry;
use sandra_crypt_passwd::constants::SALT_LEN;
use sandra_crypt_passwd::crypto::aead::encrypt_blob;
use sandra_crypt_passwd::crypto::kdf::derive_kek;
use sandra_crypt_passwd::domain::keys::{SdrKey, SigningKey};
use sandra_crypt_passwd::storage::vault::Vault;

fn temp_db(tag: &str) -> PathBuf {
    let mut path = std::env::temp_dir();
    path.push(format!("sandra_it_{}_{}.db", tag, std::process::id()));
    let _ = std::fs::remove_file(&path);
    path
}

/// Sella la cabecera maestra y de recuperación con una DEK fija.
fn seal(vault: &Vault, pass: &str, dek: &[u8; 32]) {
    let salt = [1u8; SALT_LEN];
    let kek = derive_kek(pass, &salt).unwrap();
    let (nonce, enc) = encrypt_blob(&kek, dek).unwrap();

    let rsalt = [2u8; SALT_LEN];
    let rkek = derive_kek("frase-de-recuperacion", &rsalt).unwrap();
    let (rnonce, renc) = encrypt_blob(&rkek, dek).unwrap();

    vault
        .insert_header(&salt, &nonce, &enc, &rsalt, &rnonce, &renc)
        .unwrap();
}

#[test]
fn flujo_completo_init_generate_verify() {
    let db = temp_db("full");
    let vault = Vault::init(&db).unwrap();

    let dek = [7u8; 32];
    seal(&vault, "password-supersegura", &dek);

    let unlocked = vault.unlock("password-supersegura").unwrap();
    let sk = SigningKey::derive(&unlocked);

    let key = generate_entry(&vault, &unlocked, &sk, "root@hel1", "ssh", None, None).unwrap();

    // La clave generada es válida.
    let parsed = SdrKey::parse(key.as_str()).unwrap();
    assert!(parsed.verify_with(&sk));

    // Se recupera desde la agenda y coincide.
    let (category, _updated, entry) = fetch_entry(&vault, &unlocked, "root@hel1").unwrap();
    assert_eq!(category, "ssh");
    assert_eq!(entry.sdr_key, key.as_str());

    // Contraseña incorrecta no desbloquea.
    assert!(vault.unlock("incorrecta").is_err());

    let _ = std::fs::remove_file(&db);
}

#[test]
fn guardar_secreto_privado_y_eliminar() {
    let db = temp_db("save_delete");
    let vault = Vault::init(&db).unwrap();

    let dek = [9u8; 32];
    seal(&vault, "password-supersegura", &dek);

    let unlocked = vault.unlock("password-supersegura").unwrap();
    let jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";

    save_entry(
        &vault,
        &unlocked,
        "jwt_api_externa",
        jwt,
        "jwt",
        Some("https://api.externa.com".to_string()),
        Some("Token de sesión".to_string()),
    )
    .unwrap();

    let (category, _updated, entry) = fetch_entry(&vault, &unlocked, "jwt_api_externa").unwrap();
    assert_eq!(category, "jwt");
    assert_eq!(entry.sdr_key, jwt);

    // La huella pública no expone el secreto privado.
    let rows = vault.list_agenda().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].2, "[privada]");

    // Eliminar la entrada funciona y luego falla si se intenta borrar de nuevo.
    delete_entry(&vault, "jwt_api_externa").unwrap();
    assert!(delete_entry(&vault, "jwt_api_externa").is_err());
    assert!(fetch_entry(&vault, &unlocked, "jwt_api_externa").is_err());

    let _ = std::fs::remove_file(&db);
}

#[test]
fn guardar_y_recuperar_archivo_binario() {
    let db = temp_db("files");
    let vault = Vault::init(&db).unwrap();

    let dek = [11u8; 32];
    seal(&vault, "password-supersegura", &dek);
    let unlocked = vault.unlock("password-supersegura").unwrap();

    let src = std::env::temp_dir().join(format!("sandra_src_{}.pdf", std::process::id()));
    let dst = std::env::temp_dir().join(format!("sandra_dst_{}.pdf", std::process::id()));
    let payload = b"%PDF-1.4\n%contenido binario \x00\xff\xfe\n%%EOF";
    std::fs::write(&src, payload).unwrap();

    let (filename, size) = save_file_entry(&vault, &unlocked, "contrato_pdf", &src).unwrap();
    assert_eq!(size, payload.len());
    assert!(filename.ends_with(".pdf"));

    let (written_to, out_size, _) =
        get_file_entry(&vault, &unlocked, "contrato_pdf", Some(&dst)).unwrap();
    assert_eq!(written_to, dst);
    assert_eq!(out_size, payload.len());
    assert_eq!(std::fs::read(&dst).unwrap(), payload);

    delete_file_entry(&vault, "contrato_pdf").unwrap();
    assert!(delete_file_entry(&vault, "contrato_pdf").is_err());

    let _ = std::fs::remove_file(&src);
    let _ = std::fs::remove_file(&dst);
    let _ = std::fs::remove_file(&db);
}
