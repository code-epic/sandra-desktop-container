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
pub mod security_ops;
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
        Some(Commands::Scan {
            path,
            pattern,
            select,
            depth,
        }) => security_ops::run_scan(&cli.db, &path, pattern, select, depth),
        Some(Commands::Protect {
            target,
            out,
            select,
            batch,
            wipe,
        }) => security_ops::run_protect(&cli.db, &target, out, select, batch, wipe),
        Some(Commands::Unprotect {
            target,
            out,
            verify_only,
        }) => security_ops::run_unprotect(&cli.db, &target, out, verify_only),
        Some(Commands::Header {
            action,
            target,
            select,
        }) => security_ops::run_header(&cli.db, &action, &target, select),
        Some(Commands::Zip {
            action,
            archive,
            entry,
        }) => security_ops::run_zip(&cli.db, &action, &archive, entry),
        Some(Commands::Pdf {
            action,
            file,
            out,
            title,
            author,
            watermark,
            delete_pages,
            rotate,
            no_print,
            lock_header,
        }) => security_ops::run_pdf(
            &cli.db,
            &action,
            &file,
            out,
            title,
            author,
            watermark,
            delete_pages,
            rotate,
            no_print,
            lock_header,
        ),
        Some(Commands::Stego {
            action,
            file,
            out,
            message,
            author,
        }) => security_ops::run_stego(&cli.db, &action, &file, out, message, &author),
        Some(Commands::Shell) | None => shell::run(&cli.db),
    }
}
