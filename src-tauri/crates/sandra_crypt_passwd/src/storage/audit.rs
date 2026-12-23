//! Registro inmutable de auditoría en SQLite (`vault_audit_log`).
//!
//! Cumple Security Skill: todas las consultas usan parámetros posicionales (`?1`),
//! nunca concatenación de strings, certificando cada evento criptográfico.

use rusqlite::params;
use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::storage::vault::Vault;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditRecord {
    pub id: i64,
    pub action: String,
    pub target: String,
    pub signature: Option<String>,
    pub details: Option<String>,
    pub created_at: String,
}

pub fn ensure_audit_table(vault: &Vault) -> Result<()> {
    vault.conn().execute_batch(
        "CREATE TABLE IF NOT EXISTS vault_audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            action TEXT NOT NULL,
            target TEXT NOT NULL,
            signature TEXT,
            details TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_audit_created ON vault_audit_log(created_at DESC);",
    )?;
    Ok(())
}

impl Vault {
    /// Registra un evento certificado en la bitácora de auditoría de la bóveda.
    pub fn record_audit(
        &self,
        action: &str,
        target: &str,
        signature: Option<&str>,
        details: Option<&str>,
    ) -> Result<()> {
        ensure_audit_table(self)?;
        self.conn().execute(
            "INSERT INTO vault_audit_log (action, target, signature, details, created_at)
             VALUES (?1, ?2, ?3, ?4, datetime('now'))",
            params![action, target, signature, details],
        )?;
        Ok(())
    }

    /// Lista los últimos `limit` eventos de auditoría.
    pub fn list_audit(&self, limit: usize) -> Result<Vec<AuditRecord>> {
        ensure_audit_table(self)?;
        let mut stmt = self.conn().prepare(
            "SELECT id, action, target, signature, details, created_at
             FROM vault_audit_log
             ORDER BY id DESC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| {
            Ok(AuditRecord {
                id: r.get(0)?,
                action: r.get(1)?,
                target: r.get(2)?,
                signature: r.get(3)?,
                details: r.get(4)?,
                created_at: r.get(5)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}
