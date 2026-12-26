use crate::{MiapError, Result};
use zeroize::Zeroizing;

pub type Secret = Zeroizing<Vec<u8>>;

pub trait CryptoProvider: Send + Sync {
    fn id(&self) -> &str;
    fn generate_ephemeral(&self) -> Result<(Secret, [u8; 32])>;
    fn shared_secret(&self, private_key: &[u8], public_key: &[u8]) -> Result<Secret>;
    fn derive(&self, ikm: &[u8], salt: &[u8], info: &[u8], output_len: usize) -> Result<Secret>;
    fn seal(&self, key: &[u8], nonce: &[u8], plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>>;
    fn open(&self, key: &[u8], nonce: &[u8], ciphertext: &[u8], aad: &[u8]) -> Result<Vec<u8>>;
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EpochKeys {
    pub header_key: [u8; 32],
    pub ck_send: [u8; 32],
    pub ck_recv: [u8; 32],
}

#[derive(Debug)]
pub struct MessageKeys {
    pub message_key: Secret,
    pub next_ck: [u8; 32],
}

pub fn derive_root_key(provider: &dyn CryptoProvider, dh: &[u8]) -> Result<Secret> {
    provider.derive(dh, b"MIAP/1.0", b"root", 32)
}

pub fn derive_epoch_keys(
    provider: &dyn CryptoProvider,
    root_key: &[u8],
    epoch: u32,
) -> Result<EpochKeys> {
    let material = provider.derive(root_key, &epoch.to_be_bytes(), b"epoch", 96)?;
    if material.len() != 96 {
        return Err(MiapError::Crypto("longitud de derivación de epoch"));
    }
    let mut header_key = [0; 32];
    let mut ck_send = [0; 32];
    let mut ck_recv = [0; 32];
    header_key.copy_from_slice(&material[..32]);
    ck_send.copy_from_slice(&material[32..64]);
    ck_recv.copy_from_slice(&material[64..96]);
    Ok(EpochKeys {
        header_key,
        ck_send,
        ck_recv,
    })
}

pub fn derive_message_keys(
    provider: &dyn CryptoProvider,
    ck_send_base: &[u8; 32],
    counter: u32,
) -> Result<MessageKeys> {
    // Cada contador parte de la clave base del epoch; next_ck no se encadena aquí.
    let material = provider.derive(ck_send_base, &counter.to_be_bytes(), b"msg", 64)?;
    if material.len() != 64 {
        return Err(MiapError::Crypto("longitud de derivación de mensaje"));
    }
    let mut next_ck = [0; 32];
    next_ck.copy_from_slice(&material[32..64]);
    Ok(MessageKeys {
        message_key: Zeroizing::new(material[..32].to_vec()),
        next_ck,
    })
}
