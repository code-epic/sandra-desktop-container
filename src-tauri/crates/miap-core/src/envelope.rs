use crate::{derive_message_keys, CryptoProvider, EpochKeys, MiapError, Result};
use rand_core::{OsRng, RngCore};

pub const HEADER_LEN: usize = 23;
pub const BLOB1_LEN: usize = 59;
pub const INNER_HEADER_LEN: usize = 31;
const MAGIC: &[u8; 4] = b"MIAP";
const VERSION: u8 = 1;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MessageHeader {
    pub epoch: u32,
    pub counter: u32,
    pub frag_idx: u16,
    pub frag_total: u16,
    pub msg_id: [u8; 16],
    pub flags: u8,
    pub pad_len: u16,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OpenedMessage {
    pub header: MessageHeader,
    pub payload: Vec<u8>,
    pub padding: Vec<u8>,
}

pub fn seal_envelope(
    provider: &dyn CryptoProvider,
    session_id: &[u8; 16],
    epoch_keys: &EpochKeys,
    header: &MessageHeader,
    payload: &[u8],
) -> Result<Vec<u8>> {
    let mut padding = vec![0; usize::from(header.pad_len)];
    OsRng.fill_bytes(&mut padding);
    seal_envelope_with_padding(provider, session_id, epoch_keys, header, payload, &padding)
}

/// Sella con padding explícito para pruebas. La clave de mensaje derivada se
/// consume internamente y se zeroiza al terminar, también si falla el sellado.
pub fn seal_envelope_with_padding(
    provider: &dyn CryptoProvider,
    session_id: &[u8; 16],
    epoch_keys: &EpochKeys,
    header: &MessageHeader,
    payload: &[u8],
    padding: &[u8],
) -> Result<Vec<u8>> {
    if padding.len() != usize::from(header.pad_len) {
        return Err(MiapError::InvalidInput("longitud de padding"));
    }
    let keys = derive_message_keys(provider, &epoch_keys.ck_send, header.counter)?;
    let inner = encode_inner_header(header);
    let nonce_h = derive_header_nonce(
        provider,
        &epoch_keys.header_key,
        header.epoch,
        header.counter,
        header.frag_idx,
    )?;
    let sealed_header = provider.seal(&epoch_keys.header_key, &nonce_h, &inner, session_id)?;
    if sealed_header.len() != INNER_HEADER_LEN + 16 {
        return Err(MiapError::Crypto("longitud de cabecera sellada"));
    }
    let mut blob1 = Vec::with_capacity(BLOB1_LEN);
    blob1.extend_from_slice(&nonce_h);
    blob1.extend_from_slice(&sealed_header);

    let nonce_m = derive_message_nonce(
        provider,
        &keys.message_key,
        header.epoch,
        header.counter,
        header.frag_idx,
    )?;
    let mut plaintext = Vec::with_capacity(padding.len() + payload.len());
    plaintext.extend_from_slice(padding);
    plaintext.extend_from_slice(payload);
    let blob2_body = provider.seal(&keys.message_key, &nonce_m, &plaintext, &blob1)?;
    if blob2_body.len() != plaintext.len() + 16 {
        return Err(MiapError::Crypto("longitud de cuerpo sellado"));
    }
    let blob_len = BLOB1_LEN
        .checked_add(12)
        .and_then(|len| len.checked_add(blob2_body.len()))
        .ok_or(MiapError::InvalidInput("sobre demasiado grande"))?;
    let blob_len =
        u16::try_from(blob_len).map_err(|_| MiapError::InvalidInput("sobre demasiado grande"))?;

    let mut envelope = Vec::with_capacity(HEADER_LEN + usize::from(blob_len));
    envelope.extend_from_slice(MAGIC);
    envelope.push(VERSION);
    envelope.extend_from_slice(session_id);
    envelope.extend_from_slice(&blob_len.to_be_bytes());
    envelope.extend_from_slice(&blob1);
    envelope.extend_from_slice(&nonce_m);
    envelope.extend_from_slice(&blob2_body);
    Ok(envelope)
}

/// Abre y autentica un sobre. La clave de mensaje derivada se zeroiza al salir.
pub fn open_envelope(
    provider: &dyn CryptoProvider,
    session_id: &[u8; 16],
    epoch_keys: &EpochKeys,
    envelope: &[u8],
) -> Result<OpenedMessage> {
    if envelope.len() < HEADER_LEN + BLOB1_LEN + 12 + 16 {
        return Err(MiapError::InvalidEnvelope("longitud mínima"));
    }
    if &envelope[..4] != MAGIC {
        return Err(MiapError::InvalidEnvelope("magic"));
    }
    if envelope[4] != VERSION {
        return Err(MiapError::InvalidEnvelope("versión"));
    }
    if &envelope[5..21] != session_id {
        return Err(MiapError::InvalidEnvelope("session_id"));
    }
    let blob_len = usize::from(u16::from_be_bytes([envelope[21], envelope[22]]));
    if envelope.len() != HEADER_LEN + blob_len || blob_len < BLOB1_LEN + 28 {
        return Err(MiapError::InvalidEnvelope("blob_len"));
    }
    let blob1 = &envelope[HEADER_LEN..HEADER_LEN + BLOB1_LEN];
    let inner = provider.open(
        &epoch_keys.header_key,
        &blob1[..12],
        &blob1[12..],
        session_id,
    )?;
    if inner.len() != INNER_HEADER_LEN {
        return Err(MiapError::InvalidEnvelope("inner_header"));
    }
    let header = decode_inner_header(&inner)?;
    let keys = derive_message_keys(provider, &epoch_keys.ck_send, header.counter)?;
    let expected_nonce_m = derive_message_nonce(
        provider,
        &keys.message_key,
        header.epoch,
        header.counter,
        header.frag_idx,
    )?;
    let blob2 = &envelope[HEADER_LEN + BLOB1_LEN..];
    if blob2[..12] != expected_nonce_m {
        return Err(MiapError::InvalidEnvelope("nonce_m"));
    }
    let plaintext = provider.open(&keys.message_key, &blob2[..12], &blob2[12..], blob1)?;
    let pad_len = usize::from(header.pad_len);
    if plaintext.len() < pad_len {
        return Err(MiapError::InvalidEnvelope("pad_len"));
    }
    Ok(OpenedMessage {
        header,
        padding: plaintext[..pad_len].to_vec(),
        payload: plaintext[pad_len..].to_vec(),
    })
}

pub fn derive_header_nonce(
    provider: &dyn CryptoProvider,
    header_key: &[u8; 32],
    epoch: u32,
    counter: u32,
    frag_idx: u16,
) -> Result<[u8; 12]> {
    derive_nonce(
        provider,
        header_key,
        b"MIAP-nonce-h",
        epoch,
        counter,
        frag_idx,
    )
}

pub fn derive_message_nonce(
    provider: &dyn CryptoProvider,
    message_key: &[u8],
    epoch: u32,
    counter: u32,
    frag_idx: u16,
) -> Result<[u8; 12]> {
    derive_nonce(
        provider,
        message_key,
        b"MIAP-nonce-m",
        epoch,
        counter,
        frag_idx,
    )
}

fn derive_nonce(
    provider: &dyn CryptoProvider,
    key: &[u8],
    salt: &[u8],
    epoch: u32,
    counter: u32,
    frag_idx: u16,
) -> Result<[u8; 12]> {
    let mut info = [0; 10];
    info[..4].copy_from_slice(&epoch.to_be_bytes());
    info[4..8].copy_from_slice(&counter.to_be_bytes());
    info[8..].copy_from_slice(&frag_idx.to_be_bytes());
    let derived = provider.derive(key, salt, &info, 12)?;
    if derived.len() != 12 {
        return Err(MiapError::Crypto("longitud de nonce"));
    }
    let mut nonce = [0; 12];
    nonce.copy_from_slice(&derived);
    Ok(nonce)
}

fn encode_inner_header(header: &MessageHeader) -> [u8; INNER_HEADER_LEN] {
    let mut inner = [0; INNER_HEADER_LEN];
    inner[..4].copy_from_slice(&header.epoch.to_be_bytes());
    inner[4..8].copy_from_slice(&header.counter.to_be_bytes());
    inner[8..10].copy_from_slice(&header.frag_idx.to_be_bytes());
    inner[10..12].copy_from_slice(&header.frag_total.to_be_bytes());
    inner[12..28].copy_from_slice(&header.msg_id);
    inner[28] = header.flags;
    inner[29..31].copy_from_slice(&header.pad_len.to_be_bytes());
    inner
}

fn decode_inner_header(inner: &[u8]) -> Result<MessageHeader> {
    if inner.len() != INNER_HEADER_LEN {
        return Err(MiapError::InvalidEnvelope("inner_header"));
    }
    let mut msg_id = [0; 16];
    msg_id.copy_from_slice(&inner[12..28]);
    Ok(MessageHeader {
        epoch: u32::from_be_bytes(
            inner[..4]
                .try_into()
                .map_err(|_| MiapError::InvalidEnvelope("epoch"))?,
        ),
        counter: u32::from_be_bytes(
            inner[4..8]
                .try_into()
                .map_err(|_| MiapError::InvalidEnvelope("counter"))?,
        ),
        frag_idx: u16::from_be_bytes(
            inner[8..10]
                .try_into()
                .map_err(|_| MiapError::InvalidEnvelope("frag_idx"))?,
        ),
        frag_total: u16::from_be_bytes(
            inner[10..12]
                .try_into()
                .map_err(|_| MiapError::InvalidEnvelope("frag_total"))?,
        ),
        msg_id,
        flags: inner[28],
        pad_len: u16::from_be_bytes(
            inner[29..31]
                .try_into()
                .map_err(|_| MiapError::InvalidEnvelope("pad_len"))?,
        ),
    })
}
