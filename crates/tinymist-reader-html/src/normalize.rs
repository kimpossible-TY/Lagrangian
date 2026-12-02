//! HTML normalization passes: SVG ID namespacing, MathML embedding, label unwrapping, and canvas stamping.

use std::borrow::Cow;
use std::sync::LazyLock;

use anyhow::{Result, bail};
use regex::Regex;

use crate::lexer::{HtmlVisitor, StartTag, scan_html};
use crate::svg::{geometry_identity, namespace_single_svg};
use crate::text::{escape_html_attr, has_class, is_py_whitespace, is_void_tag};

const MATH_TOKENS: &[&str] = &["mi", "mo", "mn", "ms", "mtext"];

const MATH_ELEMENTS: &[&str] = &[
    "mi",
    "mo",
    "mn",
    "ms",
    "mtext",
    "math",
    "mrow",
    "mfrac",
    "msqrt",
    "mroot",
    "mstyle",
    "merror",
    "mpadded",
    "mphantom",
    "mfenced",
    "menclose",
    "msub",
    "msup",
    "msubsup",
    "munder",
    "mover",
    "munderover",
    "mmultiscripts",
    "mprescripts",
    "none",
    "mtable",
    "mtr",
    "mlabeledtr",
    "mtd",
    "maligngroup",
    "malignmark",
    "mspace",
    "semantics",
    "annotation",
    "annotation-xml",
];

const PHRASING_ELEMENTS: &[&str] = &[
    "a", "span", "sup", "sub", "em", "strong", "mark", "code", "br", "img", "svg", "i", "b",
    "small", "s", "u", "q", "abbr", "time",
];

static CANVAS_IDENTITY_ATTR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\sdata-flow-canvas-identity=(?:"[^"]*"|'[^']*')"#)
        .expect("static canvas identity regex is valid")
});

static SELF_CLOSE_TAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"/\s*>$").expect("static self-closing regex is valid"));

/// Run the full canonical Flow Reader normalization pipeline:
/// `namespace_svg_ids` -> `normalize_math_html` (`MathHtmlEmbedding` + single-pass `unwrap_label_wrappers`)
/// -> `stamp_canvas_identities`.
pub fn normalize_content(source: &str) -> Result<String> {
    let svg_scoped = namespace_svg_ids(source, "flow-svg")?;
    let math_norm = normalize_math_html(&svg_scoped)?;
    stamp_canvas_identities(&math_norm)
}

/// Normalize carrier-annotated HTML without running `MathHtmlEmbedding` twice:
/// `CarrierMathHtml` -> `namespace_svg_ids` -> `unwrap_label_wrappers` -> `stamp_canvas_identities`.
pub fn normalize_carrier_content(source: &str, carrier_attribute: &str) -> Result<String> {
    let carrier_math = embed_math_html(source, Some(carrier_attribute))?;
    let svg_scoped = namespace_svg_ids(&carrier_math, "flow-svg")?;
    let unwrapped = unwrap_label_wrappers(&svg_scoped)?;
    stamp_canvas_identities(&unwrapped)
}

/// Scope repeated SVG glyph and clip definitions to their containing `<svg>` island.
pub fn namespace_svg_ids(source: &str, prefix: &str) -> Result<String> {
    struct SvgRangeCollector {
        depth: usize,
        start: usize,
        ranges: Vec<(usize, usize)>,
    }

    impl<'a> HtmlVisitor<'a> for SvgRangeCollector {
        fn on_start_tag(&mut self, tag: &StartTag<'a, '_>) -> Result<()> {
            if tag.name.as_ref() == "svg" {
                if tag.self_closing {
                    if self.depth == 0 {
                        self.ranges.push((tag.start, tag.end));
                    }
                } else {
                    if self.depth == 0 {
                        self.start = tag.start;
                    }
                    self.depth += 1;
                }
            }
            Ok(())
        }

        fn on_end_tag(&mut self, name: &str, _start: usize, end: usize) -> Result<()> {
            if name == "svg" && self.depth > 0 {
                self.depth -= 1;
                if self.depth == 0 {
                    self.ranges.push((self.start, end));
                }
            }
            Ok(())
        }
    }

    let mut collector = SvgRangeCollector {
        depth: 0,
        start: 0,
        ranges: Vec::new(),
    };
    scan_html(source, false, &mut collector)?;
    if collector.ranges.is_empty() {
        return Ok(source.to_owned());
    }

    let mut out = String::with_capacity(source.len());
    let mut previous = 0;
    for (number, (start, end)) in collector.ranges.into_iter().enumerate() {
        out.push_str(&source[previous..start]);
        let rewritten = namespace_single_svg(&source[start..end], prefix, number)?;
        out.push_str(&rewritten);
        previous = end;
    }
    out.push_str(&source[previous..]);
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Namespace {
    Html,
    Math,
    Svg,
}

struct MathFrame {
    tag: String,
    ns: Namespace,
    wrapped: bool,
    spelling: String,
    overline: bool,
}

/// Apply `MathHtmlEmbedding` (and optionally `CarrierMathHtml` when `carrier_attribute` is `Some`).
pub(crate) fn embed_math_html(source: &str, carrier_attribute: Option<&str>) -> Result<String> {
    struct MathEmbedder<'c> {
        carrier_attribute: Option<&'c str>,
        stack: Vec<MathFrame>,
        retagged: Vec<(usize, String)>,
        output: String,
    }

    impl<'a, 'c> HtmlVisitor<'a> for MathEmbedder<'c> {
        fn on_start_tag(&mut self, tag: &StartTag<'a, '_>) -> Result<()> {
            let (parent_tag, parent_ns) = self
                .stack
                .last()
                .map(|f| (f.tag.as_str(), f.ns))
                .unwrap_or(("", Namespace::Html));
            let in_math = parent_ns == Namespace::Math && !MATH_TOKENS.contains(&parent_tag);

            let mut effective_tag = tag.name.as_ref();
            let mut raw_override: Option<String> = None;

            if let Some(carrier_attr) = self.carrier_attribute
                && in_math
                && tag.has_attr(carrier_attr)
            {
                let rest = &tag.raw[1 + tag.raw_name.len()..];
                raw_override = Some(format!("<mrow{rest}"));
                if !tag.self_closing {
                    self.retagged
                        .push((self.stack.len(), tag.name.as_ref().to_owned()));
                }
                effective_tag = "mrow";
            }

            let wrapped = in_math && !MATH_ELEMENTS.contains(&effective_tag);
            if wrapped && !PHRASING_ELEMENTS.contains(&effective_tag) {
                bail!("Non-phrasing <{effective_tag}> inside MathML requires a reader adapter");
            }

            let child_ns = if parent_ns == Namespace::Svg || effective_tag == "svg" {
                Namespace::Svg
            } else if effective_tag == "math" || (in_math && !wrapped) {
                Namespace::Math
            } else {
                Namespace::Html
            };

            if wrapped {
                self.output.push_str("<mtext>");
            }

            let cancel_val = tag.attr("data-flow-cancel");
            let cancellation = in_math
                && effective_tag == "mrow"
                && matches!(
                    cancel_val,
                    Some(
                        "updiagonalstrike"
                            | "downdiagonalstrike"
                            | "updiagonalstrike downdiagonalstrike"
                    )
                )
                && tag.attr("notation") == cancel_val;

            let overline = in_math
                && effective_tag == "mrow"
                && tag.attr("data-flow-overline") == Some("true");

            let base_raw: &str = raw_override.as_deref().unwrap_or(tag.raw);
            let mut rendered: Cow<'_, str> = Cow::Borrowed(base_raw);

            if cancellation {
                rendered = Cow::Owned(replace_leading_mrow(rendered.as_ref(), "<menclose"));
            }
            if overline {
                let mut moved = replace_leading_mrow(rendered.as_ref(), "<mover");
                if tag.self_closing {
                    moved = SELF_CLOSE_TAIL_RE.replace(&moved, ">").into_owned();
                    moved.push_str(r#"<mrow></mrow><mo stretchy="true">¯</mo></mover>"#);
                } else {
                    moved.push_str("<mrow>");
                }
                rendered = Cow::Owned(moved);
            }

            self.output.push_str(rendered.as_ref());

            if tag.self_closing || is_void_tag(effective_tag) {
                if wrapped {
                    self.output.push_str("</mtext>");
                }
            } else {
                let spelling = if child_ns == Namespace::Svg {
                    tag.raw_name.to_owned()
                } else if cancellation {
                    "menclose".to_owned()
                } else if overline {
                    "mover".to_owned()
                } else {
                    effective_tag.to_owned()
                };
                self.stack.push(MathFrame {
                    tag: effective_tag.to_owned(),
                    ns: child_ns,
                    wrapped,
                    spelling,
                    overline,
                });
            }

            Ok(())
        }

        fn on_end_tag(&mut self, name: &str, _start: usize, _end: usize) -> Result<()> {
            let mut effective = name;
            if let Some((depth, orig)) = self.retagged.last()
                && !self.stack.is_empty()
                && *depth == self.stack.len() - 1
                && orig == name
            {
                self.retagged.pop();
                effective = "mrow";
            }

            if self.stack.last().is_some_and(|f| f.tag == effective) {
                let frame = self.stack.pop().expect("checked non-empty");
                if frame.overline {
                    self.output.push_str(r#"</mrow><mo stretchy="true">¯</mo>"#);
                }
                self.output.push_str("</");
                self.output.push_str(&frame.spelling);
                self.output.push('>');
                if frame.wrapped {
                    self.output.push_str("</mtext>");
                }
            } else {
                self.output.push_str("</");
                self.output.push_str(effective);
                self.output.push('>');
            }
            Ok(())
        }

        fn on_text(&mut self, text: Cow<'a, str>, _start: usize, _end: usize) -> Result<()> {
            self.output.push_str(text.as_ref());
            Ok(())
        }

        fn on_comment(&mut self, data: &'a str, _start: usize, _end: usize) -> Result<()> {
            self.output.push_str("<!--");
            self.output.push_str(data);
            self.output.push_str("-->");
            Ok(())
        }

        fn on_decl(&mut self, data: &'a str, _start: usize, _end: usize) -> Result<()> {
            self.output.push_str("<!");
            self.output.push_str(data);
            self.output.push('>');
            Ok(())
        }

        fn on_pi(&mut self, raw: &'a str, _start: usize, _end: usize) -> Result<()> {
            self.output.push_str(raw);
            Ok(())
        }
    }

    let mut embedder = MathEmbedder {
        carrier_attribute,
        stack: Vec::with_capacity(32),
        retagged: Vec::new(),
        output: String::with_capacity(source.len() + 256),
    };
    scan_html(source, false, &mut embedder)?;
    Ok(embedder.output)
}

fn replace_leading_mrow(tag_text: &str, replacement: &str) -> String {
    let bytes = tag_text.as_bytes();
    if bytes.len() >= 5 && tag_text[..5].eq_ignore_ascii_case("<mrow") {
        let boundary = bytes
            .get(5)
            .is_none_or(|&b| !b.is_ascii_alphanumeric() && b != b'_');
        if boundary {
            return format!("{replacement}{}", &tag_text[5..]);
        }
    }
    tag_text.to_owned()
}

/// Apply `MathHtmlEmbedding` followed by single-pass O(N) `unwrap_label_wrappers`.
pub fn normalize_math_html(source: &str) -> Result<String> {
    let embedded = embed_math_html(source, None)?;
    unwrap_label_wrappers(&embedded)
}

/// Unwrap label-only `<div data-flow-label="...">` wrappers in a single O(N) bottom-up pass.
///
/// Produces byte-for-byte identical output to Python's iterative fixed-point `unwrap_label_wrappers`,
/// including innermost-wins precedence on nested wrappers and cascading through intermediate
/// `<div>` / `<div id="...">` wrappers that become eligible once an outer label propagates inward.
pub fn unwrap_label_wrappers(source: &str) -> Result<String> {
    struct LatentWrapper {
        open_start: usize,
        open_end: usize,
        close_start: usize,
        close_end: usize,
        id_val: Option<String>,
    }

    struct TargetInfo {
        insert_pos: usize,
        has_label: bool,
        has_id: bool,
        additions: String,
        /// Intermediate single-child `<div>` / `<div id="...">` wrappers (innermost-first)
        /// that cascade-unwrap if an ancestor `<div data-flow-label="...">` propagates inward.
        latent: Vec<LatentWrapper>,
    }

    struct WrapperFrame {
        tag: String,
        open_start: usize,
        open_end: usize,
        insert_pos: usize,
        is_pure_div: bool,
        has_label: bool,
        has_id: bool,
        label_val: Option<String>,
        id_val: Option<String>,
        has_text: bool,
        children_count: usize,
        only_child: Option<TargetInfo>,
    }

    struct WrapperScanner {
        stack: Vec<WrapperFrame>,
        edits: Vec<(usize, usize, String)>,
    }

    impl WrapperScanner {
        fn flush_target(&mut self, target: TargetInfo) {
            if !target.additions.is_empty() {
                self.edits
                    .push((target.insert_pos, target.insert_pos, target.additions));
            }
        }

        fn register_child(&mut self, child_target: TargetInfo) {
            if let Some(parent) = self.stack.last_mut() {
                parent.children_count += 1;
                if parent.children_count == 1 {
                    parent.only_child = Some(child_target);
                } else if let Some(prev) = parent.only_child.take() {
                    self.flush_target(prev);
                    self.flush_target(child_target);
                } else {
                    self.flush_target(child_target);
                }
            } else {
                self.flush_target(child_target);
            }
        }
    }

    impl<'a> HtmlVisitor<'a> for WrapperScanner {
        fn on_start_tag(&mut self, tag: &StartTag<'a, '_>) -> Result<()> {
            let mut insert_pos = tag.end - 1;
            if insert_pos > tag.start && tag.raw.as_bytes()[insert_pos - tag.start - 1] == b'/' {
                insert_pos -= 1;
            }
            let has_label = tag.has_attr("data-flow-label");
            let has_id = tag.has_attr("id");

            if tag.self_closing || is_void_tag(tag.name.as_ref()) {
                // Void/self-closing elements cannot wrap children, so they only act as targets.
                self.register_child(TargetInfo {
                    insert_pos,
                    has_label,
                    has_id,
                    additions: String::new(),
                    latent: Vec::new(),
                });
                return Ok(());
            }

            let is_pure_div = tag.name.as_ref() == "div"
                && tag
                    .attrs
                    .iter()
                    .all(|a| matches!(a.name.as_ref(), "data-flow-label" | "id"));

            let label_val = if is_pure_div && has_label {
                tag.attr_entry("data-flow-label")
                    .map(|v| v.unwrap_or("").to_owned())
            } else {
                None
            };
            let id_val = if is_pure_div && has_id {
                tag.attr_entry("id").map(|v| v.unwrap_or("").to_owned())
            } else {
                None
            };

            self.stack.push(WrapperFrame {
                tag: tag.name.as_ref().to_owned(),
                open_start: tag.start,
                open_end: tag.end,
                insert_pos,
                is_pure_div,
                has_label,
                has_id,
                label_val,
                id_val,
                has_text: false,
                children_count: 0,
                only_child: None,
            });
            Ok(())
        }

        fn on_end_tag(&mut self, name: &str, start: usize, end: usize) -> Result<()> {
            if self.stack.last().is_none_or(|f| f.tag != name) {
                return Ok(());
            }
            let mut frame = self.stack.pop().expect("checked non-empty");
            if frame.is_pure_div
                && !frame.has_text
                && frame.children_count == 1
                && let Some(mut target) = frame.only_child.take()
            {
                if frame.has_label {
                    // Activate this wrapper and cascade through any buffered latent pure-id/empty
                    // `<div>` wrappers between this node and `target` (innermost-first).
                    if let Some(ref val) = frame.label_val
                        && !target.has_label
                    {
                        let escaped = escape_html_attr(val);
                        target
                            .additions
                            .push_str(&format!(r#" data-flow-label="{escaped}""#));
                        target.has_label = true;
                    }
                    let mut chosen_id: Option<String> = None;
                    for latent in target.latent.drain(..) {
                        if chosen_id.is_none()
                            && let Some(id_v) = latent.id_val
                        {
                            chosen_id = Some(id_v);
                        }
                        self.edits
                            .push((latent.open_start, latent.open_end, String::new()));
                        self.edits
                            .push((latent.close_start, latent.close_end, String::new()));
                    }
                    if chosen_id.is_none() {
                        chosen_id = frame.id_val.take();
                    }
                    if let Some(ref val) = chosen_id
                        && !target.has_id
                    {
                        let escaped = escape_html_attr(val);
                        target.additions.push_str(&format!(r#" id="{escaped}""#));
                        target.has_id = true;
                    }
                    self.edits
                        .push((frame.open_start, frame.open_end, String::new()));
                    self.edits.push((start, end, String::new()));
                    self.register_child(target);
                    return Ok(());
                }

                // Pure `<div>` or `<div id="...">` without `data-flow-label` yet: buffer it so an
                // enclosing `<div data-flow-label="...">` can cascade through it in one pass.
                target.latent.push(LatentWrapper {
                    open_start: frame.open_start,
                    open_end: frame.open_end,
                    close_start: start,
                    close_end: end,
                    id_val: frame.id_val,
                });
                self.register_child(target);
                return Ok(());
            }

            if let Some(child) = frame.only_child.take() {
                self.flush_target(child);
            }
            self.register_child(TargetInfo {
                insert_pos: frame.insert_pos,
                has_label: frame.has_label,
                has_id: frame.has_id,
                additions: String::new(),
                latent: Vec::new(),
            });
            Ok(())
        }

        fn on_text(&mut self, text: Cow<'a, str>, _start: usize, _end: usize) -> Result<()> {
            if let Some(top) = self.stack.last_mut()
                && text.chars().any(|ch| !is_py_whitespace(ch))
            {
                top.has_text = true;
            }
            Ok(())
        }

        fn on_comment(&mut self, _data: &'a str, _start: usize, _end: usize) -> Result<()> {
            if let Some(top) = self.stack.last_mut() {
                top.has_text = true;
            }
            Ok(())
        }
    }

    let mut scanner = WrapperScanner {
        stack: Vec::with_capacity(32),
        edits: Vec::new(),
    };
    scan_html(source, true, &mut scanner)?;

    // Flush any pending child additions on unclosed tags at EOF.
    while let Some(mut frame) = scanner.stack.pop() {
        if let Some(child) = frame.only_child.take() {
            scanner.flush_target(child);
        }
    }

    if scanner.edits.is_empty() {
        return Ok(source.to_owned());
    }

    scanner.edits.sort_by_key(|(start, end, _)| (*start, *end));
    let mut out = String::with_capacity(source.len());
    let mut previous = 0;
    for (start, end, replacement) in scanner.edits {
        out.push_str(&source[previous..start]);
        out.push_str(&replacement);
        previous = end;
    }
    out.push_str(&source[previous..]);
    Ok(out)
}

/// Stamp deterministic `data-flow-canvas-identity` hashes onto native figure containers.
pub fn stamp_canvas_identities(source: &str) -> Result<String> {
    struct FigureRecord<'a> {
        start: usize,
        end: usize,
        raw_tag: &'a str,
        identity: Option<String>,
    }

    struct CanvasFrame {
        tag: String,
        canvas: Option<usize>,
        stage: Option<usize>,
    }

    struct NativeGeometryScanner<'a> {
        source: &'a str,
        svg_depth: usize,
        svg_start: usize,
        owner: Option<usize>,
        stack: Vec<CanvasFrame>,
        figures: Vec<FigureRecord<'a>>,
    }

    impl<'a> NativeGeometryScanner<'a> {
        fn stamp_owner(&mut self, start: usize, end: usize) -> Result<()> {
            if let Some(fig_idx) = self.owner.take() {
                if self.figures[fig_idx].identity.is_some() {
                    bail!("Native figure has multiple geometry roots");
                }
                let digest = geometry_identity(&self.source[start..end])?;
                self.figures[fig_idx].identity = Some(digest);
            }
            Ok(())
        }
    }

    impl<'a> HtmlVisitor<'a> for NativeGeometryScanner<'a> {
        fn on_start_tag(&mut self, tag: &StartTag<'a, '_>) -> Result<()> {
            let mut canvas = self.stack.last().and_then(|f| f.canvas);
            let mut stage = self.stack.last().and_then(|f| f.stage);

            if tag.has_attr("data-flow-canvas-model") {
                let idx = self.figures.len();
                self.figures.push(FigureRecord {
                    start: tag.start,
                    end: tag.end,
                    raw_tag: tag.raw,
                    identity: None,
                });
                canvas = Some(idx);
            }
            if has_class(tag.attr("class"), "flow-canvas-stage") {
                stage = canvas;
            }
            if tag.name.as_ref() == "svg" && self.svg_depth == 0 {
                self.owner = stage;
            }

            if tag.name.as_ref() == "svg" {
                if tag.self_closing {
                    if self.svg_depth == 0 {
                        self.stamp_owner(tag.start, tag.end)?;
                    }
                } else {
                    if self.svg_depth == 0 {
                        self.svg_start = tag.start;
                    }
                    self.svg_depth += 1;
                }
            }

            if !tag.self_closing && !is_void_tag(tag.name.as_ref()) {
                self.stack.push(CanvasFrame {
                    tag: tag.name.as_ref().to_owned(),
                    canvas,
                    stage,
                });
            }
            Ok(())
        }

        fn on_end_tag(&mut self, name: &str, _start: usize, end: usize) -> Result<()> {
            if name == "svg" && self.svg_depth > 0 {
                self.svg_depth -= 1;
                if self.svg_depth == 0 {
                    self.stamp_owner(self.svg_start, end)?;
                }
            }
            if self.stack.last().is_some_and(|f| f.tag == name) {
                self.stack.pop();
            }
            Ok(())
        }
    }

    let mut scanner = NativeGeometryScanner {
        source,
        svg_depth: 0,
        svg_start: 0,
        owner: None,
        stack: Vec::with_capacity(32),
        figures: Vec::new(),
    };
    scan_html(source, true, &mut scanner)?;

    if scanner.figures.is_empty() {
        return Ok(source.to_owned());
    }

    let mut out = String::with_capacity(source.len() + scanner.figures.len() * 96);
    let mut previous = 0;
    for figure in scanner.figures {
        let Some(identity) = figure.identity else {
            bail!("Native figure is missing its geometry");
        };
        let cleaned = CANVAS_IDENTITY_ATTR_RE.replace_all(figure.raw_tag, "");
        let prefix = cleaned.strip_suffix('>').unwrap_or(cleaned.as_ref());
        out.push_str(&source[previous..figure.start]);
        out.push_str(prefix);
        out.push_str(r#" data-flow-canvas-identity=""#);
        out.push_str(&identity);
        out.push_str(r#"">"#);
        previous = figure.end;
    }
    out.push_str(&source[previous..]);
    Ok(out)
}
