use crate::Result;

pub trait Transport: Send + Sync {
    fn send(&self, frame: &[u8]) -> Result<()>;
    fn receive(&self) -> Result<Vec<u8>>;
}
