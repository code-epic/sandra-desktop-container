# Targeted Reads & Modular Architecture (Token Optimization)

1. **Never read large monoliths in full**:
   - `src/app/app.component.ts` (~4,000 lines), `src/app/pages/security/security.component.ts` (~3,650 lines), `src/app/pages/keys/keys.component.ts` (~3,060 lines), and `src-tauri/src/commands/keys.rs` (~2,860 lines) must NEVER be read end-to-end.
   - Always locate symbols first via `graphify def <symbol>` / `graphify outline <file>` / `rtk grep`, then read only the exact `StartLine..EndLine` range (<= 120 lines).

2. **Avoid growing monoliths**:
   - Extract new UI blocks, services, and Rust command groups into focused modules (following the `src/app/pages/security/document-editor/` pattern).

3. **Fast, low-token verification**:
   - Use `rtk cargo check --manifest-path src-tauri/Cargo.toml` for Rust.
   - Use `./node_modules/.bin/tsc -p tsconfig.app.json --noEmit` and `@angular/compiler` `parseTemplate` for TypeScript/HTML checks.
