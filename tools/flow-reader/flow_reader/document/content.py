"""Normalize embedded SVG assets without altering the document's anchor names."""

from html import escape
from html.parser import HTMLParser
import re
from xml.etree import ElementTree as ET


ET.register_namespace("", "http://www.w3.org/2000/svg")
ET.register_namespace("xlink", "http://www.w3.org/1999/xlink")


class MathHtmlEmbedding(HTMLParser):
    """Place HTML phrasing content in MathML token integration points.

    Typst currently emits footnote `sup` nodes directly into MathML rows. An
    HTML5 browser then exits the math namespace, turning subsequent fractions
    and scripts into plain text. Repair the boundary before HTML parsing.
    """

    TOKENS = {"mi", "mo", "mn", "ms", "mtext"}
    MATH = TOKENS | {"math", "mrow", "mfrac", "msqrt", "mroot", "mstyle", "merror",
                     "mpadded", "mphantom", "mfenced", "menclose", "msub", "msup",
                     "msubsup", "munder", "mover", "munderover", "mmultiscripts",
                     "mprescripts", "none", "mtable", "mtr", "mlabeledtr", "mtd",
                     "maligngroup", "malignmark", "mspace", "semantics", "annotation",
                     "annotation-xml"}
    VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link",
            "meta", "param", "source", "track", "wbr"}
    PHRASING = {"a", "span", "sup", "sub", "em", "strong", "mark", "code", "br",
                "img", "svg", "i", "b", "small", "s", "u", "q", "abbr", "time"}

    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.stack = []
        self.output = []

    def start(self, tag, self_closing, attrs):
        parent, namespace, _ = self.stack[-1][:3] if self.stack else (None, "html", False)
        in_math = namespace == "math" and parent not in self.TOKENS
        wrapped = in_math and tag not in self.MATH
        if wrapped and tag not in self.PHRASING:
            raise ValueError(f"Non-phrasing <{tag}> inside MathML requires a reader adapter")
        child_namespace = "math" if tag == "math" or (in_math and not wrapped) else "html"
        if namespace == "svg" or tag == "svg":
            child_namespace = "svg"
        if wrapped:
            self.output.append("<mtext>")
        source = self.get_starttag_text()
        attributes = dict(attrs)
        # Unknown custom math tags can make Typst export their nested show-rule
        # content in text mode. Its mrow integration preserves that content;
        # promote only the Reader's explicitly tagged cancellation afterward.
        cancellation = (in_math and tag == "mrow" and attributes.get("data-flow-cancel") in {
            "updiagonalstrike", "downdiagonalstrike", "updiagonalstrike downdiagonalstrike"
        } and attributes.get("notation") == attributes.get("data-flow-cancel"))
        if cancellation:
            source = re.sub(r"^<mrow\b", "<menclose", source, count=1, flags=re.I)
        overline = in_math and tag == "mrow" and attributes.get("data-flow-overline") == "true"
        if overline:
            # Use an explicitly stretchy spacing macron. A combining accent
            # can remain a short, zero-advance glyph in MathJax instead of
            # spanning the complete mathematical body.
            source = re.sub(r"^<mrow\b", "<mover", source, count=1, flags=re.I)
            if self_closing:
                source = re.sub(r"/\s*>$", ">", source)
                source += '<mrow></mrow><mo stretchy="true">¯</mo></mover>'
            else:
                source += "<mrow>"
        self.output.append(source)
        if self_closing or tag in self.VOID:
            if wrapped:
                self.output.append("</mtext>")
        else:
            # HTMLParser lowercases tag names, but a later SVG extraction is
            # parsed as XML. Keep the source spelling for clipPath, gradients,
            # filters, and other case-sensitive SVG closing tags.
            spelling = (re.match(r"<\s*([^\s/>]+)", source)[1] if child_namespace == "svg"
                        else "menclose" if cancellation else "mover" if overline else tag)
            self.stack.append((tag, child_namespace, wrapped, spelling, overline))

    def handle_starttag(self, tag, attrs):
        self.start(tag, False, attrs)

    def handle_startendtag(self, tag, attrs):
        self.start(tag, True, attrs)

    def handle_endtag(self, tag):
        if self.stack and self.stack[-1][0] == tag:
            _, namespace, wrapped, spelling, overline = self.stack.pop()
            if overline:
                self.output.append('</mrow><mo stretchy="true">¯</mo>')
            self.output.append(f"</{spelling}>")
            if wrapped:
                self.output.append("</mtext>")
        else:
            self.output.append(f"</{tag}>")

    def handle_data(self, data):
        self.output.append(data)

    def handle_entityref(self, name):
        self.output.append(f"&{name};")

    def handle_charref(self, name):
        self.output.append(f"&#{name};")

    def handle_comment(self, data):
        self.output.append(f"<!--{data}-->")

    def handle_decl(self, decl):
        self.output.append(f"<!{decl}>")


def normalize_math_html(source: str) -> str:
    parser = MathHtmlEmbedding()
    parser.feed(source)
    return unwrap_label_wrappers("".join(parser.output))


class SvgRanges(HTMLParser):
    def __init__(self, source: str) -> None:
        super().__init__()
        self.source = source
        self.offsets = [0]
        self.offsets.extend(match.end() for match in re.finditer("\n", source))
        self.depth = 0
        self.start = 0
        self.ranges: list[tuple[int, int]] = []

    def source_offset(self) -> int:
        row, column = self.getpos()
        return self.offsets[row - 1] + column

    def handle_starttag(self, tag, attrs):
        if tag == "svg":
            if self.depth == 0:
                self.start = self.source_offset()
            self.depth += 1

    def handle_endtag(self, tag):
        if tag == "svg":
            self.depth -= 1
            if self.depth == 0:
                self.ranges.append((self.start, self.source.index(">", self.source_offset()) + 1))

    def handle_startendtag(self, tag, attrs):
        if tag == "svg" and self.depth == 0:
            self.ranges.append((self.source_offset(), self.source_offset() + len(self.get_starttag_text())))


def namespace_svg_ids(source: str, prefix: str = "flow-svg") -> str:
    """Scope repeated glyph and clip definitions to their containing SVG.

    Typst emits self-contained SVG islands whose internal IDs can repeat in an
    HTML document. Prefix both definitions and references; leave links to
    external document anchors alone. SVG parsing retains case-sensitive names.
    """
    parser = SvgRanges(source)
    parser.feed(source)
    pieces = []
    previous = 0
    for number, (start, end) in enumerate(parser.ranges):
        pieces.append(source[previous:start])
        root = ET.fromstring(source[start:end])
        ids = {node.attrib["id"]: f"{prefix}-{number}-{node.attrib['id']}"
               for node in root.iter() if "id" in node.attrib}
        for node in root.iter():
            for key, value in list(node.attrib.items()):
                if key == "id":
                    node.set(key, ids[value])
                elif key in ("href", "{http://www.w3.org/1999/xlink}href"):
                    if value.startswith("#") and value[1:] in ids:
                        node.set(key, "#" + ids[value[1:]])
                else:
                    node.set(key, re.sub(
                        r"url\(\s*(['\"]?)#([^)'\"\s]+)\1\s*\)",
                        lambda match: f"url(#{ids[match[2]]})" if match[2] in ids else match[0],
                        value,
                    ))
        pieces.append(ET.tostring(root, encoding="unicode"))
        previous = end
    pieces.append(source[previous:])
    return "".join(pieces)


class LabelWrappers(SvgRanges):
    """Find label-only wrappers in one bottom-up pass without reserializing contents."""

    ALLOWED_ATTRS = frozenset({"data-flow-label", "id"})

    def __init__(self, source):
        super().__init__(source)
        self.stack = []
        self.deletions = []
        self._targets = []
        self._target_ids = set()

    def handle_starttag(self, tag, attrs):
        start = self.source_offset()
        raw = self.get_starttag_text()
        node = {
            "tag": tag,
            "attrs": dict(attrs),
            "start": start,
            "end": start + len(raw),
            "close_start": None,
            "close_end": None,
            "children": [],
            "text": False,
            "additions": [],
            "unwrapped": False,
        }
        node["target"] = node
        if self.stack:
            self.stack[-1]["children"].append(node)
        if tag not in MathHtmlEmbedding.VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in MathHtmlEmbedding.VOID:
            self.stack.pop()

    def handle_data(self, data):
        if self.stack and data.strip():
            self.stack[-1]["text"] = True

    def handle_comment(self, data):
        if self.stack:
            self.stack[-1]["text"] = True

    def handle_entityref(self, name):
        if self.stack:
            self.stack[-1]["text"] = True

    handle_charref = handle_entityref

    def _can_unwrap(self, node):
        attrs = node["attrs"]
        return (
            node["tag"] == "div"
            and not node["unwrapped"]
            and node["close_start"] is not None
            and "data-flow-label" in attrs
            and not (attrs.keys() - self.ALLOWED_ATTRS)
            and not node["text"]
            and len(node["children"]) == 1
        )

    def _transfer(self, wrapper, target):
        attrs = wrapper["attrs"]
        target_attrs = target["attrs"]
        for name in ("data-flow-label", "id"):
            if name in attrs and name not in target_attrs:
                target_attrs[name] = attrs[name]
                target["additions"].append(f' {name}="{escape(attrs[name] or "", quote=True)}"')
        wrapper["unwrapped"] = True
        self.deletions.append((wrapper["start"], wrapper["end"], ""))
        self.deletions.append((wrapper["close_start"], wrapper["close_end"], ""))

    def handle_endtag(self, tag):
        if not self.stack or self.stack[-1]["tag"] != tag:
            return
        node = self.stack.pop()
        close_start = self.source_offset()
        node["close_start"] = close_start
        node["close_end"] = self.source.index(">", close_start) + 1
        if not self._can_unwrap(node):
            return
        target = node["children"][0]["target"]
        self._transfer(node, target)
        while self._can_unwrap(target):
            next_target = target["children"][0]["target"]
            target["additions"].clear()
            self._transfer(target, next_target)
            target = next_target
        node["target"] = target
        target_id = id(target)
        if target_id not in self._target_ids:
            self._target_ids.add(target_id)
            self._targets.append(target)

    @property
    def edits(self):
        result = list(self.deletions)
        for target in self._targets:
            if target["unwrapped"] or not target["additions"]:
                continue
            insert = target["end"] - 1
            if self.source[insert - 1:insert] == "/":
                insert -= 1
            result.append((insert, insert, "".join(target["additions"])))
        return result


def unwrap_label_wrappers(source: str) -> str:
    parser = LabelWrappers(source)
    parser.feed(source)
    edits = parser.edits
    if not edits:
        return source
    pieces = []
    previous = 0
    for start, end, replacement in sorted(edits):
        pieces.append(source[previous:start])
        if replacement:
            pieces.append(replacement)
        previous = end
    pieces.append(source[previous:])
    return "".join(pieces)
