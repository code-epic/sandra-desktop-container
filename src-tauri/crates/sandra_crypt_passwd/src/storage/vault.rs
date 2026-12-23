//! Bóveda SQLite: apertura, cabecera y desbloqueo de la DEK.

use std::path::Path;

use rusqlite::{params, Connection};

use crate::constants::{NONCE_LEN, SALT_LEN};
use crate::crypto::aead::decrypt_blob;
use crate::crypto::kdf::derive_kek;
use crate::domain::keys::DataKey;
use crate::error::{Result, SandraError};
use crate::storage::schema::init_schema;

/// Ranura de desbloqueo de la cabecera (`salt`, `nonce`, `enc_dek`).
pub struct HeaderSlot {
    pub salt: Vec<u8>,
    pub nonce: Vec<u8>,
    pub enc_dek: Vec<u8>,
}

/// Bóveda SQLite autocontenida.
pub struct Vault {
    conn: Connection,
}

impl Vault {
    /// Abre una bóveda existente.
    pub fn open(path: &Path) -> Result<Self> {
        Ok(Vault {
            conn: Connection::open(path)?,
        })
    }

    /// Crea una bóveda nueva con su esquema.
    pub fn init(path: &Path) -> Result<Self> {
        let vault = Vault::open(path)?;
        init_schema(vault.conn())?;
        Ok(vault)
    }

    /// Acceso a la conexión (uso interno del crate).
    pub(crate) fn conn(&self) -> &Connection {
        &self.conn
    }

    /// Lee la ranura maestra de la cabecera.
    pub fn read_master_slot(&self) -> Result<HeaderSlot> {
        self.read_slot("master_salt", "master_nonce", "master_enc_dek")
    }

    /// Lee la ranura de recuperación de la cabecera.
    pub fn read_recovery_slot(&self) -> Result<HeaderSlot> {
        self.read_slot("recovery_salt", "recovery_nonce", "recovery_enc_dek")
    }

    fn read_slot(&self, salt_col: &str, nonce_col: &str, dek_col: &str) -> Result<HeaderSlot> {
        let sql =
            format!("SELECT {salt_col}, {nonce_col}, {dek_col} FROM vault_header WHERE id = 1");
        let (salt, nonce, enc_dek): (Vec<u8>, Vec<u8>, Vec<u8>) = self
            .conn
            .query_row(&sql, [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|_| SandraError::VaultNotInitialized)?;
        Ok(HeaderSlot {
            salt,
            nonce,
            enc_dek,
        })
    }

    /// Desbloquea la DEK con la contraseña maestra.
    pub fn unlock(&self, passkey: &str) -> Result<DataKey> {
        let slot = self.read_master_slot()?;
        Self::open_slot(passkey, &slot)
    }

    /// Deriva y descifra la DEK de una ranura dada.
    pub(crate) fn open_slot(passkey: &str, slot: &HeaderSlot) -> Result<DataKey> {
        if slot.salt.len() != SALT_LEN || slot.nonce.len() != NONCE_LEN {
            return Err(SandraError::Crypto(
                "Cabecera de bóveda corrupta".to_string(),
            ));
        }
        let kek = derive_kek(passkey, &slot.salt)?;
        let dek_plain = decrypt_blob(&kek, &slot.nonce, &slot.enc_dek)?;
        if dek_plain.len() != 32 {
            return Err(SandraError::Crypto("DEK de longitud inválida".to_string()));
        }
        let mut dek = [0u8; 32];
        dek.copy_from_slice(&dek_plain);
        Ok(DataKey::new(dek))
    }

    /// Inserta la cabecera maestra y de recuperación durante `init`.
    #[allow(clippy::too_many_arguments)]
    pub fn insert_header(
        &self,
        master_salt: &[u8; SALT_LEN],
        master_nonce: &[u8],
        master_enc_dek: &[u8],
        recovery_salt: &[u8; SALT_LEN],
        recovery_nonce: &[u8],
        recovery_enc_dek: &[u8],
    ) -> Result<()> {
        self.conn.execute(
            "INSERT INTO vault_header VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                master_salt.to_vec(),
                master_nonce.to_vec(),
                master_enc_dek.to_vec(),
                recovery_salt.to_vec(),
                recovery_nonce.to_vec(),
                recovery_enc_dek.to_vec()
            ],
        )?;
        Ok(())
    }

    /// Reemplaza la ranura maestra (usado por `recover`).
    pub fn update_master_slot(
        &self,
        salt: &[u8; SALT_LEN],
        nonce: &[u8],
        enc_dek: &[u8],
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE vault_header SET master_salt = ?1, master_nonce = ?2, master_enc_dek = ?3 WHERE id = 1",
            params![salt.to_vec(), nonce.to_vec(), enc_dek.to_vec()],
        )?;
        Ok(())
    }

    /// Fuerza el checkpoint del WAL antes de exportar.
    pub fn checkpoint_truncate(&self) -> Result<()> {
        self.conn
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        Ok(())
    }
}
