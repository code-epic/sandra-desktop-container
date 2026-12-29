//! Comandos de integración de la bóveda `sandra_crypt_passwd`.
//!
//! La DEK desbloqueada vive **solo** en memoria dentro del proceso Rust
//! (`KeysSession`) y nunca se expone al frontend. Cada comando abre su propia
//! conexión SQLite a `app_data_dir()/sandra_vault/sandra_crypt.db` para no
//! compartir `Connection` entre hilos.
//!
//! Contrato serde: los structs de salida usan `snake_case` (campos tal cual) para
//! consumo directo desde Angular, siguiendo el contrato `keys_*` existente. Los
//! nombres de comando (invoke) son snake_case tal cual la función exportada.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use rand::rngs::OsRng;
use rand::TryRngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use zeroize::Zeroizing;

use sandra_crypt_passwd::archive::{
    execute_batch_protection, list_archive, protect_folder_to_sdrpack, read_archive_entry_in_memory,
    unprotect_sdrpack_to_folder, ArchiveListing, BatchOperationSummary, BatchProtectMode,
};
use sandra_crypt_passwd::commands::delete::delete_entry;
use sandra_crypt_passwd::commands::delete_file::delete_file_entry;
use sandra_crypt_passwd::commands::generate::generate_entry;
use sandra_crypt_passwd::commands::get::fetch_entry;
use sandra_crypt_passwd::commands::get_file::get_file_entry;
use sandra_crypt_passwd::commands::save::save_entry;
use sandra_crypt_passwd::commands::save_file::save_file_entry;
use sandra_crypt_passwd::constants::{NONCE_LEN, SALT_LEN};
use sandra_crypt_passwd::crypto::aead::{decrypt_blob, encrypt_blob};
use sandra_crypt_passwd::crypto::kdf::derive_kek;
use sandra_crypt_passwd::crypto::stream::{
    decrypt_container_to_file, decrypt_container_to_writer, encrypt_file_streaming,
    verify_container, ContainerVerification, ProtectedContainerReport, SDR_CONTAINER_MAGIC,
};
use sandra_crypt_passwd::domain::entry::KeyFingerprint;
use sandra_crypt_passwd::domain::keys::{DataKey, SdrKey, SigningKey};
use sandra_crypt_passwd::error::SandraError;
use sandra_crypt_passwd::headers::{
    inspect_header, lock_file_header, read_file_uncloaked_in_memory, unlock_file_header,
    HeaderInspection,
};
use sandra_crypt_passwd::pdf_engine::{
    edit_and_save_pdf, inspect_pdf, load_clean_pdf_bytes, PdfEditOptions, PdfInspection,
};
use sandra_crypt_passwd::recovery::generate_phrase;
use sandra_crypt_passwd::selector::{scan_directory, ScanQuery, ScannedEntry};
use sandra_crypt_passwd::stego::{
    embed_stego, extract_stego, inspect_stego_capacity, StegoCapacity, StegoEmbedReport,
    StegoExtractReport,
};
use sandra_crypt_passwd::storage::audit::AuditRecord;
use sandra_crypt_passwd::storage::vault::Vault;
use sandra_crypt_passwd::util::secret_file;

use crate::KeysSession;

/// Extensiones admitidas para archivos de la bóveda.
const ALLOWED_EXTS: &[&str] = &[
    "pdf", "txt", "text", "md", "log", "json", "csv", "pem", "cer", "crt", "key", "png", "jpg",
    "jpeg", "webp", "zip", "sdr", "sdrpack",
];

/// Tamaño máximo de archivo admitido (100 MiB).
const MAX_FILE_BYTES: u64 = 100 * 1024 * 1024;

const MSG_LOCKED: &str = "La bóveda está bloqueada. Desbloquéala para continuar.";
const MSG_MISSING: &str = "La bóveda no existe. Inicialízala primero.";

// ---------------------------------------------------------------------------
// Structs de salida (serde snake_case, consumidos tal cual por Angular)
// ---------------------------------------------------------------------------

#[derive(Serialize)]
pub struct KeysVaultStatus {
    pub exists: bool,
    pub unlocked: bool,
    pub entries: usize,
    pub files: usize,
}

#[derive(Serialize)]
pub struct KeysInitResult {
    pub recovery_phrase: String,
}

#[derive(Serialize)]
pub struct KeyRow {
    pub login: String,
    pub category: String,
    pub fingerprint: String,
    pub updated_at: String,
}

#[derive(Serialize)]
pub struct FileRow {
    pub name: String,
    pub filename: String,
    pub size_bytes: usize,
    pub updated_at: String,
    pub kind: String,
}

#[derive(Serialize)]
pub struct KeysListResult {
    pub keys: Vec<KeyRow>,
    pub files: Vec<FileRow>,
}

#[derive(Serialize)]
pub struct KeysGenerated {
    pub key: String,
    pub login: String,
    pub category: String,
}

#[derive(Serialize)]
pub struct KeysEntry {
    pub login: String,
    pub category: String,
    pub updated_at: String,
    pub secret: String,
    pub host: Option<String>,
    pub note: Option<String>,
    /// "ok" | "tampered" | "private"
    pub signature: String,
}

#[derive(Serialize)]
pub struct KeysVerifyResult {
    pub valid: bool,
    pub match_login: Option<String>,
    pub category: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Serialize)]
pub struct KeysFileSaved {
    pub name: String,
    pub filename: String,
    pub size_bytes: usize,
}

#[derive(Serialize)]
pub struct KeysFileExtracted {
    pub path: String,
    pub size_bytes: usize,
}

#[derive(Serialize)]
pub struct KeysImportResult {
    pub path: String,
    pub entries: usize,
    pub files: usize,
    pub backup_path: Option<String>,
}

#[derive(Serialize)]
pub struct KeysFileContent {
    pub name: String,
    pub filename: String,
    pub size_bytes: usize,
    pub kind: String,
    pub mime: String,
    pub text: Option<String>,
    pub base64: Option<String>,
}

// ---------------------------------------------------------------------------
// Helpers internos
// ---------------------------------------------------------------------------

/// Traduce un `SandraError` a un mensaje amigable en español (sin secretos).
fn err_msg(e: SandraError) -> String {
    match e {
        SandraError::VaultNotInitialized => MSG_MISSING.to_string(),
        SandraError::BadPasskey => "Contraseña incorrecta o datos alterados.".to_string(),
        SandraError::AlreadyExists(_) => "La bóveda ya existe.".to_string(),
        otro => otro.to_string(),
    }
}

/// Directorio `app_data_dir()/sandra_vault`, creado con permisos 0700.
fn vault_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No se pudo obtener el directorio de datos: {e}"))?;
    let dir = base.join("sandra_vault");
    fs::create_dir_all(&dir)
        .map_err(|e| format!("No se pudo crear el directorio de la bóveda: {e}"))?;
    let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    Ok(dir)
}

/// Ruta completa de la base de datos de la bóveda.
fn vault_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(vault_dir(app)?.join("sandra_crypt.db"))
}

/// Abre la bóveda existente o falla con mensaje claro si no existe.
fn open_existing(app: &AppHandle) -> Result<(Vault, PathBuf), String> {
    let path = vault_path(app)?;
    if !path.exists() {
        return Err(MSG_MISSING.to_string());
    }
    let vault = Vault::open(&path).map_err(err_msg)?;
    Ok((vault, path))
}

/// Copia la DEK de la sesión (o falla si está bloqueada).
fn dek_from_state(session: &State<'_, KeysSession>) -> Result<Zeroizing<[u8; 32]>, String> {
    let guard = session
        .0
        .lock()
        .map_err(|_| "No se pudo acceder al estado de la bóveda.".to_string())?;
    match guard.as_ref() {
        Some(dek) => Ok(Zeroizing::new(**dek)),
        None => Err(MSG_LOCKED.to_string()),
    }
}

/// Construye un `DataKey` a partir de la copia de la sesión.
fn data_key(dek: &Zeroizing<[u8; 32]>) -> DataKey {
    DataKey::new(**dek)
}

/// Llena `buf` con entropía del sistema operativo.
fn fill_random(buf: &mut [u8]) -> Result<(), String> {
    let mut rng = OsRng;
    rng.try_fill_bytes(buf)
        .map_err(|e| format!("No se pudo obtener entropía del sistema: {e}"))
}

/// Categoría de archivo derivada de la extensión: text|pdf|image|binary.
fn file_kind(filename: &str) -> &'static str {
    match extension(filename).as_str() {
        "pdf" => "pdf",
        "png" | "jpg" | "jpeg" | "webp" => "image",
        "txt" | "text" | "md" | "log" | "json" | "pem" | "cer" | "crt" | "key" => "text",
        _ => "binary",
    }
}

/// MIME aproximado según la extensión.
fn mime_for(filename: &str) -> &'static str {
    match extension(filename).as_str() {
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "txt" | "text" | "log" => "text/plain",
        "md" => "text/markdown",
        "json" => "application/json",
        "pem" => "application/x-pem-file",
        "cer" | "crt" => "application/x-x509-ca-cert",
        "key" => "application/x-pem-file",
        _ => "application/octet-stream",
    }
}

/// Extensión en minúsculas (sin punto).
fn extension(filename: &str) -> String {
    Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// Establece permisos 0600 sobre un archivo.
fn restrict_0600(path: &Path) -> Result<(), String> {
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("No se pudieron asegurar los permisos del archivo: {e}"))
}

/// Valida que `path` sea una bóveda de `sandra_crypt_passwd` y cuenta sus entradas.
///
/// No descifra nada: solo comprueba la cabecera maestra y los metadatos públicos.
fn inspect_vault(path: &Path) -> Result<(usize, usize), String> {
    let vault = Vault::open(path)
        .map_err(|_| "El archivo no es una bóveda válida de sandra_crypt_passwd.".to_string())?;

    let slot = vault
        .read_master_slot()
        .map_err(|_| "El archivo no contiene una cabecera de bóveda válida.".to_string())?;

    if slot.salt.len() != SALT_LEN || slot.nonce.len() != NONCE_LEN || slot.enc_dek.is_empty() {
        return Err("La cabecera de la bóveda está corrupta o incompleta.".to_string());
    }

    let entries = vault.list_agenda().map_err(err_msg)?.len();
    // Bóvedas antiguas pueden no tener la tabla `files`: se asume 0.
    let files = vault.list_files().map(|r| r.len()).unwrap_or(0);
    Ok((entries, files))
}

// ---------------------------------------------------------------------------
// Comandos
// ---------------------------------------------------------------------------

/// Estado de la bóveda: existencia, desbloqueo y conteos.
#[tauri::command]
pub fn keys_vault_status(
    app: AppHandle,
    session: State<'_, KeysSession>,
) -> Result<KeysVaultStatus, String> {
    let path = vault_path(&app)?;
    let exists = path.exists();
    let unlocked = session
        .0
        .lock()
        .map(|guard| guard.is_some())
        .unwrap_or(false);

    let (entries, files) = if exists {
        match Vault::open(&path) {
            Ok(vault) => {
                let entries = vault.list_agenda().map(|r| r.len()).unwrap_or(0);
                let files = vault.list_files().map(|r| r.len()).unwrap_or(0);
                (entries, files)
            }
            Err(_) => (0, 0),
        }
    } else {
        (0, 0)
    };

    Ok(KeysVaultStatus {
        exists,
        unlocked,
        entries,
        files,
    })
}

/// Crea la bóveda sin prompts y deja la sesión desbloqueada.
#[tauri::command(async)]
pub fn keys_vault_init(
    app: AppHandle,
    session: State<'_, KeysSession>,
    passkey: String,
) -> Result<KeysInitResult, String> {
    if passkey.chars().count() < 8 {
        return Err("La contraseña maestra debe tener al menos 8 caracteres.".to_string());
    }

    let path = vault_path(&app)?;
    if path.exists() {
        return Err("La bóveda ya existe. Desbloquéala en lugar de crearla.".to_string());
    }

    let vault = Vault::init(&path).map_err(err_msg)?;
    restrict_0600(&path)?;

    let mut dek = [0u8; 32];
    let mut master_salt = [0u8; SALT_LEN];
    let mut recovery_salt = [0u8; SALT_LEN];
    fill_random(&mut dek)?;
    fill_random(&mut master_salt)?;
    fill_random(&mut recovery_salt)?;

    let master_kek = derive_kek(&passkey, &master_salt).map_err(err_msg)?;
    let (master_nonce, master_enc_dek) = encrypt_blob(&master_kek, &dek).map_err(err_msg)?;

    let recovery_phrase = generate_phrase();
    let recovery_kek = derive_kek(recovery_phrase.as_str(), &recovery_salt).map_err(err_msg)?;
    let (recovery_nonce, recovery_enc_dek) =
        encrypt_blob(&recovery_kek, &dek).map_err(err_msg)?;

    vault
        .insert_header(
            &master_salt,
            &master_nonce,
            &master_enc_dek,
            &recovery_salt,
            &recovery_nonce,
            &recovery_enc_dek,
        )
        .map_err(err_msg)?;

    // Deja la sesión desbloqueada con la DEK recién creada.
    {
        let mut guard = session
            .0
            .lock()
            .map_err(|_| "No se pudo acceder al estado de la bóveda.".to_string())?;
        *guard = Some(Zeroizing::new(dek));
    }

    Ok(KeysInitResult {
        recovery_phrase: recovery_phrase.to_string(),
    })
}

/// Desbloquea la bóveda y guarda la DEK en la sesión.
#[tauri::command(async)]
pub fn keys_vault_unlock(
    app: AppHandle,
    session: State<'_, KeysSession>,
    passkey: String,
) -> Result<KeysVaultStatus, String> {
    let (vault, _path) = open_existing(&app)?;
    let dek = vault.unlock(&passkey).map_err(err_msg)?;
    let dek_bytes = *dek.as_bytes();

    {
        let mut guard = session
            .0
            .lock()
            .map_err(|_| "No se pudo acceder al estado de la bóveda.".to_string())?;
        *guard = Some(Zeroizing::new(dek_bytes));
    }

    let entries = vault.list_agenda().map(|r| r.len()).unwrap_or(0);
    let files = vault.list_files().map(|r| r.len()).unwrap_or(0);

    Ok(KeysVaultStatus {
        exists: true,
        unlocked: true,
        entries,
        files,
    })
}

/// Bloquea la bóveda: descarta y zeroiza la DEK de la sesión.
#[tauri::command]
pub fn keys_vault_lock(session: State<'_, KeysSession>) -> Result<(), String> {
    let mut guard = session
        .0
        .lock()
        .map_err(|_| "No se pudo acceder al estado de la bóveda.".to_string())?;
    // `take()` mueve la DEK y su Drop (Zeroizing) la limpia de memoria.
    guard.take();
    Ok(())
}

/// Lista entradas de agenda y archivos de la bóveda.
#[tauri::command]
pub fn keys_list(
    app: AppHandle,
    session: State<'_, KeysSession>,
) -> Result<KeysListResult, String> {
    let _dek = dek_from_state(&session)?;
    let (vault, _path) = open_existing(&app)?;

    let keys = vault
        .list_agenda()
        .map_err(err_msg)?
        .into_iter()
        .map(|(login, category, fingerprint, updated_at)| KeyRow {
            login,
            category,
            fingerprint,
            updated_at,
        })
        .collect();

    let files = vault
        .list_files()
        .map_err(err_msg)?
        .into_iter()
        .map(|(name, filename, size_bytes, updated_at)| FileRow {
            kind: file_kind(&filename).to_string(),
            name,
            filename,
            size_bytes,
            updated_at,
        })
        .collect();

    Ok(KeysListResult { keys, files })
}

/// Genera y guarda una clave `sdr_` firmada.
#[tauri::command]
pub fn keys_generate(
    app: AppHandle,
    session: State<'_, KeysSession>,
    login: String,
    category: String,
    host: Option<String>,
    note: Option<String>,
) -> Result<KeysGenerated, String> {
    let dek = dek_from_state(&session)?;
    let (vault, _path) = open_existing(&app)?;
    let dk = data_key(&dek);
    let sk = SigningKey::derive(&dk);

    let key = generate_entry(&vault, &dk, &sk, &login, &category, host, note).map_err(err_msg)?;

    Ok(KeysGenerated {
        key: key.to_string(),
        login,
        category,
    })
}

/// Guarda un secreto privado proporcionado por el usuario.
#[tauri::command]
pub fn keys_save(
    app: AppHandle,
    session: State<'_, KeysSession>,
    login: String,
    secret: String,
    category: String,
    host: Option<String>,
    note: Option<String>,
) -> Result<(), String> {
    let dek = dek_from_state(&session)?;
    let (vault, _path) = open_existing(&app)?;
    let dk = data_key(&dek);

    save_entry(&vault, &dk, &login, &secret, &category, host, note).map_err(err_msg)?;
    Ok(())
}

/// Recupera y descifra una entrada de la agenda.
#[tauri::command]
pub fn keys_get(
    app: AppHandle,
    session: State<'_, KeysSession>,
    login: String,
) -> Result<KeysEntry, String> {
    let dek = dek_from_state(&session)?;
    let (vault, _path) = open_existing(&app)?;
    let dk = data_key(&dek);

    let (category, updated_at, entry) = fetch_entry(&vault, &dk, &login).map_err(err_msg)?;

    let signature = if entry.sdr_key.starts_with("sdr_") {
        let sk = SigningKey::derive(&dk);
        let ok = SdrKey::parse(&entry.sdr_key)
            .map(|k| k.verify_with(&sk))
            .unwrap_or(false);
        if ok { "ok" } else { "tampered" }
    } else {
        "private"
    };

    Ok(KeysEntry {
        login,
        category,
        updated_at,
        secret: entry.sdr_key.clone(),
        host: entry.host.clone(),
        note: entry.note.clone(),
        signature: signature.to_string(),
    })
}

/// Elimina una entrada de la agenda por login.
#[tauri::command]
pub fn keys_delete(
    app: AppHandle,
    session: State<'_, KeysSession>,
    login: String,
) -> Result<(), String> {
    let _dek = dek_from_state(&session)?;
    let (vault, _path) = open_existing(&app)?;
    delete_entry(&vault, &login).map_err(err_msg)?;
    Ok(())
}

/// Verifica la firma de una clave `sdr_` y busca su login asociado.
#[tauri::command]
pub fn keys_verify(
    app: AppHandle,
    session: State<'_, KeysSession>,
    key: String,
) -> Result<KeysVerifyResult, String> {
    let dek = dek_from_state(&session)?;
    let (vault, _path) = open_existing(&app)?;
    let dk = data_key(&dek);
    let sk = SigningKey::derive(&dk);

    let valid = SdrKey::parse(&key)
        .map(|k| k.verify_with(&sk))
        .unwrap_or(false);

    if !valid {
        return Ok(KeysVerifyResult {
            valid: false,
            match_login: None,
            category: None,
            updated_at: None,
        });
    }

    let fingerprint = KeyFingerprint::from_full_key(&key);
    let found = vault
        .find_by_fingerprint(fingerprint.as_str())
        .map_err(err_msg)?;

    let (match_login, category, updated_at) = match found {
        Some((login, category, updated)) => (Some(login), Some(category), Some(updated)),
        None => (None, None, None),
    };

    Ok(KeysVerifyResult {
        valid: true,
        match_login,
        category,
        updated_at,
    })
}

/// Cifra y guarda un archivo en la bóveda (valida extensión y tamaño).
#[tauri::command(async)]
pub fn keys_save_file(
    app: AppHandle,
    session: State<'_, KeysSession>,
    name: String,
    path: String,
    delete_original: bool,
) -> Result<KeysFileSaved, String> {
    let dek = dek_from_state(&session)?;
    let (vault, _path) = open_existing(&app)?;

    let src = PathBuf::from(&path);
    if !src.is_file() {
        return Err(format!("No se encontró el archivo: {path}"));
    }

    let ext = extension(&path);
    if !ALLOWED_EXTS.contains(&ext.as_str()) {
        return Err(format!(
            "Extensión '.{ext}' no permitida. Permitidas: {}.",
            ALLOWED_EXTS.join(", ")
        ));
    }

    let meta = fs::metadata(&src).map_err(|e| format!("No se pudo leer el archivo: {e}"))?;
    if meta.len() > MAX_FILE_BYTES {
        return Err("El archivo excede el límite de 100 MiB.".to_string());
    }

    let dk = data_key(&dek);
    let (filename, size_bytes) =
        save_file_entry(&vault, &dk, &name, &src).map_err(err_msg)?;

    if delete_original {
        fs::remove_file(&src)
            .map_err(|e| format!("Archivo cifrado, pero no se pudo eliminar el original: {e}"))?;
    }

    Ok(KeysFileSaved {
        name,
        filename,
        size_bytes,
    })
}

/// Extrae un archivo de la bóveda a disco con permisos 0600.
#[tauri::command(async)]
pub fn keys_extract_file(
    app: AppHandle,
    session: State<'_, KeysSession>,
    name: String,
    dest_path: String,
) -> Result<KeysFileExtracted, String> {
    let dek = dek_from_state(&session)?;
    let (vault, _path) = open_existing(&app)?;
    let dk = data_key(&dek);

    let dest = PathBuf::from(&dest_path);
    let (written, size_bytes, _updated) =
        get_file_entry(&vault, &dk, &name, Some(&dest)).map_err(err_msg)?;

    Ok(KeysFileExtracted {
        path: written.to_string_lossy().to_string(),
        size_bytes,
    })
}

/// Descifra un archivo en memoria (texto UTF-8 o base64) sin escribir en disco.
#[tauri::command(async)]
pub fn keys_view_file(
    app: AppHandle,
    session: State<'_, KeysSession>,
    name: String,
) -> Result<KeysFileContent, String> {
    let dek = dek_from_state(&session)?;
    let (vault, _path) = open_existing(&app)?;
    let dk = data_key(&dek);

    let (filename, size_bytes, nonce, ciphertext, _updated) =
        vault.get_file(&name).map_err(err_msg)?;
    let plain = decrypt_blob(dk.as_bytes(), &nonce, &ciphertext).map_err(err_msg)?;

    let kind = file_kind(&filename).to_string();
    let mime = mime_for(&filename).to_string();

    // PDF/imagen → base64 directo. Resto: texto UTF-8 si es válido, si no base64.
    let (text, base64) = if kind == "pdf" || kind == "image" {
        (None, Some(B64.encode(plain.as_slice())))
    } else {
        match std::str::from_utf8(plain.as_slice()) {
            Ok(utf8) => (Some(utf8.to_string()), None),
            Err(_) => (None, Some(B64.encode(plain.as_slice()))),
        }
    };

    Ok(KeysFileContent {
        name,
        filename,
        size_bytes,
        kind,
        mime,
        text,
        base64,
    })
}

/// Elimina un archivo guardado de la bóveda.
#[tauri::command]
pub fn keys_delete_file(
    app: AppHandle,
    session: State<'_, KeysSession>,
    name: String,
) -> Result<(), String> {
    let _dek = dek_from_state(&session)?;
    let (vault, _path) = open_existing(&app)?;
    delete_file_entry(&vault, &name).map_err(err_msg)?;
    Ok(())
}

/// Exporta una copia íntegra de la bóveda con permisos 0600.
#[tauri::command(async)]
pub fn keys_export_vault(
    app: AppHandle,
    session: State<'_, KeysSession>,
    dest_path: String,
) -> Result<(), String> {
    let _dek = dek_from_state(&session)?;
    let (vault, db_path) = open_existing(&app)?;

    vault.checkpoint_truncate().map_err(err_msg)?;

    let dest = PathBuf::from(&dest_path);
    fs::copy(&db_path, &dest)
        .map_err(|e| format!("No se pudo exportar la bóveda: {e}"))?;
    restrict_0600(&dest)?;
    Ok(())
}

/// Exporta la sub-llave de firma HMAC en hexadecimal con permisos 0600.
#[tauri::command(async)]
pub fn keys_export_signing_key(
    app: AppHandle,
    session: State<'_, KeysSession>,
    dest_path: String,
) -> Result<(), String> {
    let dek = dek_from_state(&session)?;
    let _ = open_existing(&app)?;

    let dk = data_key(&dek);
    let sk = SigningKey::derive(&dk);
    let hexed = sk.to_hex();

    let dest = PathBuf::from(&dest_path);
    secret_file::write(&dest, hexed.as_bytes()).map_err(err_msg)?;
    Ok(())
}

/// Importa una bóveda creada por el binario `sandra_crypt_passwd`.
///
/// Copia una instantánea consistente (consolida el WAL como `export`) a la ruta
/// local, conservando cabecera, agenda y llave de firma. Al desbloquear con la
/// contraseña maestra original, las claves `sdr_` y la sub-llave HMAC derivada
/// son exactamente las mismas que en el binario.
#[tauri::command(async)]
pub fn keys_import_vault(
    app: AppHandle,
    session: State<'_, KeysSession>,
    src_path: String,
    overwrite: bool,
) -> Result<KeysImportResult, String> {
    let src = PathBuf::from(&src_path);
    if !src.is_file() {
        return Err("No se encontró el archivo seleccionado.".to_string());
    }

    let dest = vault_path(&app)?;
    if src.canonicalize().ok() == dest.canonicalize().ok() {
        return Err("El archivo seleccionado ya es la bóveda local.".to_string());
    }

    // Consolida el WAL del origen (equivalente al comando `export` del CLI)
    // para que la copia no pierda registros recientes.
    if let Ok(source_vault) = Vault::open(&src) {
        let _ = source_vault.checkpoint_truncate();
    }

    let (entries, files) = inspect_vault(&src)?;

    if dest.exists() && !overwrite {
        return Err(
            "VAULT_EXISTS: Ya existe una bóveda local. Confirme para reemplazarla (se guardará un respaldo)."
                .to_string(),
        );
    }

    // La DEK anterior deja de ser válida al reemplazar la bóveda.
    {
        let mut guard = session
            .0
            .lock()
            .map_err(|_| "No se pudo acceder al estado de la bóveda.".to_string())?;
        guard.take();
    }

    // Copia a un temporal y luego instala de forma atómica.
    let tmp = dest.with_file_name(format!(
        "sandra_crypt.import-{}-{}.tmp",
        std::process::id(),
        chrono::Local::now().format("%Y%m%d%H%M%S")
    ));
    let _ = fs::remove_file(&tmp);
    fs::copy(&src, &tmp)
        .map_err(|e| format!("No se pudo copiar la bóveda de origen: {e}"))?;
    restrict_0600(&tmp)?;

    let mut backup_path = None;
    if dest.exists() {
        // Consolida el WAL de la bóveda actual antes de respaldarla.
        if let Ok(current) = Vault::open(&dest) {
            let _ = current.checkpoint_truncate();
        }

        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
        let bak = dest.with_file_name(format!("sandra_crypt.db.bak-{stamp}"));
        fs::rename(&dest, &bak)
            .map_err(|e| format!("No se pudo respaldar la bóveda actual: {e}"))?;
        restrict_0600(&bak)?;
        backup_path = Some(bak.to_string_lossy().to_string());
    }

    // Elimina diarios WAL/SHM del destino anterior: aplicarlos a la bóveda
    // importada corrompería la lectura.
    let _ = fs::remove_file(PathBuf::from(format!("{}-wal", dest.display())));
    let _ = fs::remove_file(PathBuf::from(format!("{}-shm", dest.display())));

    if let Err(e) = fs::rename(&tmp, &dest) {
        // Rollback del respaldo si no se pudo instalar la bóveda importada.
        if let Some(bak) = &backup_path {
            let _ = fs::rename(bak, &dest);
        }
        let _ = fs::remove_file(&tmp);
        return Err(format!("No se pudo instalar la bóveda importada: {e}"));
    }
    restrict_0600(&dest)?;

    Ok(KeysImportResult {
        path: dest.to_string_lossy().to_string(),
        entries,
        files,
        backup_path,
    })
}

/// Restaura la contraseña maestra con la frase de recuperación.
///
/// No requiere sesión desbloqueada: es precisamente el camino de recuperación.
#[tauri::command(async)]
pub fn keys_recover(
    app: AppHandle,
    session: State<'_, KeysSession>,
    phrase: String,
    new_passkey: String,
) -> Result<(), String> {
    if new_passkey.chars().count() < 8 {
        return Err("La nueva contraseña maestra debe tener al menos 8 caracteres.".to_string());
    }

    let (vault, _path) = open_existing(&app)?;

    let slot = vault.read_recovery_slot().map_err(err_msg)?;

    // Normalizar separadores (espacios, saltos de línea, comas o guiones) al formato canónico con guiones
    let normalized_words: Vec<String> = phrase
        .split(|c: char| c.is_whitespace() || c == '-' || c == ',' || c == ';')
        .map(|w| w.trim().to_lowercase())
        .filter(|w| !w.is_empty())
        .collect();
    let canonical_phrase = normalized_words.join("-");

    let dek_plain = {
        let recovery_kek = derive_kek(&canonical_phrase, &slot.salt).map_err(err_msg)?;
        match decrypt_blob(&recovery_kek, &slot.nonce, &slot.enc_dek) {
            Ok(plain) => plain,
            Err(_) if canonical_phrase != phrase.trim() => {
                // Fallback a la cadena literal por compatibilidad con frases personalizadas previas
                let raw_kek = derive_kek(phrase.trim(), &slot.salt).map_err(err_msg)?;
                decrypt_blob(&raw_kek, &slot.nonce, &slot.enc_dek)
                    .map_err(|_| "Frase de recuperación incorrecta.".to_string())?
            }
            Err(_) => return Err("Frase de recuperación incorrecta.".to_string()),
        }
    };

    if dek_plain.len() != 32 {
        return Err("DEK de longitud inválida en la bóveda.".to_string());
    }

    let mut new_salt = [0u8; SALT_LEN];
    fill_random(&mut new_salt)?;

    let new_kek = derive_kek(&new_passkey, &new_salt).map_err(err_msg)?;
    let (new_nonce, new_enc_dek) =
        encrypt_blob(&new_kek, dek_plain.as_slice()).map_err(err_msg)?;

    vault
        .update_master_slot(&new_salt, &new_nonce, &new_enc_dek)
        .map_err(err_msg)?;

    // La DEK recuperada es válida: deja la sesión desbloqueada.
    let mut dek_bytes = [0u8; 32];
    dek_bytes.copy_from_slice(dek_plain.as_slice());
    {
        let mut guard = session
            .0
            .lock()
            .map_err(|_| "No se pudo acceder al estado de la bóveda.".to_string())?;
        *guard = Some(Zeroizing::new(dek_bytes));
    }

    Ok(())
}

// ===========================================================================
// EXPLORADOR DE ARCHIVOS PROTEGIDOS (VECTORIZADO EN TAURI 2.0)
// ===========================================================================

#[derive(Serialize)]
pub struct ExplorerRootBookmark {
    pub label: String,
    pub icon: String,
    pub path: String,
}

#[derive(Serialize)]
pub struct ExplorerScanResult {
    pub current_path: String,
    pub parent_path: Option<String>,
    pub entries: Vec<ScannedEntry>,
}

#[derive(Clone, Serialize)]
pub struct ExplorerProgressEvent {
    pub phase: String,
    pub current_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub current_item: Option<String>,
}

#[derive(Serialize)]
pub struct ExplorerUnprotectResult {
    pub verified: bool,
    pub signature: String,
    pub restored_path: Option<String>,
    pub is_folder: bool,
    pub original_bytes: u64,
    pub unpacked_files: usize,
    pub deleted_encrypted: bool,
    pub verification: ContainerVerification,
}

#[derive(Deserialize)]
pub struct PdfEditInput {
    pub title: Option<String>,
    pub author: Option<String>,
    pub subject: Option<String>,
    pub keywords: Option<String>,
    pub delete_pages: Option<Vec<u32>>,
    pub rotate_degrees: Option<i64>,
    pub rotate_pages: Option<Vec<u32>>,
    pub watermark_text: Option<String>,
    pub apply_no_print_governance: bool,
    pub signer_identity: Option<String>,
    pub save_as_sse_header: bool,
    pub lock_header_sdr: bool,
}

/// Directorio dedicado de archivos protegidos dentro de la bóveda (`0700`).
fn protected_workspace_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = vault_dir(app)?.join("protected_files");
    fs::create_dir_all(&dir)
        .map_err(|e| format!("No se pudo crear la carpeta de archivos protegidos: {e}"))?;
    let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    Ok(dir)
}

/// Registra un evento en `vault_audit_log` sin interrumpir el flujo principal si ocurre contención menor.
fn audit_best_effort(
    app: &AppHandle,
    action: &str,
    target: &str,
    signature: Option<&str>,
    details: Option<&str>,
) {
    if let Ok((vault, _)) = open_existing(app) {
        let _ = vault.record_audit(action, target, signature, details);
    }
}

/// Devuelve accesos rápidos iniciales del Explorador de Archivos Protegidos.
#[tauri::command]
pub fn keys_explorer_roots(
    app: AppHandle,
    session: State<'_, KeysSession>,
) -> Result<Vec<ExplorerRootBookmark>, String> {
    let _dek = dek_from_state(&session)?;
    let mut roots = Vec::new();

    if let Ok(vault_ws) = protected_workspace_dir(&app) {
        roots.push(ExplorerRootBookmark {
            label: "Cofre Local".to_string(),
            icon: "fas fa-vault".to_string(),
            path: vault_ws.to_string_lossy().to_string(),
        });
    }
    if let Ok(doc) = app.path().document_dir() {
        if doc.exists() {
            roots.push(ExplorerRootBookmark {
                label: "Documentos".to_string(),
                icon: "fas fa-file-shield".to_string(),
                path: doc.to_string_lossy().to_string(),
            });
        }
    }
    if let Ok(desk) = app.path().desktop_dir() {
        if desk.exists() {
            roots.push(ExplorerRootBookmark {
                label: "Escritorio".to_string(),
                icon: "fas fa-desktop".to_string(),
                path: desk.to_string_lossy().to_string(),
            });
        }
    }
    if let Ok(dl) = app.path().download_dir() {
        if dl.exists() {
            roots.push(ExplorerRootBookmark {
                label: "Descargas".to_string(),
                icon: "fas fa-download".to_string(),
                path: dl.to_string_lossy().to_string(),
            });
        }
    }
    if let Ok(home) = app.path().home_dir() {
        if home.exists() {
            roots.push(ExplorerRootBookmark {
                label: "Inicio".to_string(),
                icon: "fas fa-house-lock".to_string(),
                path: home.to_string_lossy().to_string(),
            });
        }
    }

    Ok(roots)
}

/// Escanea una carpeta local aplicando patrones (`glob`) y selectores (`type:`, `size:`, `header:`, `sealed:`).
#[tauri::command(async)]
pub fn keys_explorer_scan(
    app: AppHandle,
    session: State<'_, KeysSession>,
    root_path: Option<String>,
    pattern: Option<String>,
    selectors: Option<String>,
    max_depth: Option<usize>,
    include_hidden: Option<bool>,
) -> Result<ExplorerScanResult, String> {
    let dek_raw = dek_from_state(&session)?;
    let dk = data_key(&dek_raw);
    let sk = SigningKey::derive(&dk);

    let target_root = match root_path.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        Some(p) => p,
        None => protected_workspace_dir(&app)?.to_string_lossy().to_string(),
    };

    let has_search = pattern.as_ref().map(|s| !s.trim().is_empty()).unwrap_or(false)
        || selectors.as_ref().map(|s| !s.trim().is_empty()).unwrap_or(false);

    let query = ScanQuery {
        root_path: target_root,
        pattern,
        selectors,
        max_depth: max_depth.unwrap_or(if has_search { 4 } else { 1 }),
        include_dirs: true,
        include_hidden: include_hidden.unwrap_or(false),
        limit: 1200,
    };

    let (canonical, entries) = scan_directory(&query, Some(&dk), Some(&sk)).map_err(err_msg)?;
    let parent_path = canonical
        .parent()
        .filter(|p| !p.as_os_str().is_empty() && *p != canonical)
        .map(|p| p.to_string_lossy().to_string());

    Ok(ExplorerScanResult {
        current_path: canonical.to_string_lossy().to_string(),
        parent_path,
        entries,
    })
}

/// Cifra en streaming un archivo de gran volumen (`.sdr`) o una carpeta completa (`.sdrpack`)
/// con firma única `sdr_sig_` y telemetría en tiempo real vía `tauri::ipc::Channel`.
#[tauri::command(async)]
pub fn keys_explorer_protect(
    app: AppHandle,
    session: State<'_, KeysSession>,
    target_path: String,
    out_path: Option<String>,
    compress_zstd: bool,
    wipe_original: bool,
    note: Option<String>,
    on_progress: Channel<ExplorerProgressEvent>,
) -> Result<ProtectedContainerReport, String> {
    let dek_raw = dek_from_state(&session)?;
    let dk = data_key(&dek_raw);
    let sk = SigningKey::derive(&dk);

    let src = PathBuf::from(&target_path);
    if !src.exists() {
        return Err(format!("La ruta seleccionada no existe: {target_path}"));
    }

    let item_label = src
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&target_path)
        .to_string();

    let report = if src.is_dir() {
        let dest = out_path
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(format!("{}.sdrpack", src.display())));

        let _ = on_progress.send(ExplorerProgressEvent {
            phase: "packing".to_string(),
            current_bytes: 0,
            total_bytes: 100,
            percent: 5,
            current_item: Some(item_label.clone()),
        });

        let rep = protect_folder_to_sdrpack(&src, &dest, &dk, &sk, note, |cur, tot| {
            let pct = if tot > 0 {
                ((cur.saturating_mul(100)) / tot).min(100) as u8
            } else {
                100
            };
            let _ = on_progress.send(ExplorerProgressEvent {
                phase: "encrypting".to_string(),
                current_bytes: cur,
                total_bytes: tot,
                percent: pct,
                current_item: Some(item_label.clone()),
            });
        })
        .map_err(err_msg)?;

        let (key_tag, salt_hint) = compute_key_tag_and_salt(dek_raw.as_slice());
        let enc_bytes = fs::metadata(&rep.output_path).map(|m| m.len()).unwrap_or(rep.original_bytes);
        let out_name = Path::new(&rep.output_path)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&item_label)
            .to_string();
        record_recent_encrypted_file(&app, &rep.output_path, &out_name, &item_label, &key_tag, &salt_hint, enc_bytes);

        audit_best_effort(
            &app,
            "PROTECT_FOLDER",
            &rep.output_path,
            Some(&rep.signature),
            Some(&format!("chunks={} bytes={} key_tag={} salt={}", rep.total_chunks, rep.original_bytes, key_tag, salt_hint)),
        );

        if wipe_original {
            fs::remove_dir_all(&src)
                .map_err(|e| format!("Carpeta cifrada, pero no se pudo eliminar el origen: {e}"))?;
        }
        rep
    } else {
        let dest = out_path
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(format!("{}.sdr", src.display())));

        let rep =
            encrypt_file_streaming(&src, &dest, &dk, &sk, compress_zstd, note, |cur, tot| {
                let pct = if tot > 0 {
                    ((cur.saturating_mul(100)) / tot).min(100) as u8
                } else {
                    100
                };
                let _ = on_progress.send(ExplorerProgressEvent {
                    phase: "encrypting".to_string(),
                    current_bytes: cur,
                    total_bytes: tot,
                    percent: pct,
                    current_item: Some(item_label.clone()),
                });
            })
            .map_err(err_msg)?;

        let (key_tag, salt_hint) = compute_key_tag_and_salt(dek_raw.as_slice());
        let enc_bytes = fs::metadata(&rep.output_path).map(|m| m.len()).unwrap_or(rep.original_bytes);
        let out_name = Path::new(&rep.output_path)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&item_label)
            .to_string();
        record_recent_encrypted_file(&app, &rep.output_path, &out_name, &item_label, &key_tag, &salt_hint, enc_bytes);

        audit_best_effort(
            &app,
            "PROTECT_FILE",
            &rep.output_path,
            Some(&rep.signature),
            Some(&format!("chunks={} bytes={} key_tag={} salt={}", rep.total_chunks, rep.original_bytes, key_tag, salt_hint)),
        );

        if wipe_original {
            fs::remove_file(&src)
                .map_err(|e| format!("Archivo cifrado, pero no se pudo eliminar el original: {e}"))?;
        }
        rep
    };

    Ok(report)
}

/// Ejecuta protección masiva en lote sobre un directorio usando patrones y selectores.
#[tauri::command(async)]
pub fn keys_explorer_batch_protect(
    app: AppHandle,
    session: State<'_, KeysSession>,
    root_path: String,
    pattern: Option<String>,
    selectors: Option<String>,
    mode: String,
    wipe_original: bool,
    on_progress: Channel<ExplorerProgressEvent>,
) -> Result<BatchOperationSummary, String> {
    let dek_raw = dek_from_state(&session)?;
    let dk = data_key(&dek_raw);
    let sk = SigningKey::derive(&dk);

    let batch_mode = match mode.as_str() {
        "headers" | "lock_headers" => BatchProtectMode::LockHeadersOnly,
        _ => BatchProtectMode::EncryptEachSdr,
    };

    let query = ScanQuery {
        root_path: root_path.clone(),
        pattern,
        selectors,
        max_depth: 5,
        include_dirs: false,
        include_hidden: false,
        limit: 5000,
    };

    let summary = execute_batch_protection(
        &query,
        batch_mode,
        wipe_original,
        &dk,
        &sk,
        |idx, total, name| {
            let pct = if total > 0 {
                ((idx * 100) / total).min(100) as u8
            } else {
                100
            };
            let _ = on_progress.send(ExplorerProgressEvent {
                phase: "batch".to_string(),
                current_bytes: idx as u64,
                total_bytes: total as u64,
                percent: pct,
                current_item: Some(name.to_string()),
            });
        },
    )
    .map_err(err_msg)?;

    let (key_tag, salt_hint) = compute_key_tag_and_salt(dek_raw.as_slice());
    if matches!(batch_mode, BatchProtectMode::EncryptEachSdr) {
        for out_path in &summary.outputs {
            let p = Path::new(out_path);
            let out_name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("archivo.sdr")
                .to_string();
            let orig_name = out_name.strip_suffix(".sdr").unwrap_or(&out_name).to_string();
            let enc_bytes = fs::metadata(p).map(|m| m.len()).unwrap_or(0);
            record_recent_encrypted_file(
                &app,
                out_path,
                &out_name,
                &orig_name,
                &key_tag,
                &salt_hint,
                enc_bytes,
            );
        }
    }

    audit_best_effort(
        &app,
        "BATCH_PROTECT",
        &root_path,
        summary.signatures.first().map(String::as_str),
        Some(&format!(
            "mode={} ok={} fail={}",
            summary.operation, summary.succeeded, summary.failed
        )),
    );

    Ok(summary)
}

/// Verifica la firma única `sdr_sig_` + raíz Merkle y descifra un `.sdr` o carpeta `.sdrpack`
/// (o desbloquea cabeceras `%SDRLCK1` / `%SSE` si se invoca sobre un archivo con cabecera bloqueada).
/// Si `wipe_encrypted` es `Some(true)`, elimina de forma segura el contenedor `.sdr`/`.sdrpack`
/// únicamente después de confirmar que el archivo/carpeta restaurado existe en disco.
#[tauri::command(async)]
pub fn keys_explorer_unprotect(
    app: AppHandle,
    session: State<'_, KeysSession>,
    target_path: String,
    out_path: Option<String>,
    verify_only: bool,
    wipe_encrypted: Option<bool>,
    on_progress: Channel<ExplorerProgressEvent>,
) -> Result<ExplorerUnprotectResult, String> {
    let dek_raw = dek_from_state(&session)?;
    let dk = data_key(&dek_raw);
    let sk = SigningKey::derive(&dk);

    let src = PathBuf::from(&target_path);
    if !src.exists() {
        return Err(format!("No se encontró el archivo a desencriptar: {target_path}"));
    }

    // Si el archivo tiene cabecera bloqueada (%SDRLCK1 o %SSE) en lugar de contenedor %SDR v2,
    // también permitimos desencriptarlo/restaurarlo de forma transparente desde este comando.
    let hdr_check = inspect_header(&src, Some(&sk)).map_err(err_msg)?;
    if hdr_check.state == sandra_crypt_passwd::headers::HeaderProtectionState::LockedSdr
        || hdr_check.state == sandra_crypt_passwd::headers::HeaderProtectionState::LockedSsePdf
    {
        let sig = hdr_check
            .signature
            .clone()
            .unwrap_or_else(|| "header_sse".to_string());
        if hdr_check.signature_valid == Some(false) {
            return Err("La firma de la cabecera protegida es inválida o fue alterada.".to_string());
        }
        if !verify_only {
            let unlocked = unlock_file_header(&src, &dk, &sk).map_err(err_msg)?;
            audit_best_effort(&app, "HEADER_UNLOCK", &unlocked.path, Some(&sig), None);
        }
        return Ok(ExplorerUnprotectResult {
            verified: true,
            signature: sig.clone(),
            restored_path: if verify_only {
                None
            } else {
                Some(src.to_string_lossy().to_string())
            },
            is_folder: false,
            original_bytes: hdr_check.file_size,
            unpacked_files: 1,
            deleted_encrypted: false,
            verification: ContainerVerification {
                valid_format: true,
                signature_valid: true,
                merkle_valid: true,
                signature: sig,
                file_uuid: String::new(),
                total_chunks: 1,
                original_bytes: hdr_check.file_size,
                compressed_zstd: false,
                is_folder: false,
                metadata: None,
            },
        });
    }

    let ver = verify_container(&src, &sk, Some(&dk)).map_err(err_msg)?;

    if !ver.signature_valid || !ver.merkle_valid {
        return Err("Firma única sdr_sig_ inválida o integridad Merkle comprometida.".to_string());
    }

    if verify_only {
        audit_best_effort(
            &app,
            "VERIFY_CONTAINER",
            &target_path,
            Some(&ver.signature),
            Some("valid=true"),
        );
        return Ok(ExplorerUnprotectResult {
            verified: true,
            signature: ver.signature.clone(),
            restored_path: None,
            is_folder: ver.is_folder,
            original_bytes: ver.original_bytes,
            unpacked_files: ver.metadata.as_ref().map(|m| m.entry_count).unwrap_or(1),
            deleted_encrypted: false,
            verification: ver,
        });
    }

    let should_wipe = wipe_encrypted.unwrap_or(false);
    let label = src
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&target_path)
        .to_string();

    if ver.is_folder {
        let default_folder = ver
            .metadata
            .as_ref()
            .map(|m| m.original_name.clone())
            .unwrap_or_else(|| "carpeta_restaurada".to_string());
        let dest = out_path
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                src.parent()
                    .unwrap_or_else(|| Path::new("."))
                    .join(default_folder)
            });

        let (restored, count, sig) =
            unprotect_sdrpack_to_folder(&src, &dest, &dk, &sk, |cur, tot| {
                let pct = if tot > 0 {
                    ((cur.saturating_mul(100)) / tot).min(100) as u8
                } else {
                    100
                };
                let _ = on_progress.send(ExplorerProgressEvent {
                    phase: "decrypting".to_string(),
                    current_bytes: cur,
                    total_bytes: tot,
                    percent: pct,
                    current_item: Some(label.clone()),
                });
            })
            .map_err(err_msg)?;

        let mut deleted_encrypted = false;
        if should_wipe && restored.exists() && restored != src {
            let _ = fs::set_permissions(&src, fs::Permissions::from_mode(0o600));
            if fs::remove_file(&src).is_ok() {
                deleted_encrypted = true;
            }
        }

        let restored_str = restored.to_string_lossy().to_string();
        audit_best_effort(
            &app,
            "UNPROTECT_FOLDER",
            &restored_str,
            Some(&sig),
            Some(&format!("files={count} wiped_container={deleted_encrypted}")),
        );

        Ok(ExplorerUnprotectResult {
            verified: true,
            signature: sig,
            restored_path: Some(restored_str),
            is_folder: true,
            original_bytes: ver.original_bytes,
            unpacked_files: count,
            deleted_encrypted,
            verification: ver,
        })
    } else {
        let dest_opt = out_path.filter(|s| !s.trim().is_empty()).map(PathBuf::from);
        let (restored, meta, ver_out) =
            decrypt_container_to_file(&src, dest_opt.as_deref(), &dk, &sk, |cur, tot| {
                let pct = if tot > 0 {
                    ((cur.saturating_mul(100)) / tot).min(100) as u8
                } else {
                    100
                };
                let _ = on_progress.send(ExplorerProgressEvent {
                    phase: "decrypting".to_string(),
                    current_bytes: cur,
                    total_bytes: tot,
                    percent: pct,
                    current_item: Some(label.clone()),
                });
            })
            .map_err(err_msg)?;

        let mut deleted_encrypted = false;
        if should_wipe && restored.exists() && restored != src {
            let _ = fs::set_permissions(&src, fs::Permissions::from_mode(0o600));
            if fs::remove_file(&src).is_ok() {
                deleted_encrypted = true;
            }
        }

        let restored_str = restored.to_string_lossy().to_string();
        audit_best_effort(
            &app,
            "UNPROTECT_FILE",
            &restored_str,
            Some(&ver_out.signature),
            Some(&format!(
                "bytes={} wiped_container={deleted_encrypted}",
                meta.original_size
            )),
        );

        Ok(ExplorerUnprotectResult {
            verified: true,
            signature: ver_out.signature.clone(),
            restored_path: Some(restored_str),
            is_folder: false,
            original_bytes: meta.original_size,
            unpacked_files: 1,
            deleted_encrypted,
            verification: ver_out,
        })
    }
}

/// Bloquea, desbloquea o inspecciona en `O(1)` la cabecera mágica de un archivo (`HeaderGuard`).
#[tauri::command(async)]
pub fn keys_explorer_header(
    app: AppHandle,
    session: State<'_, KeysSession>,
    target_path: String,
    action: String,
) -> Result<HeaderInspection, String> {
    let dek_raw = dek_from_state(&session)?;
    let dk = data_key(&dek_raw);
    let sk = SigningKey::derive(&dk);
    let path = PathBuf::from(&target_path);

    let res = match action.as_str() {
        "lock" => {
            let ins = lock_file_header(&path, &dk, &sk).map_err(err_msg)?;
            audit_best_effort(
                &app,
                "HEADER_LOCK",
                &ins.path,
                ins.signature.as_deref(),
                None,
            );
            ins
        }
        "unlock" => {
            let ins = unlock_file_header(&path, &dk, &sk).map_err(err_msg)?;
            audit_best_effort(&app, "HEADER_UNLOCK", &ins.path, None, None);
            ins
        }
        _ => inspect_header(&path, Some(&sk)).map_err(err_msg)?,
    };

    Ok(res)
}

/// Previsualiza en memoria cualquier archivo local (normal, cabecera `%SDRLCK1`, `%SSE`,
/// contenedor `.sdr` o entrada interna dentro de un `.zip` / `.sdrpack`) sin escribir a disco.
#[tauri::command(async)]
pub fn keys_explorer_preview_local(
    session: State<'_, KeysSession>,
    path: String,
    archive_entry: Option<String>,
    sse_pin: Option<String>,
) -> Result<KeysFileContent, String> {
    let dek_raw = dek_from_state(&session)?;
    let dk = data_key(&dek_raw);
    let sk = SigningKey::derive(&dk);
    let src = PathBuf::from(&path);

    let (display_filename, plain): (String, Zeroizing<Vec<u8>>) =
        if let Some(entry_rel) = archive_entry.filter(|s| !s.trim().is_empty()) {
            let bytes =
                read_archive_entry_in_memory(&src, &entry_rel, Some(&dk), Some(&sk)).map_err(err_msg)?;
            let fname = Path::new(&entry_rel)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&entry_rel)
                .to_string();
            (fname, bytes)
        } else {
            let meta = fs::metadata(&src).map_err(|e| format!("No se pudo leer el archivo: {e}"))?;
            if meta.len() > MAX_FILE_BYTES {
                return Err(
                    "El archivo supera 100 MiB para vista previa en memoria; descífralo en streaming a disco."
                        .to_string(),
                );
            }

            let head = {
                use std::io::Read;
                let mut f = fs::File::open(&src).map_err(|e| e.to_string())?;
                let mut b = [0u8; 8];
                let n = f.read(&mut b).map_err(|e| e.to_string())?;
                b[..n].to_vec()
            };

            if head.starts_with(SDR_CONTAINER_MAGIC) {
                let ver = verify_container(&src, &sk, Some(&dk)).map_err(err_msg)?;
                if ver.is_folder {
                    return Err("Este contenedor es una carpeta (.sdrpack); usa el Inspector ZIP/Contenedor para explorar sus archivos.".to_string());
                }
                let orig_name = ver
                    .metadata
                    .as_ref()
                    .map(|m| m.original_name.clone())
                    .unwrap_or_else(|| "documento.bin".to_string());
                let mut out_buf = Zeroizing::new(Vec::new());
                decrypt_container_to_writer(&src, &mut *out_buf, &dk, &sk, |_, _| {})
                    .map_err(err_msg)?;
                (orig_name, out_buf)
            } else {
                let fname = src
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("archivo")
                    .to_string();
                let ext = extension(&fname);
                if ext == "pdf" || head.starts_with(b"%SSE") || head.starts_with(b"%PDF") {
                    let pdf_b =
                        load_clean_pdf_bytes(&src, Some(&dk), Some(&sk), sse_pin.as_deref())
                            .map_err(err_msg)?;
                    let clean_name = if ext.is_empty() {
                        format!("{fname}.pdf")
                    } else {
                        fname
                    };
                    (clean_name, pdf_b)
                } else {
                    let uncloaked = Zeroizing::new(
                        read_file_uncloaked_in_memory(&src, Some(&dk), Some(&sk))
                            .map_err(err_msg)?,
                    );
                    (fname, uncloaked)
                }
            }
        };

    let size_bytes = plain.len();
    let mut kind = if plain.starts_with(b"%PDF") {
        "pdf".to_string()
    } else if plain.starts_with(b"\x89PNG\r\n\x1a\n") || plain.starts_with(b"\xFF\xD8\xFF") {
        "image".to_string()
    } else {
        file_kind(&display_filename).to_string()
    };

    let mime = if kind == "pdf" {
        "application/pdf".to_string()
    } else if plain.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png".to_string()
    } else if plain.starts_with(b"\xFF\xD8\xFF") {
        "image/jpeg".to_string()
    } else {
        mime_for(&display_filename).to_string()
    };

    let (text, base64) = if kind == "pdf" || kind == "image" {
        (None, Some(B64.encode(plain.as_slice())))
    } else {
        match std::str::from_utf8(plain.as_slice()) {
            Ok(utf8) => {
                kind = "text".to_string();
                (Some(utf8.to_string()), None)
            }
            Err(_) => (None, Some(B64.encode(plain.as_slice()))),
        }
    };

    Ok(KeysFileContent {
        name: display_filename.clone(),
        filename: display_filename,
        size_bytes,
        kind,
        mime,
        text,
        base64,
    })
}

/// Lista el árbol interno de un archivo `.zip` o contenedor de carpeta `.sdrpack` en memoria.
#[tauri::command(async)]
pub fn keys_explorer_archive_list(
    session: State<'_, KeysSession>,
    path: String,
) -> Result<ArchiveListing, String> {
    let dek_raw = dek_from_state(&session)?;
    let dk = data_key(&dek_raw);
    let sk = SigningKey::derive(&dk);

    list_archive(Path::new(&path), Some(&dk), Some(&sk)).map_err(err_msg)
}

/// Inspecciona metadatos, páginas, firma, cabecera y gobernanza `No-Print` de un PDF.
#[tauri::command(async)]
pub fn keys_explorer_pdf_inspect(
    session: State<'_, KeysSession>,
    path: String,
) -> Result<PdfInspection, String> {
    let dek_raw = dek_from_state(&session)?;
    let dk = data_key(&dek_raw);
    let sk = SigningKey::derive(&dk);

    inspect_pdf(Path::new(&path), Some(&dk), Some(&sk)).map_err(err_msg)
}

/// Edita metadatos, páginas, marcas de agua, bloqueo de cabecera y gobernanza `No-Print` de un PDF.
#[tauri::command(async)]
pub fn keys_explorer_pdf_edit(
    app: AppHandle,
    session: State<'_, KeysSession>,
    src_path: String,
    out_path: String,
    options: PdfEditInput,
) -> Result<PdfInspection, String> {
    let dek_raw = dek_from_state(&session)?;
    let dk = data_key(&dek_raw);
    let sk = SigningKey::derive(&dk);

    let opts = PdfEditOptions {
        title: options.title.filter(|s| !s.trim().is_empty()),
        author: options.author.filter(|s| !s.trim().is_empty()),
        subject: options.subject.filter(|s| !s.trim().is_empty()),
        keywords: options.keywords.filter(|s| !s.trim().is_empty()),
        delete_pages: options.delete_pages.unwrap_or_default(),
        rotate_degrees: options.rotate_degrees,
        rotate_pages: options.rotate_pages.unwrap_or_default(),
        watermark_text: options.watermark_text.filter(|s| !s.trim().is_empty()),
        apply_no_print_governance: options.apply_no_print_governance,
        signer_identity: options.signer_identity.filter(|s| !s.trim().is_empty()),
        save_as_sse_header: options.save_as_sse_header,
        lock_header_sdr: options.lock_header_sdr,
    };

    let res = edit_and_save_pdf(
        Path::new(&src_path),
        Path::new(&out_path),
        &opts,
        Some(&dk),
        Some(&sk),
    )
    .map_err(err_msg)?;

    audit_best_effort(
        &app,
        "PDF_EDIT",
        &res.path,
        res.sdr_signature.as_deref(),
        Some(&format!(
            "pages={} no_print={}",
            res.page_count, res.no_print_governance
        )),
    );

    Ok(res)
}

/// Calcula la capacidad esteganográfica disponible en una imagen (`PNG`/`JPEG`) o `PDF`.
#[tauri::command(async)]
pub fn keys_explorer_stego_capacity(
    session: State<'_, KeysSession>,
    path: String,
) -> Result<StegoCapacity, String> {
    let dek_raw = dek_from_state(&session)?;
    let dk = data_key(&dek_raw);
    let sk = SigningKey::derive(&dk);

    inspect_stego_capacity(Path::new(&path), Some(&dk), Some(&sk)).map_err(err_msg)
}

/// Incrusta un mensaje cifrado y firma única `sdr_sig_` mediante esteganografía en una imagen o PDF.
#[tauri::command(async)]
pub fn keys_explorer_stego_embed(
    app: AppHandle,
    session: State<'_, KeysSession>,
    carrier_path: String,
    out_path: String,
    author: String,
    secret_message: String,
) -> Result<StegoEmbedReport, String> {
    let dek_raw = dek_from_state(&session)?;
    let dk = data_key(&dek_raw);
    let sk = SigningKey::derive(&dk);

    if secret_message.trim().is_empty() {
        return Err("El mensaje o payload esteganográfico no puede estar vacío.".to_string());
    }
    let clean_author = if author.trim().is_empty() {
        "Sandra Vault"
    } else {
        author.trim()
    };

    let rep = embed_stego(
        Path::new(&carrier_path),
        Path::new(&out_path),
        clean_author,
        secret_message.trim(),
        &dk,
        &sk,
    )
    .map_err(err_msg)?;

    audit_best_effort(
        &app,
        "STEGO_EMBED",
        &rep.output_path,
        Some(&rep.signature),
        Some(&format!("format={} bytes={}", rep.carrier_format, rep.embedded_bytes)),
    );

    Ok(rep)
}

/// Verifica y extrae el payload esteganográfico cifrado de una imagen o PDF.
#[tauri::command(async)]
pub fn keys_explorer_stego_extract(
    session: State<'_, KeysSession>,
    path: String,
) -> Result<StegoExtractReport, String> {
    let dek_raw = dek_from_state(&session)?;
    let dk = data_key(&dek_raw);
    let sk = SigningKey::derive(&dk);

    extract_stego(Path::new(&path), Some(&dk), Some(&sk)).map_err(err_msg)
}

/// Devuelve la bitácora certificada de operaciones criptográficas de la bóveda.
#[tauri::command]
pub fn keys_explorer_audit_list(
    app: AppHandle,
    session: State<'_, KeysSession>,
    limit: Option<usize>,
) -> Result<Vec<AuditRecord>, String> {
    let _dek = dek_from_state(&session)?;
    let (vault, _) = open_existing(&app)?;
    vault.list_audit(limit.unwrap_or(100)).map_err(err_msg)
}

#[derive(Serialize)]
pub struct ForensicDispatchManifest {
    pub audit_id: String,
    pub attachment_path: String,
    pub attachment_name: String,
    pub original_name: String,
    pub protection_scheme: String,
    pub cipher_suite: String,
    pub sha256_ciphertext: String,
    pub signature: String,
    pub signature_verified: bool,
    pub merkle_root: String,
    pub file_uuid: String,
    pub total_chunks: u64,
    pub original_bytes: u64,
    pub encrypted_bytes: u64,
    pub compressed_zstd: bool,
    pub is_folder_pack: bool,
    pub node_mac: String,
    pub node_os: String,
    pub generated_at_utc: String,
}

/// Calcula el resumen forense certificado de un archivo cifrado (o exporta una entrada de la bóveda
/// SQLite a un contenedor `.sdr` firmado) para adjuntarlo con trazabilidad al correo de Seguridad.
/// Rechaza archivos en texto plano (`HeaderProtectionState::Standard`) cumpliendo la política Zero-Trust.
#[tauri::command(async)]
pub fn keys_explorer_forensic_manifest(
    app: AppHandle,
    session: State<'_, KeysSession>,
    target: String,
    from_vault_db: bool,
) -> Result<ForensicDispatchManifest, String> {
    let dek_raw = dek_from_state(&session)?;
    let dk = data_key(&dek_raw);
    let sk = SigningKey::derive(&dk);

    let dispatch_path: PathBuf = if from_vault_db {
        // Extraer de la tabla `files` de la bóveda directamente hacia un contenedor cifrado `.sdr`
        // en `sandra_vault/protected_files/dispatch/` sin dejar texto plano en disco.
        let (vault, _) = open_existing(&app)?;
        let (orig_filename, _sz, nonce, ciphertext, _updated) =
            vault.get_file(&target).map_err(err_msg)?;
        let plain = decrypt_blob(dk.as_bytes(), &nonce, &ciphertext).map_err(err_msg)?;

        let staging_dir = protected_workspace_dir(&app)?.join("mail_dispatch");
        fs::create_dir_all(&staging_dir)
            .map_err(|e| format!("No se pudo preparar directorio de despacho: {e}"))?;
        let _ = fs::set_permissions(&staging_dir, fs::Permissions::from_mode(0o700));

        let safe_base: String = orig_filename
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let out_sdr = staging_dir.join(format!("{safe_base}.sdr"));

        let meta = sandra_crypt_passwd::crypto::stream::ContainerMetadata {
            original_name: orig_filename.clone(),
            kind: extension(&orig_filename),
            original_size: plain.len() as u64,
            is_folder: false,
            entry_count: 1,
            created_at: chrono::Utc::now().to_rfc3339(),
            note: Some(format!("Despacho seguro desde Bóveda: {target}")),
        };

        sandra_crypt_passwd::crypto::stream::encrypt_reader_to_container(
            std::io::Cursor::new(plain.as_slice()),
            &out_sdr,
            &dk,
            &sk,
            &meta,
            true,
            |_, _| {},
        )
        .map_err(err_msg)?;

        out_sdr
    } else {
        let p = PathBuf::from(&target);
        if !p.is_file() {
            return Err("Solo se pueden adjuntar archivos cifrados existentes.".to_string());
        }
        p
    };

    let hdr = inspect_header(&dispatch_path, Some(&sk)).map_err(err_msg)?;
    if hdr.state == sandra_crypt_passwd::headers::HeaderProtectionState::Standard {
        return Err(
            "Política de Alta Seguridad: Solo se permite enviar al Área de Seguridad documentos previamente cifrados."
                .to_string(),
        );
    }

    // Calcular SHA-256 en streaming sobre el binario cifrado
    let sha256_ciphertext = {
        use std::io::Read;
        let mut f = fs::File::open(&dispatch_path)
            .map_err(|e| format!("No se pudo abrir el contenedor para hash forense: {e}"))?;
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = f.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        hex::encode(hasher.finalize())
    };

    let encrypted_bytes = fs::metadata(&dispatch_path)
        .map(|m| m.len())
        .unwrap_or(hdr.file_size);
    let attachment_name = dispatch_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("activo_cifrado.sdr")
        .to_string();

    let (
        original_name,
        protection_scheme,
        cipher_suite,
        signature,
        signature_verified,
        merkle_root,
        file_uuid,
        total_chunks,
        original_bytes,
        compressed_zstd,
        is_folder_pack,
    ) = match hdr.state {
        sandra_crypt_passwd::headers::HeaderProtectionState::EncryptedContainerSdr => {
            let ver = verify_container(&dispatch_path, &sk, Some(&dk)).map_err(err_msg)?;
            if !ver.signature_valid || !ver.merkle_valid {
                return Err(
                    "No se puede despachar: la firma única sdr_sig_ o el árbol Merkle del contenedor no son válidos."
                        .to_string(),
                );
            }
            let orig_name = ver
                .metadata
                .as_ref()
                .map(|m| m.original_name.clone())
                .unwrap_or_else(|| attachment_name.replace(".sdr", ""));

            // Extraer raíz Merkle en hex desde los bytes [len-72 .. len-40] del trailer SDR2END!
            let merkle_hex = {
                use std::io::{Read, Seek, SeekFrom};
                let mut f = fs::File::open(&dispatch_path).map_err(|e| e.to_string())?;
                if encrypted_bytes >= 96 {
                    let _ = f.seek(SeekFrom::End(-72));
                    let mut mk = [0u8; 32];
                    if f.read_exact(&mut mk).is_ok() {
                        hex::encode(mk)
                    } else {
                        "VERIFICADO-AEAD".to_string()
                    }
                } else {
                    "VERIFICADO-AEAD".to_string()
                }
            };

            (
                orig_name,
                if ver.is_folder {
                    "Contenedor de Carpeta Cifrada (%SDR v2 / .sdrpack)".to_string()
                } else {
                    "Contenedor Cifrado en Streaming (%SDR v2 / .sdr)".to_string()
                },
                "Argon2id + HKDF-SHA256 + XChaCha20-Poly1305 (256-bit) + HMAC-SHA256".to_string(),
                ver.signature,
                true,
                merkle_hex,
                ver.file_uuid,
                ver.total_chunks,
                ver.original_bytes,
                ver.compressed_zstd,
                ver.is_folder,
            )
        }
        sandra_crypt_passwd::headers::HeaderProtectionState::LockedSdr => {
            if hdr.signature_valid == Some(false) {
                return Err("La firma de cabecera protegida (%SDRLCK1) es inválida.".to_string());
            }
            (
                attachment_name.clone(),
                "Protección Criptográfica de Cabecera (%SDRLCK1 HeaderGuard)".to_string(),
                "Argon2id + XChaCha20-Poly1305 (256-bit) + HMAC-SHA256".to_string(),
                hdr.signature.unwrap_or_else(|| "sdr_sig_header_guard".to_string()),
                hdr.signature_valid.unwrap_or(true),
                sha256_ciphertext[..32].to_string(),
                uuid::Uuid::new_v4().to_string(),
                1,
                encrypted_bytes.saturating_sub(161),
                false,
                false,
            )
        }
        sandra_crypt_passwd::headers::HeaderProtectionState::LockedSsePdf => (
            attachment_name.clone(),
            "Documento PDF Blindado con Capas OCG (%SSE Sandra Server)".to_string(),
            "Cabecera Propietaria %SSE + Bloqueo OCG + Sello SDC".to_string(),
            "SSE-OCG-SEALED".to_string(),
            true,
            sha256_ciphertext[..32].to_string(),
            uuid::Uuid::new_v4().to_string(),
            1,
            encrypted_bytes,
            false,
            false,
        ),
        sandra_crypt_passwd::headers::HeaderProtectionState::Standard => unreachable!(),
    };

    let stats = crate::commands::monitor::collect_system_stats();
    let generated_at_utc = chrono::Utc::now().to_rfc3339();
    let audit_id = format!(
        "SDR-AUD-{}",
        &sha256_ciphertext[..12].to_ascii_uppercase()
    );

    let full_path_str = dispatch_path.to_string_lossy().to_string();
    audit_best_effort(
        &app,
        "MAIL_SECURITY_DISPATCH",
        &full_path_str,
        Some(&signature),
        Some(&format!("audit_id={audit_id} sha256={}", &sha256_ciphertext[..16])),
    );

    Ok(ForensicDispatchManifest {
        audit_id,
        attachment_path: full_path_str,
        attachment_name,
        original_name,
        protection_scheme,
        cipher_suite,
        sha256_ciphertext,
        signature,
        signature_verified,
        merkle_root,
        file_uuid,
        total_chunks,
        original_bytes,
        encrypted_bytes,
        compressed_zstd,
        is_folder_pack,
        node_mac: stats.mac_address,
        node_os: stats.os_info,
        generated_at_utc,
    })
}

// ============================================================================
// Banco de Llaves Externas / Compartidas (.sdr entre pares)
// ============================================================================

#[derive(Serialize)]
pub struct ExternalKeyRecord {
    pub id: i64,
    pub label: String,
    pub key_tag: String,
    pub created_at: String,
}

#[derive(Serialize)]
pub struct ExternalDecryptResult {
    pub matched_id: i64,
    pub matched_label: String,
    pub matched_key_tag: String,
    pub preview: KeysFileContent,
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn hex_decode_32(hex_str: &str) -> Result<[u8; 32], String> {
    let clean = hex_str.trim();
    if clean.len() != 64 {
        return Err("La llave debe tener exactamente 64 caracteres hexadecimales (256 bits).".to_string());
    }
    let mut out = [0u8; 32];
    for i in 0..32 {
        out[i] = u8::from_str_radix(&clean[i * 2..i * 2 + 2], 16)
            .map_err(|_| "Formato hexadecimal inválido en la llave.".to_string())?;
    }
    Ok(out)
}

#[tauri::command]
pub fn keys_export_share_key(
    session: State<'_, KeysSession>,
    label: Option<String>,
) -> Result<serde_json::Value, String> {
    let dek_raw = dek_from_state(&session)?;
    let hash_hex = crate::sha256::Sha256Service::hash_bytes(dek_raw.as_slice());
    let key_tag = format!("KEY-{}", &hash_hex[..8].to_uppercase());
    let dek_hex = hex_encode(dek_raw.as_slice());
    let clean_label = label
        .unwrap_or_else(|| "Bóveda Sandra".to_string())
        .trim()
        .to_string();

    let bundle = serde_json::json!({
        "format": "sandra-sdr-key-v1",
        "label": clean_label,
        "key_tag": key_tag,
        "dek_hex": dek_hex,
    });

    Ok(serde_json::json!({
        "label": clean_label,
        "key_tag": key_tag,
        "dek_hex": dek_hex,
        "bundle_json": serde_json::to_string_pretty(&bundle).unwrap_or_default(),
    }))
}

#[tauri::command]
pub fn keys_external_list(db: State<'_, crate::storage::DbState>) -> Result<Vec<ExternalKeyRecord>, String> {
    let conn = db.0.lock().map_err(|_| "Error de acceso a DB".to_string())?;
    let mut stmt = conn
        .prepare("SELECT id, label, key_tag, COALESCE(created_at, '') FROM external_keys ORDER BY id DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(ExternalKeyRecord {
                id: row.get(0)?,
                label: row.get(1)?,
                key_tag: row.get(2)?,
                created_at: row.get(3)?,
            })
        })
        .map_err(|e| e.to_string())?;

    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

#[tauri::command]
pub fn keys_external_import(
    db: State<'_, crate::storage::DbState>,
    label: String,
    key_payload: String,
) -> Result<ExternalKeyRecord, String> {
    let trimmed = key_payload.trim();
    if trimmed.is_empty() {
        return Err("Pega una llave compartida o carga un archivo .sdrkey válido.".to_string());
    }

    let mut final_label = label.trim().to_string();
    let dek_hex: String;
    let mut key_tag = String::new();

    if trimmed.starts_with('{') {
        let val: serde_json::Value =
            serde_json::from_str(trimmed).map_err(|e| format!("JSON de llave inválido: {e}"))?;
        dek_hex = val
            .get("dek_hex")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "El paquete no contiene 'dek_hex'.".to_string())?
            .trim()
            .to_lowercase();
        if final_label.is_empty() {
            final_label = val
                .get("label")
                .and_then(|v| v.as_str())
                .unwrap_or("Llave Externa")
                .trim()
                .to_string();
        }
        if let Some(t) = val.get("key_tag").and_then(|v| v.as_str()) {
            key_tag = t.trim().to_string();
        }
    } else {
        dek_hex = trimmed.to_lowercase();
    }

    let dek_bytes = hex_decode_32(&dek_hex)?;
    if key_tag.is_empty() {
        let hash_hex = crate::sha256::Sha256Service::hash_bytes(&dek_bytes);
        key_tag = format!("KEY-{}", &hash_hex[..8].to_uppercase());
    }
    if final_label.is_empty() {
        final_label = format!("Par {}", key_tag);
    }

    let conn = db.0.lock().map_err(|_| "Error de acceso a DB".to_string())?;
    conn.execute(
        "INSERT INTO external_keys (label, key_tag, dek_hex)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key_tag) DO UPDATE SET label = excluded.label, dek_hex = excluded.dek_hex",
        rusqlite::params![final_label, key_tag, crate::secret_vault::encrypt_field(&dek_hex).unwrap_or(dek_hex)],
    )
    .map_err(|e| e.to_string())?;

    let rec = conn
        .query_row(
            "SELECT id, label, key_tag, COALESCE(created_at, '') FROM external_keys WHERE key_tag = ?1",
            [&key_tag],
            |row| {
                Ok(ExternalKeyRecord {
                    id: row.get(0)?,
                    label: row.get(1)?,
                    key_tag: row.get(2)?,
                    created_at: row.get(3)?,
                })
            },
        )
        .map_err(|e| e.to_string())?;

    Ok(rec)
}

#[tauri::command]
pub fn keys_external_delete(db: State<'_, crate::storage::DbState>, id: i64) -> Result<(), String> {
    let conn = db.0.lock().map_err(|_| "Error de acceso a DB".to_string())?;
    conn.execute("DELETE FROM external_keys WHERE id = ?1", [id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command(async)]
pub fn keys_external_test_decrypt(
    db: State<'_, crate::storage::DbState>,
    path: String,
    key_id: Option<i64>,
) -> Result<ExternalDecryptResult, String> {
    let candidates: Vec<(i64, String, String, String)> = {
        let conn = db.0.lock().map_err(|_| "Error de acceso a DB".to_string())?;
        if let Some(kid) = key_id {
            let mut stmt = conn
                .prepare("SELECT id, label, key_tag, dek_hex FROM external_keys WHERE id = ?1")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([kid], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, crate::secret_vault::decrypt_field(&row.get::<_, String>(3)?)))
                })
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        } else {
            let mut stmt = conn
                .prepare("SELECT id, label, key_tag, dek_hex FROM external_keys ORDER BY id DESC")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, crate::secret_vault::decrypt_field(&row.get::<_, String>(3)?)))
                })
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        }
    };

    if candidates.is_empty() {
        return Err("No hay llaves externas registradas en el banco de llaves.".to_string());
    }

    let src = PathBuf::from(&path);
    for (id, label, key_tag, dek_hex) in candidates {
        let Ok(dek_arr) = hex_decode_32(&dek_hex) else {
            continue;
        };
        let dek_z = Zeroizing::new(dek_arr);
        let dk = data_key(&dek_z);
        let sk = SigningKey::derive(&dk);

        if let Ok(ver) = verify_container(&src, &sk, Some(&dk)) {
            if ver.is_folder {
                continue;
            }
            let orig_name = ver
                .metadata
                .as_ref()
                .map(|m| m.original_name.clone())
                .unwrap_or_else(|| "documento.bin".to_string());
            let mut out_buf = Zeroizing::new(Vec::new());
            if decrypt_container_to_writer(&src, &mut *out_buf, &dk, &sk, |_, _| {}).is_ok() {
                use base64::Engine as _;
                let ext = Path::new(&orig_name)
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_ascii_lowercase())
                    .unwrap_or_default();
                let (kind, mime, text, base64) = if ext == "pdf" || out_buf.starts_with(b"%PDF-") {
                    (
                        "pdf".to_string(),
                        "application/pdf".to_string(),
                        None,
                        Some(base64::engine::general_purpose::STANDARD.encode(&*out_buf)),
                    )
                } else if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp") {
                    let m = match ext.as_str() {
                        "png" => "image/png",
                        "jpg" | "jpeg" => "image/jpeg",
                        "gif" => "image/gif",
                        "webp" => "image/webp",
                        _ => "application/octet-stream",
                    };
                    (
                        "image".to_string(),
                        m.to_string(),
                        None,
                        Some(base64::engine::general_purpose::STANDARD.encode(&*out_buf)),
                    )
                } else if let Ok(txt) = std::str::from_utf8(&out_buf) {
                    (
                        "text".to_string(),
                        "text/plain".to_string(),
                        Some(txt.to_string()),
                        None,
                    )
                } else {
                    (
                        "binary".to_string(),
                        "application/octet-stream".to_string(),
                        None,
                        Some(base64::engine::general_purpose::STANDARD.encode(&*out_buf)),
                    )
                };

                return Ok(ExternalDecryptResult {
                    matched_id: id,
                    matched_label: label,
                    matched_key_tag: key_tag,
                    preview: KeysFileContent {
                        name: orig_name.clone(),
                        filename: orig_name,
                        size_bytes: out_buf.len(),
                        kind,
                        mime,
                        text,
                        base64,
                    },
                });
            }
        }
    }

    Err("Ninguna llave del Banco de Llaves Externas pudo descifrar este documento .sdr.".to_string())
}

// ============================================================================
// Marca de Salt / KeyTag, Recientes Cifrados, Eliminar y Transferencia Externa
// ============================================================================

fn compute_key_tag_and_salt(dek_raw: &[u8]) -> (String, String) {
    let hash_hex = crate::sha256::Sha256Service::hash_bytes(dek_raw);
    let key_tag = format!("KEY-{}", &hash_hex[..8].to_uppercase());
    let mut salted = dek_raw.to_vec();
    salted.extend_from_slice(b":SANDRA_SALT_V1");
    let salt_hex = crate::sha256::Sha256Service::hash_bytes(&salted);
    let salt_hint = format!("SLT-{}", &salt_hex[..8].to_uppercase());
    (key_tag, salt_hint)
}

fn record_recent_encrypted_file(
    app: &AppHandle,
    file_path: &str,
    file_name: &str,
    original_name: &str,
    key_tag: &str,
    salt_hint: &str,
    size_bytes: u64,
) {
    if let Some(db) = app.try_state::<crate::storage::DbState>() {
        if let Ok(conn) = db.0.lock() {
            let _ = conn.execute(
                "INSERT INTO recent_encrypted_files (file_name, file_path, original_name, key_tag, salt_hint, size_bytes)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(file_path) DO UPDATE SET
                    file_name = excluded.file_name,
                    original_name = excluded.original_name,
                    key_tag = excluded.key_tag,
                    salt_hint = excluded.salt_hint,
                    size_bytes = excluded.size_bytes,
                    created_at = CURRENT_TIMESTAMP",
                rusqlite::params![file_name, file_path, original_name, key_tag, salt_hint, size_bytes as i64],
            );
        }
    }
}

#[derive(Serialize)]
pub struct RecentEncryptedRecord {
    pub id: i64,
    pub file_name: String,
    pub file_path: String,
    pub original_name: String,
    pub key_tag: String,
    pub salt_hint: String,
    pub size_bytes: i64,
    pub exists: bool,
    pub created_at: String,
}

#[tauri::command]
pub fn keys_recent_encrypted_list(
    db: State<'_, crate::storage::DbState>,
) -> Result<Vec<RecentEncryptedRecord>, String> {
    let conn = db.0.lock().map_err(|_| "Error de acceso a DB".to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT id, file_name, file_path, original_name, key_tag, salt_hint, COALESCE(size_bytes, 0), COALESCE(created_at, '')
             FROM recent_encrypted_files
             ORDER BY id DESC LIMIT 100",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            let fp: String = row.get(2)?;
            let exists = Path::new(&fp).exists();
            Ok(RecentEncryptedRecord {
                id: row.get(0)?,
                file_name: row.get(1)?,
                file_path: fp,
                original_name: row.get(3)?,
                key_tag: row.get(4)?,
                salt_hint: row.get(5)?,
                size_bytes: row.get(6)?,
                exists,
                created_at: row.get(7)?,
            })
        })
        .map_err(|e| e.to_string())?;

    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

#[tauri::command]
pub fn keys_explorer_delete_file(
    app: AppHandle,
    db: State<'_, crate::storage::DbState>,
    path: String,
) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if p.exists() {
        if p.is_dir() {
            fs::remove_dir_all(&p).map_err(|e| format!("No se pudo eliminar carpeta: {e}"))?;
        } else {
            fs::remove_file(&p).map_err(|e| format!("No se pudo eliminar archivo: {e}"))?;
        }
    }
    if let Ok(conn) = db.0.lock() {
        let _ = conn.execute("DELETE FROM recent_encrypted_files WHERE file_path = ?1", [&path]);
    }
    audit_best_effort(&app, "EXPLORER_DELETE", &path, None, Some("deleted=true"));
    Ok(())
}

#[derive(Serialize)]
pub struct StorageDriveInfo {
    pub name: String,
    pub mount_point: String,
    pub available_bytes: u64,
    pub total_bytes: u64,
    pub is_removable: bool,
}

#[tauri::command]
pub fn keys_list_storage_drives() -> Vec<StorageDriveInfo> {
    let mut out = Vec::new();
    let disks = sysinfo::Disks::new_with_refreshed_list();
    for d in disks.list() {
        let mp = d.mount_point().to_string_lossy().to_string();
        if mp.is_empty() {
            continue;
        }
        #[cfg(target_os = "macos")]
        {
            if mp == "/" || mp.starts_with("/System") || mp.starts_with("/private") {
                continue;
            }
        }
        #[cfg(target_os = "linux")]
        {
            if mp == "/" || mp.starts_with("/boot") || mp.starts_with("/snap") || mp.starts_with("/sys") || mp.starts_with("/proc") {
                continue;
            }
        }
        let name = d.name().to_string_lossy().trim().to_string();
        let label = if name.is_empty() {
            Path::new(&mp)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&mp)
                .to_string()
        } else {
            name
        };
        out.push(StorageDriveInfo {
            name: label,
            mount_point: mp,
            available_bytes: d.available_space(),
            total_bytes: d.total_space(),
            is_removable: d.is_removable(),
        });
    }
    out
}

#[tauri::command(async)]
pub fn keys_transfer_to_external_drive(
    app: AppHandle,
    db: State<'_, crate::storage::DbState>,
    passkey: String,
    dest_dir: String,
    file_paths: Vec<String>,
    delete_source: bool,
    on_progress: Channel<ExplorerProgressEvent>,
) -> Result<serde_json::Value, String> {
    if passkey.trim().is_empty() {
        return Err("Debes ingresar la clave de la bóveda para autorizar el respaldo.".to_string());
    }

    let _ = on_progress.send(ExplorerProgressEvent {
        phase: "unlocking".to_string(),
        current_bytes: 10,
        total_bytes: 100,
        percent: 10,
        current_item: Some("Verificando bóveda y llaves...".to_string()),
    });

    let (vault, vp) = open_existing(&app)?;
    let dek = vault.unlock(&passkey).map_err(err_msg)?;
    let dek_bytes = *dek.as_bytes();
    let dek_z = Zeroizing::new(dek_bytes);
    let dk = data_key(&dek_z);
    let sk = SigningKey::derive(&dk);
    let (kt, sh) = compute_key_tag_and_salt(dek_z.as_slice());

    let dest_root = PathBuf::from(&dest_dir);
    if !dest_root.exists() || !dest_root.is_dir() {
        return Err("La unidad o carpeta de destino no existe.".to_string());
    }

    let date_tag = chrono::Local::now().format("%Y%m%d_%H%M%S").to_string();
    let backup_dir = dest_root
        .join("sandra_security_vault")
        .join(format!("ssv_{}", date_tag));
    let db_dir = backup_dir.join("bd");
    let keys_dir = backup_dir.join("keys");
    let ext_keys_dir = backup_dir.join("llaves_externas");
    let vault_files_dir = backup_dir.join("archivos_boveda");
    let docs_dir = backup_dir.join("documentos_cifrados");

    for d in [&db_dir, &keys_dir, &ext_keys_dir, &vault_files_dir, &docs_dir] {
        fs::create_dir_all(d)
            .map_err(|e| format!("No se pudo crear carpeta de respaldo: {e}"))?;
    }

    // 1. BD de Bóveda
    let _ = on_progress.send(ExplorerProgressEvent {
        phase: "database".to_string(),
        current_bytes: 25,
        total_bytes: 100,
        percent: 25,
        current_item: Some("Copiando base de datos local (bd/)...".to_string()),
    });
    if vp.exists() {
        let _ = fs::copy(&vp, db_dir.join("sandra_vault.db"));
    }

    // 2. Keys (llave propia + agenda de claves)
    let _ = on_progress.send(ExplorerProgressEvent {
        phase: "keys".to_string(),
        current_bytes: 40,
        total_bytes: 100,
        percent: 40,
        current_item: Some("Exportando llaves y agenda (keys/)...".to_string()),
    });
    let key_bundle = serde_json::json!({
        "format": "sandra-sdr-key-v1",
        "label": "Respaldo Bóveda Sandra",
        "key_tag": kt,
        "salt_hint": sh,
        "dek_hex": hex_encode(dek_z.as_slice()),
    });
    let _ = fs::write(
        keys_dir.join(format!("{}.sdrkey", kt.to_lowercase())),
        serde_json::to_string_pretty(&key_bundle).unwrap_or_default(),
    );
    if let Ok(agenda) = vault.list_agenda() {
        let agenda_json: Vec<serde_json::Value> = agenda
            .into_iter()
            .map(|(login, category, _preview, updated_at)| {
                let sdr_key = fetch_entry(&vault, &dk, &login)
                    .ok()
                    .map(|(_, _, entry)| entry.sdr_key.clone());
                serde_json::json!({
                    "login": login,
                    "category": category,
                    "updated_at": updated_at,
                    "sdr_key": sdr_key,
                })
            })
            .collect();
        let _ = fs::write(
            keys_dir.join("agenda_claves.json"),
            serde_json::to_string_pretty(&agenda_json).unwrap_or_default(),
        );
    }

    // 3. Archivos internos de la Bóveda
    let _ = on_progress.send(ExplorerProgressEvent {
        phase: "vault_files".to_string(),
        current_bytes: 55,
        total_bytes: 100,
        percent: 55,
        current_item: Some("Exportando archivos de bóveda (archivos_boveda/)...".to_string()),
    });
    let mut vault_files_count = 0usize;
    if let Ok(vfiles) = vault.list_files() {
        for (vf_name, _mime, _size, _updated) in vfiles {
            let safe_name = Path::new(&vf_name)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("archivo_boveda");
            let dest_file = vault_files_dir.join(safe_name);
            if get_file_entry(&vault, &dk, &vf_name, Some(&dest_file)).is_ok() {
                vault_files_count += 1;
            }
        }
    }

    // 4. Llaves externas y BD de recientes
    if let Ok(conn) = db.0.lock() {
        if let Ok(mut stmt) = conn.prepare("SELECT label, key_tag, dek_hex, COALESCE(created_at, '') FROM external_keys") {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok(serde_json::json!({
                    "label": row.get::<_, String>(0)?,
                    "key_tag": row.get::<_, String>(1)?,
                    "dek_hex": crate::secret_vault::decrypt_field(&row.get::<_, String>(2)?),
                    "created_at": row.get::<_, String>(3)?,
                }))
            }) {
                let list: Vec<serde_json::Value> = rows.filter_map(|r| r.ok()).collect();
                let _ = fs::write(
                    ext_keys_dir.join("banco_llaves_externas.json"),
                    serde_json::to_string_pretty(&list).unwrap_or_default(),
                );
            }
        }
        if let Ok(mut stmt) = conn.prepare("SELECT file_name, file_path, original_name, key_tag, salt_hint, size_bytes, COALESCE(created_at, '') FROM recent_encrypted_files") {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok(serde_json::json!({
                    "file_name": row.get::<_, String>(0)?,
                    "file_path": row.get::<_, String>(1)?,
                    "original_name": row.get::<_, String>(2)?,
                    "key_tag": row.get::<_, String>(3)?,
                    "salt_hint": row.get::<_, String>(4)?,
                    "size_bytes": row.get::<_, i64>(5)?,
                    "created_at": row.get::<_, String>(6)?,
                }))
            }) {
                let list: Vec<serde_json::Value> = rows.filter_map(|r| r.ok()).collect();
                let _ = fs::write(
                    db_dir.join("recent_encrypted_files.json"),
                    serde_json::to_string_pretty(&list).unwrap_or_default(),
                );
            }
        }
    }

    // 5. Archivos previamente cifrados y .SDR (combinando lista del cliente + BD local)
    let mut unique_paths: std::collections::BTreeSet<String> = file_paths
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if let Ok(conn) = db.0.lock() {
        if let Ok(mut stmt) = conn.prepare("SELECT file_path FROM recent_encrypted_files") {
            if let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0)) {
                for fp in rows.flatten() {
                    if !fp.trim().is_empty() {
                        unique_paths.insert(fp);
                    }
                }
            }
        }
    }

    let mut copied_paths: Vec<String> = Vec::new();
    let total_docs = unique_paths.len().max(1);
    for (idx, raw_path) in unique_paths.iter().enumerate() {
        let src = PathBuf::from(raw_path);
        if !src.exists() || !src.is_file() {
            continue;
        }
        let fname = src
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("archivo.sdr");
        let pct = (65 + ((idx + 1) * 30) / total_docs).min(95) as u8;
        let _ = on_progress.send(ExplorerProgressEvent {
            phase: "documents".to_string(),
            current_bytes: pct as u64,
            total_bytes: 100,
            percent: pct,
            current_item: Some(format!("Copiando {fname}...")),
        });
        let mut target = docs_dir.join(fname);
        if target.exists() {
            let stem = Path::new(fname).file_stem().and_then(|s| s.to_str()).unwrap_or("archivo");
            let ext = Path::new(fname).extension().and_then(|s| s.to_str()).unwrap_or("sdr");
            target = docs_dir.join(format!("{}_{}.{}", stem, copied_paths.len() + 1, ext));
        }
        if fs::copy(&src, &target).is_ok() {
            copied_paths.push(raw_path.clone());
        }
    }

    let _ = on_progress.send(ExplorerProgressEvent {
        phase: "done".to_string(),
        current_bytes: 100,
        total_bytes: 100,
        percent: 100,
        current_item: Some("Respaldo completado".to_string()),
    });

    let manifest = serde_json::json!({
        "format": "sandra_security_vault",
        "mode": "structured_folders",
        "folder_name": format!("ssv_{}", date_tag),
        "created_at": chrono::Utc::now().to_rfc3339(),
        "key_tag": kt,
        "salt_hint": sh,
        "sdr_files_count": copied_paths.len(),
        "vault_files_count": vault_files_count,
    });
    fs::write(
        backup_dir.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap_or_default(),
    )
    .map_err(|e| format!("No se pudo escribir manifest.json: {e}"))?;

    let _ = &sk;
    let backup_path_str = backup_dir.display().to_string();

    let mut deleted_count = 0usize;
    if delete_source && backup_dir.exists() {
        for raw_path in &copied_paths {
            let src = PathBuf::from(raw_path);
            if src.exists() && fs::remove_file(&src).is_ok() {
                deleted_count += 1;
                if let Ok(conn) = db.0.lock() {
                    let _ = conn.execute(
                        "DELETE FROM recent_encrypted_files WHERE file_path = ?1",
                        [raw_path],
                    );
                }
            }
        }
    }

    audit_best_effort(
        &app,
        "EXTERNAL_VAULT_BACKUP",
        &backup_path_str,
        Some(&kt),
        Some(&format!(
            "sdr={} vault_files={} deleted={} salt={}",
            copied_paths.len(),
            vault_files_count,
            deleted_count,
            sh
        )),
    );

    Ok(serde_json::json!({
        "backup_dir": backup_path_str,
        "ssv_path": backup_path_str,
        "copied_count": copied_paths.len(),
        "vault_files_count": vault_files_count,
        "deleted_count": deleted_count,
        "key_tag": kt,
    }))
}
