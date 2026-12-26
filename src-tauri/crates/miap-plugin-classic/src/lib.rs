use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::Aes256Gcm;
use hkdf::Hkdf;
use miap_core::{CryptoProvider, MiapError, Result, Secret};
use rand_core::OsRng;
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

pub const CLASSIC_ID: &str = "classic-x25519-aesgcm";

#[derive(Clone, Copy, Debug, Default)]
pub struct ClassicProvider;

impl ClassicProvider {
    pub const fn new() -> Self {
        Self
    }
}

impl CryptoProvider for ClassicProvider {
    fn id(&self) -> &str {
        CLASSIC_ID
    }

    fn generate_ephemeral(&self) -> Result<(Secret, [u8; 32])> {
        let private = StaticSecret::random_from_rng(OsRng);
        let public = PublicKey::from(&private).to_bytes();
        Ok((Zeroizing::new(private.to_bytes().to_vec()), public))
    }

    fn shared_secret(&self, private_key: &[u8], public_key: &[u8]) -> Result<Secret> {
        let private: [u8; 32] = private_key
            .try_into()
            .map_err(|_| MiapError::InvalidInput("clave privada de 32 bytes"))?;
        let public: [u8; 32] = public_key
            .try_into()
            .map_err(|_| MiapError::InvalidInput("clave pública de 32 bytes"))?;
        let shared = StaticSecret::from(private).diffie_hellman(&PublicKey::from(public));
        if !shared.was_contributory() {
            return Err(MiapError::Crypto("secreto X25519 no contributivo"));
        }
        Ok(Zeroizing::new(shared.to_bytes().to_vec()))
    }

    fn derive(&self, ikm: &[u8], salt: &[u8], info: &[u8], output_len: usize) -> Result<Secret> {
        let hkdf = Hkdf::<Sha256>::new(Some(salt), ikm);
        let mut output = Zeroizing::new(vec![0; output_len]);
        hkdf.expand(info, &mut output)
            .map_err(|_| MiapError::Crypto("derivación HKDF-SHA256"))?;
        Ok(output)
    }

    fn seal(&self, key: &[u8], nonce: &[u8], plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
        let cipher = cipher(key)?;
        let nonce: [u8; 12] = nonce
            .try_into()
            .map_err(|_| MiapError::InvalidInput("nonce de 12 bytes"))?;
        cipher
            .encrypt(
                &nonce.into(),
                Payload {
                    msg: plaintext,
                    aad,
                },
            )
            .map_err(|_| MiapError::Crypto("sellado AES-256-GCM"))
    }

    fn open(&self, key: &[u8], nonce: &[u8], ciphertext: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
        let cipher = cipher(key)?;
        let nonce: [u8; 12] = nonce
            .try_into()
            .map_err(|_| MiapError::InvalidInput("nonce de 12 bytes"))?;
        cipher
            .decrypt(
                &nonce.into(),
                Payload {
                    msg: ciphertext,
                    aad,
                },
            )
            .map_err(|_| MiapError::Crypto("apertura AES-256-GCM"))
    }
}

fn cipher(key: &[u8]) -> Result<Aes256Gcm> {
    Aes256Gcm::new_from_slice(key).map_err(|_| MiapError::InvalidInput("clave de 32 bytes"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use miap_core::{derive_epoch_keys, derive_message_keys, derive_root_key};

    #[test]
    fn reproduce_dh_y_derivaciones_normativas() {
        let provider = ClassicProvider::new();
        let private_a =
            hex::decode("000102030405060708090A0B0C0D0E0F101112131415161718191A1B1C1D1E1F")
                .unwrap();
        let private_b =
            hex::decode("1F1E1D1C1B1A191817161514131211100F0E0D0C0B0A09080706050403020100")
                .unwrap();
        let public_a =
            hex::decode("8F40C5ADB68F25624AE5B214EA767A6EC94D829D3D7B5E1AD1BA6F3E2138285F")
                .unwrap();
        let public_b =
            hex::decode("87968C1C1642BD0600F6AD869B88F92C9623D0DFC44F01DEFFE21C9ADD3DCA5F")
                .unwrap();
        let dh = provider.shared_secret(&private_a, &public_b).unwrap();
        assert_eq!(
            hex::encode_upper(&*dh),
            "DAE0079AEA6E6D02CA215A60D5D8F6689C3ED6009D41882B9181FF2481D9E27A"
        );
        assert_eq!(*provider.shared_secret(&private_b, &public_a).unwrap(), *dh);
        let root = derive_root_key(&provider, &dh).unwrap();
        assert_eq!(
            hex::encode_upper(&*root),
            "35B3934BD7DEB318A564E8D612CC51B4BB256F97ABA1F0F4B1DFCD6AF1362985"
        );
        let epoch = derive_epoch_keys(&provider, &root, 2).unwrap();
        assert_eq!(
            hex::encode_upper(epoch.ck_send),
            "7D222321D3CC6B64B4EC59A16604E75B7921955CB79129B97AECBA5FFCB35464"
        );
        let first = derive_message_keys(&provider, &epoch.ck_send, 7).unwrap();
        let second = derive_message_keys(&provider, &epoch.ck_send, 8).unwrap();
        assert_eq!(
            hex::encode_upper(&*first.message_key),
            "C92B4BD02371BDEF51F857095D4A0EF34BACAF8E31BD53B8EF6EC1DFC8ECB451"
        );
        assert_eq!(
            hex::encode_upper(second.next_ck),
            "CBD4362C5AD69CA84B305B50331AA9FC77B5D8FA0F476CC7FB0B59E9FE347116"
        );
    }

    #[test]
    fn valida_entradas_y_hace_roundtrip_aead() {
        let provider = ClassicProvider::new();
        assert!(provider.seal(&[0; 31], &[0; 12], b"", b"").is_err());
        assert!(provider.open(&[0; 32], &[0; 11], b"", b"").is_err());
        assert!(provider.shared_secret(&[0; 31], &[0; 32]).is_err());
        assert!(provider.shared_secret(&[1; 32], &[0; 32]).is_err());
        let sealed = provider
            .seal(&[9; 32], &[3; 12], b"secreto", b"aad")
            .unwrap();
        assert_eq!(
            provider.open(&[9; 32], &[3; 12], &sealed, b"aad").unwrap(),
            b"secreto"
        );
        assert!(provider.open(&[9; 32], &[3; 12], &sealed, b"otro").is_err());
    }

    #[test]
    fn genera_efimera_utilizable() {
        let provider = ClassicProvider::new();
        let (private, public) = provider.generate_ephemeral().unwrap();
        assert_eq!(private.len(), 32);
        assert_eq!(provider.id(), CLASSIC_ID);
        assert_ne!(public, [0; 32]);
    }
}
