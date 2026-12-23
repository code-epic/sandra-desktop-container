//! Interfaz de línea de comandos (solo definición y parsing).

use std::path::PathBuf;

use clap::{Parser, Subcommand};
use zeroize::Zeroizing;

use crate::error::{Result, SandraError};

/// Generador de claves sdr_, validador criptográfico y agenda SQLite zero-knowledge.
#[derive(Parser)]
#[command(
    name = "sandra_crypt_passwd",
    version = "1.0.0",
    about = "Generador de claves sdr_, validador criptográfico y agenda SQLite zero-knowledge",
    after_help = "Ejecuta 'sandra_crypt_passwd manual' para ver la documentación completa estilo man."
)]
pub struct Cli {
    /// Ruta de la base de datos SQLite de la bóveda
    #[arg(short, long, default_value = "sandra_vault.db")]
    pub db: PathBuf,

    #[command(subcommand)]
    pub command: Option<Commands>,
}

/// Subcomandos disponibles.
#[derive(Subcommand)]
pub enum Commands {
    /// Inicializa la bóveda con contraseña maestra y genera frase de recuperación
    Init,
    /// Genera una nueva clave sdr_ firmada, la valida y la guarda en la agenda
    Generate {
        /// Login, usuario o servicio asociado (ej: root@hel1, api_bdt)
        login: String,
        /// Categoría (ej: ssh, db, api, web)
        #[arg(short, long, default_value = "general")]
        category: String,
        /// URL o host asociado (opcional)
        #[arg(short = 'u', long)]
        host: Option<String>,
        /// Nota adicional (opcional)
        #[arg(short, long)]
        note: Option<String>,
    },
    /// Guarda una clave o secreto privado elegido por el usuario (correo, sesión, JWT, hash, etc.)
    Save {
        /// Login, usuario o identificador asociado (ej: correo@ejemplo.com, jwt_prod)
        login: String,
        /// Secreto privado a guardar (si se omite, se solicita oculto por consola)
        #[arg(short, long)]
        secret: Option<String>,
        /// Categoría (ej: email, jwt, session, hash, general)
        #[arg(short, long, default_value = "general")]
        category: String,
        /// URL o host asociado (opcional)
        #[arg(short = 'u', long)]
        host: Option<String>,
        /// Nota adicional (opcional)
        #[arg(short, long)]
        note: Option<String>,
    },
    /// Elimina una clave o entrada de la agenda por su login
    Delete {
        /// Login o identificador a eliminar
        login: String,
    },
    /// Cifra y guarda un archivo completo (texto, PDF, PEM, etc.) en la bóveda
    SaveFile {
        /// Nombre o identificador con el que se guardará el archivo
        name: String,
        /// Ruta del archivo a cifrar y guardar
        file: PathBuf,
    },
    /// Descifra un archivo guardado en la bóveda y lo escribe en disco (permisos 0600)
    GetFile {
        /// Nombre o identificador del archivo guardado
        name: String,
        /// Ruta de salida opcional (por defecto usa el nombre original)
        out: Option<PathBuf>,
    },
    /// Muestra en pantalla (estilo bat) un archivo de texto guardado sin escribirlo en disco
    ViewFile {
        /// Nombre o identificador del archivo de texto guardado
        name: String,
    },
    /// Elimina un archivo guardado de la bóveda por su nombre
    DeleteFile {
        /// Nombre o identificador del archivo a eliminar
        name: String,
    },
    /// Valida si una clave sdr_ fue generada por este programa y busca su registro
    Verify {
        /// Clave sdr_ de 36 caracteres (sdr_ + 32 caracteres)
        key: String,
    },
    /// Recupera y desencripta la clave asociada a un login
    Get {
        /// Login o identificador guardado
        login: String,
    },
    /// Lista todos los logins almacenados en la agenda (sin revelar claves)
    List {
        #[arg(short, long)]
        category: Option<String>,
        #[arg(short, long)]
        search: Option<String>,
    },
    /// Exporta la base de datos cifrada de forma atómica y segura para otro equipo
    Export {
        /// Ruta de destino del archivo exportado
        out: PathBuf,
    },
    /// Restaura el acceso en otro equipo o tras olvidar la contraseña maestra usando la frase
    Recover,
    /// Abre una sesión interactiva (prompt) tras validar la contraseña maestra
    Shell,
    /// Exporta la sub-llave de firma HMAC a un archivo con permisos 0600
    ExportSk {
        /// Ruta de salida del archivo con la sub-llave (hex)
        #[arg(long, default_value = "sdr_signing.key")]
        out: PathBuf,
    },
    /// Explora archivos locales aplicando patrones glob y selectores (type:, size:, header:, sealed:)
    Scan {
        /// Directorio o archivo a explorar
        #[arg(default_value = ".")]
        path: PathBuf,
        /// Patrón glob o texto (ej: "*.pdf", "contrato")
        #[arg(short, long)]
        pattern: Option<String>,
        /// Selectores combinados (ej: "type:pdf,zip size:>10KB header:locked")
        #[arg(short, long)]
        select: Option<String>,
        /// Profundidad máxima de búsqueda
        #[arg(short, long, default_value_t = 2)]
        depth: usize,
    },
    /// Cifra archivos de gran volumen (.sdr), carpetas completas (.sdrpack) o lotes por selector con firma única sdr_sig_
    Protect {
        /// Ruta del archivo o carpeta a proteger
        target: PathBuf,
        /// Ruta de salida opcional
        #[arg(short, long)]
        out: Option<PathBuf>,
        /// Si se aplica sobre carpeta en modo --batch, filtra con selectores
        #[arg(short, long)]
        select: Option<String>,
        /// Cifra cada archivo individualmente (.sdr) en vez de empaquetar carpeta en .sdrpack
        #[arg(long)]
        batch: bool,
        /// Elimina el archivo origen tras cifrar y verificar
        #[arg(long)]
        wipe: bool,
    },
    /// Verifica la firma única sdr_sig_ y descifra un contenedor .sdr o carpeta .sdrpack
    Unprotect {
        /// Ruta del contenedor .sdr o .sdrpack
        target: PathBuf,
        /// Ruta de destino opcional
        #[arg(short, long)]
        out: Option<PathBuf>,
        /// Solo verifica firma única y cadena Merkle sin escribir en disco
        #[arg(long)]
        verify_only: bool,
    },
    /// Protege, desbloquea o inspecciona cabeceras mágicas (HeaderGuard O(1))
    Header {
        /// Acción: lock | unlock | inspect
        action: String,
        /// Archivo o carpeta objetivo
        target: PathBuf,
        /// Selectores opcionales cuando target es una carpeta
        #[arg(short, long)]
        select: Option<String>,
    },
    /// Lista o previsualiza en memoria el contenido de un archivo .zip o .sdrpack sin extraer a disco
    Zip {
        /// Acción: ls | cat
        action: String,
        /// Ruta del archivo .zip o .sdrpack
        archive: PathBuf,
        /// Filtro para 'ls' o ruta interna exacta para 'cat'
        entry: Option<String>,
    },
    /// Inspecciona o edita documentos PDF (metadatos, páginas, marca de agua, gobernanza No-Print)
    Pdf {
        /// Acción: info | edit
        action: String,
        /// Ruta del documento PDF
        file: PathBuf,
        /// Ruta de salida (para 'edit')
        #[arg(short, long)]
        out: Option<PathBuf>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        author: Option<String>,
        #[arg(long)]
        watermark: Option<String>,
        /// Páginas 1-based separadas por coma a eliminar (ej: "2,4")
        #[arg(long)]
        delete_pages: Option<String>,
        /// Rotación en grados (90, 180, 270)
        #[arg(long)]
        rotate: Option<i64>,
        /// Aplica política No-Print y sello firmado
        #[arg(long)]
        no_print: bool,
        /// Bloquea cabecera con HeaderGuard tras guardar
        #[arg(long)]
        lock_header: bool,
    },
    /// Incrusta, verifica o mide capacidad esteganográfica en imágenes (PNG/JPEG) y PDF
    Stego {
        /// Acción: capacity | embed | verify
        action: String,
        /// Archivo portador (PNG, JPEG o PDF)
        file: PathBuf,
        /// Archivo de salida (requerido para 'embed')
        #[arg(short, long)]
        out: Option<PathBuf>,
        /// Mensaje o payload secreto a cifrar e incrustar
        #[arg(short, long)]
        message: Option<String>,
        /// Identidad del firmante
        #[arg(short, long, default_value = "sandra_operator")]
        author: String,
    },
    /// Muestra el manual completo estilo man page integrado en el programa
    Manual,
}

/// Solicita una entrada oculta por consola.
pub fn prompt_hidden(label: &str) -> Result<Zeroizing<String>> {
    rpassword::prompt_password(label)
        .map(Zeroizing::new)
        .map_err(SandraError::Io)
}
