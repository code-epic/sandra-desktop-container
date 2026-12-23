//! Casos de uso y despacho de comandos.

pub mod delete;
pub mod delete_file;
pub mod export;
pub mod generate;
pub mod get;
pub mod get_file;
pub mod init;
pub mod list;
pub mod recover;
pub mod save;
pub mod save_file;
pub mod signing_key;
pub mod verify;
pub mod view_file;

use crate::cli::{Cli, Commands};
use crate::error::Result;
use crate::manual;
use crate::shell;

/// Despacha el subcomando CLI seleccionado.
pub fn dispatch(cli: Cli) -> Result<()> {
    match cli.command {
        Some(Commands::Manual) => {
            manual::print();
            Ok(())
        }
        Some(Commands::Init) => init::run(&cli.db),
        Some(Commands::Generate {
            login,
            category,
            host,
            note,
        }) => generate::run(&cli.db, login, category, host, note),
        Some(Commands::Save {
            login,
            secret,
            category,
            host,
            note,
        }) => save::run(&cli.db, login, secret, category, host, note),
        Some(Commands::Delete { login }) => delete::run(&cli.db, login),
        Some(Commands::SaveFile { name, file }) => save_file::run(&cli.db, name, &file),
        Some(Commands::GetFile { name, out }) => get_file::run(&cli.db, name, out),
        Some(Commands::ViewFile { name }) => view_file::run(&cli.db, name),
        Some(Commands::DeleteFile { name }) => delete_file::run(&cli.db, name),
        Some(Commands::Verify { key }) => verify::run(&cli.db, key),
        Some(Commands::Get { login }) => get::run(&cli.db, login),
        Some(Commands::List { category, search }) => list::run(&cli.db, category, search),
        Some(Commands::Export { out }) => export::run(&cli.db, &out),
        Some(Commands::Recover) => recover::run(&cli.db),
        Some(Commands::ExportSk { out }) => signing_key::run(&cli.db, &out),
        Some(Commands::Shell) | None => shell::run(&cli.db),
    }
}
