//! In-flight IPC task registry for cooperative/hard cancellation of long-running
//! streaming, review, and PDF download requests.

use std::collections::HashMap;
use std::sync::Mutex;

use tokio::task::AbortHandle;

#[derive(Default)]
pub struct TaskRegistry {
    tasks: Mutex<HashMap<String, AbortHandle>>,
}

impl TaskRegistry {
    /// Register an abort handle under `id`, aborting any previous task sharing
    /// the same id.
    pub fn register(&self, id: String, handle: AbortHandle) {
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(previous) = tasks.insert(id, handle) {
            previous.abort();
        }
    }

    /// Abort the task registered under `id`. Returns true if an active task
    /// was found and aborted.
    pub fn cancel(&self, id: &str) -> bool {
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = tasks.remove(id) {
            handle.abort();
            return true;
        }
        false
    }

    /// Remove `id` once the task completes normally.
    pub fn remove(&self, id: &str) {
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        tasks.remove(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancel_aborts_registered_task() {
        let registry = TaskRegistry::default();
        let handle = tokio::spawn(async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        });

        registry.register("req-1".into(), handle.abort_handle());
        assert!(registry.cancel("req-1"));
        assert!(!registry.cancel("req-1"));

        let err = handle.await.expect_err("task should be cancelled");
        assert!(err.is_cancelled());
    }
}
