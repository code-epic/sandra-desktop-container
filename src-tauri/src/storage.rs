use rusqlite::{Connection, Result};
use std::fs;
use tauri::AppHandle;
use tauri::Manager;

pub struct DbState(pub std::sync::Mutex<Connection>);

pub fn initialize_db(app: &AppHandle) -> Result<Connection, String> {
    // 1. Obtener la ruta de datos del sistema (Standard de seguridad)
    let app_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;

    // Crear la carpeta si no existe
    fs::create_dir_all(&app_dir).map_err(|e| e.to_string())?;

    let db_path = app_dir.join("sdc_secure_core.db");

    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;

    // 2. Configuración de alto rendimiento para SRE (Modo WAL)
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
    ",
    )
    .map_err(|e| e.to_string())?;

    // 3. Crear Tablas
    init_tables(&conn)?;

    // 4. Seed Data
    seed_db(&conn)?;

    Ok(conn)
}

pub fn init_tables(conn: &Connection) -> Result<(), String> {
    // 3. Crear Tablas de Auditoría e Infraestructura
    conn.execute(
        "CREATE TABLE IF NOT EXISTS system_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            event_type TEXT NOT NULL,
            description TEXT,
            metadata TEXT, -- Aquí guardaremos JSON de las IPs o estado de disco
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS config (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS app_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            app_id TEXT NOT NULL,       -- ID de la app (ej: 'gdoc')
            log_type TEXT NOT NULL,     -- 'LOG', 'ERROR', 'FETCH'
            message TEXT NOT NULL,      -- El contenido del log o la URL del fetch
            details TEXT,               -- JSON estructurado
            source TEXT,                -- Origen del log (ej: 'Console', 'Network')
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
            user_login TEXT             -- Usuario que generó el log
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    // 3a. Crear Connections SI NO EXISTE (Con schema actualizado)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS connections (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            ip_address TEXT NOT NULL,
            port INTEGER NOT NULL,
            username TEXT,
            password TEXT,
            wss_host TEXT,
            wss_port INTEGER,
            is_connected BOOLEAN DEFAULT 0,
            last_connected DATETIME,
            jwt TEXT,
            hash CHAR(32)
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    // Migración silenciosa: Añadir soporte para WSS Custom (Para DBs antiguas)
    let _ = conn.execute("ALTER TABLE app_logs ADD COLUMN user_login TEXT", []);
    let _ = conn.execute("ALTER TABLE app_logs ADD COLUMN details TEXT", []);
    // Migración silenciosa: Añadir columna source si no existe
    let _ = conn.execute("ALTER TABLE app_logs ADD COLUMN source TEXT", []);

    // Migración silenciosa: Añadir soporte para WSS Custom (Para DBs antiguas)
    let _ = conn.execute("ALTER TABLE connections ADD COLUMN wss_host TEXT", []);
    let _ = conn.execute("ALTER TABLE connections ADD COLUMN wss_port INTEGER", []);
    let _ = conn.execute("ALTER TABLE connections ADD COLUMN jwt TEXT", []);
    let _ = conn.execute("ALTER TABLE connections ADD COLUMN hash CHAR(32)", []);

    // Migración silenciosa: Estado de conexión activo (Para DBs antiguas)
    let _ = conn.execute(
        "ALTER TABLE connections ADD COLUMN is_connected BOOLEAN DEFAULT 0",
        [],
    );

    conn.execute(
        "CREATE TABLE IF NOT EXISTS desktop_apps (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            app_id TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            icon TEXT,
            repo TEXT,
            external_url TEXT,
            is_installed BOOLEAN DEFAULT 0,
            is_favorite BOOLEAN DEFAULT 0,
            description TEXT,
            username TEXT,
            password TEXT,
            token TEXT
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    // Migración silenciosa: Nuevos campos para desktop_apps (Descripcion, Auth)
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN description TEXT", []);
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN username TEXT", []);
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN password TEXT", []);
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN token TEXT", []);
    let _ = conn.execute(
        "ALTER TABLE desktop_apps ADD COLUMN is_proxy_required BOOLEAN DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE desktop_apps ADD COLUMN is_external_browser BOOLEAN DEFAULT 0",
        [],
    );
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN base_path TEXT", []);
    let _ = conn.execute(
        "ALTER TABLE desktop_apps ADD COLUMN is_limitless BOOLEAN DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE desktop_apps ADD COLUMN is_csrf_sync BOOLEAN DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE desktop_apps ADD COLUMN is_bypass BOOLEAN DEFAULT 0",
        [],
    );

    conn.execute(
        "CREATE TABLE IF NOT EXISTS document_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            file_name TEXT NOT NULL,
            file_path TEXT NOT NULL,
            file_size TEXT,
            remote_code TEXT,
            source TEXT,
            file_hash TEXT,
            group_name TEXT,
            user_login TEXT,
            metadata TEXT,
            opened_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    let _ = conn.execute(
        "ALTER TABLE document_history ADD COLUMN file_size TEXT",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE document_history ADD COLUMN remote_code TEXT",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE document_history ADD COLUMN source TEXT",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE document_history ADD COLUMN file_hash TEXT",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE document_history ADD COLUMN group_name TEXT",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE document_history ADD COLUMN user_login TEXT",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE document_history ADD COLUMN metadata TEXT",
        [],
    );

    // Security Mailbox Table
    conn.execute(
        "CREATE TABLE IF NOT EXISTS security_mailbox (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sid TEXT,
            content TEXT,
            author TEXT,
            status TEXT DEFAULT 'Pending', -- Pending, Read, Approved, Rejected
            tracking_info TEXT,
            responsible TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            is_read BOOLEAN DEFAULT 0,
            user_login TEXT
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    // Migración silenciosa: Añadir campo direction (inbox/outbox)
    let _ = conn.execute(
        "ALTER TABLE security_mailbox ADD COLUMN direction TEXT DEFAULT 'inbox'",
        [],
    );

    // Índice para búsquedas rápidas por SID (Tracking)
    let _ = conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_security_mailbox_sid ON security_mailbox(sid)",
        [],
    );

    // Migraciones silenciosas: Añadir user_login a tablas CORE
    let _ = conn.execute(
        "ALTER TABLE security_mailbox ADD COLUMN user_login TEXT",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE authorization_tickets ADD COLUMN user_login TEXT",
        [],
    );
    let _ = conn.execute("ALTER TABLE chat_history ADD COLUMN user_login TEXT", []);

    // Tabla de Metadatos de Sincronización
    conn.execute(
        "CREATE TABLE IF NOT EXISTS sync_metadata (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    // Migraciones correo seguro (Fase A): metadatos de formato y cuarentena
    let _ = conn.execute("ALTER TABLE security_mailbox ADD COLUMN body_format TEXT DEFAULT 'html'", []);
    let _ = conn.execute("ALTER TABLE security_mailbox ADD COLUMN quarantined INTEGER DEFAULT 0", []);
    let _ = conn.execute("ALTER TABLE security_mailbox ADD COLUMN content_pending INTEGER DEFAULT 0", []);
    let _ = conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_security_mailbox_user ON security_mailbox(user_login, created_at DESC)",
        [],
    );

    // Backfill seguro: filas huérfanas (user_login NULL) solo si hay un único usuario histórico
    let distinct_users: i64 = conn
        .query_row(
            "SELECT COUNT(DISTINCT user_login) FROM security_mailbox WHERE user_login IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if distinct_users == 1 {
        let _ = conn.execute(
            "UPDATE security_mailbox SET user_login = (
                SELECT DISTINCT user_login FROM security_mailbox WHERE user_login IS NOT NULL LIMIT 1
             ) WHERE user_login IS NULL",
            [],
        );
    }

    // Bitácora de auditoría del correo (append-only, DB principal)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS mail_audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            guid TEXT,
            action TEXT NOT NULL,
            user_login TEXT NOT NULL,
            connection_hash TEXT,
            details TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )",
        [],
    )
    .map_err(|e| e.to_string())?;
    let _ = conn.execute("CREATE INDEX IF NOT EXISTS idx_mail_audit_guid ON mail_audit_log(guid)", []);
    let _ = conn.execute("CREATE INDEX IF NOT EXISTS idx_mail_audit_user ON mail_audit_log(user_login, created_at DESC)", []);

    conn.execute(
        "CREATE TABLE IF NOT EXISTS mail_drafts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_login TEXT NOT NULL,
            connection_hash TEXT,
            subject TEXT,
            payload_json TEXT,
            editor_mode TEXT DEFAULT 'html',
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(user_login, connection_hash, subject)
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS mail_audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            guid TEXT,
            action TEXT NOT NULL,
            user_login TEXT NOT NULL,
            connection_hash TEXT,
            details TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        )",
        [],
    )
    .map_err(|e| e.to_string())?;
    let _ = conn.execute("CREATE INDEX IF NOT EXISTS idx_mail_audit_guid ON mail_audit_log(guid)", []);
    let _ = conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_mail_audit_user ON mail_audit_log(user_login, created_at DESC)",
        [],
    );

    // Borradores de correo multiformato
    conn.execute(
        "CREATE TABLE IF NOT EXISTS mail_drafts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_login TEXT NOT NULL,
            connection_hash TEXT NOT NULL DEFAULT '',
            subject TEXT NOT NULL DEFAULT '',
            payload_json TEXT,
            editor_mode TEXT DEFAULT 'html',
            updated_at TEXT NOT NULL,
            UNIQUE(user_login, connection_hash, subject)
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    // Security Config Table
    conn.execute(
        "CREATE TABLE IF NOT EXISTS security_config (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            password_format_regex TEXT,
            reporting_level TEXT,
            audit_level TEXT,
            cache_enabled BOOLEAN DEFAULT 1,
            custom_ca_pem TEXT,
            allow_lan_self_signed BOOLEAN DEFAULT 1
        )",
        [],
    )
    .map_err(|e| e.to_string())?;
    let _ = conn.execute("ALTER TABLE security_config ADD COLUMN custom_ca_pem TEXT", []);
    let _ = conn.execute("ALTER TABLE security_config ADD COLUMN allow_lan_self_signed BOOLEAN DEFAULT 1", []);

    // Security Proxy Routes Table
    conn.execute(
        "CREATE TABLE IF NOT EXISTS security_proxy_routes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            route_path TEXT NOT NULL UNIQUE,
            target_database TEXT,
            code TEXT,
            description TEXT,
            is_active BOOLEAN DEFAULT 1
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    // Sembrar valores por defecto para la identidad del equipo si no existen
    let _ = conn.execute(
        "INSERT OR IGNORE INTO config (key, value) VALUES ('setup_done', '0')",
        [],
    );
    let _ = conn.execute(
        "INSERT OR IGNORE INTO config (key, value) VALUES ('machine_name', '')",
        [],
    );
    let _ = conn.execute(
        "INSERT OR IGNORE INTO config (key, value) VALUES ('machine_description', '')",
        [],
    );
    conn.execute(
        "CREATE TABLE IF NOT EXISTS high_security (
            auth_id TEXT PRIMARY KEY,
            key TEXT NOT NULL,
            user TEXT,
            tiempo DATETIME DEFAULT CURRENT_TIMESTAMP
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS authorization_tickets (
            auth_id TEXT PRIMARY KEY,
            payload TEXT,
            content TEXT,
            status TEXT DEFAULT 'pendiente', -- pendiente, en proceso, procesado, notificado
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    // Chat History Table
    conn.execute(
        "CREATE TABLE IF NOT EXISTS chat_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            text TEXT NOT NULL,
            sender TEXT NOT NULL, -- 'user' | 'sandra'
            sender_name TEXT,
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
            session_id TEXT -- Para agrupar conversaciones
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    // Migración limpia para biometric_vault si proviene del esquema inicial con UNIQUE(user_login)
    let needs_biometric_recreate: bool = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='biometric_vault'",
            [],
            |row| {
                let sql: String = row.get(0)?;
                Ok(sql.contains("user_login TEXT NOT NULL UNIQUE"))
            },
        )
        .unwrap_or(false);

    if needs_biometric_recreate {
        let _ = conn.execute("DROP TABLE IF EXISTS biometric_vault", []);
    }

    // Biometric Vault Table (Búnker de Seguridad y Reconocimiento Facial)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS biometric_vault (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_login TEXT NOT NULL,
            connection_id INTEGER,
            connection_hash TEXT,
            ip_address TEXT,
            port INTEGER,
            is_face_enabled BOOLEAN DEFAULT 1,
            face_template TEXT NOT NULL,
            clean_photo_path TEXT,
            encrypted_credentials TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    // Migraciones silenciosas para biometric_vault
    let _ = conn.execute("ALTER TABLE biometric_vault ADD COLUMN connection_id INTEGER", []);
    let _ = conn.execute("ALTER TABLE biometric_vault ADD COLUMN connection_hash TEXT", []);
    let _ = conn.execute("ALTER TABLE biometric_vault ADD COLUMN ip_address TEXT", []);
    let _ = conn.execute("ALTER TABLE biometric_vault ADD COLUMN port INTEGER", []);

    // Banco de llaves externas / compartidas entre pares (.sdr)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS external_keys (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            label TEXT NOT NULL,
            key_tag TEXT NOT NULL UNIQUE,
            dek_hex TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    // Registro global de archivos cifrados recientes desde cualquier ubicación
    conn.execute(
        "CREATE TABLE IF NOT EXISTS recent_encrypted_files (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            file_name TEXT NOT NULL,
            file_path TEXT NOT NULL UNIQUE,
            original_name TEXT NOT NULL,
            key_tag TEXT NOT NULL,
            salt_hint TEXT NOT NULL,
            size_bytes INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    // Bitácora de auditoría del sandbox (append-only, secretos redactados)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS sandbox_audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            category TEXT NOT NULL,
            action TEXT NOT NULL,
            target TEXT NOT NULL,
            decision TEXT NOT NULL,
            details TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        )",
        [],
    )
    .map_err(|e| e.to_string())?;
    let _ = conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_sandbox_audit_ts ON sandbox_audit_log(created_at DESC)",
        [],
    );

    // Políticas de sandbox por aplicación (heredan valores por defecto si no existen)
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN sandbox_mode TEXT DEFAULT 'standard'", []);
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN navigation_whitelist TEXT", []);
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN allow_downloads BOOLEAN DEFAULT 1", []);
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN allow_popups BOOLEAN DEFAULT 0", []);
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN ephemeral BOOLEAN DEFAULT 0", []);

    // Enrutamiento de dominio privado (DNS virtual interno) y certificado SSL autorizado por SandraApp
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN private_domain TEXT", []);
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN private_ip TEXT", []);
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN private_port INTEGER DEFAULT 443", []);
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN private_ssl_pem TEXT", []);
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN private_ssl_pin_sha256 TEXT", []);
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN private_ssl_subject TEXT", []);
    let _ = conn.execute("ALTER TABLE desktop_apps ADD COLUMN private_ssl_expires TEXT", []);

    // Reparación idempotente única: asegura que filas previas con DEFAULT 0 en allow_downloads / allow_lan_self_signed
    // conserven todas las capacidades existentes (descargas habilitadas y LAN autofirmado permitido sin CA corporativa).
    let fix_applied: bool = conn
        .query_row(
            "SELECT 1 FROM sync_metadata WHERE key = 'sandbox_defaults_fix_v1'",
            [],
            |_| Ok(true),
        )
        .unwrap_or(false);
    if !fix_applied {
        let _ = conn.execute(
            "UPDATE desktop_apps SET allow_downloads = 1
             WHERE COALESCE(allow_downloads, 0) = 0
               AND COALESCE(sandbox_mode, 'standard') = 'standard'
               AND (navigation_whitelist IS NULL OR TRIM(navigation_whitelist) = '')
               AND COALESCE(allow_popups, 0) = 0
               AND COALESCE(ephemeral, 0) = 0",
            [],
        );
        let _ = conn.execute(
            "UPDATE security_config SET allow_lan_self_signed = 1
             WHERE custom_ca_pem IS NULL OR TRIM(custom_ca_pem) = ''",
            [],
        );
        let _ = conn.execute(
            "INSERT OR REPLACE INTO sync_metadata (key, value) VALUES ('sandbox_defaults_fix_v1', '1')",
            [],
        );
    }

    Ok(())
}

pub fn seed_db(conn: &Connection) -> Result<(), String> {
    // Migración automática de ID legado ('sandra-consola' / 'consola-sandra') a 'sandra.app.consola'
    let _ = conn.execute(
        "UPDATE desktop_apps SET app_id = 'sandra.app.consola'
         WHERE app_id IN ('sandra-consola', 'consola-sandra')
           AND NOT EXISTS (SELECT 1 FROM desktop_apps WHERE app_id = 'sandra.app.consola')",
        [],
    );

    // Seed Data (if empty)
    let count: i32 = conn
        .query_row("SELECT COUNT(*) FROM desktop_apps", [], |row| row.get(0))
        .unwrap_or(0);

    if count == 0 {
        conn.execute_batch("
            INSERT INTO desktop_apps (app_id, name, icon, external_url, is_installed) VALUES
                ('sandra.app.consola', 'Consola Sandra', 'fas fa-laptop-code', 'https://code-epic.com/consola/', 1);
        ").map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn recreate_app_logs_table(conn: &rusqlite::Connection) -> Result<(), String> {
    // Elimina la tabla por completo (DROP)
    conn.execute("DROP TABLE IF EXISTS app_logs", [])
        .map_err(|e| e.to_string())?;

    // La recrea con el esquema nuevo
    conn.execute(
        "CREATE TABLE IF NOT EXISTS app_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            app_id TEXT NOT NULL,
            log_type TEXT NOT NULL,
            message TEXT NOT NULL,
            details TEXT,
            source TEXT,
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
            user_login TEXT
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    Ok(())
}
