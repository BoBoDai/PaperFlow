//! Three-lens critical paper review types.
//!
//! The domain layer owns the persona identities, the structured review shape,
//! and the IPC-facing request/response types. Aggregation lives in
//! `paperflow-usecases` so it can be unit-tested against the same policy the
//! UI displays.

use serde::{Deserialize, Serialize};

use crate::{OutputLanguage, Paper};

/// The three orthogonal review lenses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PersonaId {
    /// Methodology, statistics, and claim/evidence alignment.
    Rigor,
    /// Reproducibility, data/code availability, and engineering cost.
    Repro,
    /// Novelty, differentiation from prior work, and practical value.
    Insight,
}

impl PersonaId {
    pub const ALL: [Self; 3] = [Self::Rigor, Self::Repro, Self::Insight];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Rigor => "rigor",
            Self::Repro => "repro",
            Self::Insight => "insight",
        }
    }

    /// Chinese label used by prompts and the UI.
    pub const fn label(self) -> &'static str {
        match self {
            Self::Rigor => "严谨",
            Self::Repro => "复现",
            Self::Insight => "洞见",
        }
    }

    /// Per-persona sampling temperature. Keeping these different prevents
    /// the three calls from collapsing into one opinion.
    pub const fn temperature(self) -> f64 {
        match self {
            Self::Rigor => 0.2,
            Self::Repro => 0.4,
            Self::Insight => 0.7,
        }
    }
}

/// A reviewer's overall disposition toward the paper.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Stance {
    Support,
    Borderline,
    Oppose,
}

impl Stance {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Support => "support",
            Self::Borderline => "borderline",
            Self::Oppose => "oppose",
        }
    }
}

/// What the review was based on. Abstract-only reviews have their confidence
/// capped and are labelled as such in the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewContext {
    Abstract,
    FullText,
}

/// One lens's structured review.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PersonaReview {
    pub persona: PersonaId,
    pub stance: Stance,
    /// 0-100, calibrated by the model.
    pub confidence: u8,
    pub summary: String,
    pub strengths: Vec<String>,
    pub concerns: Vec<String>,
    pub riskiest_claim: String,
    pub would_change_mind: String,
    pub model: String,
}

/// A review slot that either succeeded or failed explicitly.
///
/// A failed lens is never dropped: the UI renders the error and the aggregate
/// verdict becomes incomplete.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PersonaOutcome {
    Ok { review: PersonaReview },
    Failed { persona: PersonaId, message: String },
}

/// Aggregate review verdict.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ReviewVerdict {
    Consensus { stance: Stance },
    Majority { stance: Stance },
    Split,
    Incomplete,
}

/// Full review returned to the transport layer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReviewResult {
    pub paper_id: String,
    /// Always three entries, ordered like [`PersonaId::ALL`].
    pub outcomes: Vec<PersonaOutcome>,
    pub verdict: ReviewVerdict,
    pub context: ReviewContext,
    pub model: String,
    pub prompt_version: String,
}

impl ReviewResult {
    pub const PROMPT_VERSION: &'static str = "v1";

    /// Language-isolated prompt version key for review caching.
    pub const fn prompt_version_for(language: OutputLanguage) -> &'static str {
        match language {
            OutputLanguage::Zh => Self::PROMPT_VERSION,
            OutputLanguage::En => "v1-en",
        }
    }
}

/// Input for a three-lens paper review.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReviewRequest {
    pub paper: Paper,
    /// Extracted full text, when the caller has it.
    #[serde(default)]
    pub context: Option<String>,
    #[serde(default)]
    pub language: OutputLanguage,
}
