//! Shared character budgets for paper context truncation.
//!
//! Q&A and critical review use the same truncation rules so both paths behave
//! identically on long papers.

pub(crate) fn char_count(text: &str) -> usize {
    text.chars().count()
}

/// Truncate context to `budget` characters.
///
/// When `keep_tail` is true (full-paper scope) the first 3/4 and the last 1/4
/// are kept with a Chinese omission marker in the middle. Otherwise only the
/// head is kept.
pub(crate) fn truncate_context(context: &str, budget: usize, keep_tail: bool) -> (String, bool) {
    if char_count(context) <= budget {
        return (context.to_string(), false);
    }

    if !keep_tail {
        return (context.chars().take(budget).collect(), true);
    }

    let head: String = context.chars().take(budget * 3 / 4).collect();
    let tail: String = context
        .chars()
        .rev()
        .take(budget / 4)
        .collect::<String>()
        .chars()
        .rev()
        .collect();

    (
        format!("{head}\n\n[…上下文过长，中间内容已省略…]\n\n{tail}"),
        true,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncates_head_only_when_tail_is_not_requested() {
        let (text, truncated) = truncate_context("abcdefghij", 4, false);
        assert!(truncated);
        assert_eq!(text, "abcd");
    }

    #[test]
    fn keeps_head_and_tail_for_full_text() {
        let (text, truncated) = truncate_context("abcdefghij", 8, true);
        assert!(truncated);
        assert!(text.starts_with("abcdef"));
        assert!(text.ends_with("ij"));
        assert!(text.contains("中间内容已省略"));
    }
}
