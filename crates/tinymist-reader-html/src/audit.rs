//! Content delivery audit and compiler diagnostic warning policy.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;

use anyhow::{Context, Result, bail};
use percent_encoding::percent_decode_str;
use regex::Regex;
use serde::Serialize;

use crate::lexer::{HtmlVisitor, StartTag, scan_html};
use crate::normalize::normalize_content;
use crate::text::sha256_hex;

/// Known non-loss Typst HTML export warnings matching `compiler/audit.py:ALLOWED_WARNINGS`.
pub const ALLOWED_WARNINGS: &[&str] = &[
    "html export is under active development and incomplete",
    "page set rule was ignored during HTML export",
    "pdf-marker-tag was ignored during HTML export",
    "flush was ignored during HTML export",
];

static SHORT_WARNING_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^.*?warning: (.*)$").expect("valid warning regex"));

static SHORT_ERROR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^.*?error: ").expect("valid error regex"));

/// JSON-serializable content audit report matching `flow_reader.compiler.audit.ContentAudit.report()`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct AuditReport {
    /// Element tag counts across the normalized HTML document.
    pub elements: BTreeMap<String, usize>,
    /// Local `#anchor` targets referenced by `href` that do not exist as an `id`.
    #[serde(rename = "missingLinkTargets")]
    pub missing_link_targets: Vec<String>,
    /// `id` values appearing more than once.
    #[serde(rename = "duplicateIds")]
    pub duplicate_ids: Vec<String>,
    /// Total count of elements carrying `data-flow-targets`.
    pub annotations: usize,
    /// Annotation targets not matched by any `data-flow-mark`.
    #[serde(rename = "unresolvedAnnotationTargets")]
    pub unresolved_annotation_targets: Vec<String>,
    /// Counts of elements carrying `data-flow-diagnostic`.
    pub unsupported: BTreeMap<String, usize>,
    /// Map of `data-flow-graphic` identifier to its target mark list.
    pub graphics: BTreeMap<String, Vec<String>>,
    /// Ordered list of `data-flow-canvas` identifiers in document order.
    pub canvases: Vec<String>,
    /// Map of `data-flow-decoration` identifier to its layer list.
    pub decorations: BTreeMap<String, Vec<String>>,
    /// Unhandled compiler warnings prefixed with `"warning: "`.
    #[serde(rename = "compilerLossWarnings")]
    pub compiler_loss_warnings: Vec<String>,
    /// Overall content acceptance verdict.
    #[serde(rename = "contentGatePassed")]
    pub content_gate_passed: bool,
}

/// Output of [`normalize_and_audit`].
#[derive(Debug, Clone)]
pub struct NormalizeAuditResult {
    /// Normalized UTF-8 HTML document.
    pub html: String,
    /// SHA-256 hex digest of normalized UTF-8 bytes.
    pub revision: String,
    /// Audit report including compiler loss warnings and `contentGatePassed`.
    pub report: AuditReport,
}

/// Extract warning messages from verbose or short Typst diagnostics.
pub fn diagnostic_warnings(diagnostic: &str) -> Vec<String> {
    SHORT_WARNING_RE
        .captures_iter(diagnostic)
        .filter_map(|caps| caps.get(1).map(|m| m.as_str().to_owned()))
        .collect()
}

/// Return sorted unique warnings outside [`ALLOWED_WARNINGS`].
pub fn unhandled_warnings<I, S>(warnings: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let set: BTreeSet<String> = warnings
        .into_iter()
        .map(|s| s.as_ref().to_owned())
        .filter(|w| {
            !ALLOWED_WARNINGS.contains(&w.as_str()) && !w.starts_with("unknown font family: ")
        })
        .collect();
    set.into_iter().collect()
}

/// Audit already-normalized HTML without inspecting compiler diagnostics.
pub fn audit_content(content: &str) -> Result<AuditReport> {
    struct AuditVisitor {
        elements: BTreeMap<String, usize>,
        ids: BTreeMap<String, usize>,
        links: Vec<String>,
        diagnostics: BTreeMap<String, usize>,
        marks: BTreeSet<String>,
        annotation_targets: Vec<Vec<String>>,
        graphics: BTreeMap<String, Vec<String>>,
        canvases: Vec<String>,
        decorations: BTreeMap<String, Vec<String>>,
    }

    impl<'a> HtmlVisitor<'a> for AuditVisitor {
        fn on_start_tag(&mut self, tag: &StartTag<'a, '_>) -> Result<()> {
            *self
                .elements
                .entry(tag.name.as_ref().to_owned())
                .or_insert(0) += 1;

            if let Some(id) = tag.attr("id")
                && !id.is_empty()
            {
                *self.ids.entry(id.to_owned()).or_insert(0) += 1;
            }
            if let Some(href) = tag.attr("href")
                && let Some(frag) = href.strip_prefix('#')
            {
                let decoded = percent_decode_str(frag).decode_utf8_lossy().into_owned();
                self.links.push(decoded);
            }
            if let Some(diag) = tag.attr("data-flow-diagnostic")
                && !diag.is_empty()
            {
                *self.diagnostics.entry(diag.to_owned()).or_insert(0) += 1;
            }
            if let Some(mark) = tag.attr("data-flow-mark")
                && !mark.is_empty()
            {
                self.marks.insert(mark.to_owned());
            }
            if let Some(canvas) = tag.attr("data-flow-canvas")
                && !canvas.is_empty()
            {
                self.canvases.push(canvas.to_owned());
            }
            if let Some(decoration) = tag.attr("data-flow-decoration")
                && !decoration.is_empty()
            {
                let raw_layers = tag
                    .attr("data-flow-decoration-layers")
                    .context("data-flow-decoration missing data-flow-decoration-layers")?;
                let layers: Vec<String> = serde_json::from_str(raw_layers)
                    .context("invalid JSON in data-flow-decoration-layers")?;
                self.decorations.insert(decoration.to_owned(), layers);
            }
            if let Some(raw_targets) = tag.attr("data-flow-targets")
                && !raw_targets.is_empty()
            {
                let targets: Vec<String> = serde_json::from_str(raw_targets)
                    .context("invalid JSON in data-flow-targets")?;
                if let Some(graphic) = tag.attr("data-flow-graphic")
                    && !graphic.is_empty()
                {
                    self.graphics.insert(graphic.to_owned(), targets.clone());
                }
                self.annotation_targets.push(targets);
            }

            Ok(())
        }
    }

    let mut visitor = AuditVisitor {
        elements: BTreeMap::new(),
        ids: BTreeMap::new(),
        links: Vec::new(),
        diagnostics: BTreeMap::new(),
        marks: BTreeSet::new(),
        annotation_targets: Vec::new(),
        graphics: BTreeMap::new(),
        canvases: Vec::new(),
        decorations: BTreeMap::new(),
    };
    scan_html(content, true, &mut visitor)?;

    let missing_link_targets: Vec<String> = visitor
        .links
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter(|link| !visitor.ids.contains_key(link))
        .collect();

    let unresolved_annotation_targets: Vec<String> = visitor
        .annotation_targets
        .iter()
        .flatten()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter(|target| !visitor.marks.contains(target))
        .collect();

    let duplicate_ids: Vec<String> = visitor
        .ids
        .into_iter()
        .filter_map(|(id, count)| (count > 1).then_some(id))
        .collect();

    let content_gate_passed = missing_link_targets.is_empty()
        && duplicate_ids.is_empty()
        && unresolved_annotation_targets.is_empty()
        && visitor.diagnostics.is_empty();

    Ok(AuditReport {
        elements: visitor.elements,
        missing_link_targets,
        duplicate_ids,
        annotations: visitor.annotation_targets.len(),
        unresolved_annotation_targets,
        unsupported: visitor.diagnostics,
        graphics: visitor.graphics,
        canvases: visitor.canvases,
        decorations: visitor.decorations,
        compiler_loss_warnings: Vec::new(),
        content_gate_passed,
    })
}

/// Normalize compiled HTML and run the full content acceptance audit (`audit_compiled_html`).
///
/// When `validate_only` is `true`, applies `validate_content()` semantics (checking short watch
/// warning/error regexes and returning `Err` if the content gate fails).
pub fn normalize_and_audit(
    raw_html: &str,
    diagnostic: &str,
    validate_only: bool,
) -> Result<NormalizeAuditResult> {
    if validate_only {
        let short_losses = unhandled_warnings(diagnostic_warnings(diagnostic));
        if !short_losses.is_empty() || SHORT_ERROR_RE.is_match(diagnostic) {
            bail!("Incremental compilation has unhandled diagnostics");
        }
    }

    let html = normalize_content(raw_html)?;
    let mut report = audit_content(&html)?;

    if validate_only {
        if !report.content_gate_passed {
            bail!("Incremental compilation failed the content gate");
        }
    } else {
        let losses = unhandled_warnings(
            diagnostic
                .lines()
                .filter(|line| line.starts_with("warning:"))
                .map(|line| line.strip_prefix("warning: ").unwrap_or(line)),
        );
        report.compiler_loss_warnings = losses
            .iter()
            .map(|warning| format!("warning: {warning}"))
            .collect();
        report.content_gate_passed &= losses.is_empty();
    }

    let revision = sha256_hex(html.as_bytes());
    Ok(NormalizeAuditResult {
        html,
        revision,
        report,
    })
}

#[cfg(test)]
#[test]
fn layout_warnings_preserve_content_gate() {
    let allowed = [
        "unknown font family: example",
        "flush was ignored during HTML export",
    ];
    assert!(unhandled_warnings(allowed).is_empty());
    let lossy = "scale was ignored during HTML export";
    assert_eq!(
        unhandled_warnings(allowed.into_iter().chain([lossy])),
        vec![lossy.to_owned()]
    );
}
