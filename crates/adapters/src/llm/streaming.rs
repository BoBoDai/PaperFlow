//! SSE streaming helpers.

use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub(crate) struct StreamChunk {
    #[serde(default)]
    pub(crate) choices: Vec<StreamChoice>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct StreamChoice {
    #[serde(default)]
    pub(crate) delta: StreamDelta,
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct StreamDelta {
    #[serde(default)]
    pub(crate) content: Option<String>,
}

/// Incremental UTF-8 decoder that buffers incomplete trailing multi-byte
/// sequences across arbitrary TCP/TLS chunk boundaries instead of corrupting
/// them into `U+FFFD`.
#[derive(Default)]
pub(crate) struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    pub(crate) fn push(&mut self, bytes: &[u8]) -> String {
        if bytes.is_empty() {
            return String::new();
        }

        self.pending.extend_from_slice(bytes);
        let mut out = String::new();

        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(valid) => {
                    out.push_str(valid);
                    self.pending.clear();
                    break;
                }
                Err(error) => {
                    let valid_up_to = error.valid_up_to();
                    if valid_up_to > 0 {
                        // SAFETY: `valid_up_to` is guaranteed by `Utf8Error` to
                        // be a valid UTF-8 prefix.
                        let prefix = std::str::from_utf8(&self.pending[..valid_up_to])
                            .unwrap_or_default();
                        out.push_str(prefix);
                    }

                    match error.error_len() {
                        Some(invalid_len) => {
                            out.push('\u{FFFD}');
                            self.pending.drain(..valid_up_to + invalid_len);
                        }
                        None => {
                            // Incomplete trailing sequence: keep the remaining
                            // 1..=3 bytes for the next network chunk.
                            self.pending.drain(..valid_up_to);
                            break;
                        }
                    }
                }
            }
        }

        out
    }

    pub(crate) fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let trailing = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        trailing
    }
}

pub(crate) fn next_sse_event(buffer: &str) -> Option<(usize, usize)> {
    let lf = buffer.find("\n\n").map(|index| (index, 2));
    let crlf = buffer.find("\r\n\r\n").map(|index| (index, 4));

    match (lf, crlf) {
        (Some(left), Some(right)) => Some(if left.0 <= right.0 { left } else { right }),
        (Some(left), None) => Some(left),
        (None, Some(right)) => Some(right),
        (None, None) => None,
    }
}

/// Holds back MiniMax-style `<think>...</think>` reasoning while streaming.
#[derive(Default)]
pub(crate) struct AnswerStream {
    raw: String,
    emitted: usize,
    answer: String,
    in_think: bool,
}

impl AnswerStream {
    pub(crate) fn push(&mut self, delta: &str) -> String {
        self.raw.push_str(delta);
        let mut out = String::new();

        loop {
            if self.in_think {
                let Some(rel_close) = find_ascii_case_insensitive(&self.raw[self.emitted..], "</think")
                else {
                    break;
                };
                let close_start = self.emitted + rel_close;
                let Some(rel_end) = self.raw[close_start..].find('>') else {
                    break;
                };
                self.emitted = close_start + rel_end + 1;
                self.in_think = false;
            } else {
                let rest = &self.raw[self.emitted..];
                if let Some(rel_open) = find_ascii_case_insensitive(rest, "<think") {
                    let open_start = self.emitted + rel_open;
                    if open_start > self.emitted {
                        out.push_str(&self.raw[self.emitted..open_start]);
                    }
                    self.emitted = open_start;
                    self.in_think = true;
                    continue;
                }

                let safe = self.emitted + safe_prefix_len(rest);
                if safe > self.emitted {
                    out.push_str(&self.raw[self.emitted..safe]);
                    self.emitted = safe;
                }
                break;
            }
        }

        self.answer.push_str(&out);
        out
    }

    /// Flush any held-back non-think trailing prefix (e.g. text ending in `<t`)
    /// so callers can forward the final delta before calling [`Self::finish`].
    pub(crate) fn flush(&mut self) -> String {
        if self.in_think || self.emitted >= self.raw.len() {
            return String::new();
        }

        let tail = self.raw[self.emitted..].to_string();
        self.emitted = self.raw.len();
        self.answer.push_str(&tail);
        tail
    }

    /// Flush any non-think trailing prefix and return the final trimmed answer.
    /// Returns empty if a `<think` block was left unclosed.
    pub(crate) fn finish(&mut self) -> String {
        if self.in_think {
            return String::new();
        }

        let _ = self.flush();
        self.answer.trim().to_string()
    }
}

fn find_ascii_case_insensitive(haystack: &str, needle_lower: &str) -> Option<usize> {
    let hay = haystack.as_bytes();
    let needle = needle_lower.as_bytes();
    if needle.is_empty() || needle.len() > hay.len() {
        return None;
    }

    hay.windows(needle.len())
        .position(|window| window.eq_ignore_ascii_case(needle))
}

/// Largest prefix length of `raw` that does not end with a partial `<think` tag.
fn safe_prefix_len(raw: &str) -> usize {
    const TAG: &[u8] = b"<think";
    let bytes = raw.as_bytes();
    let length = bytes.len();

    for size in (1..TAG.len()).rev() {
        if length >= size && bytes[length - size..].eq_ignore_ascii_case(&TAG[..size]) {
            return length - size;
        }
    }

    length
}
