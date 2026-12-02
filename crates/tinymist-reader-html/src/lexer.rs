//! Byte-offset-preserving HTML5-lexical scanner matching Python `html.parser.HTMLParser`.

use std::borrow::Cow;

use anyhow::Result;

use crate::text::{decode_html_entities, to_ascii_lowercase_cow};

/// A single parsed HTML attribute with lowercased name and optional decoded value.
#[derive(Debug, Clone)]
pub(crate) struct Attr<'a> {
    /// ASCII-lowercased attribute name.
    pub name: Cow<'a, str>,
    /// Decoded attribute value, or `None` for boolean attributes without `=`.
    pub value: Option<Cow<'a, str>>,
}

/// A parsed HTML opening or self-closing tag with exact source byte span.
#[derive(Debug)]
pub(crate) struct StartTag<'a, 'b> {
    /// ASCII-lowercased tag name.
    pub name: Cow<'a, str>,
    /// Exact original-case tag name from source (preserved for SVG closing tags).
    pub raw_name: &'a str,
    /// Exact raw tag slice `&source[start..end]`.
    pub raw: &'a str,
    /// UTF-8 start byte offset in source.
    pub start: usize,
    /// UTF-8 end byte offset in source (exclusive, right after `>`).
    pub end: usize,
    /// Whether the tag ended with `/>`.
    pub self_closing: bool,
    /// Attributes in source order (may contain duplicates; `attr()` uses last-wins).
    pub attrs: &'b [Attr<'a>],
}

impl<'a, 'b> StartTag<'a, 'b> {
    /// Return the value of the last attribute named `key` (matching Python `dict(attrs).get(key)`).
    #[inline]
    pub(crate) fn attr(&self, key: &str) -> Option<&str> {
        self.attrs
            .iter()
            .rev()
            .find(|a| a.name.as_ref() == key)
            .and_then(|a| a.value.as_deref())
    }

    /// Return whether an attribute named `key` is present (even as a boolean attribute).
    #[inline]
    pub(crate) fn has_attr(&self, key: &str) -> bool {
        self.attrs.iter().any(|a| a.name.as_ref() == key)
    }

    /// Return `Some(value_option)` for the last attribute named `key`, or `None` if absent.
    #[inline]
    pub(crate) fn attr_entry(&self, key: &str) -> Option<Option<&str>> {
        self.attrs
            .iter()
            .rev()
            .find(|a| a.name.as_ref() == key)
            .map(|a| a.value.as_deref())
    }
}

/// Event callback interface for streaming HTML scanning.
pub(crate) trait HtmlVisitor<'a> {
    /// Called on `<tag ...>` or `<tag .../>`.
    fn on_start_tag(&mut self, _tag: &StartTag<'a, '_>) -> Result<()> {
        Ok(())
    }

    /// Called on `</tag>`.
    fn on_end_tag(&mut self, _name: &str, _start: usize, _end: usize) -> Result<()> {
        Ok(())
    }

    /// Called on character data (entity-decoded if `convert_charrefs` is true and not in CDATA).
    fn on_text(&mut self, _text: Cow<'a, str>, _start: usize, _end: usize) -> Result<()> {
        Ok(())
    }

    /// Called on `<!-- ... -->` with `data` being the slice inside the delimiters.
    fn on_comment(&mut self, _data: &'a str, _start: usize, _end: usize) -> Result<()> {
        Ok(())
    }

    /// Called on `<!...>` declarations (e.g. `<!DOCTYPE html>`) with `data` inside `<!` and `>`.
    fn on_decl(&mut self, _data: &'a str, _start: usize, _end: usize) -> Result<()> {
        Ok(())
    }

    /// Called on `<?...>` processing instructions with `raw` being `&source[start..end]`.
    fn on_pi(&mut self, _raw: &'a str, _start: usize, _end: usize) -> Result<()> {
        Ok(())
    }
}

#[inline]
fn is_html_space(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | b'\x0c')
}

#[inline]
fn is_cdata_element(tag: &str) -> bool {
    matches!(
        tag,
        "script" | "style" | "xmp" | "iframe" | "noembed" | "noframes"
    )
}

#[inline]
fn is_rcdata_element(tag: &str) -> bool {
    matches!(tag, "textarea" | "title")
}

/// Scan `source` with exact UTF-8 byte offsets and zero per-tag Vec allocations.
pub(crate) fn scan_html<'a, V: HtmlVisitor<'a>>(
    source: &'a str,
    convert_charrefs: bool,
    visitor: &mut V,
) -> Result<()> {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut pos = 0;
    let mut attr_buf: Vec<Attr<'a>> = Vec::with_capacity(16);

    while pos < len {
        let Some(rel_lt) = memchr::memchr(b'<', &bytes[pos..]) else {
            emit_text(source, pos, len, convert_charrefs, visitor)?;
            break;
        };
        let lt = pos + rel_lt;
        if lt > pos {
            emit_text(source, pos, lt, convert_charrefs, visitor)?;
        }

        if lt + 1 >= len {
            emit_text(source, lt, len, convert_charrefs, visitor)?;
            break;
        }

        let next = bytes[lt + 1];
        if next.is_ascii_alphabetic() {
            if let Some((tag_end, self_closing, raw_name)) =
                parse_start_tag(source, lt, &mut attr_buf)
            {
                let name = to_ascii_lowercase_cow(raw_name);
                let cdata = !self_closing && is_cdata_element(name.as_ref());
                let rcdata = !self_closing && !cdata && is_rcdata_element(name.as_ref());
                let raw_tag_kind = if cdata || rcdata {
                    Some(name.clone())
                } else {
                    None
                };

                {
                    let start_tag = StartTag {
                        name,
                        raw_name,
                        raw: &source[lt..tag_end],
                        start: lt,
                        end: tag_end,
                        self_closing,
                        attrs: &attr_buf,
                    };
                    visitor.on_start_tag(&start_tag)?;
                }

                pos = tag_end;
                if let Some(close_name) = raw_tag_kind {
                    let end_tag_pos = find_raw_end_tag(source, pos, close_name.as_ref());
                    let text_end = end_tag_pos.unwrap_or(len);
                    if text_end > pos {
                        let decode = rcdata && convert_charrefs;
                        emit_text(source, pos, text_end, decode, visitor)?;
                    }
                    pos = text_end;
                }
                continue;
            }
            // Unclosed start tag at EOF: treat `<` as text.
            emit_text(source, lt, lt + 1, convert_charrefs, visitor)?;
            pos = lt + 1;
        } else if next == b'/' {
            if let Some((end_pos, raw_name)) = parse_end_tag(source, lt) {
                let name = to_ascii_lowercase_cow(raw_name);
                visitor.on_end_tag(name.as_ref(), lt, end_pos)?;
                pos = end_pos;
            } else if let Some(rel_gt) = memchr::memchr(b'>', &bytes[lt + 2..]) {
                // Bogus end tag (`</>` or `</123>`): HTMLParser treats as comment.
                let end_pos = lt + 2 + rel_gt + 1;
                visitor.on_comment(&source[lt + 2..end_pos - 1], lt, end_pos)?;
                pos = end_pos;
            } else {
                emit_text(source, lt, len, convert_charrefs, visitor)?;
                break;
            }
        } else if next == b'!' {
            if bytes[lt..].starts_with(b"<!--") {
                if let Some(end_pos) = find_comment_end(bytes, lt + 4) {
                    let data_end = end_pos - 3;
                    visitor.on_comment(&source[lt + 4..data_end], lt, end_pos)?;
                    pos = end_pos;
                } else {
                    visitor.on_comment(&source[lt + 4..], lt, len)?;
                    break;
                }
            } else if let Some(end_pos) = find_decl_end(bytes, lt + 2) {
                visitor.on_decl(&source[lt + 2..end_pos - 1], lt, end_pos)?;
                pos = end_pos;
            } else {
                emit_text(source, lt, len, convert_charrefs, visitor)?;
                break;
            }
        } else if next == b'?' {
            if let Some(rel_gt) = memchr::memchr(b'>', &bytes[lt + 2..]) {
                let end_pos = lt + 2 + rel_gt + 1;
                visitor.on_pi(&source[lt..end_pos], lt, end_pos)?;
                pos = end_pos;
            } else {
                emit_text(source, lt, len, convert_charrefs, visitor)?;
                break;
            }
        } else {
            emit_text(source, lt, lt + 1, convert_charrefs, visitor)?;
            pos = lt + 1;
        }
    }

    Ok(())
}

#[inline]
fn emit_text<'a, V: HtmlVisitor<'a>>(
    source: &'a str,
    start: usize,
    end: usize,
    convert_charrefs: bool,
    visitor: &mut V,
) -> Result<()> {
    let raw = &source[start..end];
    let text = if convert_charrefs {
        decode_html_entities(raw)
    } else {
        Cow::Borrowed(raw)
    };
    visitor.on_text(text, start, end)
}

fn find_comment_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut pos = start;
    while pos + 2 < bytes.len() {
        let rel = memchr::memchr(b'-', &bytes[pos..])?;
        let idx = pos + rel;
        if idx + 2 < bytes.len() && bytes[idx + 1] == b'-' && bytes[idx + 2] == b'>' {
            return Some(idx + 3);
        }
        pos = idx + 1;
    }
    None
}

fn find_decl_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut pos = start;
    let mut quote: Option<u8> = None;
    while pos < bytes.len() {
        let b = bytes[pos];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == b'>' {
            return Some(pos + 1);
        }
        pos += 1;
    }
    None
}

fn parse_end_tag(source: &str, lt: usize) -> Option<(usize, &str)> {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut pos = lt + 2;
    while pos < len && is_html_space(bytes[pos]) {
        pos += 1;
    }
    if pos >= len || !bytes[pos].is_ascii_alphabetic() {
        return None;
    }
    let name_start = pos;
    while pos < len && !is_html_space(bytes[pos]) && bytes[pos] != b'>' && bytes[pos] != b'/' {
        pos += 1;
    }
    let name_end = pos;
    let rel_gt = memchr::memchr(b'>', &bytes[pos..])?;
    Some((pos + rel_gt + 1, &source[name_start..name_end]))
}

fn find_raw_end_tag(source: &str, start: usize, tag_lower: &str) -> Option<usize> {
    let bytes = source.as_bytes();
    let tag_len = tag_lower.len();
    let mut pos = start;
    while pos < bytes.len() {
        let rel = memchr::memchr(b'<', &bytes[pos..])?;
        let idx = pos + rel;
        if idx + 2 + tag_len < bytes.len() && bytes[idx + 1] == b'/' {
            let candidate = &source[idx + 2..idx + 2 + tag_len];
            if candidate.eq_ignore_ascii_case(tag_lower) {
                let after = bytes[idx + 2 + tag_len];
                if is_html_space(after) || after == b'>' || after == b'/' {
                    return Some(idx);
                }
            }
        }
        pos = idx + 1;
    }
    None
}

fn parse_start_tag<'a>(
    source: &'a str,
    lt: usize,
    attrs: &mut Vec<Attr<'a>>,
) -> Option<(usize, bool, &'a str)> {
    attrs.clear();
    let bytes = source.as_bytes();
    let len = bytes.len();
    let name_start = lt + 1;
    let mut pos = name_start;
    while pos < len && !is_html_space(bytes[pos]) && bytes[pos] != b'>' && bytes[pos] != b'/' {
        pos += 1;
    }
    let raw_name = &source[name_start..pos];

    loop {
        while pos < len && is_html_space(bytes[pos]) {
            pos += 1;
        }
        if pos >= len {
            return None;
        }
        if bytes[pos] == b'>' {
            return Some((pos + 1, false, raw_name));
        }
        if bytes[pos] == b'/' {
            let mut probe = pos + 1;
            while probe < len && is_html_space(bytes[probe]) {
                probe += 1;
            }
            if probe < len && bytes[probe] == b'>' {
                return Some((probe + 1, true, raw_name));
            }
            pos += 1;
            continue;
        }

        let attr_start = pos;
        while pos < len && !is_html_space(bytes[pos]) && !matches!(bytes[pos], b'=' | b'>' | b'/') {
            pos += 1;
        }
        if pos == attr_start {
            pos += 1;
            continue;
        }
        let attr_name = to_ascii_lowercase_cow(&source[attr_start..pos]);

        while pos < len && is_html_space(bytes[pos]) {
            pos += 1;
        }

        let value = if pos < len && bytes[pos] == b'=' {
            pos += 1;
            while pos < len && is_html_space(bytes[pos]) {
                pos += 1;
            }
            if pos >= len {
                return None;
            }
            if bytes[pos] == b'"' || bytes[pos] == b'\'' {
                let quote = bytes[pos];
                let val_start = pos + 1;
                let rel_close = memchr::memchr(quote, &bytes[val_start..])?;
                let val_end = val_start + rel_close;
                pos = val_end + 1;
                Some(decode_html_entities(&source[val_start..val_end]))
            } else {
                let val_start = pos;
                while pos < len && !is_html_space(bytes[pos]) && bytes[pos] != b'>' {
                    pos += 1;
                }
                Some(decode_html_entities(&source[val_start..pos]))
            }
        } else {
            None
        };

        attrs.push(Attr {
            name: attr_name,
            value,
        });
    }
}
