//! Asset separation, deterministic block IDs, fused BodyIndex/PassageIndex, section slicing, and gzip.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;

use anyhow::{Context, Result, bail};
use base64::Engine as _;
use flate2::{Compression, GzBuilder};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};

use crate::lexer::{HtmlVisitor, StartTag, scan_html};
use crate::passages::{MappedSourceRange, Passage, resolve_equation_number_ranges};
use crate::svg::inspect_separable_svg;
use crate::text::{
    collapse_whitespace, escape_html_attr, has_class, heading_level, is_py_whitespace, is_void_tag,
    normalized_offsets, sha256_hex,
};

const DATA_IMAGE_TYPES: &[(&str, &str)] = &[
    ("data:image/png;base64,", "png"),
    ("data:image/jpeg;base64,", "jpg"),
    ("data:image/webp;base64,", "webp"),
    ("data:image/gif;base64,", "gif"),
];

/// Section entry in `SectionManifest.sections`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SectionMeta {
    /// Section identifier (`"section-0"`, `"section-1"`, ...).
    pub id: String,
    /// Section title derived from headings, prior heading, `"처음"`, or `"각주"`.
    pub title: String,
    /// UTF-8 byte length of the section HTML document.
    pub bytes: usize,
    /// First 16 hex chars of the section HTML SHA-256 digest.
    #[serde(rename = "contentHash")]
    pub content_hash: String,
}

/// Heading entry in `SectionManifest.outline`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OutlineEntry {
    /// Element `id` attribute.
    pub id: String,
    /// Whitespace-collapsed heading title.
    pub title: String,
    /// Heading depth (`1`..`6` or ARIA `aria-level`).
    pub level: usize,
    /// Containing section identifier.
    pub section: String,
}

/// Section manifest matching `flow_reader.document.sections.SectionBundle.manifest`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SectionManifest {
    /// Document revision string passed to `split_document`.
    pub revision: String,
    /// Last `lang` attribute from `<html>` or `<body>`, or `None` if absent.
    pub language: Option<String>,
    /// Ordered section descriptors.
    pub sections: Vec<SectionMeta>,
    /// Map of non-SVG element `id` to its first containing section ID.
    pub anchors: BTreeMap<String, String>,
    /// Map of `data-reader-key` to its containing section ID.
    pub blocks: BTreeMap<String, String>,
    /// Map of unique `data-flow-canvas-identity` to its containing section ID.
    #[serde(rename = "canvasIdentities")]
    pub canvas_identities: BTreeMap<String, String>,
    /// Ordered headings that have a non-empty `id`.
    pub outline: Vec<OutlineEntry>,
}

/// Per-block verified source map entry supplied via `--source-map`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SourceMapBlockEntry {
    /// Normalized passage text verified against baseline.
    pub text: String,
    /// Verified source ranges for this passage.
    pub ranges: Vec<MappedSourceRange>,
}

/// Navigation container entry supplied via `--source-map` or emitted by `extract_source_map`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SourceNavigationEntry {
    /// Absolute source file path.
    pub path: String,
    /// SHA-256 hex digest of the raw source file bytes.
    pub source_hash: String,
    /// Start Unicode character offset in the Typst source file.
    pub start: usize,
    /// End Unicode character offset (exclusive) in the Typst source file.
    pub end: usize,
    /// Carrier range kind (`"invocation"`).
    pub kind: String,
    /// Accepted DOM anchor target `id`.
    pub target: String,
    /// Containing section identifier (populated by `attach_source_map`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
}

/// Optional source-map attachment payload for [`split_document`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceMapAttachment {
    /// Optional block-keyed source map.
    #[serde(default, rename = "sourceMap")]
    pub source_map: Option<FxHashMap<String, SourceMapBlockEntry>>,
    /// Optional navigation container map.
    #[serde(default, rename = "sourceNavigationMap")]
    pub source_navigation_map: Option<Vec<SourceNavigationEntry>>,
}

/// Output of [`split_document`].
#[derive(Debug, Clone)]
pub struct SectionBundle {
    /// Section manifest.
    pub manifest: SectionManifest,
    /// Section ID -> raw UTF-8 HTML document bytes.
    pub documents: BTreeMap<String, Vec<u8>>,
    /// Asset filename (`<sha256>.svg|png|jpg|webp|gif`) -> raw asset bytes.
    pub assets: BTreeMap<String, Vec<u8>>,
    /// Indexed non-empty document passages.
    pub passages: Vec<Passage>,
    /// Accepted navigation ranges with resolved section IDs.
    pub navigation_ranges: Vec<SourceNavigationEntry>,
}

/// Deterministic `mtime = 0` level-6 gzip compression matching Flow Reader's contract.
pub fn gzip_deterministic(bytes: &[u8]) -> Result<Vec<u8>> {
    let mut encoder = GzBuilder::new()
        .mtime(0)
        .write(Vec::with_capacity(bytes.len() / 3), Compression::default());
    encoder.write_all(bytes)?;
    Ok(encoder.finish()?)
}

/// Separate large non-canvas, link-free `<svg>` islands (>= 30,000 Unicode chars) and HTML
/// `<img src="data:image/{png,jpeg,webp,gif};base64,...">` assets in a single HTML scan.
pub fn separate_assets(source: &str) -> Result<(String, BTreeMap<String, Vec<u8>>)> {
    struct ImgTagRecord {
        start: usize,
        end: usize,
        attrs: Vec<(String, Option<String>)>,
    }

    struct AssetScan {
        stack: Vec<(String, bool)>,
        svg_depth: usize,
        svg_start: usize,
        svg_inline: bool,
        svg_ranges: Vec<(usize, usize, bool)>,
        img_tags: Vec<ImgTagRecord>,
    }

    impl<'a> HtmlVisitor<'a> for AssetScan {
        fn on_start_tag(&mut self, tag: &StartTag<'a, '_>) -> Result<()> {
            let parent_native = self.stack.last().is_some_and(|&(_, n)| n);
            let native = parent_native || has_class(tag.attr("class"), "flow-canvas-stage");

            if tag.name.as_ref() == "svg" {
                if tag.self_closing {
                    if self.svg_depth == 0 {
                        self.svg_ranges.push((tag.start, tag.end, parent_native));
                    }
                } else {
                    if self.svg_depth == 0 {
                        self.svg_start = tag.start;
                        self.svg_inline = native;
                    }
                    self.svg_depth += 1;
                }
            } else if tag.name.as_ref() == "img"
                && let Some(src) = tag.attr("src")
                && DATA_IMAGE_TYPES
                    .iter()
                    .any(|(prefix, _)| src.starts_with(prefix))
            {
                // Preserve first-seen attribute order with last-wins values (Python dict(attrs)).
                let mut ordered: Vec<(String, Option<String>)> =
                    Vec::with_capacity(tag.attrs.len() + 2);
                for attr in tag.attrs {
                    let key = attr.name.as_ref();
                    let val = attr.value.as_deref().map(str::to_owned);
                    if let Some(existing) = ordered.iter_mut().find(|(k, _)| k == key) {
                        existing.1 = val;
                    } else {
                        ordered.push((key.to_owned(), val));
                    }
                }
                self.img_tags.push(ImgTagRecord {
                    start: tag.start,
                    end: tag.end,
                    attrs: ordered,
                });
            }

            if !tag.self_closing && !is_void_tag(tag.name.as_ref()) {
                self.stack.push((tag.name.as_ref().to_owned(), native));
            }
            Ok(())
        }

        fn on_end_tag(&mut self, name: &str, _start: usize, end: usize) -> Result<()> {
            if name == "svg" && self.svg_depth > 0 {
                self.svg_depth -= 1;
                if self.svg_depth == 0 {
                    self.svg_ranges.push((self.svg_start, end, self.svg_inline));
                }
            }
            if self.stack.last().is_some_and(|(t, _)| t == name) {
                self.stack.pop();
            }
            Ok(())
        }
    }

    let mut scanner = AssetScan {
        stack: Vec::with_capacity(32),
        svg_depth: 0,
        svg_start: 0,
        svg_inline: false,
        svg_ranges: Vec::new(),
        img_tags: Vec::new(),
    };
    scan_html(source, true, &mut scanner)?;

    let mut assets: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut replacements: Vec<(usize, usize, String)> = Vec::new();
    let mut separated_svg_spans: Vec<(usize, usize)> = Vec::new();

    for (start, end, inline) in scanner.svg_ranges {
        let svg = &source[start..end];
        if inline || svg.len() < 30_000 || svg.chars().count() < 30_000 {
            continue;
        }
        let Some(meta) = inspect_separable_svg(svg)? else {
            continue;
        };
        let bytes = svg.as_bytes().to_vec();
        let identifier = format!("{}.svg", sha256_hex(&bytes));
        assets.insert(identifier.clone(), bytes);

        let mut img = String::with_capacity(192);
        img.push_str("<img ");
        let mut first = true;
        for (k, v) in meta.preserved_attrs {
            if !first {
                img.push(' ');
            }
            first = false;
            img.push_str(k);
            img.push_str("=\"");
            img.push_str(escape_html_attr(&v).as_ref());
            img.push('"');
        }
        let src_val = format!("api/assets/{identifier}");
        for (k, v) in [
            ("src", src_val.as_str()),
            ("loading", "lazy"),
            ("decoding", "async"),
            ("alt", meta.alt.as_str()),
        ] {
            if !first {
                img.push(' ');
            }
            first = false;
            img.push_str(k);
            img.push_str("=\"");
            img.push_str(escape_html_attr(v).as_ref());
            img.push('"');
        }
        img.push('>');
        separated_svg_spans.push((start, end));
        replacements.push((start, end, img));
    }

    for ImgTagRecord {
        start,
        end,
        mut attrs,
    } in scanner.img_tags
    {
        if separated_svg_spans
            .iter()
            .any(|&(s, e)| start >= s && end <= e)
        {
            continue;
        }
        let Some(src) = attrs
            .iter()
            .find(|(k, _)| k == "src")
            .and_then(|(_, v)| v.as_deref())
            .map(str::to_owned)
        else {
            continue;
        };
        for &(prefix, ext) in DATA_IMAGE_TYPES {
            if let Some(encoded) = src.strip_prefix(prefix) {
                let decoded = base64::engine::general_purpose::STANDARD
                    .decode(encoded.as_bytes())
                    .context("invalid base64 data URI image")?;
                let identifier = format!("{}.{ext}", sha256_hex(&decoded));
                assets.insert(identifier.clone(), decoded);

                let updates = [
                    ("src", format!("api/assets/{identifier}")),
                    ("loading", "lazy".to_owned()),
                    ("decoding", "async".to_owned()),
                ];
                for (key, value) in updates {
                    if let Some(existing) = attrs.iter_mut().find(|(k, _)| k == key) {
                        existing.1 = Some(value);
                    } else {
                        attrs.push((key.to_owned(), Some(value)));
                    }
                }

                let mut img = String::with_capacity(192);
                img.push_str("<img ");
                for (idx, (k, v)) in attrs.iter().enumerate() {
                    if idx > 0 {
                        img.push(' ');
                    }
                    if let Some(val) = v {
                        img.push_str(k);
                        img.push_str("=\"");
                        img.push_str(escape_html_attr(val).as_ref());
                        img.push('"');
                    } else {
                        img.push_str(k);
                    }
                }
                img.push('>');
                replacements.push((start, end, img));
                break;
            }
        }
    }

    if replacements.is_empty() {
        return Ok((source.to_owned(), assets));
    }

    replacements.sort_by_key(|(start, _, _)| *start);
    let mut out = String::with_capacity(source.len().min(512 * 1024));
    let mut previous = 0;
    for (start, end, replacement) in replacements {
        out.push_str(&source[previous..start]);
        out.push_str(&replacement);
        previous = end;
    }
    out.push_str(&source[previous..]);
    Ok((out, assets))
}

/// Assign deterministic `data-reader-key` and `id` attributes to eligible reading blocks,
/// callouts, and figures (`flow_reader.document.sections.assign_block_ids`).
pub fn assign_block_ids(source: &str) -> Result<String> {
    struct ActiveBlock {
        depth: usize,
        text: String,
        heading_level: Option<usize>,
        id: Option<String>,
        heading: String,
        canvas_scope: String,
        callout: bool,
        figure: bool,
        native_label: bool,
        table_cell: bool,
        child_block: bool,
        position: usize,
    }

    struct BlockIdScanner {
        stack: Vec<String>,
        body_depth: usize,
        math_depth: usize,
        svg_depth: usize,
        nav_depth: usize,
        active: Vec<ActiveBlock>,
        canvas_scopes: Vec<(usize, String)>,
        heading: String,
        counts: FxHashMap<String, usize>,
        insertions: Vec<(usize, String)>,
    }

    impl BlockIdScanner {
        fn close_tag(&mut self, name: &str) {
            if self.stack.last().is_none_or(|t| t != name) {
                return;
            }
            self.stack.pop();
            match name {
                "body" => self.body_depth = self.body_depth.saturating_sub(1),
                "math" => self.math_depth = self.math_depth.saturating_sub(1),
                "svg" => self.svg_depth = self.svg_depth.saturating_sub(1),
                "nav" => self.nav_depth = self.nav_depth.saturating_sub(1),
                _ => {}
            }
            if self
                .canvas_scopes
                .last()
                .is_some_and(|(d, _)| *d == self.stack.len())
            {
                self.canvas_scopes.pop();
            }
            if self
                .active
                .last()
                .is_some_and(|node| node.depth == self.stack.len())
            {
                let node = self.active.pop().expect("checked non-empty");
                if (node.native_label || node.table_cell) && node.child_block {
                    return;
                }
                let text = collapse_whitespace(&node.text);
                let label = node.id.as_deref().filter(|s| !s.is_empty());
                let is_generated_loc = label.is_some_and(|s| {
                    s.strip_prefix("loc-").is_some_and(|rest| {
                        !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit())
                    })
                });

                let identity = if let Some(lbl) = label
                    && !is_generated_loc
                {
                    format!("label:{lbl}")
                } else {
                    let heading_part = if node.canvas_scope.is_empty() {
                        Cow::Borrowed(node.heading.as_str())
                    } else {
                        Cow::Owned(format!("{}\nfigure:{}", node.heading, node.canvas_scope))
                    };
                    format!("{heading_part}\n{name}\n{text}")
                };

                let full_hash = sha256_hex(identity.as_bytes());
                let digest = &full_hash[..20];
                let count = self
                    .counts
                    .entry(digest.to_owned())
                    .and_modify(|c| *c += 1)
                    .or_insert(1);
                let prefix = if node.callout {
                    "callout-"
                } else if node.figure {
                    "figure-"
                } else {
                    ""
                };
                let key = format!("reader-{prefix}{digest}-{count}");

                let mut attrs = String::with_capacity(64);
                if !node.callout && !node.figure {
                    attrs.push_str(r#" data-reader-key=""#);
                    attrs.push_str(&key);
                    attrs.push('"');
                }
                if label.is_none() {
                    attrs.push_str(r#" id=""#);
                    attrs.push_str(&key);
                    attrs.push('"');
                }
                self.insertions.push((node.position, attrs));
                if node.heading_level.is_some() {
                    self.heading = text;
                }
            }
        }
    }

    impl<'a> HtmlVisitor<'a> for BlockIdScanner {
        fn on_start_tag(&mut self, tag: &StartTag<'a, '_>) -> Result<()> {
            let name = tag.name.as_ref();
            let class_attr = tag.attr("class");
            let level = heading_level(name, tag.attr("role"), tag.attr("aria-level"));
            let callout = name == "div" && has_class(class_attr, "flow-callout");
            let figure = name == "figure" || tag.has_attr("data-flow-canvas");
            let native_label = has_class(class_attr, "flow-canvas-label-body");
            let table_cell = matches!(name, "td" | "th");

            if let Some(canvas_id) = tag.attr_entry("data-flow-canvas-identity") {
                self.canvas_scopes
                    .push((self.stack.len(), canvas_id.unwrap_or("").to_owned()));
            }

            if self.body_depth > 0
                && self.math_depth == 0
                && self.svg_depth == 0
                && self.nav_depth == 0
                && (level.is_some()
                    || matches!(name, "p" | "figcaption" | "td" | "th")
                    || callout
                    || figure
                    || (name == "div" && (has_class(class_attr, "flow-equation") || native_label)))
            {
                if !callout {
                    for parent in &mut self.active {
                        if parent.native_label || parent.table_cell {
                            parent.child_block = true;
                        }
                    }
                }
                let canvas_scope = self
                    .canvas_scopes
                    .last()
                    .map(|(_, s)| s.clone())
                    .unwrap_or_default();
                self.active.push(ActiveBlock {
                    depth: self.stack.len(),
                    text: String::new(),
                    heading_level: level,
                    id: tag.attr("id").map(str::to_owned),
                    heading: self.heading.clone(),
                    canvas_scope,
                    callout,
                    figure,
                    native_label,
                    table_cell,
                    child_block: false,
                    position: tag.end - 1,
                });
            }

            if !is_void_tag(name) {
                self.stack.push(name.to_owned());
                match name {
                    "body" => self.body_depth += 1,
                    "math" => self.math_depth += 1,
                    "svg" => self.svg_depth += 1,
                    "nav" => self.nav_depth += 1,
                    _ => {}
                }
                if tag.self_closing {
                    self.close_tag(name);
                }
            }
            Ok(())
        }

        fn on_end_tag(&mut self, name: &str, _start: usize, _end: usize) -> Result<()> {
            self.close_tag(name);
            Ok(())
        }

        fn on_text(&mut self, text: Cow<'a, str>, _start: usize, _end: usize) -> Result<()> {
            for node in &mut self.active {
                node.text.push_str(text.as_ref());
            }
            Ok(())
        }
    }

    let mut scanner = BlockIdScanner {
        stack: Vec::with_capacity(32),
        body_depth: 0,
        math_depth: 0,
        svg_depth: 0,
        nav_depth: 0,
        active: Vec::with_capacity(8),
        canvas_scopes: Vec::new(),
        heading: "document".to_owned(),
        counts: FxHashMap::default(),
        insertions: Vec::new(),
    };
    scan_html(source, true, &mut scanner)?;

    if scanner.insertions.is_empty() {
        return Ok(source.to_owned());
    }

    scanner.insertions.sort_by_key(|(pos, _)| *pos);
    let mut out = String::with_capacity(source.len() + scanner.insertions.len() * 64);
    let mut previous = 0;
    for (pos, attrs) in scanner.insertions {
        out.push_str(&source[previous..pos]);
        out.push_str(&attrs);
        previous = pos;
    }
    out.push_str(&source[previous..]);
    Ok(out)
}

/// Partition normalized HTML into bounded reading sections, separated assets, and passages.
///
/// Runs fused single-pass `separate_assets`, `assign_block_ids`, and a fused `BodyIndex` +
/// `PassageIndex` pass, then slices sections by Unicode scalar count and attaches optional
/// source maps.
pub fn split_document(
    source: &str,
    revision: &str,
    max_chars: usize,
    max_blocks: usize,
    attachment: Option<&SourceMapAttachment>,
) -> Result<SectionBundle> {
    let (separated, assets) = separate_assets(source)?;
    let keyed = assign_block_ids(&separated)?;

    struct HeadingRecord {
        id: Option<String>,
        level: usize,
        tag: String,
        depth: usize,
        text: String,
        block: usize,
    }

    struct RawFusedPassage {
        key: String,
        id: Option<String>,
        raw_text: String,
        raw_char_len: usize,
        raw_eq_ranges: Vec<[usize; 2]>,
    }

    struct FinishedPassage {
        key: String,
        id: Option<String>,
        text: String,
        equation_number_ranges: Vec<[usize; 2]>,
    }

    struct FusedFrame {
        tag: String,
        excluded: bool,
        passage_idx: Option<usize>,
    }

    struct FusedBodyAndPassages {
        stack: Vec<FusedFrame>,
        body_depth: usize,
        svg_depth: usize,
        nav_depth: usize,
        math_depth: usize,
        starts: Vec<usize>,
        anchors: BTreeMap<String, usize>,
        blocks: BTreeMap<String, usize>,
        marks: FxHashMap<String, usize>,
        canvas_identities: BTreeMap<String, BTreeSet<usize>>,
        unsplittable: FxHashSet<usize>,
        headings: Vec<HeadingRecord>,
        current_heading: Option<HeadingRecord>,
        body_start: Option<usize>,
        body_end: Option<usize>,
        language: Option<String>,
        // PassageIndex state fused in the same scan:
        active_passages: Vec<usize>,
        raw_passages: Vec<RawFusedPassage>,
        finished_passages: Vec<FinishedPassage>,
        equation_number_depth: Option<usize>,
    }

    impl FusedBodyAndPassages {
        fn is_top_level_body_child(&self) -> bool {
            (self.stack.len() == 2 && self.stack[0].tag == "html" && self.stack[1].tag == "body")
                || (self.stack.len() == 1 && self.stack[0].tag == "body")
        }

        fn close_tag(&mut self, name: &str, start: usize, from_self_closing: bool) {
            if !from_self_closing && name == "body" {
                self.body_end = Some(start);
            }
            if let Some(ref heading) = self.current_heading
                && name == heading.tag
                && self.stack.len() == heading.depth + 1
            {
                let mut completed = self.current_heading.take().expect("checked");
                completed.text = collapse_whitespace(&completed.text);
                self.headings.push(completed);
            }
            if self.stack.last().is_none_or(|f| f.tag != name) {
                return;
            }
            if self.equation_number_depth == Some(self.stack.len()) {
                self.equation_number_depth = None;
            }
            let frame = self.stack.pop().expect("checked non-empty");
            match name {
                "body" => self.body_depth = self.body_depth.saturating_sub(1),
                "svg" => self.svg_depth = self.svg_depth.saturating_sub(1),
                "nav" => self.nav_depth = self.nav_depth.saturating_sub(1),
                "math" => self.math_depth = self.math_depth.saturating_sub(1),
                _ => {}
            }
            if let Some(p_idx) = frame.passage_idx {
                self.active_passages.pop();
                let raw = &mut self.raw_passages[p_idx];
                let (norm_text, offsets) = normalized_offsets(&raw.raw_text, false);
                if !norm_text.is_empty() {
                    let eq_ranges =
                        resolve_equation_number_ranges(&norm_text, &offsets, &raw.raw_eq_ranges);
                    self.finished_passages.push(FinishedPassage {
                        key: std::mem::take(&mut raw.key),
                        id: raw.id.take(),
                        text: norm_text,
                        equation_number_ranges: eq_ranges,
                    });
                }
            }
        }
    }

    impl<'a> HtmlVisitor<'a> for FusedBodyAndPassages {
        fn on_start_tag(&mut self, tag: &StartTag<'a, '_>) -> Result<()> {
            let name = tag.name.as_ref();
            if matches!(name, "html" | "body")
                && let Some(lang_entry) = tag.attr_entry("lang")
            {
                self.language = lang_entry.map(str::to_owned);
            }
            if name == "body" {
                self.body_start = Some(tag.end);
            } else if self.is_top_level_body_child() {
                self.starts.push(tag.start);
            }

            if self.body_depth > 0 && !self.starts.is_empty() {
                let index = self.starts.len() - 1;
                if let Some(id) = tag.attr("id")
                    && !id.is_empty()
                    && self.svg_depth == 0
                {
                    self.anchors.entry(id.to_owned()).or_insert(index);
                }
                if let Some(key) = tag.attr("data-reader-key")
                    && !key.is_empty()
                {
                    self.blocks.insert(key.to_owned(), index);
                }
                if let Some(identity) = tag.attr("data-flow-canvas-identity")
                    && !identity.is_empty()
                {
                    self.canvas_identities
                        .entry(identity.to_owned())
                        .or_default()
                        .insert(index);
                }
                if let Some(mark) = tag.attr("data-flow-mark")
                    && !mark.is_empty()
                {
                    self.marks.insert(mark.to_owned(), index);
                }
                if let Some(raw_targets) = tag.attr("data-flow-targets")
                    && !raw_targets.is_empty()
                {
                    let targets: Vec<String> = serde_json::from_str(raw_targets)
                        .context("invalid JSON in data-flow-targets")?;
                    for target in targets {
                        let Some(&mark_block) = self.marks.get(&target) else {
                            bail!("Annotation precedes its marked term: {target}");
                        };
                        for block in (mark_block + 1)..=index {
                            self.unsplittable.insert(block);
                        }
                    }
                }
                if let Some(level) = heading_level(name, tag.attr("role"), tag.attr("aria-level"))
                    && self.nav_depth == 0
                    && self.svg_depth == 0
                    && self.math_depth == 0
                {
                    self.current_heading = Some(HeadingRecord {
                        id: tag.attr("id").map(str::to_owned),
                        level,
                        tag: name.to_owned(),
                        depth: self.stack.len(),
                        text: String::new(),
                        block: index,
                    });
                }
            }

            // Fused PassageIndex tracking:
            let parent_excluded = self.stack.last().is_some_and(|f| f.excluded);
            let excluded = parent_excluded
                || matches!(name, "svg" | "script" | "style" | "nav")
                || tag.has_attr("data-flow-targets");
            let mut passage_idx = None;
            if let Some(key) = tag.attr("data-reader-key")
                && !key.is_empty()
                && !excluded
            {
                let idx = self.raw_passages.len();
                self.raw_passages.push(RawFusedPassage {
                    key: key.to_owned(),
                    id: tag.attr("id").map(str::to_owned),
                    raw_text: String::new(),
                    raw_char_len: 0,
                    raw_eq_ranges: Vec::new(),
                });
                self.active_passages.push(idx);
                passage_idx = Some(idx);
            }

            if !is_void_tag(name) {
                self.stack.push(FusedFrame {
                    tag: name.to_owned(),
                    excluded,
                    passage_idx,
                });
                match name {
                    "body" => self.body_depth += 1,
                    "svg" => self.svg_depth += 1,
                    "nav" => self.nav_depth += 1,
                    "math" => self.math_depth += 1,
                    _ => {}
                }
                if !excluded
                    && self.equation_number_depth.is_none()
                    && has_class(tag.attr("class"), "flow-equation-number")
                {
                    self.equation_number_depth = Some(self.stack.len());
                }
                if tag.self_closing {
                    self.close_tag(name, tag.start, true);
                }
            }
            Ok(())
        }

        fn on_end_tag(&mut self, name: &str, start: usize, _end: usize) -> Result<()> {
            self.close_tag(name, start, false);
            Ok(())
        }

        fn on_text(&mut self, text: Cow<'a, str>, _start: usize, _end: usize) -> Result<()> {
            if let Some(ref mut heading) = self.current_heading {
                heading.text.push_str(text.as_ref());
            }
            if let Some(&p_idx) = self.active_passages.last()
                && self.stack.last().is_some_and(|f| !f.excluded)
            {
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
                }
                passage.raw_text.push_str(text.as_ref());
                passage.raw_char_len = end_offset;
            }
            Ok(())
        }
    }

    let mut index = FusedBodyAndPassages {
        stack: Vec::with_capacity(32),
        body_depth: 0,
        svg_depth: 0,
        nav_depth: 0,
        math_depth: 0,
        starts: Vec::new(),
        anchors: BTreeMap::new(),
        blocks: BTreeMap::new(),
        marks: FxHashMap::default(),
        canvas_identities: BTreeMap::new(),
        unsplittable: FxHashSet::default(),
        headings: Vec::new(),
        current_heading: None,
        body_start: None,
        body_end: None,
        language: None,
        active_passages: Vec::with_capacity(8),
        raw_passages: Vec::new(),
        finished_passages: Vec::new(),
        equation_number_depth: None,
    };
    scan_html(&keyed, true, &mut index)?;

    let (Some(body_start), Some(body_end)) = (index.body_start, index.body_end) else {
        bail!("The reader needs a non-empty HTML body");
    };
    if index.starts.is_empty() {
        bail!("The reader needs a non-empty HTML body");
    }

    let block_count = index.starts.len();
    let mut starts_bytes = Vec::with_capacity(block_count + 1);
    starts_bytes.push(body_start);
    starts_bytes.extend_from_slice(&index.starts[1..]);
    starts_bytes.push(body_end);

    // Precompute exact Unicode char offsets for each block start in one linear pass over body.
    let mut starts_chars = Vec::with_capacity(block_count + 1);
    let mut running_chars = 0usize;
    let mut prev_byte = body_start;
    for &byte_pos in &starts_bytes {
        if byte_pos > prev_byte {
            running_chars += keyed[prev_byte..byte_pos].chars().count();
            prev_byte = byte_pos;
        }
        starts_chars.push(running_chars);
    }

    let heading_blocks: FxHashSet<usize> = index.headings.iter().map(|h| h.block).collect();
    let mut cuts = vec![0usize];
    for block in 1..block_count {
        let last_cut = *cuts.last().expect("non-empty");
        let size = starts_chars[block] - starts_chars[last_cut];
        if !index.unsplittable.contains(&block)
            && (size >= max_chars
                || block - last_cut >= max_blocks
                || (size >= 25_000 && heading_blocks.contains(&block)))
        {
            cuts.push(block);
        }
    }
    cuts.push(block_count);

    let prefix_html = &keyed[..body_start];
    let suffix_html = &keyed[body_end..];

    let mut documents: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut block_sections: Vec<String> = vec![String::new(); block_count];
    let mut sections: Vec<SectionMeta> = Vec::with_capacity(cuts.len() - 1);

    // O(S + H) monotonic heading pointer sweep:
    let mut h_cursor = 0usize;
    let mut last_prior_title: Option<&str> = None;

    for (number, window) in cuts.windows(2).enumerate() {
        let (first, last) = (window[0], window[1]);
        let identifier = format!("section-{number}");
        let body = &keyed[starts_bytes[first]..starts_bytes[last]];

        let mut doc_bytes = Vec::with_capacity(prefix_html.len() + body.len() + suffix_html.len());
        doc_bytes.extend_from_slice(prefix_html.as_bytes());
        doc_bytes.extend_from_slice(body.as_bytes());
        doc_bytes.extend_from_slice(suffix_html.as_bytes());

        let content_hash = sha256_hex(&doc_bytes)[..16].to_owned();
        let byte_len = doc_bytes.len();
        documents.insert(identifier.clone(), doc_bytes);

        for slot in &mut block_sections[first..last] {
            slot.clone_from(&identifier);
        }

        // Advance past headings strictly before `first`, recording latest `block <= first`.
        while h_cursor < index.headings.len() && index.headings[h_cursor].block < first {
            last_prior_title = Some(&index.headings[h_cursor].text);
            h_cursor += 1;
        }
        let first_in_section =
            if h_cursor < index.headings.len() && index.headings[h_cursor].block < last {
                Some(index.headings[h_cursor].text.as_str())
            } else {
                None
            };
        let mut prior_at_first = last_prior_title;
        if h_cursor < index.headings.len() && index.headings[h_cursor].block == first {
            prior_at_first = Some(&index.headings[h_cursor].text);
        }
        let mut title = first_in_section
            .or(prior_at_first)
            .unwrap_or("처음")
            .to_owned();
        if body
            .trim_start_matches(is_py_whitespace)
            .starts_with(r#"<section role="doc-endnotes""#)
        {
            title = "각주".to_owned();
        }

        // Advance `h_cursor` through headings inside `[first, last)` for subsequent sections.
        while h_cursor < index.headings.len() && index.headings[h_cursor].block < last {
            last_prior_title = Some(&index.headings[h_cursor].text);
            h_cursor += 1;
        }

        sections.push(SectionMeta {
            id: identifier,
            title,
            bytes: byte_len,
            content_hash,
        });
    }

    let anchors: BTreeMap<String, String> = index
        .anchors
        .into_iter()
        .map(|(anchor, block)| (anchor, block_sections[block].clone()))
        .collect();

    let outline: Vec<OutlineEntry> = index
        .headings
        .into_iter()
        .filter_map(|h| {
            let id = h.id.filter(|s| !s.is_empty())?;
            Some(OutlineEntry {
                id,
                title: h.text,
                level: h.level,
                section: block_sections[h.block].clone(),
            })
        })
        .collect();

    let blocks: BTreeMap<String, String> = index
        .blocks
        .into_iter()
        .map(|(key, block)| (key, block_sections[block].clone()))
        .collect();

    let canvas_identities: BTreeMap<String, String> = index
        .canvas_identities
        .into_iter()
        .filter_map(|(identity, block_set)| {
            let unique_sections: BTreeSet<&str> = block_set
                .into_iter()
                .map(|b| block_sections[b].as_str())
                .collect();
            if unique_sections.len() == 1 {
                Some((
                    identity,
                    unique_sections
                        .into_iter()
                        .next()
                        .expect("len == 1")
                        .to_owned(),
                ))
            } else {
                None
            }
        })
        .collect();

    let mut passages = Vec::with_capacity(index.finished_passages.len());
    for FinishedPassage {
        key,
        id,
        text,
        equation_number_ranges,
    } in index.finished_passages
    {
        let section = blocks
            .get(&key)
            .with_context(|| format!("missing section for passage key {key}"))?
            .clone();
        let source_ranges = attachment
            .and_then(|att| att.source_map.as_ref())
            .and_then(|sm| sm.get(&key))
            .filter(|entry| entry.text == text)
            .map(|entry| entry.ranges.clone());
        passages.push(Passage {
            key,
            id,
            text,
            section,
            equation_number_ranges,
            source_ranges,
        });
    }

    let navigation_ranges = attachment
        .and_then(|att| att.source_navigation_map.as_ref())
        .map(|spans| {
            spans
                .iter()
                .filter_map(|span| {
                    let section = anchors.get(&span.target)?;
                    let mut updated = span.clone();
                    updated.section = Some(section.clone());
                    Some(updated)
                })
                .collect()
        })
        .unwrap_or_default();

    let manifest = SectionManifest {
        revision: revision.to_owned(),
        language: index.language,
        sections,
        anchors,
        blocks,
        canvas_identities,
        outline,
    };

    Ok(SectionBundle {
        manifest,
        documents,
        assets,
        passages,
        navigation_ranges,
    })
}
