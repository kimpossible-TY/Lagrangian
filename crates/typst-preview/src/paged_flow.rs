//! Read-only Flow queries scoped to the vector frame sent on this connection.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use reflexo_typst::debug_loc::DocumentPosition;
use serde::{Deserialize, Serialize};
use tinymist_std::typst::TypstDocument;

use crate::CompileView;

static NEXT_FRAME: AtomicU64 = AtomicU64::new(1);

pub(crate) type CompileSnapshot = Arc<parking_lot::RwLock<Option<Arc<dyn CompileView>>>>;

#[derive(Default)]
pub(crate) struct FlowFrames {
    pub enabled: AtomicBool,
    pub current: parking_lot::RwLock<Option<FlowFrame>>,
}

#[derive(Clone)]
pub(crate) struct FlowFrame {
    pub identity: FlowIdentity,
    pub view: Arc<dyn CompileView>,
}

#[derive(Clone, Serialize)]
pub(crate) struct FlowIdentity {
    pub frame: String,
    pub proof: String,
}

impl FlowFrame {
    pub fn new(view: Arc<dyn CompileView>) -> Option<Self> {
        let proof = view.paged_flow_proof()?;
        let frame = NEXT_FRAME.fetch_add(1, Ordering::Relaxed).to_string();
        Some(Self {
            identity: FlowIdentity { frame, proof },
            view,
        })
    }

    pub fn resolve(&self, targets: &[FlowTarget]) -> Vec<FlowResolution> {
        let Some(TypstDocument::Paged(paged)) = self.view.doc() else {
            return vec![];
        };
        self.view
            .resolve_paged_flow(targets)
            .into_iter()
            .map(|result| match result {
                FlowResolution::Mapped(pos)
                    if pos.x.is_finite()
                        && pos.y.is_finite()
                        && pos.x >= 0.
                        && pos.y >= 0.
                        && pos
                            .page_no
                            .checked_sub(1)
                            .and_then(|i| paged.pages().get(i))
                            .is_some_and(|page| {
                                pos.x as f64 <= page.frame.width().to_pt()
                                    && pos.y as f64 <= page.frame.height().to_pt()
                            }) =>
                {
                    FlowResolution::Mapped(pos)
                }
                FlowResolution::Ambiguous => FlowResolution::Ambiguous,
                _ => FlowResolution::Unmapped,
            })
            .collect()
    }
}

/// One extractor location in the verified accepted project.
#[derive(Deserialize)]
pub struct FlowTarget {
    /// Canonical project-relative source path.
    pub file: String,
    /// Inclusive one-based extractor lines.
    pub lines: [usize; 2],
    /// Authored Typst label, when present.
    pub label: Option<String>,
    /// Exact accepted source bytes for an unlabeled extractor range.
    #[serde(rename = "sourceProof")]
    pub source_proof: Option<String>,
}

impl FlowTarget {
    fn valid(&self) -> bool {
        !self.file.is_empty()
            && self.file.len() <= 512
            && self
                .file
                .split('/')
                .all(|part| !matches!(part, "" | "." | ".."))
            && self.lines[0] > 0
            && self.lines[0] <= self.lines[1]
            && self.lines[1] <= 10_000_000
            && self
                .label
                .as_ref()
                .is_none_or(|label| !label.is_empty() && label.len() <= 256)
            && self.source_proof.as_ref().is_none_or(|proof| {
                proof.strip_prefix("v1:").is_some_and(|hex| {
                    hex.len() == 32 && hex.bytes().all(|b| b.is_ascii_hexdigit())
                })
            })
    }
}

/// An exact compiler position or an explicit negative result.
#[derive(Serialize)]
#[serde(tag = "status", content = "position", rename_all = "camelCase")]
pub enum FlowResolution {
    /// Exactly one position on the accepted frame.
    Mapped(DocumentPosition),
    /// No verified position.
    Unmapped,
    /// More than one verified occurrence.
    Ambiguous,
}

#[derive(Deserialize)]
pub(crate) struct FlowRequest {
    pub request: u32,
    pub frame: String,
    pub proof: String,
    pub targets: Vec<FlowTarget>,
}

impl FlowRequest {
    pub fn parse(raw: &str) -> Option<Self> {
        if raw.len() > 256 * 1024 {
            return None;
        }
        serde_json::from_str::<Self>(raw).ok().filter(|value| {
            value.frame.len() <= 20
                && value.proof.len() == 35
                && value.targets.len() <= 256
                && value.targets.iter().all(FlowTarget::valid)
        })
    }
}
