//! Passage indexing, equation-number guards, carrier range translation, and highlight verification.

use std::borrow::Cow;

use anyhow::{Context, Result};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

use crate::lexer::{HtmlVisitor, StartTag, scan_html};
use crate::text::{has_class, is_py_whitespace, is_void_tag, normalized_offsets};

/// Source range metadata recorded by Python's `SourceCarriers.instrument`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CarrierSourceRange {
    /// Absolute source file path.
    pub path: String,
    /// SHA-256 hex digest of the raw source file bytes.
    pub source_hash: String,
    /// Start Unicode character offset in the Typst source file.
    pub start: usize,
    /// End Unicode character offset (exclusive) in the Typst source file.
    pub end: usize,
    /// Carrier range kind (`"text"`, `"math"`, `"reference"`, or `"invocation"`).
    pub kind: String,
}

/// Source range projected onto normalized HTML passage character coordinates.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct MappedSourceRange {
    /// Absolute source file path.
    pub path: String,
    /// SHA-256 hex digest of the raw source file bytes.
    pub source_hash: String,
    /// Start Unicode character offset in the Typst source file.
    pub start: usize,
    /// End Unicode character offset (exclusive) in the Typst source file.
    pub end: usize,
    /// Carrier range kind (`"text"`, `"math"`, or `"reference"`).
    pub kind: String,
    /// Start Unicode character offset in the passage's normalized text.
    pub text_start: usize,
    /// End Unicode character offset (exclusive) in the passage's normalized text.
    pub text_end: usize,
}

/// A single indexed document passage matching `flow_reader.document.passages.PassageIndex`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Passage {
    /// Stable `data-reader-key` value.
    pub key: String,
    /// Element `id` attribute if present.
    pub id: Option<String>,
    /// Whitespace-collapsed passage text.
    pub text: String,
    /// Containing section identifier (e.g. `"section-0"`).
    pub section: String,
    /// Half-open normalized char ranges `[start, end]` covering `.flow-equation-number` tokens.
    pub equation_number_ranges: Vec<[usize; 2]>,
    /// Optional verified source-map ranges attached to this passage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_ranges: Option<Vec<MappedSourceRange>>,
}

/// Result of scanning carrier-annotated HTML with [`extract_carrier_passages`].
#[derive(Debug, Clone)]
pub(crate) struct CarrierPassagesOutput {
    /// Whether carrier start/end edges were strictly balanced and non-nested.
    pub valid: bool,
    /// Whether any carrier remained unclosed at EOF.
    pub unclosed: bool,
    /// Indexed non-empty passages with translated `source_ranges`.
    pub passages: Vec<Passage>,
}

/// Result of scanning marked highlight-verification HTML with [`extract_marked_passages`].
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct MarkedPassagesResult {
    /// Whether start/end edit markers were strictly valid and non-nested.
    pub valid: bool,
    /// Count of `start` markers observed.
    #[serde(rename = "startMarkers")]
    pub start_markers: usize,
    /// Count of `end` markers observed.
    #[serde(rename = "endMarkers")]
    pub end_markers: usize,
    /// Whether a start marker was still open at EOF.
    pub marking: bool,
    /// Ordered list of non-empty passage texts.
    pub texts: Vec<String>,
    /// Marked `[ordinal, start, end]` half-open non-whitespace char intervals.
    pub intervals: Vec<[usize; 3]>,
}

/// Map a raw half-open char interval `[raw_start, raw_end)` onto normalized text coordinates.
///
/// When `skip_whitespace` is `true`, strips leading/trailing whitespace characters from the
/// mapped span (matching `PassageIndex` equation numbers and `MarkedPassages.intervals`).
/// When `false`, preserves whitespace boundaries (matching `CarrierPassages`).
pub(crate) fn map_raw_range(
    norm_text: &str,
    offsets: &[usize],
    raw_start: usize,
    raw_end: usize,
    skip_whitespace: bool,
) -> Option<[usize; 2]> {
    let lo = offsets.partition_point(|&o| o < raw_start);
    let hi = offsets.partition_point(|&o| o < raw_end);
    if lo >= hi {
        return None;
    }
    if !skip_whitespace {
        return Some([lo, hi]);
    }
    // `norm_text` contains one char per entry in `offsets`.
    let mut first: Option<usize> = None;
    let mut last: usize = 0;
    for (idx, ch) in norm_text.chars().enumerate().skip(lo).take(hi - lo) {
        if !is_py_whitespace(ch) {
            if first.is_none() {
                first = Some(idx);
            }
            last = idx;
        }
    }
    first.map(|start| [start, last + 1])
}

/// Translate raw equation-number char intervals into normalized passage coordinates.
pub(crate) fn resolve_equation_number_ranges(
    norm_text: &str,
    offsets: &[usize],
    raw_ranges: &[[usize; 2]],
) -> Vec<[usize; 2]> {
    let mut out = Vec::with_capacity(raw_ranges.len());
    for &[start, end] in raw_ranges {
        if let Some(mapped) = map_raw_range(norm_text, offsets, start, end, true) {
            out.push(mapped);
        }
    }
    out
}

#[derive(Debug)]
struct RawPassage {
    key: String,
    id: Option<String>,
    section: String,
    raw_text: String,
    raw_char_len: usize,
    raw_eq_ranges: Vec<[usize; 2]>,
    raw_carrier_ranges: Vec<(usize, usize, String)>,
    marked_interval: Option<[usize; 2]>,
}

struct PassageFrame {
    tag: String,
    excluded: bool,
    passage_idx: Option<usize>,
}

enum Mode<'m> {
    Plain,
    Carrier {
        attribute: &'m str,
        ranges: &'m FxHashMap<String, CarrierSourceRange>,
        carrier_stack: Vec<String>,
        valid: bool,
    },
    Marked {
        token: &'m str,
        marking: bool,
        start_markers: usize,
        end_markers: usize,
        valid: bool,
    },
}

struct PassageVisitor<'m> {
    block_sections: Option<&'m FxHashMap<String, String>>,
    default_section: &'m str,
    stack: Vec<PassageFrame>,
    active: Vec<usize>,
    raw_passages: Vec<RawPassage>,
    passages: Vec<Passage>,
    marked_intervals: Vec<[usize; 3]>,
    equation_number_depth: Option<usize>,
    mode: Mode<'m>,
}

impl<'m> PassageVisitor<'m> {
    fn new(
        block_sections: Option<&'m FxHashMap<String, String>>,
        default_section: &'m str,
        mode: Mode<'m>,
    ) -> Self {
        Self {
            block_sections,
            default_section,
            stack: Vec::with_capacity(32),
            active: Vec::with_capacity(8),
            raw_passages: Vec::new(),
            passages: Vec::new(),
            marked_intervals: Vec::new(),
            equation_number_depth: None,
            mode,
        }
    }

    fn finish_tag(&mut self, name: &str) {
        if self.stack.last().is_none_or(|f| f.tag != name) {
            return;
        }
        if self.equation_number_depth == Some(self.stack.len()) {
            self.equation_number_depth = None;
        }
        let frame = self.stack.pop().expect("checked non-empty");
        if let Some(idx) = frame.passage_idx {
            self.active.pop();
            let raw = &mut self.raw_passages[idx];
            let (norm_text, offsets) = normalized_offsets(&raw.raw_text, false);
            if norm_text.is_empty() {
                return;
            }
            let eq_ranges =
                resolve_equation_number_ranges(&norm_text, &offsets, &raw.raw_eq_ranges);

            let source_ranges = match &self.mode {
                Mode::Carrier { ranges, .. } => {
                    let mut mapped = Vec::with_capacity(raw.raw_carrier_ranges.len());
                    for (start, end, id) in &raw.raw_carrier_ranges {
                        if let Some([text_start, text_end]) =
                            map_raw_range(&norm_text, &offsets, *start, *end, false)
                            && let Some(src) = ranges.get(id)
                        {
                            mapped.push(MappedSourceRange {
                                path: src.path.clone(),
                                source_hash: src.source_hash.clone(),
                                start: src.start,
                                end: src.end,
                                kind: src.kind.clone(),
                                text_start,
                                text_end,
                            });
                        }
                    }
                    Some(mapped)
                }
                _ => None,
            };

            let ordinal = self.passages.len();
            if matches!(self.mode, Mode::Marked { .. })
                && let Some([m_start, m_end]) = raw.marked_interval
                && let Some([s, e]) = map_raw_range(&norm_text, &offsets, m_start, m_end, true)
            {
                self.marked_intervals.push([ordinal, s, e]);
            }

            self.passages.push(Passage {
                key: std::mem::take(&mut raw.key),
                id: raw.id.take(),
                text: norm_text,
                section: std::mem::take(&mut raw.section),
                equation_number_ranges: eq_ranges,
                source_ranges,
            });
        }
    }
}

impl<'a, 'm> HtmlVisitor<'a> for PassageVisitor<'m> {
    fn on_start_tag(&mut self, tag: &StartTag<'a, '_>) -> Result<()> {
        let parent_excluded = self.stack.last().is_some_and(|f| f.excluded);
        let excluded = parent_excluded
            || matches!(tag.name.as_ref(), "svg" | "script" | "style" | "nav")
            || tag.has_attr("data-flow-targets");

        let mut passage_idx = None;
        if let Some(key) = tag.attr("data-reader-key")
            && !key.is_empty()
            && !excluded
        {
            let section = if let Some(map) = self.block_sections {
                map.get(key)
                    .with_context(|| format!("missing section mapping for passage key {key}"))?
                    .clone()
            } else {
                self.default_section.to_owned()
            };
            let idx = self.raw_passages.len();
            self.raw_passages.push(RawPassage {
                key: key.to_owned(),
                id: tag.attr("id").map(str::to_owned),
                section,
                raw_text: String::new(),
                raw_char_len: 0,
                raw_eq_ranges: Vec::new(),
                raw_carrier_ranges: Vec::new(),
                marked_interval: None,
            });
            self.active.push(idx);
            passage_idx = Some(idx);
        }

        if !is_void_tag(tag.name.as_ref()) {
            self.stack.push(PassageFrame {
                tag: tag.name.as_ref().to_owned(),
                excluded,
                passage_idx,
            });
            if !excluded
                && self.equation_number_depth.is_none()
                && has_class(tag.attr("class"), "flow-equation-number")
            {
                self.equation_number_depth = Some(self.stack.len());
            }
        }

        match &mut self.mode {
            Mode::Plain => {}
            Mode::Carrier {
                attribute,
                ranges,
                carrier_stack,
                valid,
            } => {
                if let Some(id) = tag.attr(attribute)
                    && ranges.contains_key(id)
                {
                    if tag.attr("data-flow-source-edge") == Some("start") {
                        if !carrier_stack.is_empty() {
                            *valid = false;
                        }
                        carrier_stack.push(id.to_owned());
                    } else if carrier_stack.last().is_some_and(|top| top == id) {
                        carrier_stack.pop();
                    } else {
                        *valid = false;
                    }
                }
            }
            Mode::Marked {
                token,
                marking,
                start_markers,
                end_markers,
                valid,
            } => {
                if tag.attr("data-flow-source-edit") == Some(*token) {
                    match tag.attr("data-flow-source-edit-edge") {
                        Some("start") => {
                            if *marking {
                                *valid = false;
                            } else {
                                *marking = true;
                                *start_markers += 1;
                            }
                        }
                        Some("end") => {
                            if !*marking {
                                *valid = false;
                            } else {
                                *marking = false;
                                *end_markers += 1;
                            }
                        }
                        _ => {
                            *valid = false;
                        }
                    }
                }
            }
        }

        if tag.self_closing {
            self.finish_tag(tag.name.as_ref());
        }
        Ok(())
    }

    fn on_end_tag(&mut self, name: &str, _start: usize, _end: usize) -> Result<()> {
        self.finish_tag(name);
        Ok(())
    }

    fn on_text(&mut self, text: Cow<'a, str>, _start: usize, _end: usize) -> Result<()> {
        let Some(&p_idx) = self.active.last() else {
            return Ok(());
        };
        if self.stack.last().is_none_or(|f| f.excluded) {
            return Ok(());
        }

        let chunk_chars = text.chars().count();
        let passage = &mut self.raw_passages[p_idx];
        let offset = passage.raw_char_len;
        let end_offset = offset + chunk_chars;

        if self.equation_number_depth.is_some() {
            if let Some(last) = passage.raw_eq_ranges.last_mut()
                && last[1] == offset
            {
                last[1] = end_offset;
            } else {
                passage.raw_eq_ranges.push([offset, end_offset]);
            }
        } else {
            match &self.mode {
                Mode::Plain => {}
                Mode::Carrier { carrier_stack, .. } => {
                    if let Some(id) = carrier_stack.last() {
                        if let Some(last) = passage.raw_carrier_ranges.last_mut()
                            && last.2 == *id
                            && last.1 == offset
                        {
                            last.1 = end_offset;
                        } else {
                            passage
                                .raw_carrier_ranges
                                .push((offset, end_offset, id.clone()));
                        }
                    }
                }
                Mode::Marked { marking, .. } => {
                    if *marking {
                        if let Some(interval) = passage.marked_interval.as_mut() {
                            interval[1] = end_offset;
                        } else {
                            passage.marked_interval = Some([offset, end_offset]);
                        }
                    }
                }
            }
        }

        passage.raw_text.push_str(text.as_ref());
        passage.raw_char_len = end_offset;
        Ok(())
    }
}

/// Index passages from already-keyed HTML (`PassageIndex`).
pub fn extract_passages(
    keyed_html: &str,
    block_sections: Option<&FxHashMap<String, String>>,
    default_section: &str,
) -> Result<Vec<Passage>> {
    let mut visitor = PassageVisitor::new(block_sections, default_section, Mode::Plain);
    scan_html(keyed_html, true, &mut visitor)?;
    Ok(visitor.passages)
}

/// Index passages and translate compiler-carried source ranges (`CarrierPassages`).
pub(crate) fn extract_carrier_passages(
    keyed_html: &str,
    attribute: &str,
    ranges: &FxHashMap<String, CarrierSourceRange>,
) -> Result<CarrierPassagesOutput> {
    let mut visitor = PassageVisitor::new(
        None,
        "source-map",
        Mode::Carrier {
            attribute,
            ranges,
            carrier_stack: Vec::new(),
            valid: true,
        },
    );
    scan_html(keyed_html, true, &mut visitor)?;
    let (valid, unclosed) = match visitor.mode {
        Mode::Carrier {
            carrier_stack,
            valid,
            ..
        } => (valid, !carrier_stack.is_empty()),
        _ => unreachable!(),
    };
    Ok(CarrierPassagesOutput {
        valid,
        unclosed,
        passages: visitor.passages,
    })
}

/// Index marked highlight-verification passages and intervals (`MarkedPassages`).
pub fn extract_marked_passages(keyed_html: &str, token: &str) -> Result<MarkedPassagesResult> {
    let mut visitor = PassageVisitor::new(
        None,
        "candidate",
        Mode::Marked {
            token,
            marking: false,
            start_markers: 0,
            end_markers: 0,
            valid: true,
        },
    );
    scan_html(keyed_html, true, &mut visitor)?;
    let (valid, start_markers, end_markers, marking) = match visitor.mode {
        Mode::Marked {
            valid,
            start_markers,
            end_markers,
            marking,
            ..
        } => (valid, start_markers, end_markers, marking),
        _ => unreachable!(),
    };
    let texts = visitor.passages.into_iter().map(|p| p.text).collect();
    Ok(MarkedPassagesResult {
        valid,
        start_markers,
        end_markers,
        marking,
        texts,
        intervals: visitor.marked_intervals,
    })
}
