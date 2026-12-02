//! Strict XML SVG parsing, ID namespacing, canonical canvas identity, and link inspection.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use anyhow::{Context, Result};
use regex::Regex;
use roxmltree::{Document, Node};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::text::{is_py_whitespace, sha256_hex};

const SVG_NS: &str = "http://www.w3.org/2000/svg";
const XLINK_NS: &str = "http://www.w3.org/1999/xlink";
const XML_NS: &str = "http://www.w3.org/XML/1998/namespace";

/// Matches Python's `url\(\s*(['\"]?)#([^)'\"\s]+)\1\s*\)` (matching quote pairs or unquoted).
static URL_HASH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r##"url\(\s*(?:'#([^)'"\s]+)'|"#([^)'"\s]+)"|#([^)'"\s]+))\s*\)"##)
        .expect("static SVG url(#...) regex is valid")
});

fn matched_url_target<'a>(caps: &'a regex::Captures<'a>) -> &'a str {
    caps.get(1)
        .or_else(|| caps.get(2))
        .or_else(|| caps.get(3))
        .map(|m| m.as_str())
        .unwrap_or("")
}

fn clark_name(ns: Option<&str>, local: &str) -> String {
    match ns {
        Some(uri) if !uri.is_empty() => format!("{{{uri}}}{local}"),
        _ => local.to_owned(),
    }
}

fn is_href_attr(ns: Option<&str>, local: &str) -> bool {
    local == "href" && matches!(ns, None | Some("") | Some(XLINK_NS))
}

fn default_namespace_prefix(uri: &str) -> Option<&'static str> {
    match uri {
        SVG_NS => Some(""),
        XLINK_NS => Some("xlink"),
        XML_NS => Some("xml"),
        "http://www.w3.org/1999/xhtml" => Some("html"),
        "http://www.w3.org/1999/02/22-rdf-syntax-ns#" => Some("rdf"),
        "http://schemas.xmlsoap.org/wsdl/" => Some("wsdl"),
        "http://www.w3.org/2001/XMLSchema" => Some("xs"),
        "http://www.w3.org/2001/XMLSchema-instance" => Some("xsi"),
        "http://purl.org/dc/elements/1.1/" => Some("dc"),
        _ => None,
    }
}

fn escape_xml_cdata(text: &str, out: &mut String) {
    if !text.bytes().any(|b| matches!(b, b'&' | b'<' | b'>')) {
        out.push_str(text);
        return;
    }
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            other => out.push(other),
        }
    }
}

fn escape_xml_attrib(text: &str, out: &mut String) {
    if !text
        .bytes()
        .any(|b| matches!(b, b'&' | b'<' | b'>' | b'"' | b'\r' | b'\n' | b'\t'))
    {
        out.push_str(text);
        return;
    }
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\r' => out.push_str("&#13;"),
            '\n' => out.push_str("&#10;"),
            '\t' => out.push_str("&#09;"),
            other => out.push(other),
        }
    }
}

/// Namespace internal IDs in a single `<svg>...</svg>` XML island and serialize identically to
/// Python's `xml.etree.ElementTree.tostring` with SVG default and `xlink` namespaces registered.
pub(crate) fn namespace_single_svg(svg: &str, prefix: &str, number: usize) -> Result<String> {
    let doc = Document::parse(svg).context("malformed SVG XML")?;
    let root = doc.root_element();

    let mut ids: FxHashMap<&str, String> = FxHashMap::default();
    for node in root.descendants() {
        if node.is_element()
            && let Some(id_val) = node.attribute("id")
        {
            ids.insert(id_val, format!("{prefix}-{number}-{id_val}"));
        }
    }

    // Collect namespaces in ElementTree pre-order so `ns0`, `ns1`, ... match `_namespaces`.
    let mut uri_to_prefix: FxHashMap<&str, String> = FxHashMap::default();
    fn register_uri<'a>(uri: &'a str, uri_to_prefix: &mut FxHashMap<&'a str, String>) {
        if uri_to_prefix.contains_key(uri) {
            return;
        }
        let pref = if let Some(known) = default_namespace_prefix(uri) {
            known.to_owned()
        } else {
            format!("ns{}", uri_to_prefix.len())
        };
        if pref != "xml" {
            uri_to_prefix.insert(uri, pref);
        }
    }

    for node in root.descendants() {
        if !node.is_element() {
            continue;
        }
        if let Some(uri) = node.tag_name().namespace()
            && !uri.is_empty()
        {
            register_uri(uri, &mut uri_to_prefix);
        }
        for attr in node.attributes() {
            if let Some(uri) = attr.namespace()
                && !uri.is_empty()
            {
                register_uri(uri, &mut uri_to_prefix);
            }
        }
    }

    let mut out = String::with_capacity(svg.len() + ids.len() * 16);
    serialize_et_element(root, true, &ids, &uri_to_prefix, &mut out);
    Ok(out)
}

fn format_qname(ns: Option<&str>, local: &str, uri_to_prefix: &FxHashMap<&str, String>) -> String {
    match ns {
        Some(uri) if !uri.is_empty() => {
            let prefix = if uri == XML_NS {
                "xml"
            } else {
                uri_to_prefix.get(uri).map(String::as_str).unwrap_or("")
            };
            if prefix.is_empty() {
                local.to_owned()
            } else {
                format!("{prefix}:{local}")
            }
        }
        _ => local.to_owned(),
    }
}

fn serialize_et_element(
    node: Node<'_, '_>,
    is_root: bool,
    ids: &FxHashMap<&str, String>,
    uri_to_prefix: &FxHashMap<&str, String>,
    out: &mut String,
) {
    let tag_name = format_qname(
        node.tag_name().namespace(),
        node.tag_name().name(),
        uri_to_prefix,
    );
    out.push('<');
    out.push_str(&tag_name);

    if is_root && !uri_to_prefix.is_empty() {
        let mut sorted: Vec<(&str, &str)> = uri_to_prefix
            .iter()
            .map(|(&uri, pref)| (pref.as_str(), uri))
            .collect();
        sorted.sort_by_key(|(pref, _)| *pref);
        for (pref, uri) in sorted {
            out.push_str(" xmlns");
            if !pref.is_empty() {
                out.push(':');
                out.push_str(pref);
            }
            out.push_str("=\"");
            escape_xml_attrib(uri, out);
            out.push('"');
        }
    }

    for attr in node.attributes() {
        let key = format_qname(attr.namespace(), attr.name(), uri_to_prefix);
        let raw_val = attr.value();
        let rewritten = if attr.namespace().is_none() && attr.name() == "id" {
            ids.get(raw_val).cloned()
        } else if is_href_attr(attr.namespace(), attr.name()) {
            raw_val
                .strip_prefix('#')
                .and_then(|target| ids.get(target))
                .map(|mapped| format!("#{mapped}"))
        } else if !ids.is_empty() && raw_val.contains("url(") {
            let replaced = URL_HASH_RE.replace_all(raw_val, |caps: &regex::Captures<'_>| {
                let target = matched_url_target(caps);
                if let Some(mapped) = ids.get(target) {
                    format!("url(#{mapped})")
                } else {
                    caps[0].to_owned()
                }
            });
            match replaced {
                std::borrow::Cow::Owned(s) => Some(s),
                std::borrow::Cow::Borrowed(_) => None,
            }
        } else {
            None
        };

        out.push(' ');
        out.push_str(&key);
        out.push_str("=\"");
        escape_xml_attrib(rewritten.as_deref().unwrap_or(raw_val), out);
        out.push('"');
    }

    let has_content = node
        .children()
        .any(|c| c.is_element() || (c.is_text() && !c.text().unwrap_or("").is_empty()));

    if has_content {
        out.push('>');
        for child in node.children() {
            if child.is_element() {
                serialize_et_element(child, false, ids, uri_to_prefix, out);
            } else if child.is_text()
                && let Some(t) = child.text()
            {
                escape_xml_cdata(t, out);
            }
        }
        out.push_str("</");
        out.push_str(&tag_name);
        out.push('>');
    } else {
        out.push_str(" />");
    }
}

/// Compute the canonical SHA-256 geometry identity matching `flow_reader.document.figures.geometry_identity`.
pub fn geometry_identity(svg: &str) -> Result<String> {
    let doc = Document::parse(svg).context("malformed native figure SVG XML")?;
    let root = doc.root_element();

    // `root.iter()` in ElementTree yields every element in pre-order with index `i`.
    let mut identifiers: FxHashMap<&str, String> = FxHashMap::default();
    let mut index = 0usize;
    for node in root.descendants() {
        if node.is_element() {
            if let Some(id_val) = node.attribute("id")
                && !id_val.is_empty()
            {
                identifiers.insert(id_val, format!("node-{index}"));
            }
            index += 1;
        }
    }

    let canonical = canonical_svg_value(root, &identifiers);
    let json = serde_json::to_string(&canonical)?;
    Ok(sha256_hex(json.as_bytes()))
}

fn normalize_geometry_attr(
    ns: Option<&str>,
    local: &str,
    text: &str,
    identifiers: &FxHashMap<&str, String>,
) -> String {
    if ns.is_none() && local == "id" {
        if let Some(mapped) = identifiers.get(text) {
            return mapped.clone();
        }
        return text.to_owned();
    }
    if is_href_attr(ns, local)
        && let Some(target) = text.strip_prefix('#')
    {
        let mapped = identifiers
            .get(target)
            .map(String::as_str)
            .unwrap_or(target);
        return format!("#{mapped}");
    }
    if text.contains("url(") {
        URL_HASH_RE
            .replace_all(text, |caps: &regex::Captures<'_>| {
                let target = matched_url_target(caps);
                let mapped = identifiers
                    .get(target)
                    .map(String::as_str)
                    .unwrap_or(target);
                format!("url(#{mapped})")
            })
            .into_owned()
    } else {
        text.to_owned()
    }
}

fn leading_element_text(node: Node<'_, '_>) -> String {
    // In ElementTree, `node.text` is all text before the first child element (ignoring comments/PIs).
    let mut text = String::new();
    for child in node.children() {
        if child.is_element() {
            break;
        }
        if child.is_text()
            && let Some(s) = child.text()
        {
            text.push_str(s);
        }
    }
    if text.chars().any(|ch| !is_py_whitespace(ch)) {
        text
    } else {
        String::new()
    }
}

fn canonical_svg_value(
    node: Node<'_, '_>,
    identifiers: &FxHashMap<&str, String>,
) -> serde_json::Value {
    let tag = clark_name(node.tag_name().namespace(), node.tag_name().name());

    let mut attrs_map: BTreeMap<String, String> = BTreeMap::new();
    for attr in node.attributes() {
        let key = clark_name(attr.namespace(), attr.name());
        let val = normalize_geometry_attr(attr.namespace(), attr.name(), attr.value(), identifiers);
        attrs_map.insert(key, val);
    }
    let attrs: Vec<serde_json::Value> = attrs_map
        .into_iter()
        .map(|(k, v)| serde_json::Value::Array(vec![k.into(), v.into()]))
        .collect();

    let text = leading_element_text(node);
    let children: Vec<serde_json::Value> = node
        .children()
        .filter(|c| c.is_element())
        .map(|c| canonical_svg_value(c, identifiers))
        .collect();

    serde_json::Value::Array(vec![
        tag.into(),
        serde_json::Value::Array(attrs),
        text.into(),
        serde_json::Value::Array(children),
    ])
}

/// Metadata extracted when an SVG island is eligible for asset separation.
pub(crate) struct SeparableSvgMeta {
    /// Selected root attributes in exact Python order (`width`, `height`, `style`, `class`).
    pub preserved_attrs: Vec<(&'static str, String)>,
    /// `aria-label` or default Korean alt text `"벡터 그림"`.
    pub alt: String,
}

/// Inspect a large SVG island for `separate_assets`.
///
/// Returns `Ok(None)` when the SVG contains an `{http://www.w3.org/2000/svg}a` link element
/// or an external `#anchor` reference not defined inside this SVG.
pub(crate) fn inspect_separable_svg(svg: &str) -> Result<Option<SeparableSvgMeta>> {
    let doc = Document::parse(svg).context("malformed SVG XML during asset separation")?;
    let root = doc.root_element();

    let mut ids: FxHashSet<&str> = FxHashSet::default();
    let mut has_svg_link = false;
    let mut hrefs: Vec<&str> = Vec::new();

    for node in root.descendants() {
        if !node.is_element() {
            continue;
        }
        if node.tag_name().namespace() == Some(SVG_NS) && node.tag_name().name() == "a" {
            has_svg_link = true;
            break;
        }
        if let Some(id_val) = node.attribute("id") {
            ids.insert(id_val);
        }
        for attr in node.attributes() {
            if is_href_attr(attr.namespace(), attr.name()) {
                hrefs.push(attr.value());
            }
        }
    }

    if has_svg_link {
        return Ok(None);
    }
    for value in hrefs {
        if let Some(target) = value.strip_prefix('#')
            && !ids.contains(target)
        {
            return Ok(None);
        }
    }

    let mut preserved_attrs = Vec::with_capacity(4);
    for key in ["width", "height", "style", "class"] {
        if let Some(val) = root.attribute(key)
            && !val.is_empty()
        {
            preserved_attrs.push((key, val.to_owned()));
        }
    }
    let alt = root
        .attribute("aria-label")
        .unwrap_or("벡터 그림")
        .to_owned();

    Ok(Some(SeparableSvgMeta {
        preserved_attrs,
        alt,
    }))
}
