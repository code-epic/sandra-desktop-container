//! Operaciones de la agenda cifrada.

use rusqlite::{params, OptionalExtension};

use crate::error::{Result, SandraError};
use crate::storage::vault::Vault;

/// Fila de agenda lista para insertar/actualizar.
pub struct NewAgendaRow<'a> {
    pub login: &'a str,
    pub category: &'a str,
    pub fingerprint: &'a str,
    pub nonce: &'a [u8],
    pub ciphertext: &'a [u8],
}

impl Vault {
    /// Inserta o reemplaza una entrada de agenda por `login`.
    pub fn upsert_agenda(&self, row: &NewAgendaRow<'_>) -> Result<()> {
        self.conn().execute(
            "INSERT INTO agenda (login, category, key_fingerprint, nonce, ciphertext, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'))
             ON CONFLICT(login) DO UPDATE SET
                category = excluded.category,
                key_fingerprint = excluded.key_fingerprint,
                nonce = excluded.nonce,
                ciphertext = excluded.ciphertext,
                updated_at = datetime('now')",
            params![
                row.login,
                row.category,
                row.fingerprint,
                row.nonce.to_vec(),
                row.ciphertext.to_vec()
            ],
        )?;
        Ok(())
    }

    /// Recupera `(category, nonce, ciphertext, updated_at)` de un login.
    pub fn get_agenda(&self, login: &str) -> Result<(String, Vec<u8>, Vec<u8>, String)> {
        self.conn()
            .query_row(
                "SELECT category, nonce, ciphertext, updated_at FROM agenda WHERE login = ?1",
                params![login],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(|_| SandraError::Crypto(format!("No existe el login '{login}' en la agenda.")))
    }

    /// Lista entradas `(login, category, key_fingerprint, updated_at)`.
    pub fn list_agenda(&self) -> Result<Vec<(String, String, String, String)>> {
        let mut stmt = self.conn().prepare(
            "SELECT login, category, key_fingerprint, updated_at FROM agenda ORDER BY category, login",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Busca `(login, category, updated_at)` por huella pública.
    pub fn find_by_fingerprint(
        &self,
        fingerprint: &str,
    ) -> Result<Option<(String, String, String)>> {
        self.conn()
            .query_row(
                "SELECT login, category, updated_at FROM agenda WHERE key_fingerprint = ?1",
                params![fingerprint],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(Into::into)
    }

    /// Elimina una entrada de la agenda por `login`. Devuelve `true` si existía.
    pub fn delete_agenda(&self, login: &str) -> Result<bool> {
        let affected = self
            .conn()
            .execute("DELETE FROM agenda WHERE login = ?1", params![login])?;
        Ok(affected > 0)
    }

    /// Inserta o reemplaza un archivo cifrado por `name`.
    pub fn upsert_file(
        &self,
        name: &str,
        filename: &str,
        size_bytes: usize,
        nonce: &[u8],
        ciphertext: &[u8],
    ) -> Result<()> {
        crate::storage::schema::ensure_files_table(self.conn())?;
        self.conn().execute(
            "INSERT INTO files (name, filename, size_bytes, nonce, ciphertext, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'))
             ON CONFLICT(name) DO UPDATE SET
                filename = excluded.filename,
                size_bytes = excluded.size_bytes,
                nonce = excluded.nonce,
                ciphertext = excluded.ciphertext,
                updated_at = datetime('now')",
            params![
                name,
                filename,
                size_bytes as i64,
                nonce.to_vec(),
                ciphertext.to_vec()
            ],
        )?;
        Ok(())
    }

    /// Recupera `(filename, size_bytes, nonce, ciphertext, updated_at)` de un archivo guardado.
    pub fn get_file(&self, name: &str) -> Result<(String, usize, Vec<u8>, Vec<u8>, String)> {
        crate::storage::schema::ensure_files_table(self.conn())?;
        self.conn()
            .query_row(
                "SELECT filename, size_bytes, nonce, ciphertext, updated_at FROM files WHERE name = ?1",
                params![name],
                |r| {
                    let size: i64 = r.get(1)?;
                    Ok((r.get(0)?, size as usize, r.get(2)?, r.get(3)?, r.get(4)?))
                },
            )
            .map_err(|_| SandraError::Crypto(format!("No existe el archivo '{name}' en la bóveda.")))
    }

    /// Elimina un archivo guardado por `name`. Devuelve `true` si existía.
    pub fn delete_file(&self, name: &str) -> Result<bool> {
        crate::storage::schema::ensure_files_table(self.conn())?;
        let affected = self
            .conn()
            .execute("DELETE FROM files WHERE name = ?1", params![name])?;
        Ok(affected > 0)
    }

    /// Lista archivos guardados `(name, filename, size_bytes, updated_at)`.
    pub fn list_files(&self) -> Result<Vec<(String, String, usize, String)>> {
        crate::storage::schema::ensure_files_table(self.conn())?;
        let mut stmt = self.conn().prepare(
            "SELECT name, filename, size_bytes, updated_at FROM files ORDER BY name",
        )?;
        let rows = stmt.query_map([], |r| {
            let size: i64 = r.get(2)?;
            Ok((r.get(0)?, r.get(1)?, size as usize, r.get(3)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}
