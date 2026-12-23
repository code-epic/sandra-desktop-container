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

#[test]
fn flujo_integrado_explorador_sdrpack_cabeceras_pdf_stego_y_auditoria() {
    use lopdf::{Dictionary, Document, Object};
    use sandra_crypt_passwd::archive::{list_archive, protect_folder_to_sdrpack};
    use sandra_crypt_passwd::headers::{lock_file_header, unlock_file_header, HeaderProtectionState};
    use sandra_crypt_passwd::pdf_engine::{edit_and_save_pdf, PdfEditOptions};
    use sandra_crypt_passwd::selector::{scan_directory, ScanQuery};
    use sandra_crypt_passwd::stego::{embed_stego, extract_stego};

    let db = temp_db("explorer_e2e");
    let vault = Vault::init(&db).unwrap();
    let dek_bytes = [29u8; 32];
    seal(&vault, "clave-maestra-2026", &dek_bytes);

    let dek = vault.unlock("clave-maestra-2026").unwrap();
    let sk = SigningKey::derive(&dek);

    let work = std::env::temp_dir().join(format!("sdr_e2e_ws_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).unwrap();

    // 1. Crear PDF base de prueba, editarlo con gobernanza No-Print y aplicar esteganografía PDF
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let content = doc.add_object(lopdf::Stream::new(
        Dictionary::new(),
        b"BT /F1 12 Tf 72 720 Td (Activo Digital) Tj ET".to_vec(),
    ));
    let p1 = doc.add_object(Dictionary::from_iter(vec![
        ("Type", "Page".into()),
        ("Parent", pages_id.into()),
        ("Contents", content.into()),
        ("MediaBox", vec![0.into(), 0.into(), 595.into(), 842.into()].into()),
    ]));
    doc.objects.insert(
        pages_id,
        Object::Dictionary(Dictionary::from_iter(vec![
            ("Type", "Pages".into()),
            ("Kids", vec![p1.into()].into()),
            ("Count", 1.into()),
        ])),
    );
    let cat_id = doc.add_object(Dictionary::from_iter(vec![
        ("Type", "Catalog".into()),
        ("Pages", pages_id.into()),
    ]));
    doc.trailer.set("Root", cat_id);

    let pdf_raw_path = work.join("base.pdf");
    let mut pdf_bytes = Vec::new();
    doc.save_to(&mut pdf_bytes).unwrap();
    std::fs::write(&pdf_raw_path, &pdf_bytes).unwrap();

    let pdf_gov_path = work.join("gobernado.pdf");
    let pdf_info = edit_and_save_pdf(
        &pdf_raw_path,
        &pdf_gov_path,
        &PdfEditOptions {
            title: Some("Expediente Soberano".into()),
            watermark_text: Some("CONFIDENCIAL".into()),
            apply_no_print_governance: true,
            ..Default::default()
        },
        Some(&dek),
        Some(&sk),
    )
    .unwrap();
    assert!(pdf_info.no_print_governance);

    let pdf_stego_path = work.join("gobernado_stego.pdf");
    let stego_rep = embed_stego(
        &pdf_gov_path,
        &pdf_stego_path,
        "auditor@sandra",
        "Traza forense verificada",
        &dek,
        &sk,
    )
    .unwrap();
    vault
        .record_audit("STEGO_PDF", &stego_rep.output_path, Some(&stego_rep.signature), None)
        .unwrap();

    let extracted = extract_stego(&pdf_stego_path, Some(&dek), Some(&sk)).unwrap();
    assert!(extracted.found && extracted.signature_valid);
    assert_eq!(
        extracted.payload.unwrap().secret_message,
        "Traza forense verificada"
    );

    // 2. Bloquear cabecera O(1) y verificar con selector `header:locked` + `sealed:true`
    let locked = lock_file_header(&pdf_stego_path, &dek, &sk).unwrap();
    assert_eq!(locked.state, HeaderProtectionState::LockedSdr);

    let (_, found) = scan_directory(
        &ScanQuery {
            root_path: work.to_string_lossy().to_string(),
            pattern: Some("*.pdf".into()),
            selectors: Some("header:locked".into()),
            max_depth: 1,
            include_dirs: false,
            include_hidden: false,
            limit: 50,
        },
        Some(&dek),
        Some(&sk),
    )
    .unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].name, "gobernado_stego.pdf");

    unlock_file_header(&pdf_stego_path, &dek, &sk).unwrap();

    // 3. Empaquetar toda la carpeta de trabajo en .sdrpack firmado y listarla en memoria
    let pack_out = std::env::temp_dir().join(format!("sdr_e2e_out_{}.sdrpack", std::process::id()));
    let pack_rep = protect_folder_to_sdrpack(&work, &pack_out, &dek, &sk, None, |_, _| {}).unwrap();
    assert!(pack_rep.signature.starts_with("sdr_sig_"));

    let listing = list_archive(&pack_out, Some(&dek), Some(&sk)).unwrap();
    assert_eq!(listing.total_entries, 3);
    assert_eq!(vault.list_audit(10).unwrap().len(), 1);

    let _ = std::fs::remove_file(&pack_out);
    let _ = std::fs::remove_dir_all(&work);
    let _ = std::fs::remove_file(&db);
}

#[test]
fn regresion_desencriptar_sobre_existente_solo_lectura_y_sdrpack_interno() {
    use std::os::unix::fs::PermissionsExt;
    use sandra_crypt_passwd::archive::{protect_folder_to_sdrpack, unprotect_sdrpack_to_folder};
    use sandra_crypt_passwd::crypto::stream::{decrypt_container_to_file, encrypt_file_streaming};

    let dek = sandra_crypt_passwd::domain::keys::DataKey::new([91u8; 32]);
    let sk = SigningKey::derive(&dek);

    let dir = std::env::temp_dir().join(format!("sdr_reg_dec_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("sub")).unwrap();

    // 1. Archivo original en modo solo lectura (0444): cifrar conservando original y luego desencriptar encima
    let doc = dir.join("contrato_confidencial.pdf");
    let content = b"%PDF-1.7\nContenido original intacto\n%%EOF";
    std::fs::write(&doc, content).unwrap();
    std::fs::set_permissions(&doc, std::fs::Permissions::from_mode(0o444)).unwrap();

    let sdr = dir.join("contrato_confidencial.pdf.sdr");
    let rep = encrypt_file_streaming(&doc, &sdr, &dek, &sk, true, None, |_, _| {}).unwrap();
    assert!(rep.signature.starts_with("sdr_sig_"));

    let (restored, _meta, ver) =
        decrypt_container_to_file(&sdr, None, &dek, &sk, |_, _| {}).unwrap();
    assert!(ver.signature_valid);
    assert_eq!(restored, doc);
    assert_eq!(std::fs::read(&restored).unwrap(), content);
    std::fs::remove_file(&sdr).unwrap();

    // 2. Empaquetar carpeta guardando el .sdrpack DENTRO de la misma carpeta y desencriptarlo
    std::fs::write(dir.join("sub/nota_español_ó.txt"), "Información crítica").unwrap();
    let pack_inside = dir.join("respaldo_interno.sdrpack");
    let pack_rep =
        protect_folder_to_sdrpack(&dir, &pack_inside, &dek, &sk, None, |_, _| {}).unwrap();
    assert!(pack_rep.signature.starts_with("sdr_sig_"));

    let restore_dir = dir.join("restaurada");
    let (_, count, _) =
        unprotect_sdrpack_to_folder(&pack_inside, &restore_dir, &dek, &sk, |_, _| {}).unwrap();
    assert_eq!(count, 2);
    assert_eq!(
        std::fs::read_to_string(restore_dir.join("sub/nota_español_ó.txt")).unwrap(),
        "Información crítica"
    );

    std::fs::set_permissions(&doc, std::fs::Permissions::from_mode(0o600)).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}
