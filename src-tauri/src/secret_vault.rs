use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Key, Nonce,
};
#[cfg(not(test))]
use argon2::{
    password_hash::{PasswordHasher, SaltString},
    Argon2,
};
use base64::{engine::general_purpose, Engine as _};
use rand::RngCore;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use tauri::Manager;
use zeroize::Zeroizing;

pub const ENC_PREFIX_V1: &str = "enc:v1:";

static CACHED_MASTER_KEY: OnceLock<Mutex<Option<Zeroizing<[u8; 32]>>>> = OnceLock::new();
static FALLBACK_DIR: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
static MIGRATION_DONE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static VAULT_APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();

#[cfg(test)]
static TEST_DERIVE_CALLS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

fn key_slot() -> &'static Mutex<Option<Zeroizing<[u8; 32]>>> {
    CACHED_MASTER_KEY.get_or_init(|| Mutex::new(None))
}

/// Registra el directorio de datos y el `AppHandle`.
/// El llavero del SO (macOS Keychain / Windows Credential Manager / Secret Service)
/// permanece desactivado: SandraDC utiliza derivación criptográfica interna Argon2id
/// bajo demanda sin emitir diálogos del sistema en el splash ni en tiempo de ejecución.
pub fn init_vault_context(app_data_dir: PathBuf, app_handle: Option<tauri::AppHandle>) {
    let mutex = FALLBACK_DIR.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = mutex.lock() {
        *guard = Some(app_data_dir);
    }
    if let Some(handle) = app_handle {
        let _ = VAULT_APP_HANDLE.set(handle);
    }
}

fn ensure_lazy_migration() {
    use std::sync::atomic::Ordering;
    if MIGRATION_DONE.load(Ordering::SeqCst) {
        return;
    }
    let Some(app) = VAULT_APP_HANDLE.get() else {
        return;
    };
    let Some(db_state) = app.try_state::<crate::storage::DbState>() else {
        return;
    };
    let Ok(conn) = db_state.0.try_lock() else {
        return;
    };
    migrate_plaintext_secrets_in_db(&conn);
    MIGRATION_DONE.store(true, Ordering::SeqCst);
}

/// Limpia de la RAM la copia en caché de la Master Key (invocado al bloquear sesión o cerrar SDC).
pub fn purge_cached_master_key() {
    if let Ok(mut guard) = key_slot().lock() {
        let _ = guard.take();
    }
}

#[cfg(not(test))]
fn derive_internal_master_key() -> Result<Zeroizing<[u8; 32]>, String> {
    let mut salt_bytes = [0u8; 16];
    let salt_path_opt = FALLBACK_DIR
        .get()
        .and_then(|m| m.lock().ok().and_then(|g| g.clone()))
        .map(|dir| dir.join(".sdc_vault_salt"));

    if let Some(ref path) = salt_path_opt {
        if let Ok(existing) = std::fs::read(path) {
            if existing.len() >= 16 {
                salt_bytes.copy_from_slice(&existing[..16]);
            } else {
                rand::rng().fill_bytes(&mut salt_bytes);
                let _ = std::fs::write(path, &salt_bytes);
            }
        } else {
            rand::rng().fill_bytes(&mut salt_bytes);
            let _ = std::fs::write(path, &salt_bytes);
        }
    } else {
        salt_bytes.copy_from_slice(b"SDC_VAULT_SALT01");
    }

    let mac_seed = mac_address::get_mac_address()
        .ok()
        .flatten()
        .map(|m| m.to_string())
        .unwrap_or_else(|| "SDC_LOCAL_FALLBACK_NODE".to_string());

    let salt = SaltString::encode_b64(&salt_bytes).map_err(|e| e.to_string())?;
    let hash = Argon2::default()
        .hash_password(
            format!("sandra-vault-v1:{}", mac_seed).as_bytes(),
            &salt,
        )
        .map_err(|e| e.to_string())?;
    let digest = hash.hash.ok_or("Argon2id no produjo salida")?;
    let raw = digest.as_bytes();
    if raw.len() < 32 {
        return Err("Longitud insuficiente en derivación Argon2id".to_string());
    }
    let mut key = Zeroizing::new([0u8; 32]);
    key.copy_from_slice(&raw[..32]);
    Ok(key)
}

#[cfg(test)]
fn derive_internal_master_key() -> Result<Zeroizing<[u8; 32]>, String> {
    TEST_DERIVE_CALLS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    Ok(Zeroizing::new([0x5Au8; 32]))
}

fn get_or_init_master_key() -> Result<Zeroizing<[u8; 32]>, String> {
    if let Ok(guard) = key_slot().lock() {
        if let Some(ref existing) = *guard {
            return Ok(existing.clone());
        }
    }

    let resolved = derive_internal_master_key()?;

    if let Ok(mut guard) = key_slot().lock() {
        *guard = Some(resolved.clone());
    }
    ensure_lazy_migration();
    Ok(resolved)
}

/// Cifra un valor en reposo con AES-256-GCM prefijado con `enc:v1:`. Es idempotente.
pub fn encrypt_field(plain: &str) -> Result<String, String> {
    if plain.is_empty() || plain.starts_with(ENC_PREFIX_V1) {
        return Ok(plain.to_string());
    }

    let master_key = get_or_init_master_key()?;
    let key = Key::<Aes256Gcm>::from_slice(&*master_key);
    let cipher = Aes256Gcm::new(key);

    let mut nonce_bytes = [0u8; 12];
    rand::rng().fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(nonce, plain.as_bytes())
        .map_err(|e| format!("Vault encrypt error: {}", e))?;

    let mut combined = Vec::with_capacity(12 + ciphertext.len());
    combined.extend_from_slice(&nonce_bytes);
    combined.extend_from_slice(&ciphertext);

    Ok(format!(
        "{}{}",
        ENC_PREFIX_V1,
        general_purpose::STANDARD.encode(combined)
    ))
}

pub fn encrypt_opt_field(opt: &Option<String>) -> Option<String> {
    match opt {
        Some(s) if !s.is_empty() => Some(encrypt_field(s).unwrap_or_else(|_| s.clone())),
        other => other.clone(),
    }
}

/// Descifra de forma transparente valores `enc:v1:...` o devuelve valores legados en texto plano.
pub fn decrypt_field(stored: &str) -> String {
    let Some(b64_payload) = stored.strip_prefix(ENC_PREFIX_V1) else {
        return stored.to_string();
    };

    let Ok(raw) = general_purpose::STANDARD.decode(b64_payload) else {
        return stored.to_string();
    };
    if raw.len() <= 12 {
        return stored.to_string();
    }

    let Ok(master_key) = get_or_init_master_key() else {
        return String::new();
    };

    let key = Key::<Aes256Gcm>::from_slice(&*master_key);
    let cipher = Aes256Gcm::new(key);
    let (nonce_bytes, ciphertext) = raw.split_at(12);
    let nonce = Nonce::from_slice(nonce_bytes);

    match cipher.decrypt(nonce, ciphertext) {
        Ok(plain_bytes) => {
            let zeroized = Zeroizing::new(plain_bytes);
            String::from_utf8_lossy(&zeroized).into_owned()
        }
        Err(_) => String::new(),
    }
}

pub fn decrypt_opt_field(opt: Option<String>) -> Option<String> {
    opt.and_then(|s| {
        if s.is_empty() {
            None
        } else {
            let was_encrypted = s.starts_with(ENC_PREFIX_V1);
            let out = decrypt_field(&s);
            if was_encrypted && out.is_empty() {
                None
            } else {
                Some(out)
            }
        }
    })
}

fn local_secrets_store_path() -> Option<PathBuf> {
    FALLBACK_DIR
        .get()
        .and_then(|m| m.lock().ok().and_then(|g| g.clone()))
        .map(|dir| dir.join(".sdc_local_vault.json"))
}

fn read_local_secrets_map() -> HashMap<String, String> {
    let Some(path) = local_secrets_store_path() else {
        return HashMap::new();
    };
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<HashMap<String, String>>(&raw).ok())
        .unwrap_or_default()
}

fn write_local_secrets_map(map: &HashMap<String, String>) -> Result<(), String> {
    let path = local_secrets_store_path()
        .ok_or_else(|| "Directorio de bóveda local no inicializado".to_string())?;
    let serialized = serde_json::to_string(map).map_err(|e| e.to_string())?;
    std::fs::write(path, serialized).map_err(|e| e.to_string())
}

/// Guarda un secreto nombrado en el almacén cifrado local (AES-256-GCM + Argon2id, sin llavero del SO).
pub fn store_keyring_secret(name: &str, secret: &str) -> Result<(), String> {
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Err("Nombre de credencial vacío".to_string());
    }
    let encrypted = encrypt_field(secret)?;
    let mut map = read_local_secrets_map();
    map.insert(clean_name.to_string(), encrypted);
    write_local_secrets_map(&map)
}

/// Recupera un secreto nombrado desde el almacén cifrado local (sin llavero del SO).
pub fn get_keyring_secret(name: &str) -> Result<Option<String>, String> {
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Ok(None);
    }
    let map = read_local_secrets_map();
    Ok(map.get(clean_name).map(|v| decrypt_field(v)).filter(|v| !v.is_empty()))
}

/// Elimina un secreto nombrado del almacén cifrado local (sin llavero del SO).
pub fn delete_keyring_secret(name: &str) -> Result<(), String> {
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Ok(());
    }
    let mut map = read_local_secrets_map();
    if map.remove(clean_name).is_some() {
        write_local_secrets_map(&map)?;
    }
    Ok(())
}

/// Migra secretos legados en texto plano en `sdc_secure_core.db` hacia `enc:v1:...` con llave interna Argon2id.
pub fn migrate_plaintext_secrets_in_db(conn: &rusqlite::Connection) {
    // 1. connections: password, jwt, hash
    if let Ok(mut stmt) = conn.prepare("SELECT id, password, jwt, hash FROM connections") {
        let rows: Vec<(i64, Option<String>, Option<String>, Option<String>)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .collect();

        for (id, pwd, jwt, hash) in rows {
            let needs_migration = pwd
                .as_deref()
                .map(|s| !s.is_empty() && !s.starts_with(ENC_PREFIX_V1))
                .unwrap_or(false)
                || jwt
                    .as_deref()
                    .map(|s| !s.is_empty() && !s.starts_with(ENC_PREFIX_V1))
                    .unwrap_or(false)
                || hash
                    .as_deref()
                    .map(|s| !s.is_empty() && !s.starts_with(ENC_PREFIX_V1))
                    .unwrap_or(false);

            if needs_migration {
                let enc_pwd = encrypt_opt_field(&pwd);
                let enc_jwt = encrypt_opt_field(&jwt);
                let enc_hash = encrypt_opt_field(&hash);
                let _ = conn.execute(
                    "UPDATE connections SET password = ?1, jwt = ?2, hash = ?3 WHERE id = ?4",
                    rusqlite::params![enc_pwd, enc_jwt, enc_hash, id],
                );
            }
        }
    }

    // 2. desktop_apps: password, token
    if let Ok(mut stmt) = conn.prepare("SELECT id, password, token FROM desktop_apps") {
        let rows: Vec<(i64, Option<String>, Option<String>)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .collect();

        for (id, pwd, token) in rows {
            let needs_migration = pwd
                .as_deref()
                .map(|s| !s.is_empty() && !s.starts_with(ENC_PREFIX_V1))
                .unwrap_or(false)
                || token
                    .as_deref()
                    .map(|s| !s.is_empty() && !s.starts_with(ENC_PREFIX_V1))
                    .unwrap_or(false);

            if needs_migration {
                let enc_pwd = encrypt_opt_field(&pwd);
                let enc_tok = encrypt_opt_field(&token);
                let _ = conn.execute(
                    "UPDATE desktop_apps SET password = ?1, token = ?2 WHERE id = ?3",
                    rusqlite::params![enc_pwd, enc_tok, id],
                );
            }
        }
    }

    // 3. external_keys: dek_hex
    if let Ok(mut stmt) = conn.prepare("SELECT id, dek_hex FROM external_keys") {
        let rows: Vec<(i64, String)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .collect();

        for (id, dek) in rows {
            if !dek.is_empty() && !dek.starts_with(ENC_PREFIX_V1) {
                if let Ok(enc_dek) = encrypt_field(&dek) {
                    let _ = conn.execute(
                        "UPDATE external_keys SET dek_hex = ?1 WHERE id = ?2",
                        rusqlite::params![enc_dek, id],
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn init_vault_context_is_lazy_and_never_uses_os_keychain() {
        let _guard = TEST_LOCK.lock().unwrap();
        purge_cached_master_key();
        let before = TEST_DERIVE_CALLS.load(std::sync::atomic::Ordering::SeqCst);
        init_vault_context(std::env::temp_dir(), None);
        assert_eq!(
            TEST_DERIVE_CALLS.load(std::sync::atomic::Ordering::SeqCst),
            before,
            "init_vault_context no debe derivar llave maestra en el arranque"
        );
        assert!(key_slot().lock().unwrap().is_none());

        let encrypted = encrypt_field("secreto-interno").expect("encrypt failed");
        assert_eq!(
            TEST_DERIVE_CALLS.load(std::sync::atomic::Ordering::SeqCst),
            before + 1,
            "la derivación interna corre una vez cuando un proceso interno cifra/descifra"
        );
        assert_eq!(decrypt_field(&encrypted), "secreto-interno");
        assert_eq!(
            TEST_DERIVE_CALLS.load(std::sync::atomic::Ordering::SeqCst),
            before + 1,
            "la llave queda cacheada en RAM durante la sesión"
        );
        purge_cached_master_key();
    }

    #[test]
    fn roundtrip_and_idempotency_of_encrypted_fields() {
        let _guard = TEST_LOCK.lock().unwrap();
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJ1c3VhcmlvIjoiYWRtaW4ifQ.sig123";
        let encrypted = encrypt_field(jwt).expect("encrypt failed");
        assert!(encrypted.starts_with(ENC_PREFIX_V1));
        assert!(!encrypted.contains("eyJ"));

        let encrypted_twice = encrypt_field(&encrypted).expect("second encrypt failed");
        assert_eq!(encrypted, encrypted_twice);

        let decrypted = decrypt_field(&encrypted);
        assert_eq!(decrypted, jwt);

        assert_eq!(decrypt_field("legacy-plain-hash"), "legacy-plain-hash");
    }

    #[test]
    fn migrates_plaintext_sqlite_columns_transparently() {
        let _guard = TEST_LOCK.lock().unwrap();
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE connections (id INTEGER PRIMARY KEY, password TEXT, jwt TEXT, hash TEXT);
             CREATE TABLE desktop_apps (id INTEGER PRIMARY KEY, password TEXT, token TEXT);
             CREATE TABLE external_keys (id INTEGER PRIMARY KEY, dek_hex TEXT);
             INSERT INTO connections (id, password, jwt, hash) VALUES (1, 'p1', 'jwt.a.b', '0123456789abcdef0123456789abcdef');",
        )
        .unwrap();

        migrate_plaintext_secrets_in_db(&conn);

        let (raw_pwd, raw_jwt, raw_hash): (String, String, String) = conn
            .query_row(
                "SELECT password, jwt, hash FROM connections WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();

        assert!(raw_pwd.starts_with(ENC_PREFIX_V1));
        assert!(raw_jwt.starts_with(ENC_PREFIX_V1));
        assert!(raw_hash.starts_with(ENC_PREFIX_V1));
        assert_eq!(decrypt_field(&raw_pwd), "p1");
        assert_eq!(decrypt_field(&raw_jwt), "jwt.a.b");
        assert_eq!(
            decrypt_field(&raw_hash),
            "0123456789abcdef0123456789abcdef"
        );
    }
}
