//! High-performance HTML normalization, auditing, section splitting, passage indexing,
//! and source-map extraction kernel for Flow Reader (`reader-html-v1`).

mod audit;
mod lexer;
mod normalize;
mod passages;
mod sections;
mod source_map;
mod svg;
mod text;

#[cfg(test)]
mod tests;

use anyhow::Result;

pub use crate::audit::{
    ALLOWED_WARNINGS, AuditReport, NormalizeAuditResult, audit_content, diagnostic_warnings,
    normalize_and_audit, unhandled_warnings,
};
pub use crate::normalize::{
    namespace_svg_ids, normalize_carrier_content, normalize_content, normalize_math_html,
    stamp_canvas_identities, unwrap_label_wrappers,
};
pub use crate::passages::{
    CarrierSourceRange, MappedSourceRange, MarkedPassagesResult, Passage, extract_marked_passages,
    extract_passages,
};
pub use crate::sections::{
    OutlineEntry, SectionBundle, SectionManifest, SectionMeta, SourceMapAttachment,
    SourceMapBlockEntry, SourceNavigationEntry, assign_block_ids, gzip_deterministic,
    separate_assets, split_document,
};
pub use crate::source_map::{SourceCarriersInput, SourceMapExtractionResult, extract_source_map};
pub use crate::svg::geometry_identity;
pub use crate::text::sha256_hex;

/// Protocol identifier exposed by `flow-engine reader-html --help` and `capability`.
pub const PROTOCOL_VERSION: &str = "reader-html-v1";

/// Supported `flow-engine reader-html` subcommand names.
pub const SUPPORTED_SUBCOMMANDS: &[&str] = &[
    "capability",
    "normalize-audit",
    "split-document",
    "extract-source-map",
    "marked-passages",
    "passage-texts",
];

/// Run `assign_block_ids` + `MarkedPassages` on un-keyed compiled HTML (`source_highlight.py`).
pub fn marked_passages_from_html(html: &str, token: &str) -> Result<MarkedPassagesResult> {
    let keyed = assign_block_ids(html)?;
    extract_marked_passages(&keyed, token)
}

/// Run `assign_block_ids` + `PassageIndex` and return non-empty passage texts (`source_highlight.py`).
pub fn passage_texts_from_html(html: &str) -> Result<Vec<String>> {
    let keyed = assign_block_ids(html)?;
    let passages = extract_passages(&keyed, None, "candidate")?;
    Ok(passages.into_iter().map(|p| p.text).collect())
}
