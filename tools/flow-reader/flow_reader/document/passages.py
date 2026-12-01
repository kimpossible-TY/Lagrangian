"""Index accepted document passages for explicit selections and source navigation."""

from bisect import bisect_left
from html.parser import HTMLParser


def normalized(text):
    return " ".join(text.split())


def normalized_offsets(text, smart_quotes=False):
    result, offsets = [], []
    quotes = str.maketrans({"‘": "'", "’": "'", "“": '"', "”": '"'})
    pending = None
    for offset, character in enumerate(text):
        if character.isspace():
            if result and pending is None:
                pending = offset
            continue
        if pending is not None:
            result.append(" ")
            offsets.append(pending)
            pending = None
        result.append(character.translate(quotes) if smart_quotes else character)
        offsets.append(offset)
    return "".join(result), offsets


def map_raw_range(text, offsets, start, end, *, strip_whitespace=True):
    """Map a half-open raw char interval onto normalized text indices in O(log L)."""
    lo = bisect_left(offsets, start)
    hi = bisect_left(offsets, end)
    if strip_whitespace:
        while lo < hi and text[lo].isspace():
            lo += 1
        while hi > lo and text[hi - 1].isspace():
            hi -= 1
    return (lo, hi) if lo < hi else None


class PassageIndex(HTMLParser):
    VOID = frozenset({"area", "base", "br", "col", "embed", "hr", "img", "input",
                      "link", "meta", "param", "source", "track", "wbr"})

    def __init__(self, source, block_sections):
        super().__init__(convert_charrefs=True)
        self.stack = []
        self.active = []
        self.passages = []
        self.block_sections = block_sections
        self._equation_number_depth = None
        self._raw_equation_numbers = {}
        self._raw_lengths = {}
        self.feed(source)

    @property
    def in_equation_number(self) -> bool:
        return self._equation_number_depth is not None

    def _passage_raw_length(self, passage) -> int:
        return self._raw_lengths.get(id(passage), 0)

    def _finalize_passage(self, passage, text, offsets) -> None:
        pass

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        excluded = bool(self.stack and self.stack[-1][1]) or tag in {"svg", "script", "style", "nav"} or (
            "data-flow-targets" in attributes)
        key = attributes.get("data-reader-key")
        passage = None
        if key and not excluded:
            passage = {"key": key, "id": attributes.get("id"), "text": [],
                       "section": self.block_sections[key]}
            self.active.append(passage)
            self._raw_lengths[id(passage)] = 0
        if tag not in self.VOID:
            self.stack.append((tag, excluded, passage))
            if (not excluded and self._equation_number_depth is None
                    and "flow-equation-number" in attributes.get("class", "").split()):
                self._equation_number_depth = len(self.stack)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if not self.stack or self.stack[-1][0] != tag:
            return
        if self._equation_number_depth == len(self.stack):
            self._equation_number_depth = None
        _, _, passage = self.stack.pop()
        if passage:
            self.active.pop()
            pid = id(passage)
            self._raw_lengths.pop(pid, None)
            text, offsets = normalized_offsets("".join(passage["text"]))
            passage["text"] = text
            raw_ranges = self._raw_equation_numbers.pop(pid, [])
            equation_number_ranges = []
            for start, end in raw_ranges:
                mapped = map_raw_range(text, offsets, start, end, strip_whitespace=True)
                if mapped is not None:
                    equation_number_ranges.append(mapped)
            passage["equation_number_ranges"] = equation_number_ranges
            self._finalize_passage(passage, text, offsets)
            if passage["text"]:
                self.passages.append(passage)

    def handle_data(self, data):
        if self.active and self.stack and not self.stack[-1][1]:
            passage = self.active[-1]
            pid = id(passage)
            offset = self._raw_lengths.get(pid, 0)
            if self._equation_number_depth is not None:
                ranges = self._raw_equation_numbers.setdefault(pid, [])
                if ranges and ranges[-1][1] == offset:
                    ranges[-1][1] += len(data)
                else:
                    ranges.append([offset, offset + len(data)])
            passage["text"].append(data)
            self._raw_lengths[pid] = offset + len(data)


def _strip_boundary_surrogates(text, *, leading=False, trailing=False):
    """Strip lone UTF-16 surrogates left when stale clients slice non-BMP context."""
    start, end = 0, len(text)
    if leading:
        while start < end and 0xD800 <= ord(text[start]) <= 0xDFFF:
            start += 1
    if trailing:
        while end > start and 0xD800 <= ord(text[end - 1]) <= 0xDFFF:
            end -= 1
    return text[start:end]


def validate_fragments(fragments):
    if not isinstance(fragments, list) or not 1 <= len(fragments) <= 32:
        raise ValueError("Expected 1–32 saved passage fragments")
    result = []
    for fragment in fragments:
        if not isinstance(fragment, dict):
            raise ValueError("Expected a saved passage object")
        value = {}
        for field, limit in (("key", 128), ("exact", 20000), ("prefix", 120), ("suffix", 120)):
            text = fragment.get(field, "")
            if not isinstance(text, str) or len(text) > limit:
                raise ValueError(f"Invalid passage {field}")
            clean = normalized(text)
            if field == "prefix":
                clean = normalized(_strip_boundary_surrogates(clean, leading=True))
            elif field == "suffix":
                clean = normalized(_strip_boundary_surrogates(clean, trailing=True))
            value[field] = clean
        if not value["exact"]:
            raise ValueError("A saved passage needs quotation text")
        result.append(value)
    return result


def occurrences(text, exact):
    offset = 0
    while (position := text.find(exact, offset)) >= 0:
        yield position
        offset = position + 1


def locate_passages(passages, fragments):
    results = []
    for fragment in validate_fragments(fragments):
        best, score, tied = None, (-1, -1), False
        for passage in passages:
            text = passage["text"]
            for occurrence, start in enumerate(occurrences(text, fragment["exact"])):
                end = start + len(fragment["exact"])
                before, after = text[:start].rstrip(), text[end:].lstrip()
                context = int(bool(fragment["prefix"]) and before.endswith(fragment["prefix"])) + (
                    int(bool(fragment["suffix"]) and after.startswith(fragment["suffix"])))
                candidate_score = (int(passage["key"] == fragment["key"]), context)
                if candidate_score > score:
                    best = {key: passage[key] for key in ("key", "id", "section")}
                    best.update(state="located", occurrence=occurrence)
                    score, tied = candidate_score, False
                elif candidate_score == score:
                    tied = True
        results.append({"state": "ambiguous"} if tied else best or {"state": "missing"})
    return results
