//! Sandra Crypt Passwd.
//!
//! Generador, validador y bóveda SQLite cifrada de claves `sdr_`.
//!
//! El crate se organiza en capas:
//! - [`crypto`]: primitivas (Base62, Argon2id, XChaCha20-Poly1305, HMAC-SHA256).
//! - [`domain`]: tipos del dominio (`DataKey`, `SigningKey`, `SdrKey`, `AgendaEntry`).
//! - [`storage`]: persistencia SQLite (esquema, bóveda y agenda).
//! - [`commands`]: casos de uso (init, generate, verify, get, list, export, recover, export-sk).
//! - [`cli`]: definición de la interfaz de línea de comandos.

pub mod archive;
pub mod cli;
pub mod commands;
pub mod constants;
pub mod crypto;
pub mod domain;
pub mod error;
pub mod headers;
pub mod manual;
pub mod pdf_engine;
pub mod recovery;
pub mod selector;
pub mod shell;
pub mod stego;
pub mod storage;
pub mod util;
