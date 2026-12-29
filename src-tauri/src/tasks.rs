//! In-flight IPC task registry for cooperative/hard cancellation of long-running
//! streaming, review, and PDF download requests.

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use tokio::task::AbortHandle;

struct RegisteredTask {
    token: u64,
    handle: AbortHandle,
}

#[derive(Default)]
pub struct TaskRegistry {
    next_token: AtomicU64,
    tasks: Mutex<HashMap<String, RegisteredTask>>,
}

impl TaskRegistry {
    /// Register an abort handle under `id`, aborting any previous task sharing
    /// the same id. Returns a monotonic token that must be passed to [`remove`].
    pub fn register(&self, id: String, handle: AbortHandle) -> u64 {
        let token = self.next_token.fetch_add(1, Ordering::Relaxed) + 1;
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(previous) = tasks.insert(id, RegisteredTask { token, handle }) {
            previous.handle.abort();
        }
        token
    }

    /// Abort the task registered under `id`. Returns true if an active task
    /// was found and aborted.
    pub fn cancel(&self, id: &str) -> bool {
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = tasks.remove(id) {
            entry.handle.abort();
            return true;
        }
        false
    }

    /// Remove `id` only if its stored token still matches `token`, preventing an
    /// unwinding superseded task from removing a newer replacement task.
    pub fn remove(&self, id: &str, token: u64) {
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        if tasks.get(id).is_some_and(|entry| entry.token == token) {
            tasks.remove(id);
        }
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

        let _token = registry.register("req-1".into(), handle.abort_handle());
        assert!(registry.cancel("req-1"));
        assert!(!registry.cancel("req-1"));

        let err = handle.await.expect_err("task should be cancelled");
        assert!(err.is_cancelled());
    }

    #[tokio::test]
    async fn stale_remove_does_not_evict_replacement_task() {
        let registry = TaskRegistry::default();
        let first = tokio::spawn(async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        });
        let second = tokio::spawn(async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        });

        let token1 = registry.register("same".into(), first.abort_handle());
        let token2 = registry.register("same".into(), second.abort_handle());
        assert_ne!(token1, token2);

        // Old task finishing must not remove the replacement task.
        registry.remove("same", token1);
        assert!(registry.cancel("same"));
        assert!(second.await.expect_err("second should abort").is_cancelled());
    }
}
