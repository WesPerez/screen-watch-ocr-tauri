use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

/// Admit before spawn_blocking so rejected work never queues another engine.
#[derive(Default)]
pub struct CommandGate(Arc<AtomicBool>);
pub struct CommandPermit(Arc<AtomicBool>);
#[derive(Default)]
pub struct PreviewGate(pub CommandGate);
impl CommandGate {
    pub fn try_enter(&self) -> Result<CommandPermit, String> {
        self.0
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| CommandPermit(Arc::clone(&self.0)))
            .map_err(|_| "a one-shot scan is already running".to_string())
    }
}
impl Drop for CommandPermit {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_one_scan_is_admitted_until_actual_work_finishes() {
        let gate = CommandGate::default();
        let permit = gate.try_enter().unwrap();
        assert!(gate.try_enter().is_err());
        let worker = std::thread::spawn(move || {
            let _permit = permit;
        });
        worker.join().unwrap();
        assert!(gate.try_enter().is_ok());
    }
}
