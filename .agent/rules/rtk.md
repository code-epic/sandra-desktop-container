# Token-Saving Command Filtering with RTK

Prefer `/opt/homebrew/bin/rtk` (or `rtk`) for verbose shell commands so compiler, test, and Git outputs are compacted before entering the context window:
- Git: `rtk git status`, `rtk git diff`, `rtk git log`
- Rust / Cargo: `rtk cargo check --manifest-path src-tauri/Cargo.toml`, `rtk cargo test --manifest-path src-tauri/Cargo.toml`
- File discovery & search: `rtk ls`, `rtk grep`
- TypeScript / Node: `rtk tsc -p tsconfig.app.json --noEmit`

Pair with `.agent/rules/graphify.md` (`graphify outline`, `def`, `callers`, `explain`) so both code navigation and command outputs stay minimal.
