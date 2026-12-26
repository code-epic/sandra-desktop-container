use crate::{CryptoProvider, MiapError, Result};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock};

#[derive(Default)]
pub struct ProviderRegistry {
    providers: RwLock<HashMap<String, Arc<dyn CryptoProvider>>>,
}

impl ProviderRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, provider: Arc<dyn CryptoProvider>) -> Result<()> {
        let id = provider.id();
        if id.is_empty() {
            return Err(MiapError::InvalidInput("identificador de proveedor vacío"));
        }
        let mut providers = self
            .providers
            .write()
            .map_err(|_| MiapError::InvalidInput("registro no disponible"))?;
        if providers.contains_key(id) {
            return Err(MiapError::DuplicateProvider(id.to_owned()));
        }
        providers.insert(id.to_owned(), provider);
        Ok(())
    }

    pub fn get(&self, id: &str) -> Option<Arc<dyn CryptoProvider>> {
        self.providers.read().ok()?.get(id).cloned()
    }

    pub fn negotiate(
        &self,
        local: &[String],
        remote: &[String],
    ) -> Result<Arc<dyn CryptoProvider>> {
        let remote: HashSet<&str> = remote.iter().map(String::as_str).collect();
        for id in local {
            if remote.contains(id.as_str()) {
                return self
                    .get(id)
                    .ok_or_else(|| MiapError::UnknownProvider(id.clone()));
            }
        }
        Err(MiapError::NoCommonProvider)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Secret;

    struct Dummy(&'static str);

    impl CryptoProvider for Dummy {
        fn id(&self) -> &str {
            self.0
        }
        fn generate_ephemeral(&self) -> Result<(Secret, [u8; 32])> {
            unreachable!()
        }
        fn shared_secret(&self, _: &[u8], _: &[u8]) -> Result<Secret> {
            unreachable!()
        }
        fn derive(&self, _: &[u8], _: &[u8], _: &[u8], _: usize) -> Result<Secret> {
            unreachable!()
        }
        fn seal(&self, _: &[u8], _: &[u8], _: &[u8], _: &[u8]) -> Result<Vec<u8>> {
            unreachable!()
        }
        fn open(&self, _: &[u8], _: &[u8], _: &[u8], _: &[u8]) -> Result<Vec<u8>> {
            unreachable!()
        }
    }

    #[test]
    fn registra_consulta_y_negocia_en_orden_local() {
        let registry = ProviderRegistry::new();
        registry.register(Arc::new(Dummy("fuerte"))).unwrap();
        registry.register(Arc::new(Dummy("compatible"))).unwrap();
        assert!(registry.register(Arc::new(Dummy("fuerte"))).is_err());
        assert!(registry.register(Arc::new(Dummy(""))).is_err());
        assert!(registry.get("desconocido").is_none());
        let local = vec!["fuerte".into(), "compatible".into()];
        let remote = vec!["compatible".into(), "fuerte".into()];
        assert_eq!(registry.negotiate(&local, &remote).unwrap().id(), "fuerte");
        assert!(registry.negotiate(&local, &["otro".into()]).is_err());
    }
}
