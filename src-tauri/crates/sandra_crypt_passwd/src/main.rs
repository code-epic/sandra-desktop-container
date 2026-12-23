//! Binario CLI canónico de `sandra_crypt_passwd`.

use clap::Parser;
use sandra_crypt_passwd::cli::Cli;

fn main() {
    let cli = Cli::parse();
    if let Err(e) = sandra_crypt_passwd::commands::dispatch(cli) {
        eprintln!("[ERROR] {e}");
        std::process::exit(1);
    }
}
