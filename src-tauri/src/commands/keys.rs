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
use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use zeroize::Zeroizing;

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
use sandra_crypt_passwd::domain::entry::KeyFingerprint;
use sandra_crypt_passwd::domain::keys::{DataKey, SdrKey, SigningKey};
use sandra_crypt_passwd::error::SandraError;
use sandra_crypt_passwd::recovery::generate_phrase;
use sandra_crypt_passwd::storage::vault::Vault;
use sandra_crypt_passwd::util::secret_file;

use crate::KeysSession;

/// Extensiones admitidas para archivos de la bóveda.
const ALLOWED_EXTS: &[&str] = &[
    "pdf", "txt", "text", "md", "log", "json", "pem", "cer", "crt", "key", "png", "jpg", "jpeg",
    "webp",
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
