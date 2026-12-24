use rusqlite::params;
use serde_json::Value;
use tauri::State;
use crate::storage::DbState;

#[tauri::command]
pub async fn record_mail_audit(
    state: State<'_, DbState>,
    guid: Option<String>,
    action: String,
    user_login: String,
    connection_hash: Option<String>,
    details_json: Option<String>,
) -> Result<i64, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO mail_audit_log (guid, action, user_login, connection_hash, details) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![guid, action, user_login.to_lowercase(), connection_hash, details_json],
    ).map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

#[tauri::command]
pub async fn list_mail_audit(
    state: State<'_, DbState>,
    guid: Option<String>,
    user_login: String,
    limit: Option<i64>,
    before: Option<String>,
) -> Result<Vec<Value>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let lim = limit.unwrap_or(200).clamp(1, 1000);
    let mut out: Vec<Value> = Vec::new();

    if let Some(g) = guid {
        let mut stmt = conn.prepare(
            "SELECT id, guid, action, user_login, connection_hash, details, created_at
             FROM mail_audit_log WHERE guid = ?1 AND user_login = ?2
             ORDER BY created_at DESC, id DESC LIMIT ?3"
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![g, user_login.to_lowercase(), lim], |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, i64>(0)?,
                "guid": row.get::<_, Option<String>>(1)?,
                "action": row.get::<_, String>(2)?,
                "user_login": row.get::<_, String>(3)?,
                "connection_hash": row.get::<_, Option<String>>(4)?,
                "details": row.get::<_, Option<String>>(5)?,
                "created_at": row.get::<_, String>(6)?,
            }))
        }).map_err(|e| e.to_string())?;
        for r in rows { if let Ok(v) = r { out.push(v); } }
    } else if let Some(b) = before {
        let mut stmt = conn.prepare(
            "SELECT id, guid, action, user_login, connection_hash, details, created_at
             FROM mail_audit_log WHERE user_login = ?1 AND created_at < ?2
             ORDER BY created_at DESC, id DESC LIMIT ?3"
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![user_login.to_lowercase(), b, lim], |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, i64>(0)?,
                "guid": row.get::<_, Option<String>>(1)?,
                "action": row.get::<_, String>(2)?,
                "user_login": row.get::<_, String>(3)?,
                "connection_hash": row.get::<_, Option<String>>(4)?,
                "details": row.get::<_, Option<String>>(5)?,
                "created_at": row.get::<_, String>(6)?,
            }))
        }).map_err(|e| e.to_string())?;
        for r in rows { if let Ok(v) = r { out.push(v); } }
    } else {
        let mut stmt = conn.prepare(
            "SELECT id, guid, action, user_login, connection_hash, details, created_at
             FROM mail_audit_log WHERE user_login = ?1
             ORDER BY created_at DESC, id DESC LIMIT ?2"
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![user_login.to_lowercase(), lim], |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, i64>(0)?,
                "guid": row.get::<_, Option<String>>(1)?,
                "action": row.get::<_, String>(2)?,
                "user_login": row.get::<_, String>(3)?,
                "connection_hash": row.get::<_, Option<String>>(4)?,
                "details": row.get::<_, Option<String>>(5)?,
                "created_at": row.get::<_, String>(6)?,
            }))
        }).map_err(|e| e.to_string())?;
        for r in rows { if let Ok(v) = r { out.push(v); } }
    }
    Ok(out)
}

#[tauri::command]
pub async fn purge_mail_audit(state: State<'_, DbState>, before: String) -> Result<usize, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let n = conn.execute("DELETE FROM mail_audit_log WHERE created_at < ?1", params![before]).map_err(|e| e.to_string())?;
    Ok(n)
}
#[tauri::command]
pub async fn get_mail_audit_actions() -> Result<Vec<&'static str>, String> {
    Ok(vec![
        "SEND","RECEIVE","ACK","READ","ATTACH_DOWNLOAD","SEAL_VERIFY",
        "WORKFLOW_DECISION","DELETE","VALIDATION_RUN","QUARANTINE_OVERRIDE","EXPORT_REPORT","THREAT_DETECTED"
    ])
}
