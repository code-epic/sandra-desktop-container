use std::process::Command;

fn cmd_output(cmd: &str, args: &[&str]) -> Option<String> {
    Command::new(cmd)
        .args(args)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn main() {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let git_hash = cmd_output("git", &["rev-parse", "--short=12", "HEAD"])
        .unwrap_or_else(|| "standalone".to_string());
    let rustc_ver = cmd_output("rustc", &["--version"])
        .unwrap_or_else(|| "rustc-unknown".to_string());
    let target = std::env::var("TARGET").unwrap_or_else(|_| "unknown-target".to_string());
    let profile = std::env::var("PROFILE").unwrap_or_else(|_| "unknown".to_string());

    println!("cargo:rustc-env=BUILD_TIMESTAMP={}", now);
    println!("cargo:rustc-env=BUILD_GIT_HASH={}", git_hash);
    println!("cargo:rustc-env=BUILD_RUSTC_VERSION={}", rustc_ver);
    println!("cargo:rustc-env=BUILD_TARGET_TRIPLE={}", target);
    println!("cargo:rustc-env=BUILD_PROFILE={}", profile);

    tauri_build::build();
}
