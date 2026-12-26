use crate::{Result, Secret};
use std::collections::HashMap;
use std::sync::{Arc, RwLock};

#[derive(Clone)]
pub struct Session {
    pub provider_id: String,
    pub root_key: Arc<Secret>,
}

pub trait SessionStore: Send + Sync {
    fn put(&self, session_id: [u8; 16], session: Session) -> Result<()>;
    fn get(&self, session_id: &[u8; 16]) -> Option<Session>;
    fn remove(&self, session_id: &[u8; 16]) -> Option<Session>;
}

#[derive(Default)]
pub struct MemorySessionStore {
    sessions: RwLock<HashMap<[u8; 16], Session>>,
}

impl MemorySessionStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl SessionStore for MemorySessionStore {
    fn put(&self, session_id: [u8; 16], session: Session) -> Result<()> {
        self.sessions
            .write()
            .map_err(|_| crate::MiapError::InvalidInput("almacén de sesiones no disponible"))?
            .insert(session_id, session);
        Ok(())
    }

    fn get(&self, session_id: &[u8; 16]) -> Option<Session> {
        self.sessions.read().ok()?.get(session_id).cloned()
    }

    fn remove(&self, session_id: &[u8; 16]) -> Option<Session> {
        self.sessions.write().ok()?.remove(session_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeroize::Zeroizing;

    #[test]
    fn guarda_consulta_y_elimina_sesiones() {
        let store = MemorySessionStore::new();
        let id = [7; 16];
        let session = Session {
            provider_id: "classic".into(),
            root_key: Arc::new(Zeroizing::new(vec![1; 32])),
        };
        store.put(id, session).unwrap();
        assert_eq!(store.get(&id).unwrap().provider_id, "classic");
        assert!(store.remove(&id).is_some());
        assert!(store.get(&id).is_none());
    }
}
