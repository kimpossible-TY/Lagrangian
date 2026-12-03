//! Shared Unicode whitespace, HTML escaping, hashing, and element helpers.

use std::borrow::Cow;

use sha2::{Digest, Sha256};

/// HTML void elements matching Flow Reader's exact `MathHtmlEmbedding.VOID` set.
pub(crate) const VOID_ELEMENTS: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source",
    "track", "wbr",
];

/// Return whether `tag` (already ASCII-lowercased) is an HTML void element.
#[inline]
pub(crate) fn is_void_tag(tag: &str) -> bool {
    VOID_ELEMENTS.contains(&tag)
}

/// Match Python's `str.isspace()` across all Unicode scalar values.
///
/// Rust's `char::is_whitespace` covers Unicode `White_Space` (including NBSP `\u{00a0}`),
/// while Python's `str.isspace()` additionally includes the four ASCII separator controls
/// `\u{001c}`..=`\u{001f}`.
#[inline]
pub(crate) fn is_py_whitespace(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '\u{001c}'..='\u{001f}')
}

/// Collapse runs of Python whitespace to single ASCII spaces and strip ends (`" ".join(s.split())`).
pub(crate) fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;
    for ch in text.chars() {
        if is_py_whitespace(ch) {
            if !out.is_empty() {
                pending_space = true;
            }
        } else {
            if pending_space {
                out.push(' ');
                pending_space = false;
            }
            out.push(ch);
        }
    }
    out
}

/// Collapse whitespace while returning the raw Unicode char offset of every output character.
///
/// Mirrors `flow_reader.document.passages.normalized_offsets(text, smart_quotes)`.
/// Interior collapsed spaces map to the offset of the first whitespace character in the run.
pub(crate) fn normalized_offsets(text: &str, smart_quotes: bool) -> (String, Vec<usize>) {
    let mut out = String::with_capacity(text.len());
    let mut offsets = Vec::with_capacity(text.len().min(4096));
    let mut pending: Option<usize> = None;

    for (offset, ch) in text.chars().enumerate() {
        if is_py_whitespace(ch) {
            if !out.is_empty() && pending.is_none() {
                pending = Some(offset);
            }
            continue;
        }
        if let Some(space_offset) = pending.take() {
            out.push(' ');
            offsets.push(space_offset);
        }
        let mapped = if smart_quotes {
            match ch {
                '\u{2018}' | '\u{2019}' => '\'',
                '\u{201c}' | '\u{201d}' => '"',
                other => other,
            }
        } else {
            ch
        };
        out.push(mapped);
        offsets.push(offset);
    }

    (out, offsets)
}

/// Return whether a whitespace-delimited `class` attribute contains `target`.
#[inline]
pub(crate) fn has_class(class_attr: Option<&str>, target: &str) -> bool {
    let Some(value) = class_attr else {
        return false;
    };
    value.split(is_py_whitespace).any(|token| token == target)
}

/// Escape an HTML attribute value identically to Python's `html.escape(s, quote=True)`.
pub(crate) fn escape_html_attr(value: &str) -> Cow<'_, str> {
    let needs_escape = value
        .as_bytes()
        .iter()
        .any(|&b| matches!(b, b'&' | b'<' | b'>' | b'"' | b'\''));
    if !needs_escape {
        return Cow::Borrowed(value);
    }
    let mut out = String::with_capacity(value.len() + 16);
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#x27;"),
            other => out.push(other),
        }
    }
    Cow::Owned(out)
}

/// Decode HTML5 character references with a zero-allocation fast path when `&` is absent.
#[inline]
pub(crate) fn decode_html_entities(value: &str) -> Cow<'_, str> {
    if memchr::memchr(b'&', value.as_bytes()).is_none() {
        return Cow::Borrowed(value);
    }
    html_escape::decode_html_entities(value)
}

/// Compute lowercase hex SHA-256 of `bytes`.
/// Compute the lower-case SHA-256 digest used by Reader source and content identities.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Return whether `s` is ASCII lowercase already.
#[inline]
pub(crate) fn to_ascii_lowercase_cow(s: &str) -> Cow<'_, str> {
    if s.bytes().any(|b| b.is_ascii_uppercase()) {
        Cow::Owned(s.to_ascii_lowercase())
    } else {
        Cow::Borrowed(s)
    }
}

/// Parse native heading (`h1`..`h6`) or ARIA heading (`role="heading"` + positive `aria-level`).
pub(crate) fn heading_level(
    tag: &str,
    role: Option<&str>,
    aria_level: Option<&str>,
) -> Option<usize> {
    match tag {
        "h1" => return Some(1),
        "h2" => return Some(2),
        "h3" => return Some(3),
        "h4" => return Some(4),
        "h5" => return Some(5),
        "h6" => return Some(6),
        _ => {}
    }
    if role == Some("heading")
        && let Some(level) = aria_level
    {
        let bytes = level.as_bytes();
        if !bytes.is_empty()
            && matches!(bytes[0], b'1'..=b'9')
            && bytes[1..].iter().all(u8::is_ascii_digit)
        {
            return level.parse::<usize>().ok();
        }
    }
    None
}
