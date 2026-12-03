//! Compiler-carried source-map reconciliation and lightweight container navigation mapping.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::LazyLock;

use anyhow::Result;
use regex::Regex;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};

use crate::lexer::{HtmlVisitor, StartTag, scan_html};
use crate::normalize::normalize_carrier_content;
use crate::passages::{CarrierSourceRange, extract_carrier_passages, extract_passages};
use crate::sections::{
    SourceMapBlockEntry, SourceNavigationEntry, assign_block_ids, separate_assets,
};
use crate::text::{collapse_whitespace, has_class, is_py_whitespace, is_void_tag};

static READER_KEY_ID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^reader-(?:callout-|figure-)?[0-9a-f]{20}-[0-9]+$")
        .expect("static reader key id regex is valid")
});

static GENERATED_ID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:loc|flow-svg|canvas|graphic|decoration)-\d+")
        .expect("static generated id regex is valid")
});

/// Carrier input specification produced by `SourceCarriers` in Python.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceCarriersInput {
    /// Private carrier attribute name (`"data-flow-source-<hex>"`).
    pub attribute: String,
    /// Private navigation carrier attribute name (`"data-flow-navigation-<hex>"`).
    #[serde(rename = "navigationAttribute")]
    pub navigation_attribute: String,
    /// Map of carrier ID -> Typst source range (`"ranges"`, aliasing `"sources"`).
    #[serde(default, alias = "sources")]
    pub ranges: FxHashMap<String, CarrierSourceRange>,
    /// Map of navigation carrier ID -> Typst invocation source range.
    #[serde(default, rename = "navigationSources")]
    pub navigation_sources: FxHashMap<String, CarrierSourceRange>,
    /// Optional flag indicating `--annotated` was already normalized by the caller.
    #[serde(default, rename = "annotatedNormalized")]
    pub annotated_normalized: bool,
}

/// Output of [`extract_source_map`].
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SourceMapExtractionResult {
    /// `"verified"`, `"partial"`, or `"unmapped"`.
    #[serde(rename = "sourceMapStatus")]
    pub source_map_status: String,
    /// Whether the complete ordered block sequence matched verbatim.
    pub complete: bool,
    /// Whether at least one verified block range was mapped.
    pub verified: bool,
    /// Verified block-key -> `{text, ranges}` mapping.
    #[serde(rename = "sourceMap")]
    pub source_map: BTreeMap<String, SourceMapBlockEntry>,
    /// Verified complete-container navigation ranges.
    #[serde(rename = "sourceNavigationMap")]
    pub source_navigation_map: Vec<SourceNavigationEntry>,
}

#[derive(Debug)]
enum AstChild {
    Elem(AstElem),
    Text(String),
}

#[derive(Debug)]
struct AstElem {
    tag: String,
    attrs: Vec<(String, Option<String>)>,
    children: Vec<AstChild>,
}

struct ContainerEntry {
    id: usize,
    target: String,
    carriers: Vec<String>,
    ancestors: Vec<usize>,
    signature: String,
}

struct NavContainersResult {
    valid: bool,
    unclosed_scopes: bool,
    containers: Vec<ContainerEntry>,
    coverage: FxHashMap<String, FxHashSet<usize>>,
}

fn is_normalized_nav_attr(name: &str) -> bool {
    matches!(
        name,
        "id" | "href"
            | "xlink:href"
            | "clip-path"
            | "filter"
            | "mask"
            | "style"
            | "aria-labelledby"
    )
}

fn navigation_signature_value(elem: &AstElem) -> serde_json::Value {
    let mut accepted_attrs: Vec<serde_json::Value> = Vec::with_capacity(elem.attrs.len());
    for (name, value) in &elem.attrs {
        if name == "data-reader-key"
            || (name == "id" && READER_KEY_ID_RE.is_match(value.as_deref().unwrap_or("")))
        {
            continue;
        }
        let val_json = if is_normalized_nav_attr(name) {
            let normalized = GENERATED_ID_RE
                .replace_all(value.as_deref().unwrap_or(""), "generated")
                .into_owned();
            serde_json::Value::String(normalized)
        } else {
            match value {
                Some(s) => serde_json::Value::String(s.clone()),
                None => serde_json::Value::Null,
            }
        };
        accepted_attrs.push(serde_json::Value::Array(vec![
            serde_json::Value::String(name.clone()),
            val_json,
        ]));
    }

    let mut children_json: Vec<serde_json::Value> = Vec::with_capacity(elem.children.len());
    for child in &elem.children {
        match child {
            AstChild::Text(t) => {
                let collapsed = collapse_whitespace(t);
                if !collapsed.is_empty() {
                    children_json.push(serde_json::Value::String(collapsed));
                }
            }
            AstChild::Elem(sub) => {
                children_json.push(navigation_signature_value(sub));
            }
        }
    }

    serde_json::Value::Array(vec![
        serde_json::Value::String(elem.tag.clone()),
        serde_json::Value::Array(accepted_attrs),
        serde_json::Value::Array(children_json),
    ])
}

/// Scan already-separated, block-ID-keyed HTML and build container-only ASTs & signatures.
fn scan_navigation_containers(
    keyed_html: &str,
    carriers: &SourceCarriersInput,
) -> Result<NavContainersResult> {
    struct NavFrame {
        tag: String,
        container_id: Option<usize>,
        ast_node: Option<AstElem>,
    }

    struct NavVisitor<'c> {
        carriers: &'c SourceCarriersInput,
        stack: Vec<NavFrame>,
        body_depth: usize,
        nav_depth: usize,
        svg_depth: usize,
        math_depth: usize,
        active_containers: Vec<usize>,
        scopes: Vec<String>,
        containers: Vec<ContainerEntry>,
        container_scopes: FxHashMap<usize, FxHashSet<String>>,
        coverage: FxHashMap<String, FxHashSet<usize>>,
        content_containers: FxHashSet<usize>,
        valid: bool,
    }

    impl<'c> NavVisitor<'c> {
        fn check_containment(&mut self) {
            for &cid in &self.active_containers {
                self.content_containers.insert(cid);
            }
            for identifier in &self.scopes {
                let covered: FxHashSet<usize> = self
                    .active_containers
                    .iter()
                    .copied()
                    .filter(|cid| {
                        self.container_scopes
                            .get(cid)
                            .is_some_and(|set| set.contains(identifier))
                    })
                    .collect();
                if let Some(existing) = self.coverage.get_mut(identifier) {
                    existing.retain(|cid| covered.contains(cid));
                } else {
                    self.coverage.insert(identifier.clone(), covered);
                }
            }
        }

        fn nearest_ast_mut(&mut self) -> Option<&mut AstElem> {
            self.stack
                .iter_mut()
                .rev()
                .find_map(|frame| frame.ast_node.as_mut())
        }

        fn build_elem(tag: &StartTag<'_, '_>) -> AstElem {
            let mut attrs: Vec<(String, Option<String>)> = tag
                .attrs
                .iter()
                .map(|a| {
                    (
                        a.name.as_ref().to_owned(),
                        a.value.as_deref().map(str::to_owned),
                    )
                })
                .collect();
            attrs.sort();
            AstElem {
                tag: tag.name.as_ref().to_owned(),
                attrs,
                children: Vec::new(),
            }
        }

        fn close_tag(&mut self, name: &str) {
            if self.stack.last().is_none_or(|f| f.tag != name) {
                return;
            }
            if let Some(cid) = self.stack.last().and_then(|f| f.container_id)
                && !self.content_containers.contains(&cid)
            {
                // Empty containers can still paint a border or background.
                self.check_containment();
            }

            let frame = self.stack.pop().expect("checked non-empty");
            match name {
                "body" => self.body_depth = self.body_depth.saturating_sub(1),
                "nav" => self.nav_depth = self.nav_depth.saturating_sub(1),
                "svg" => self.svg_depth = self.svg_depth.saturating_sub(1),
                "math" => self.math_depth = self.math_depth.saturating_sub(1),
                _ => {}
            }

            if let Some(cid) = frame.container_id {
                self.active_containers.pop();
                if let Some(ref elem) = frame.ast_node {
                    let sig = serde_json::to_string(&navigation_signature_value(elem))
                        .expect("signature JSON serialization cannot fail");
                    self.containers[cid].signature = sig;
                }
            }

            if let Some(elem) = frame.ast_node
                && !self.active_containers.is_empty()
                && let Some(parent) = self.nearest_ast_mut()
            {
                parent.children.push(AstChild::Elem(elem));
            }
        }
    }

    impl<'a, 'c> HtmlVisitor<'a> for NavVisitor<'c> {
        fn on_start_tag(&mut self, tag: &StartTag<'a, '_>) -> Result<()> {
            let name = tag.name.as_ref();
            let marker = tag.has_attr(&self.carriers.attribute)
                || tag.has_attr(&self.carriers.navigation_attribute);

            if let Some(id) = tag.attr(&self.carriers.navigation_attribute)
                && self.carriers.navigation_sources.contains_key(id)
            {
                if tag.attr("data-flow-source-edge") == Some("start") {
                    self.scopes.push(id.to_owned());
                } else if self.scopes.last().is_some_and(|top| top == id) {
                    self.scopes.pop();
                } else {
                    self.valid = false;
                }
            }

            let class_attr = tag.attr("class");
            let callout = name == "div" && has_class(class_attr, "flow-callout");
            let figure = name == "figure" || tag.has_attr("data-flow-canvas");
            let target_id = tag.attr("id").filter(|s| !s.is_empty());

            let is_container = !marker
                && self.body_depth > 0
                && self.nav_depth == 0
                && self.svg_depth == 0
                && self.math_depth == 0
                && (callout || figure)
                && target_id.is_some();

            let mut container_id = None;
            if is_container {
                let cid = self.containers.len();
                let ancestors = self.active_containers.clone();
                let scope_set: FxHashSet<String> = self.scopes.iter().cloned().collect();
                self.containers.push(ContainerEntry {
                    id: cid,
                    target: target_id.expect("checked Some").to_owned(),
                    carriers: self.scopes.clone(),
                    ancestors,
                    signature: String::new(),
                });
                self.container_scopes.insert(cid, scope_set);
                container_id = Some(cid);
            } else if !marker && matches!(name, "svg" | "img" | "hr" | "canvas") {
                self.check_containment();
            }

            let need_ast = !marker && (is_container || !self.active_containers.is_empty());
            let ast_node = if need_ast {
                Some(Self::build_elem(tag))
            } else {
                None
            };

            if is_void_tag(name) {
                if let Some(cid) = container_id {
                    // Self-contained void container (unlikely, handle identically to Python).
                    if let Some(ref elem) = ast_node {
                        let sig = serde_json::to_string(&navigation_signature_value(elem))
                            .expect("signature JSON serialization cannot fail");
                        self.containers[cid].signature = sig;
                    }
                }
                if let Some(elem) = ast_node
                    && !self.active_containers.is_empty()
                    && let Some(parent) = self.nearest_ast_mut()
                {
                    parent.children.push(AstChild::Elem(elem));
                }
                return Ok(());
            }

            if let Some(cid) = container_id {
                self.active_containers.push(cid);
            }
            self.stack.push(NavFrame {
                tag: name.to_owned(),
                container_id,
                ast_node,
            });
            match name {
                "body" => self.body_depth += 1,
                "nav" => self.nav_depth += 1,
                "svg" => self.svg_depth += 1,
                "math" => self.math_depth += 1,
                _ => {}
            }

            if tag.self_closing {
                self.close_tag(name);
            }
            Ok(())
        }

        fn on_end_tag(&mut self, name: &str, _start: usize, _end: usize) -> Result<()> {
            self.close_tag(name);
            Ok(())
        }

        fn on_text(&mut self, text: Cow<'a, str>, _start: usize, _end: usize) -> Result<()> {
            if text.chars().any(|ch| !is_py_whitespace(ch)) {
                self.check_containment();
            }
            if !self.active_containers.is_empty()
                && let Some(parent) = self.nearest_ast_mut()
            {
                if let Some(AstChild::Text(prev)) = parent.children.last_mut() {
                    prev.push_str(text.as_ref());
                } else {
                    parent.children.push(AstChild::Text(text.into_owned()));
                }
            }
            Ok(())
        }
    }

    let mut visitor = NavVisitor {
        carriers,
        stack: Vec::with_capacity(32),
        body_depth: 0,
        nav_depth: 0,
        svg_depth: 0,
        math_depth: 0,
        active_containers: Vec::new(),
        scopes: Vec::new(),
        containers: Vec::new(),
        container_scopes: FxHashMap::default(),
        coverage: FxHashMap::default(),
        content_containers: FxHashSet::default(),
        valid: true,
    };
    scan_html(keyed_html, true, &mut visitor)?;

    // Finalize any unclosed containers at EOF so signatures match Python.
    while let Some(frame) = visitor.stack.pop() {
        if let Some(cid) = frame.container_id {
            visitor.active_containers.pop();
            if let Some(ref elem) = frame.ast_node {
                visitor.containers[cid].signature =
                    serde_json::to_string(&navigation_signature_value(elem))
                        .expect("signature JSON serialization cannot fail");
            }
        }
        if let Some(elem) = frame.ast_node
            && !visitor.active_containers.is_empty()
            && let Some(parent) = visitor.nearest_ast_mut()
        {
            parent.children.push(AstChild::Elem(elem));
        }
    }

    Ok(NavContainersResult {
        valid: visitor.valid,
        unclosed_scopes: !visitor.scopes.is_empty(),
        containers: visitor.containers,
        coverage: visitor.coverage,
    })
}

fn navigation_mapping_keyed(
    baseline_keyed: &str,
    annotated_keyed: &str,
    carriers: &SourceCarriersInput,
) -> Result<Vec<SourceNavigationEntry>> {
    if carriers.navigation_sources.is_empty() {
        return Ok(Vec::new());
    }
    let accepted = scan_navigation_containers(baseline_keyed, carriers)?;
    let mapped = scan_navigation_containers(annotated_keyed, carriers)?;
    if !mapped.valid || mapped.unclosed_scopes {
        return Ok(Vec::new());
    }

    let complete = accepted.containers.len() == mapped.containers.len()
        && accepted
            .containers
            .iter()
            .zip(mapped.containers.iter())
            .all(|(a, b)| a.signature == b.signature);

    // O(C) lookup map when `complete == false`: signature -> Some(unique_idx) | None (duplicate).
    let unique_before: FxHashMap<&str, Option<usize>> = if complete {
        FxHashMap::default()
    } else {
        let mut map: FxHashMap<&str, Option<usize>> =
            FxHashMap::with_capacity_and_hasher(accepted.containers.len(), Default::default());
        for (i, c) in accepted.containers.iter().enumerate() {
            map.entry(c.signature.as_str())
                .and_modify(|slot| *slot = None)
                .or_insert(Some(i));
        }
        map
    };

    struct Candidate<'a> {
        container_id: usize,
        ancestors: &'a [usize],
        target: &'a str,
    }

    // Preserve first-seen insertion order of navigation identifiers (matching Python dict).
    let mut candidate_order: Vec<&str> = Vec::new();
    let mut candidates: FxHashMap<&str, Vec<Candidate<'_>>> = FxHashMap::default();

    for (number, container) in mapped.containers.iter().enumerate() {
        let target: Option<&str> = if complete {
            Some(accepted.containers[number].target.as_str())
        } else {
            unique_before
                .get(container.signature.as_str())
                .and_then(|opt| *opt)
                .map(|idx| accepted.containers[idx].target.as_str())
        };
        let Some(target) = target else {
            continue;
        };
        for identifier in &container.carriers {
            if mapped
                .coverage
                .get(identifier)
                .is_some_and(|cov| cov.contains(&container.id))
            {
                let id_str = identifier.as_str();
                if !candidates.contains_key(id_str) {
                    candidate_order.push(id_str);
                }
                candidates.entry(id_str).or_default().push(Candidate {
                    container_id: container.id,
                    ancestors: &container.ancestors,
                    target,
                });
            }
        }
    }

    let mut result = Vec::with_capacity(candidate_order.len());
    for identifier in candidate_order {
        let entries = &candidates[identifier];
        let mut ancestors: FxHashSet<usize> = FxHashSet::default();
        for entry in entries {
            for &anc in entry.ancestors {
                ancestors.insert(anc);
            }
        }
        let mut preferred: Vec<&Candidate<'_>> = entries
            .iter()
            .filter(|entry| !ancestors.contains(&entry.container_id))
            .collect();
        if preferred.len() == 1
            && let Some(src) = carriers.navigation_sources.get(identifier)
        {
            let chosen = preferred.pop().expect("len == 1");
            result.push(SourceNavigationEntry {
                path: src.path.clone(),
                source_hash: src.source_hash.clone(),
                start: src.start,
                end: src.end,
                kind: src.kind.clone(),
                target: chosen.target.to_owned(),
                section: None,
            });
        }
    }

    Ok(result)
}

fn passage_signature<'a>(key: &'a str, text: &'a str) -> (&'a str, &'a str) {
    let prefix = key.rsplit_once('-').map(|(head, _)| head).unwrap_or(key);
    (prefix, text)
}

/// Normalize (if needed) and extract verified block source ranges and navigation containers
/// in a single coordinated pipeline (`SourceCarriers.normalize` + `SourceCarriers.extract`).
pub fn extract_source_map(
    baseline_html: &str,
    annotated_html: &str,
    carriers: &SourceCarriersInput,
    annotated_normalized_flag: bool,
) -> Result<SourceMapExtractionResult> {
    let annotated_norm: Cow<'_, str> = if annotated_normalized_flag || carriers.annotated_normalized
    {
        Cow::Borrowed(annotated_html)
    } else {
        Cow::Owned(normalize_carrier_content(
            annotated_html,
            &carriers.attribute,
        )?)
    };

    // Separate assets + assign block IDs ONCE for baseline and ONCE for annotated.
    let (baseline_sep, _) = separate_assets(baseline_html)?;
    let baseline_keyed = assign_block_ids(&baseline_sep)?;

    let (annotated_sep, _) = separate_assets(annotated_norm.as_ref())?;
    let annotated_keyed = assign_block_ids(&annotated_sep)?;

    let navigation = navigation_mapping_keyed(&baseline_keyed, &annotated_keyed, carriers)?;

    let carrier_out =
        extract_carrier_passages(&annotated_keyed, &carriers.attribute, &carriers.ranges)?;
    if !carrier_out.valid || carrier_out.unclosed {
        return Ok(SourceMapExtractionResult {
            source_map_status: "unmapped".to_owned(),
            complete: false,
            verified: false,
            source_map: BTreeMap::new(),
            source_navigation_map: navigation,
        });
    }

    let accepted = extract_passages(&baseline_keyed, None, "source-map")?;
    let original: FxHashMap<&str, &str> = accepted
        .iter()
        .map(|p| (p.key.as_str(), p.text.as_str()))
        .collect();

    let before: Vec<(&str, &str)> = accepted
        .iter()
        .map(|p| passage_signature(&p.key, &p.text))
        .collect();
    let after: Vec<(&str, &str)> = carrier_out
        .passages
        .iter()
        .map(|p| passage_signature(&p.key, &p.text))
        .collect();

    let complete = before == after;
    let keep: Vec<bool> = if complete {
        carrier_out
            .passages
            .iter()
            .map(|part| {
                part.source_ranges.as_ref().is_some_and(|r| !r.is_empty())
                    && original.get(part.key.as_str()) == Some(&part.text.as_str())
            })
            .collect()
    } else {
        let mut counts: FxHashMap<(&str, &str), usize> = FxHashMap::default();
        for &sig in before.iter().chain(after.iter()) {
            *counts.entry(sig).or_insert(0) += 1;
        }
        carrier_out
            .passages
            .iter()
            .map(|part| {
                part.source_ranges.as_ref().is_some_and(|r| !r.is_empty())
                    && original.get(part.key.as_str()) == Some(&part.text.as_str())
                    && counts.get(&passage_signature(&part.key, &part.text)) == Some(&2)
            })
            .collect()
    };

    let mut source_map: BTreeMap<String, SourceMapBlockEntry> = BTreeMap::new();
    for (part, include) in carrier_out.passages.into_iter().zip(keep) {
        if !include {
            continue;
        }
        if let Some(ranges) = part.source_ranges {
            source_map.insert(
                part.key,
                SourceMapBlockEntry {
                    text: part.text,
                    ranges,
                },
            );
        }
    }

    let verified = !source_map.is_empty();
    let source_map_status = if complete {
        "verified"
    } else if verified {
        "partial"
    } else {
        "unmapped"
    };

    Ok(SourceMapExtractionResult {
        source_map_status: source_map_status.to_owned(),
        complete,
        verified,
        source_map,
        source_navigation_map: navigation,
    })
}
