//! Shared search-source abstraction.

use std::error::Error as StdError;

use paperflow_core::{Error, Paper, Result};

/// A keyword search source.
///
/// Both the arXiv and OpenAlex adapters implement this so the usecase layer can
/// try one and fall back to the other without depending on source-specific
/// details.
#[allow(async_fn_in_trait)]
pub trait PaperSearch {
    async fn search(&self, query: &str, limit: usize) -> Result<Vec<Paper>>;

    /// Fetch the newest papers matching any of `interests`, starting at `offset`.
    async fn feed(&self, interests: &[String], offset: usize, limit: usize)
    -> Result<Vec<Paper>>;
}

/// Flatten an error's source chain into one message. `Display` alone hides
/// transport details such as proxy, DNS, or TLS failures.
pub(crate) fn describe_error(
    context: &str,
    error: &(dyn StdError + 'static),
) -> String {
    let mut message = format!("{context}: {error}");
    let mut source = error.source();

    while let Some(cause) = source {
        message.push_str(": ");
        message.push_str(&cause.to_string());
        source = cause.source();
    }

    message
}

pub(crate) const MAX_API_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

pub(crate) fn request_error(context: &str, error: reqwest::Error) -> Error {
    Error::Network(describe_error(context, &error))
}

/// Read a UTF-8 HTTP response body up to `max_bytes` so a runaway or hostile
/// upstream cannot exhaust application memory.
pub(crate) async fn read_bounded_text(
    mut response: reqwest::Response,
    max_bytes: usize,
    context: &str,
) -> Result<String> {
    if let Some(length) = response.content_length()
        && length > max_bytes as u64
    {
        return Err(Error::Network(format!(
            "{context}: response exceeds {} MiB limit",
            max_bytes / (1024 * 1024)
        )));
    }

    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| request_error(context, e))?
    {
        if bytes.len().saturating_add(chunk.len()) > max_bytes {
            return Err(Error::Network(format!(
                "{context}: response exceeds {} MiB limit",
                max_bytes / (1024 * 1024)
            )));
        }
        bytes.extend_from_slice(&chunk);
    }

    String::from_utf8(bytes)
        .map_err(|e| Error::Parse(format!("{context}: invalid UTF-8 response: {e}")))
}
