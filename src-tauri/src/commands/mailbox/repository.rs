use rusqlite::{params, Connection, Result, OptionalExtension};
use super::types::*;

pub struct MailboxRepository<'a> {
    pub conn: &'a Connection,
}

impl<'a> MailboxRepository<'a> {
    pub fn new(conn: &'a Connection) -> Self {
        Self { conn }
    }

    pub fn get_all_messages(&self, user_login: &str) -> Result<Vec<MailboxMessage>> {
        // Segregación estricta por usuario (sin filas huérfanas NULL)
        let mut stmt = self.conn.prepare(
            "SELECT id, sid, content, author, status, tracking_info, responsible, created_at, updated_at, is_read, direction, user_login \
             FROM security_mailbox WHERE user_login = ?1 ORDER BY created_at DESC"
        )?;

        let messages = stmt.query_map([user_login], |row| {
            Ok(MailboxMessage {
                id: row.get(0)?,
                sid: row.get(1)?,
                content: row.get(2)?,
                author: row.get(3)?,
                status: row.get(4)?,
                tracking_info: row.get(5)?,
                responsible: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
                is_read: row.get(9)?,
                direction: row.get(10).unwrap_or(Some("inbox".to_string())),
                user_login: row.get(11)?,
                attachments: {
                    let info: Option<String> = row.get(5)?;
                    if let Some(json_str) = info {
                        serde_json::from_str(&json_str).unwrap_or(None)
                    } else {
                        None
                    }
                },
            })
        })?.collect::<Result<Vec<_>>>()?;

        Ok(messages)
    }

    pub fn message_exists(&self, sid: &str, user_login: &str) -> Result<bool> {
        let count: i64 = self.conn.query_row(
            "SELECT COUNT(1) FROM security_mailbox WHERE sid = ?1 AND user_login = ?2",
            [sid, user_login],
            |row| row.get(0),
        )?;
        Ok(count > 0)
    }

    pub fn insert_message(
        &self,
        sid: Option<String>,
        content: Option<String>,
        author: Option<String>,
        status: &str,
        direction: &str,
        responsible: Option<String>,
        tracking_info: Option<String>,
        user_login: Option<String>,
    ) -> Result<()> {
        self.conn.execute(
            "INSERT INTO security_mailbox (sid, content, author, status, direction, responsible, tracking_info, user_login) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            (sid, content, author, status, direction, responsible, tracking_info, user_login),
        )?;
        Ok(())
    }

    pub fn update_message_full(&self, id: i64, status: &str, content: &str, tracking_info: Option<String>) -> Result<()> {
        self.conn.execute(
            "UPDATE security_mailbox SET status = ?1, content = ?2, tracking_info = ?3, updated_at = CURRENT_TIMESTAMP WHERE id = ?4",
            (status, content, tracking_info, id),
        )?;
        Ok(())
    }

    pub fn update_message_full_by_sid(&self, sid: &str, status: &str, content: &str, tracking_info: Option<String>) -> Result<()> {
        self.conn.execute(
            "UPDATE security_mailbox SET status = ?1, content = ?2, tracking_info = ?3, updated_at = CURRENT_TIMESTAMP WHERE sid = ?4",
            (status, content, tracking_info, sid),
        )?;
        Ok(())
    }

    pub fn update_status(&self, id: i64, status: &str, tracking_info: Option<String>) -> Result<()> {
        self.conn.execute(
            "UPDATE security_mailbox SET status = ?1, tracking_info = ?2, updated_at = CURRENT_TIMESTAMP WHERE id = ?3",
            (status, tracking_info, id),
        )?;
        Ok(())
    }

    pub fn delete_message(&self, id: i64) -> Result<()> {
        self.conn.execute("DELETE FROM security_mailbox WHERE id = ?1", [id])?;
        Ok(())
    }

    pub fn get_sync_cursor(&self) -> String {
        self.conn.query_row(
            "SELECT value FROM sync_metadata WHERE key = 'last_mailbox_sync'",
            [],
            |row| row.get::<_, String>(0),
        ).unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string())
    }

    pub fn update_sync_cursor(&self, cursor: &str) -> Result<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO sync_metadata (key, value) VALUES ('last_mailbox_sync', ?1)",
            [cursor],
        )?;
        Ok(())
    }

    /// Marca leído y promueve Pending → Read sin pisar estados de workflow.
    pub fn set_read(&self, id: i64, user_login: &str) -> Result<usize> {
        self.conn.execute(
            "UPDATE security_mailbox SET is_read = 1,
             status = CASE WHEN status IS NULL OR status = '' OR status = 'Pending' THEN 'Read' ELSE status END,
             updated_at = CURRENT_TIMESTAMP
             WHERE id = ?1 AND user_login = ?2",
            params![id, user_login],
        )
    }

    pub fn set_quarantine(&self, sid: &str, user_login: &str, quarantined: bool) -> Result<usize> {
        self.conn.execute(
            "UPDATE security_mailbox SET quarantined = ?1, updated_at = CURRENT_TIMESTAMP
             WHERE sid = ?2 AND user_login = ?3",
            params![quarantined as i64, sid, user_login],
        )
    }

    /// Índice ligero para listas (sin content).
    pub fn get_index(&self, user_login: &str) -> Result<Vec<MailboxIndexRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, sid, author, responsible, status, is_read, direction, created_at, updated_at,
                    COALESCE(body_format, 'html'), COALESCE(quarantined, 0)
             FROM security_mailbox WHERE user_login = ?1 ORDER BY created_at DESC, id DESC",
        )?;
        let rows = stmt.query_map([user_login], |row| {
            Ok(MailboxIndexRow {
                id: row.get(0)?,
                sid: row.get(1)?,
                author: row.get(2)?,
                responsible: row.get(3)?,
                status: row.get(4)?,
                is_read: row.get(5)?,
                direction: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
                body_format: row.get(9)?,
                quarantined: row.get::<_, i64>(10)? != 0,
            })
        })?;
        rows.collect()
    }

    /// Upsert por sid: actualiza si existe, inserta si no (evita delete+insert).
    pub fn upsert_by_sid(
        &self,
        sid: &str,
        content: Option<String>,
        author: Option<String>,
        status: &str,
        direction: &str,
        responsible: Option<String>,
        tracking_info: Option<String>,
        user_login: Option<String>,
        body_format: Option<String>,
    ) -> Result<()> {
        let changed = self.conn.execute(
            "UPDATE security_mailbox SET content = ?1, author = ?2, status = ?3, direction = ?4,
             responsible = ?5, tracking_info = ?6, body_format = COALESCE(?7, body_format),
             updated_at = CURRENT_TIMESTAMP WHERE sid = ?8",
            params![content, author, status, direction, responsible, tracking_info, body_format, sid],
        )?;
        if changed == 0 {
            self.conn.execute(
                "INSERT INTO security_mailbox (sid, content, author, status, direction, responsible, tracking_info, user_login, body_format)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, COALESCE(?9, 'html'))",
                params![sid, content, author, status, direction, responsible, tracking_info, user_login, body_format],
            )?;
        }
        Ok(())
    }

    // --- Borradores ---

    pub fn save_draft(
        &self,
        user_login: &str,
        connection_hash: &str,
        subject: &str,
        payload_json: &str,
        editor_mode: &str,
        updated_at: &str,
    ) -> Result<()> {
        self.conn.execute(
            "INSERT INTO mail_drafts (user_login, connection_hash, subject, payload_json, editor_mode, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(user_login, connection_hash, subject) DO UPDATE SET
               payload_json = excluded.payload_json,
               editor_mode = excluded.editor_mode,
               updated_at = excluded.updated_at",
            params![user_login, connection_hash, subject, payload_json, editor_mode, updated_at],
        )?;
        Ok(())
    }

    pub fn list_drafts(&self, user_login: &str, connection_hash: &str) -> Result<Vec<MailDraft>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, user_login, connection_hash, subject, payload_json, editor_mode, updated_at
             FROM mail_drafts WHERE user_login = ?1 AND connection_hash = ?2 ORDER BY updated_at DESC",
        )?;
        let rows = stmt.query_map(params![user_login, connection_hash], |row| {
            Ok(MailDraft {
                id: row.get(0)?,
                user_login: row.get(1)?,
                connection_hash: row.get(2)?,
                subject: row.get(3)?,
                payload_json: row.get(4)?,
                editor_mode: row.get(5)?,
                updated_at: row.get(6)?,
            })
        })?;
        rows.collect()
    }

    pub fn delete_draft(&self, id: i64, user_login: &str) -> Result<usize> {
        self.conn.execute(
            "DELETE FROM mail_drafts WHERE id = ?1 AND user_login = ?2",
            params![id, user_login],
        )
    }

    pub fn get_or_create_device_secret(&self) -> Result<String> {
        let secret: Option<String> = self.conn.query_row(
            "SELECT value FROM sync_metadata WHERE key = 'device_secret'",
            [],
            |row| row.get(0),
        ).optional()?;

        if let Some(s) = secret {
            Ok(s)
        } else {
            use rand::RngCore;
            let mut key = [0u8; 32];
            rand::rng().fill_bytes(&mut key);
            let hex_secret = hex::encode(key);
            
            self.conn.execute(
                "INSERT INTO sync_metadata (key, value) VALUES ('device_secret', ?1)",
                [&hex_secret],
            )?;
            Ok(hex_secret)
        }
    }
}
