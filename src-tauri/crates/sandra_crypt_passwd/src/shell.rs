//! Prompt interactivo `sandra_crypt>` con autocompletado (Tab) e historial.

use std::path::Path;

use rustyline::completion::{Completer, Pair};
use rustyline::error::ReadlineError;
use rustyline::highlight::Highlighter;
use rustyline::hint::Hinter;
use rustyline::validate::Validator;
use rustyline::{Context, Editor, Helper};

use crate::cli::prompt_hidden;
use crate::domain::keys::{SdrKey, SigningKey};
use crate::error::Result;
use crate::storage::vault::Vault;

const RESET: &str = "\x1b[0m";
const BOLD: &str = "\x1b[1m";
const DIM: &str = "\x1b[2m";
const CYAN: &str = "\x1b[36m";
const GREEN: &str = "\x1b[32m";
const YELLOW: &str = "\x1b[33m";
const RED: &str = "\x1b[31m";

const LOGO_BANNER: &str = include_str!("banner.txt");

const SHELL_COMMANDS: &[&str] = &[
    "gen",
    "save",
    "save-file",
    "get",
    "get-file",
    "view-file",
    "cat-file",
    "del",
    "delete",
    "del-file",
    "delete-file",
    "list",
    "ls",
    "verify",
    "man",
    "help",
    "exit",
    "quit",
];

struct ShellHelper;

impl Completer for ShellHelper {
    type Candidate = Pair;

    fn complete(
        &self,
        line: &str,
        pos: usize,
        _ctx: &Context<'_>,
    ) -> rustyline::Result<(usize, Vec<Pair>)> {
        let prefix = &line[..pos];
        if prefix.contains(' ') {
            return Ok((pos, Vec::new()));
        }
        let matches = SHELL_COMMANDS
            .iter()
            .filter(|cmd| cmd.starts_with(prefix))
            .map(|cmd| Pair {
                display: (*cmd).to_string(),
                replacement: format!("{cmd} "),
            })
            .collect();
        Ok((0, matches))
    }
}

impl Hinter for ShellHelper {
    type Hint = String;
}

impl Highlighter for ShellHelper {}
impl Validator for ShellHelper {}
impl Helper for ShellHelper {}

pub fn run(db: &Path) -> Result<()> {
    let vault = Vault::open(db)?;
    let pass = prompt_hidden("Contraseña maestra para abrir sandra_crypt_passwd: ")?;
    let dek = vault.unlock(pass.as_str())?;

    print_welcome_banner();

    let mut rl = Editor::<ShellHelper, rustyline::history::DefaultHistory>::new()
        .map_err(|e| crate::error::SandraError::Crypto(format!("Error de terminal: {e}")))?;
    rl.set_helper(Some(ShellHelper));

    let prompt = format!("{CYAN}{BOLD}sandra_crypt>{RESET} ");

    loop {
        let line = match rl.readline(&prompt) {
            Ok(l) => {
                let trimmed = l.trim();
                if !trimmed.is_empty() {
                    let _ = rl.add_history_entry(trimmed);
                }
                l
            }
            Err(ReadlineError::Interrupted) | Err(ReadlineError::Eof) => break,
            Err(_) => break,
        };

        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.is_empty() {
            continue;
        }

        match parts[0] {
            "exit" | "quit" => break,
            "help" | "?" => print_shell_help(),
            "man" => crate::manual::print(),
            "gen" => {
                if parts.len() < 2 {
                    println!("  {YELLOW}Uso:{RESET} gen <login> [categoria]");
                    continue;
                }
                let login = parts[1];
                let category = parts.get(2).copied().unwrap_or("general");
                let sk = SigningKey::derive(&dek);
                match crate::commands::generate::generate_entry(
                    &vault, &dek, &sk, login, category, None, None,
                ) {
                    Ok(key) => println!(
                        "  {GREEN}[OK]{RESET} Generada y guardada ({BOLD}{login}{RESET} [{category}]): {BOLD}{}{RESET}",
                        *key
                    ),
                    Err(e) => println!("  {RED}[ERROR]{RESET} {e}"),
                }
            }
            "save" => {
                if parts.len() < 2 {
                    println!("  {YELLOW}Uso:{RESET} save <login> [categoria]");
                    continue;
                }
                let login = parts[1];
                let category = parts.get(2).copied().unwrap_or("general");
                match prompt_hidden("  Secreto privado a guardar: ") {
                    Ok(secret) => {
                        match crate::commands::save::save_entry(
                            &vault,
                            &dek,
                            login,
                            secret.as_str(),
                            category,
                            None,
                            None,
                        ) {
                            Ok(()) => println!(
                                "  {GREEN}[OK]{RESET} Secreto privado guardado ({BOLD}{login}{RESET} [{category}])."
                            ),
                            Err(e) => println!("  {RED}[ERROR]{RESET} {e}"),
                        }
                    }
                    Err(e) => println!("  {RED}[ERROR]{RESET} {e}"),
                }
            }
            "save-file" => {
                if parts.len() != 3 {
                    println!("  {YELLOW}Uso:{RESET} save-file <nombre> <ruta_archivo>");
                    continue;
                }
                let name = parts[1];
                let path = Path::new(parts[2]);
                match crate::commands::save_file::save_file_entry(&vault, &dek, name, path) {
                    Ok((filename, size)) => {
                        println!(
                            "  {GREEN}[OK]{RESET} Archivo cifrado: {BOLD}{name}{RESET} ({filename}, {size} bytes)"
                        );
                        match crate::commands::save_file::prompt_delete_original(path) {
                            Ok(true) => println!(
                                "  {GREEN}[OK]{RESET} Archivo original eliminado de disco: {}",
                                path.display()
                            ),
                            Ok(false) => {}
                            Err(e) => println!("  {RED}[ERROR]{RESET} No se pudo eliminar: {e}"),
                        }
                    }
                    Err(e) => println!("  {RED}[ERROR]{RESET} {e}"),
                }
            }
            "get-file" => {
                if parts.len() != 2 && parts.len() != 3 {
                    println!("  {YELLOW}Uso:{RESET} get-file <nombre> [ruta_salida]");
                    continue;
                }
                let name = parts[1];
                let out = parts.get(2).map(Path::new);
                match crate::commands::get_file::get_file_entry(&vault, &dek, name, out) {
                    Ok((dest, size, _)) => println!(
                        "  {GREEN}[OK]{RESET} Archivo descifrado en {BOLD}{}{RESET} ({size} bytes, permisos 0600)",
                        dest.display()
                    ),
                    Err(e) => println!("  {RED}[ERROR]{RESET} {e}"),
                }
            }
            "view-file" | "cat-file" => {
                if parts.len() != 2 {
                    println!("  {YELLOW}Uso:{RESET} view-file <nombre>");
                    continue;
                }
                match crate::commands::view_file::view_file_in_memory(&vault, &dek, parts[1]) {
                    Ok((filename, size, text)) => {
                        crate::commands::view_file::print_bat_style(&filename, size, &text);
                    }
                    Err(e) => println!("  {RED}[ERROR]{RESET} {e}"),
                }
            }
            "del" | "delete" => {
                if parts.len() != 2 {
                    println!("  {YELLOW}Uso:{RESET} del <login>");
                    continue;
                }
                match crate::commands::delete::delete_entry(&vault, parts[1]) {
                    Ok(()) => println!("  {GREEN}[OK]{RESET} Entrada eliminada: {BOLD}{}{RESET}", parts[1]),
                    Err(e) => println!("  {RED}[ERROR]{RESET} {e}"),
                }
            }
            "del-file" | "delete-file" => {
                if parts.len() != 2 {
                    println!("  {YELLOW}Uso:{RESET} del-file <nombre>");
                    continue;
                }
                match crate::commands::delete_file::delete_file_entry(&vault, parts[1]) {
                    Ok(()) => println!("  {GREEN}[OK]{RESET} Archivo eliminado: {BOLD}{}{RESET}", parts[1]),
                    Err(e) => println!("  {RED}[ERROR]{RESET} {e}"),
                }
            }
            "get" => {
                if parts.len() != 2 {
                    println!("  {YELLOW}Uso:{RESET} get <login>");
                    continue;
                }
                let login = parts[1];
                match crate::commands::get::fetch_entry(&vault, &dek, login) {
                    Ok((category, updated, entry)) => {
                        let estado = if entry.sdr_key.starts_with("sdr_") {
                            let sk = SigningKey::derive(&dek);
                            let valid = SdrKey::parse(&entry.sdr_key)
                                .map(|k| k.verify_with(&sk))
                                .unwrap_or(false);
                            if valid {
                                format!("{GREEN}FIRMA OK{RESET}")
                            } else {
                                format!("{RED}FIRMA ALTERADA{RESET}")
                            }
                        } else {
                            format!("{YELLOW}CLAVE PRIVADA{RESET}")
                        };
                        println!("  {CYAN}┌──────────────────────────────────────────────────────────{RESET}");
                        println!("  {CYAN}│{RESET} {BOLD}Login{RESET}     : {BOLD}{login}{RESET} {DIM}[{category}]{RESET} ({estado})");
                        if let Some(host) = &entry.host {
                            println!("  {CYAN}│{RESET} {BOLD}Host/URL{RESET}  : {host}");
                        }
                        if let Some(note) = &entry.note {
                            println!("  {CYAN}│{RESET} {BOLD}Nota{RESET}      : {note}");
                        }
                        println!("  {CYAN}│{RESET} {BOLD}Actualiz.{RESET} : {DIM}{updated}{RESET}");
                        println!("  {CYAN}│{RESET} {BOLD}Secreto{RESET}   : {GREEN}{BOLD}{}{RESET}", entry.sdr_key);
                        println!("  {CYAN}└──────────────────────────────────────────────────────────{RESET}");
                    }
                    Err(_) => println!("  {RED}[ERROR]{RESET} Login '{login}' no encontrado."),
                }
            }
            "verify" => {
                if parts.len() != 2 {
                    println!("  {YELLOW}Uso:{RESET} verify <clave_sdr>");
                    continue;
                }
                let sk = SigningKey::derive(&dek);
                let valid = SdrKey::parse(parts[1])
                    .map(|k| k.verify_with(&sk))
                    .unwrap_or(false);
                if valid {
                    println!("  {GREEN}[VÁLIDA]{RESET} Firma auténtica.");
                } else {
                    println!("  {RED}[INVÁLIDA]{RESET} Firma falsa o corrupta.");
                }
            }
            "list" | "ls" => {
                let agenda = vault.list_agenda();
                let files = vault.list_files();
                match (agenda, files) {
                    (Ok(a_rows), Ok(f_rows)) => print_agenda_and_files(&a_rows, &f_rows),
                    (Err(e), _) | (_, Err(e)) => println!("  {RED}[ERROR]{RESET} {e}"),
                }
            }
            _ => println!(
                "  {YELLOW}Comando no reconocido.{RESET} Escribe '{CYAN}help{RESET}' o usa {CYAN}Tab{RESET} para autocompletar."
            ),
        }
    }
    Ok(())
}

fn print_welcome_banner() {
    println!("\n{LOGO_BANNER}");
    println!("  {CYAN}=================================================================={RESET}");
    println!("   {BOLD}SANDRA_CRYPT_PASSWD v1.0.0{RESET}  {DIM}|{RESET}  Bóveda Zero-Knowledge (SQLite)");
    println!("   {DIM}Cifrado: XChaCha20-Poly1305  |  KDF: Argon2id  |  Firma: HMAC{RESET}");
    println!("  {CYAN}=================================================================={RESET}");
    println!("   {GREEN}Sesión desbloqueada.{RESET} Usa {CYAN}Tab{RESET} para autocompletar o '{CYAN}help{RESET}' / '{CYAN}man{RESET}'.\n");
}

fn print_agenda_and_files(
    agenda: &[(String, String, String, String)],
    files: &[(String, String, usize, String)],
) {
    if agenda.is_empty() && files.is_empty() {
        println!("  {DIM}(La bóveda está vacía){RESET}");
        return;
    }

    if !agenda.is_empty() {
        println!(
            "\n  {CYAN}{BOLD}{:<26} {:<12} {:<18} {}{RESET}",
            "LOGIN", "CATEGORÍA", "HUELLA / TIPO", "ACTUALIZADO"
        );
        println!("  {DIM}{}{RESET}", "─".repeat(76));
        for (login, cat, fingerprint, updated) in agenda {
            let fp_color = if fingerprint == "[privada]" {
                YELLOW
            } else {
                GREEN
            };
            println!(
                "  {BOLD}{:<26}{RESET} {:<12} {fp_color}{:<18}{RESET} {DIM}{}{RESET}",
                login, cat, fingerprint, updated
            );
        }
        println!("  {DIM}{}{RESET}", "─".repeat(76));
        println!("  {DIM}Claves/secretos: {} entrada(s){RESET}", agenda.len());
    }

    if !files.is_empty() {
        println!(
            "\n  {CYAN}{BOLD}{:<26} {:<24} {:<10} {}{RESET}",
            "ARCHIVO", "ORIGEN", "TAMAÑO", "ACTUALIZADO"
        );
        println!("  {DIM}{}{RESET}", "─".repeat(76));
        for (name, filename, size, updated) in files {
            println!(
                "  {BOLD}{:<26}{RESET} {:<24} {YELLOW}{:<10}{RESET} {DIM}{}{RESET}",
                name,
                filename,
                format!("{size} B"),
                updated
            );
        }
        println!("  {DIM}{}{RESET}", "─".repeat(76));
        println!("  {DIM}Archivos cifrados: {} entrada(s){RESET}", files.len());
    }
    println!();
}

fn print_shell_help() {
    println!(
        "\n{BOLD}Comandos disponibles en {CYAN}sandra_crypt>{RESET}{BOLD} (usa {CYAN}Tab{RESET}{BOLD} para autocompletar):{RESET}\n\
         \n  {CYAN}{BOLD}Gestión de claves y secretos:{RESET}\n    \
           {GREEN}gen{RESET} <login> [cat]       Genera una clave sdr_ firmada y la guarda\n    \
           {GREEN}save{RESET} <login> [cat]      Guarda un secreto privado propio (correo, JWT, hash)\n    \
           {GREEN}del{RESET} <login>             Elimina una entrada de la agenda (alias: delete)\n\
         \n  {CYAN}{BOLD}Gestión de archivos cifrados:{RESET}\n    \
           {GREEN}save-file{RESET} <nom> <ruta>  Cifra y guarda un archivo (texto, PDF, PEM...)\n    \
           {GREEN}get-file{RESET} <nom> [ruta]   Descifra un archivo a disco (permisos 0600)\n    \
           {GREEN}view-file{RESET} <nom>         Muestra un .txt en memoria estilo bat (alias: cat-file)\n    \
           {GREEN}del-file{RESET} <nom>          Elimina un archivo guardado (alias: delete-file)\n\
         \n  {CYAN}{BOLD}Consulta y validación:{RESET}\n    \
           {GREEN}get{RESET} <login>             Descifra y muestra la clave o secreto\n    \
           {GREEN}list{RESET} | {GREEN}ls{RESET}               Lista claves y archivos guardados en columnas\n    \
           {GREEN}verify{RESET} <clave_sdr>      Valida si una clave sdr_ fue generada por esta bóveda\n\
         \n  {CYAN}{BOLD}Sesión y ayuda:{RESET}\n    \
           {GREEN}man{RESET}                     Muestra el manual de referencia completo\n    \
           {GREEN}help{RESET} | {GREEN}?{RESET}                Muestra esta guía rápida\n    \
           {GREEN}exit{RESET} | {GREEN}quit{RESET}             Limpia la memoria y cierra la sesión\n"
    );
}
