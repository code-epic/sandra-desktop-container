use base64::Engine as _;
use miap_core::{
    derive_epoch_keys, derive_root_key, open_envelope, seal_envelope, ControlCodec, ControlVerb,
    CryptoProvider, EpochKeys, MessageHeader,
};
use miap_plugin_classic::ClassicProvider;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use zeroize::Zeroizing;

pub const PROVIDER_ID: &str = "classic-x25519-aesgcm";
const COUNTER_DIR_BIT: u32 = 0x8000_0000;
const COUNTER_SEQ_MASK: u32 = 0x7FFF_FFFF;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MiapStatus {
    pub session_id: String,
    pub epoch: u32,
    pub send_counter: u32,
    pub recv_counter: u32,
    pub max_skipped: u32,
    pub provider: String,
    pub local_public_b64: String,
    pub peer_public_b64: String,
    pub role: String,
    pub fingerprint_sas: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SealedEnvelopeOut {
    pub session_id: String,
    pub epoch: u32,
    pub counter: u32,
    pub msg_id_hex: String,
    pub envelope_hex: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenedEnvelopeOut {
    pub session_id: String,
    pub epoch: u32,
    pub counter: u32,
    pub flags: u8,
    pub msg_id_hex: String,
    pub ack: u32,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptedBucketMeta {
    pub object_name: String,
    pub size_plain: usize,
    pub size_cipher: usize,
    pub sha256_plain: String,
    pub sha256_cipher: String,
    pub dek_b64: String,
    pub nonce_b64: String,
    pub cipher: String,
}

struct DirectionalEpoch {
    epoch: u32,
    tx_keys: EpochKeys,
    rx_keys: EpochKeys,
}

struct MiapSessionState {
    session_id: [u8; 16],
    root_key: Zeroizing<[u8; 32]>,
    current: DirectionalEpoch,
    previous_rx: Option<(u32, EpochKeys)>,
    provider: ClassicProvider,
    is_initiator: bool,
    send_seq: u32,
    recv_seq: u32,
    seen: HashSet<(u32, u32)>,
    max_skipped: u32,
    local_public: [u8; 32],
    peer_public: [u8; 32],
    local_public_b64: String,
    peer_public_b64: String,
    fingerprint_sas: String,
}

struct LocalIdentity {
    private: Zeroizing<[u8; 32]>,
    public: [u8; 32],
}

pub struct MiapChannelManager {
    sessions: Mutex<HashMap<String, MiapSessionState>>,
    local_identity: Mutex<Option<LocalIdentity>>,
}

impl Default for MiapChannelManager {
    fn default() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            local_identity: Mutex::new(None),
        }
    }
}

pub fn parse_session_id(hex_id: &str) -> Result<[u8; 16], String> {
    let bytes = hex::decode(hex_id.trim()).map_err(|e| format!("session_id inválido: {e}"))?;
    bytes
        .try_into()
        .map_err(|_| "session_id debe tener 16 bytes".to_string())
}

pub fn parse_peer_public(raw: &str) -> Result<[u8; 32], String> {
    let bytes = decode_flexible_b64(raw)?;
    bytes
        .try_into()
        .map_err(|_| "clave pública debe tener 32 bytes".to_string())
}

pub fn decode_flexible_b64(raw: &str) -> Result<Vec<u8>, String> {
    let trimmed = raw.trim();
    base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(trimmed))
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(trimmed))
        .or_else(|_| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(trimmed))
        .map_err(|e| format!("base64 inválido: {e}"))
}

pub fn compute_sas_fingerprint(
    session_id: &[u8; 16],
    pub_a: &[u8; 32],
    pub_b: &[u8; 32],
) -> String {
    let (low, high) = if pub_a <= pub_b {
        (pub_a, pub_b)
    } else {
        (pub_b, pub_a)
    };
    let mut hasher = Sha256::new();
    hasher.update(b"MIAP-SAS-v1");
    hasher.update(session_id);
    hasher.update(low);
    hasher.update(high);
    let digest = hasher.finalize();
    let hex16 = hex::encode_upper(&digest[..8]);
    format!(
        "{}-{}-{}-{}",
        &hex16[0..4],
        &hex16[4..8],
        &hex16[8..12],
        &hex16[12..16]
    )
}

fn build_directional_epoch(
    provider: &ClassicProvider,
    root_key: &[u8; 32],
    epoch: u32,
    is_initiator: bool,
) -> Result<DirectionalEpoch, String> {
    let base = derive_epoch_keys(provider, root_key, epoch)
        .map_err(|e| format!("no se pudo derivar epoch {epoch}: {e}"))?;
    let (tx_ck, rx_ck) = if is_initiator {
        (base.ck_send, base.ck_recv)
    } else {
        (base.ck_recv, base.ck_send)
    };
    // open_envelope y seal_envelope en miap-core leen ck_send del struct EpochKeys provisto.
    let tx_keys = EpochKeys {
        header_key: base.header_key,
        ck_send: tx_ck,
        ck_recv: rx_ck,
    };
    let rx_keys = EpochKeys {
        header_key: base.header_key,
        ck_send: rx_ck,
        ck_recv: tx_ck,
    };
    Ok(DirectionalEpoch {
        epoch,
        tx_keys,
        rx_keys,
    })
}

fn state_to_status(id_hex: String, state: &MiapSessionState) -> MiapStatus {
    MiapStatus {
        session_id: id_hex,
        epoch: state.current.epoch,
        send_counter: state.send_seq,
        recv_counter: state.recv_seq,
        max_skipped: state.max_skipped,
        provider: PROVIDER_ID.to_string(),
        local_public_b64: state.local_public_b64.clone(),
        peer_public_b64: state.peer_public_b64.clone(),
        role: if state.is_initiator {
            "initiator".to_string()
        } else {
            "responder".to_string()
        },
        fingerprint_sas: state.fingerprint_sas.clone(),
    }
}

impl MiapChannelManager {
    fn ensure_local_identity(&self) -> Result<LocalIdentity, String> {
        let mut guard = self
            .local_identity
            .lock()
            .map_err(|_| "mutex MIAP envenenado".to_string())?;
        if let Some(id) = guard.as_ref() {
            return Ok(LocalIdentity {
                private: id.private.clone(),
                public: id.public,
            });
        }
        let provider = ClassicProvider::new();
        let (private_secret, public) = provider
            .generate_ephemeral()
            .map_err(|e| format!("no se pudo generar identidad local: {e}"))?;
        let raw_priv: [u8; 32] = private_secret
            .as_slice()
            .try_into()
            .map_err(|_| "clave privada local inválida".to_string())?;
        let private = Zeroizing::new(raw_priv);
        *guard = Some(LocalIdentity {
            private: private.clone(),
            public,
        });
        Ok(LocalIdentity { private, public })
    }

    pub fn create_session(
        &self,
        session_id_hex: String,
        peer_public_b64: String,
        max_skipped: u32,
    ) -> Result<MiapStatus, String> {
        let local = self.ensure_local_identity()?;
        self.create_session_with_identity(
            session_id_hex,
            &local.private,
            local.public,
            peer_public_b64,
            max_skipped,
        )
    }

    fn create_session_with_identity(
        &self,
        session_id_hex: String,
        local_private: &[u8; 32],
        local_public: [u8; 32],
        peer_public_b64: String,
        max_skipped: u32,
    ) -> Result<MiapStatus, String> {
        let session_id = parse_session_id(&session_id_hex)?;
        let peer_public = parse_peer_public(&peer_public_b64)?;
        if local_public == peer_public {
            return Err(
                "La clave pública del par coincide con la clave local; se requieren extremos distintos."
                    .to_string(),
            );
        }

        let is_initiator = local_public < peer_public;
        let provider = ClassicProvider::new();
        let dh = provider
            .shared_secret(local_private, &peer_public)
            .map_err(|e| format!("no se pudo derivar DH: {e}"))?;
        let root_vec =
            derive_root_key(&provider, &dh).map_err(|e| format!("no se pudo derivar root: {e}"))?;
        let root_arr: [u8; 32] = root_vec
            .as_slice()
            .try_into()
            .map_err(|_| "longitud inválida de root_key".to_string())?;
        let root_key = Zeroizing::new(root_arr);

        let current = build_directional_epoch(&provider, &root_key, 1, is_initiator)?;
        let local_pub_b64 = base64::engine::general_purpose::STANDARD.encode(local_public);
        let peer_pub_norm = base64::engine::general_purpose::STANDARD.encode(peer_public);
        let fingerprint_sas = compute_sas_fingerprint(&session_id, &local_public, &peer_public);
        let id_hex = hex::encode(session_id);

        let state = MiapSessionState {
            session_id,
            root_key,
            current,
            previous_rx: None,
            provider,
            is_initiator,
            send_seq: 0,
            recv_seq: 0,
            seen: HashSet::new(),
            max_skipped: max_skipped.max(1),
            local_public,
            peer_public,
            local_public_b64: local_pub_b64,
            peer_public_b64: peer_pub_norm,
            fingerprint_sas,
        };
        let status = state_to_status(id_hex.clone(), &state);
        self.sessions
            .lock()
            .map_err(|_| "mutex MIAP envenenado".to_string())?
            .insert(id_hex, state);
        Ok(status)
    }

    /// Avanza las claves simétricas del canal al epoch anunciado por `MIAP/1.0 ROTATE`.
    pub fn rotate_epoch(&self, session_id_hex: &str, next_epoch: u32) -> Result<MiapStatus, String> {
        let id = hex::encode(parse_session_id(session_id_hex)?);
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "mutex MIAP envenenado".to_string())?;
        let state = sessions
            .get_mut(&id)
            .ok_or_else(|| "sesión MIAP no encontrada".to_string())?;
        if next_epoch <= state.current.epoch {
            return Ok(state_to_status(id, state));
        }
        let next_dir = build_directional_epoch(
            &state.provider,
            &state.root_key,
            next_epoch,
            state.is_initiator,
        )?;
        let prev_epoch = state.current.epoch;
        let prev_rx = state.current.rx_keys.clone();
        state.previous_rx = Some((prev_epoch, prev_rx));
        state.current = next_dir;
        state.send_seq = 0;
        state.recv_seq = 0;
        state.seen.retain(|&(ep, _)| ep == prev_epoch || ep == next_epoch);
        Ok(state_to_status(id, state))
    }

    /// Procesa un `REKEY` autenticado con nueva efímera del par para Post-Compromise Security.
    pub fn rekey_peer(
        &self,
        session_id_hex: &str,
        new_peer_public_b64: &str,
    ) -> Result<MiapStatus, String> {
        let id = hex::encode(parse_session_id(session_id_hex)?);
        let new_peer = parse_peer_public(new_peer_public_b64)?;
        let local = self.ensure_local_identity()?;
        if local.public == new_peer {
            return Err("Clave pública REKEY idéntica a la local".to_string());
        }
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "mutex MIAP envenenado".to_string())?;
        let state = sessions
            .get_mut(&id)
            .ok_or_else(|| "sesión MIAP no encontrada".to_string())?;

        let dh = state
            .provider
            .shared_secret(local.private.as_slice(), &new_peer)
            .map_err(|e| format!("falló DH en REKEY: {e}"))?;
        let root_vec = derive_root_key(&state.provider, &dh)
            .map_err(|e| format!("falló root_key en REKEY: {e}"))?;
        let root_arr: [u8; 32] = root_vec
            .as_slice()
            .try_into()
            .map_err(|_| "root_key inválida en REKEY".to_string())?;

        let next_epoch = state.current.epoch.saturating_add(1);
        let is_initiator = local.public < new_peer;
        let next_dir = build_directional_epoch(&state.provider, &root_arr, next_epoch, is_initiator)?;

        state.previous_rx = Some((state.current.epoch, state.current.rx_keys.clone()));
        state.root_key = Zeroizing::new(root_arr);
        state.current = next_dir;
        state.is_initiator = is_initiator;
        state.peer_public = new_peer;
        state.peer_public_b64 = base64::engine::general_purpose::STANDARD.encode(new_peer);
        state.fingerprint_sas =
            compute_sas_fingerprint(&state.session_id, &state.local_public, &new_peer);
        state.send_seq = 0;
        state.recv_seq = 0;
        Ok(state_to_status(id, state))
    }

    pub fn status(&self, session_id_hex: &str) -> Result<MiapStatus, String> {
        let id = hex::encode(parse_session_id(session_id_hex)?);
        let sessions = self
            .sessions
            .lock()
            .map_err(|_| "mutex MIAP envenenado".to_string())?;
        let state = sessions
            .get(&id)
            .ok_or_else(|| "sesión MIAP no encontrada".to_string())?;
        Ok(state_to_status(id, state))
    }

    pub fn close(&self, session_id_hex: &str) -> Result<(), String> {
        let id = hex::encode(parse_session_id(session_id_hex)?);
        self.sessions
            .lock()
            .map_err(|_| "mutex MIAP envenenado".to_string())?
            .remove(&id);
        Ok(())
    }

    pub fn build_hello(
        &self,
        session_id_hex: &str,
        eph_b64: &str,
        sig: &str,
        kid: &str,
    ) -> Result<String, String> {
        let codec = ControlCodec::default();
        codec
            .encode_line(
                ControlVerb::Hello,
                &[session_id_hex.trim(), eph_b64.trim(), sig.trim(), kid.trim()],
            )
            .map_err(|e| format!("control inválido: {e}"))
    }

    pub fn parse_control(&self, line: &str) -> Result<(String, Vec<String>), String> {
        let codec = ControlCodec::with_crash_alias(true);
        let (verb, args) = codec
            .parse_line(line)
            .map_err(|e| format!("control inválido: {e}"))?;
        let name = match verb {
            ControlVerb::Hello => "HELLO",
            ControlVerb::Ok => "OK",
            ControlVerb::Rekey => "REKEY",
            ControlVerb::Rotate => "ROTATE",
            ControlVerb::Bye => "BYE",
            ControlVerb::Err => "ERR",
            ControlVerb::Ping => "PING",
        };
        Ok((name.to_string(), args))
    }

    pub fn seal(
        &self,
        session_id_hex: &str,
        payload: Vec<u8>,
        flags: u8,
        _ack: u64,
        counter: Option<u64>,
    ) -> Result<SealedEnvelopeOut, String> {
        let id = hex::encode(parse_session_id(session_id_hex)?);
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "mutex MIAP envenenado".to_string())?;
        let state = sessions
            .get_mut(&id)
            .ok_or_else(|| "sesión MIAP no encontrada".to_string())?;

        let seq = counter.map(|c| c as u32).unwrap_or(state.send_seq) & COUNTER_SEQ_MASK;
        let dir_mask = if state.is_initiator { 0 } else { COUNTER_DIR_BIT };
        let wire_counter = dir_mask | seq;

        let padding_len = 256usize.saturating_sub(payload.len() % 256) % 256;
        let mut msg_id = [0u8; 16];
        rand::rng().fill_bytes(&mut msg_id);

        let header = MessageHeader {
            epoch: state.current.epoch,
            counter: wire_counter,
            frag_idx: 0,
            frag_total: 1,
            msg_id,
            flags,
            pad_len: padding_len as u16,
        };
        let envelope = seal_envelope(
            &state.provider,
            &state.session_id,
            &state.current.tx_keys,
            &header,
            &payload,
        )
        .map_err(|e| format!("no se pudo sellar sobre: {e}"))?;
        state.send_seq = seq.saturating_add(1);

        Ok(SealedEnvelopeOut {
            session_id: id,
            epoch: state.current.epoch,
            counter: seq,
            msg_id_hex: hex::encode(msg_id),
            envelope_hex: hex::encode(envelope),
        })
    }

    pub fn open(&self, session_id_hex: &str, envelope_hex: &str) -> Result<OpenedEnvelopeOut, String> {
        let id = hex::encode(parse_session_id(session_id_hex)?);
        let envelope =
            hex::decode(envelope_hex.trim()).map_err(|e| format!("envelope inválido: {e}"))?;
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "mutex MIAP envenenado".to_string())?;
        let state = sessions
            .get_mut(&id)
            .ok_or_else(|| "sesión MIAP no encontrada".to_string())?;

        let out = match open_envelope(
            &state.provider,
            &state.session_id,
            &state.current.rx_keys,
            &envelope,
        ) {
            Ok(opened) => opened,
            Err(primary_err) => {
                if let Some((_, ref prev_rx)) = state.previous_rx {
                    open_envelope(&state.provider, &state.session_id, prev_rx, &envelope)
                        .map_err(|_| format!("fallo de integridad AEAD en sobre MIAP: {primary_err}"))?
                } else {
                    return Err(format!("fallo de integridad AEAD en sobre MIAP: {primary_err}"));
                }
            }
        };

        let expected_peer_dir = if state.is_initiator {
            COUNTER_DIR_BIT
        } else {
            0
        };
        if (out.header.counter & COUNTER_DIR_BIT) != expected_peer_dir {
            return Err("dirección criptográfica inválida (intento de reflexión detectado)".to_string());
        }

        let seq = out.header.counter & COUNTER_SEQ_MASK;
        let replay_key = (out.header.epoch, seq);
        if state.seen.contains(&replay_key) {
            return Err("sobre MIAP duplicado rechazado (protección anti-replay)".to_string());
        }
        if out.header.epoch == state.current.epoch
            && seq + state.max_skipped < state.recv_seq
        {
            return Err("sobre MIAP fuera de ventana anti-replay".to_string());
        }

        state.seen.insert(replay_key);
        if out.header.epoch == state.current.epoch && seq >= state.recv_seq {
            state.recv_seq = seq.saturating_add(1);
        }

        Ok(OpenedEnvelopeOut {
            session_id: id,
            epoch: out.header.epoch,
            counter: seq,
            flags: out.header.flags,
            msg_id_hex: hex::encode(out.header.msg_id),
            ack: 0,
            payload: out.payload,
        })
    }

    pub fn generate_local_public(&self) -> Result<String, String> {
        let local = self.ensure_local_identity()?;
        Ok(base64::engine::general_purpose::STANDARD.encode(local.public))
    }

    pub fn regenerate_local_public(&self) -> Result<String, String> {
        let provider = ClassicProvider::new();
        let (private_secret, public) = provider
            .generate_ephemeral()
            .map_err(|e| format!("no se pudo generar identidad local: {e}"))?;
        let raw_priv: [u8; 32] = private_secret
            .as_slice()
            .try_into()
            .map_err(|_| "clave privada local inválida".to_string())?;
        let mut guard = self
            .local_identity
            .lock()
            .map_err(|_| "mutex MIAP envenenado".to_string())?;
        *guard = Some(LocalIdentity {
            private: Zeroizing::new(raw_priv),
            public,
        });
        Ok(base64::engine::general_purpose::STANDARD.encode(public))
    }
}

/// Cifra en memoria un archivo antes de subirlo a FileBuckets (Zero-Knowledge).
pub fn encrypt_blob_for_filebucket(
    plain: &[u8],
    orig_mime: &str,
) -> Result<(Vec<u8>, EncryptedBucketMeta), String> {
    let provider = ClassicProvider::new();
    let mut dek = Zeroizing::new([0u8; 32]);
    let mut nonce = [0u8; 12];
    rand::rng().fill_bytes(dek.as_mut());
    rand::rng().fill_bytes(&mut nonce);

    let sha256_plain = hex::encode(Sha256::digest(plain));
    let aad = format!("MIAP-FB-v1:{}:{}", sha256_plain, orig_mime.trim());
    let cipher_bytes = provider
        .seal(dek.as_ref(), &nonce, plain, aad.as_bytes())
        .map_err(|e| format!("error cifrando adjunto FileBucket: {e}"))?;
    let sha256_cipher = hex::encode(Sha256::digest(&cipher_bytes));

    let meta = EncryptedBucketMeta {
        object_name: format!("{}.miap.enc", uuid::Uuid::new_v4()),
        size_plain: plain.len(),
        size_cipher: cipher_bytes.len(),
        sha256_plain,
        sha256_cipher,
        dek_b64: base64::engine::general_purpose::STANDARD.encode(dek.as_ref()),
        nonce_b64: base64::engine::general_purpose::STANDARD.encode(nonce),
        cipher: "AES-256-GCM".to_string(),
    };
    Ok((cipher_bytes, meta))
}

/// Verifica integridad SHA-256 y descifra en memoria un objeto descargado desde FileBuckets.
pub fn decrypt_blob_from_filebucket(
    cipher_bytes: &[u8],
    dek_b64: &str,
    nonce_b64: &str,
    expected_sha256_plain: &str,
    expected_sha256_cipher: &str,
    orig_mime: &str,
) -> Result<Vec<u8>, String> {
    let actual_cipher_hash = hex::encode(Sha256::digest(cipher_bytes));
    if !expected_sha256_cipher.trim().is_empty()
        && !actual_cipher_hash.eq_ignore_ascii_case(expected_sha256_cipher.trim())
    {
        return Err("Fallo de integridad: el hash SHA-256 del objeto cifrado no coincide.".to_string());
    }

    let dek_vec = Zeroizing::new(decode_flexible_b64(dek_b64)?);
    if dek_vec.len() != 32 {
        return Err("DEK de archivo inválida (debe tener 32 bytes).".to_string());
    }
    let nonce_vec = decode_flexible_b64(nonce_b64)?;
    if nonce_vec.len() != 12 {
        return Err("Nonce de archivo inválido (debe tener 12 bytes).".to_string());
    }

    let aad = format!(
        "MIAP-FB-v1:{}:{}",
        expected_sha256_plain.trim().to_lowercase(),
        orig_mime.trim()
    );
    let provider = ClassicProvider::new();
    let plain = provider
        .open(&dek_vec, &nonce_vec, cipher_bytes, aad.as_bytes())
        .map_err(|_| "Fallo de autenticidad AES-256-GCM al descifrar archivo FileBucket.".to_string())?;

    let actual_plain_hash = hex::encode(Sha256::digest(&plain));
    if !actual_plain_hash.eq_ignore_ascii_case(expected_sha256_plain.trim()) {
        return Err("Fallo de integridad post-descifrado en archivo FileBucket.".to_string());
    }
    Ok(plain)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_hello_and_session_id() {
        let manager = MiapChannelManager::default();
        let line = manager
            .build_hello("9f3a7c21d4e84b0fa612c5d9e07b3f48", "AQID", "sig", "kid")
            .unwrap();
        let (verb, args) = manager.parse_control(&line).unwrap();
        assert_eq!(verb, "HELLO");
        assert_eq!(args[0], "9f3a7c21d4e84b0fa612c5d9e07b3f48");
    }

    #[test]
    fn bidirectional_e2ee_anti_replay_rotation_and_filebucket() {
        let alice = MiapChannelManager::default();
        let bob = MiapChannelManager::default();
        let sid = "9f3a7c21d4e84b0fa612c5d9e07b3f48";

        let pub_a = alice.generate_local_public().unwrap();
        let pub_b = bob.generate_local_public().unwrap();

        let st_a = alice
            .create_session(sid.to_string(), pub_b, 64)
            .unwrap();
        let st_b = bob
            .create_session(sid.to_string(), pub_a, 64)
            .unwrap();

        assert_eq!(st_a.fingerprint_sas, st_b.fingerprint_sas);
        assert_ne!(st_a.role, st_b.role);

        // Envío simultáneo (ambos en seq=0) sin colisión de nonce ni reflexión
        let env_ab = alice
            .seal(sid, b"hola bob desde alice".to_vec(), 0x00, 0, None)
            .unwrap();
        let env_ba = bob
            .seal(sid, b"hola alice desde bob".to_vec(), 0x04, 0, None)
            .unwrap();

        // Reflexión rechazada
        assert!(alice.open(sid, &env_ab.envelope_hex).is_err());

        let opened_b = bob.open(sid, &env_ab.envelope_hex).unwrap();
        assert_eq!(opened_b.payload, b"hola bob desde alice");
        assert_eq!(opened_b.flags, 0x00);

        // Anti-replay rechaza duplicado
        assert!(bob.open(sid, &env_ab.envelope_hex).is_err());

        let opened_a = alice.open(sid, &env_ba.envelope_hex).unwrap();
        assert_eq!(opened_a.payload, b"hola alice desde bob");
        assert_eq!(opened_a.flags, 0x04);

        // Rotación de epoch con ventana de gracia para paquete en vuelo
        let in_flight = alice
            .seal(sid, b"en vuelo epoch 1".to_vec(), 0x00, 0, None)
            .unwrap();
        alice.rotate_epoch(sid, 2).unwrap();
        bob.rotate_epoch(sid, 2).unwrap();
        assert_eq!(
            bob.open(sid, &in_flight.envelope_hex).unwrap().payload,
            b"en vuelo epoch 1"
        );
        let env_e2 = alice
            .seal(sid, b"mensaje epoch 2".to_vec(), 0x00, 0, None)
            .unwrap();
        assert_eq!(
            bob.open(sid, &env_e2.envelope_hex).unwrap().payload,
            b"mensaje epoch 2"
        );

        // FileBucket Zero-Knowledge round-trip y detección de alteración
        let (mut cipher_blob, meta) =
            encrypt_blob_for_filebucket(b"documento-confidencial-pdf", "application/pdf").unwrap();
        let recovered = decrypt_blob_from_filebucket(
            &cipher_blob,
            &meta.dek_b64,
            &meta.nonce_b64,
            &meta.sha256_plain,
            &meta.sha256_cipher,
            "application/pdf",
        )
        .unwrap();
        assert_eq!(recovered, b"documento-confidencial-pdf");

        cipher_blob[0] ^= 0xFF;
        assert!(decrypt_blob_from_filebucket(
            &cipher_blob,
            &meta.dek_b64,
            &meta.nonce_b64,
            &meta.sha256_plain,
            &meta.sha256_cipher,
            "application/pdf",
        )
        .is_err());
    }
}
