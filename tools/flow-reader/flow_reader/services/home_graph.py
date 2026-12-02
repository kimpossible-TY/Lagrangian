"""Math-block, equation, and mention graph across registered Reader projects."""
from html.parser import HTMLParser
from pathlib import Path
import re
import threading
import unicodedata
from urllib.parse import quote

from flow_reader.services.cross_project_refs import CrossProjectCatalog

EXCLUDED_LABEL_PREFIXES = (
    "flow-native-annotation-",
    "mannot-scope-",
    "local-scope-",
    "_mannot-",
)
_GENERATED_ID_RE = re.compile(r"^(?:loc|reader|flow-svg|canvas|graphic|decoration)-[0-9a-f-]+$")
_LABEL_RE = re.compile(r"<([A-Za-z0-9_.:-]+)>")
_REF_RE = re.compile(r"@([A-Za-z0-9_.:-]+)")
_PROJECT_REF_RE = re.compile(
    r'#?project-ref\s*\(\s*"([^"\r\n]+)"\s*,\s*<([A-Za-z0-9_.:-]+)>'
)
_TAG_ARG_RE = re.compile(r"\btag\s*:\s*#?$")

MAX_TYP_FILES = 128
MAX_TYP_BYTES = 512 * 1024
MAX_PREVIEW_CHARS = 180


def _nfc(value):
    return unicodedata.normalize("NFC", value)


def _norm_key(value):
    if not isinstance(value, str):
        return ""
    value = _nfc(value).strip().lower()
    return "-".join(filter(None, re.split(r"[\s_-]+", value)))


def is_exportable_label(label):
    if not isinstance(label, str):
        return False
    cleaned = label.strip()
    if not cleaned or len(cleaned) > 200:
        return False
    if any(cleaned.startswith(prefix) for prefix in EXCLUDED_LABEL_PREFIXES):
        return False
    if _GENERATED_ID_RE.match(cleaned):
        return False
    return True


def infer_node_kind(label, title="", hint=""):
    if hint in {"equation", "theorem", "lemma", "definition", "proposition",
                "corollary", "remark", "example", "figure", "section"}:
        return hint
    t = (title or "").strip().lower()
    for prefix, kind in (
        ("equation", "equation"), ("eq.", "equation"), ("eq ", "equation"), ("식", "equation"),
        ("theorem", "theorem"), ("thm", "theorem"), ("정리", "theorem"),
        ("lemma", "lemma"), ("lem", "lemma"), ("보조정리", "lemma"),
        ("definition", "definition"), ("defn", "definition"), ("def.", "definition"), ("정의", "definition"),
        ("proposition", "proposition"), ("prop", "proposition"), ("명제", "proposition"),
        ("corollary", "corollary"), ("cor", "corollary"), ("따름정리", "corollary"),
        ("remark", "remark"), ("rem", "remark"), ("참고", "remark"),
        ("example", "example"), ("ex.", "example"), ("예제", "example"),
        ("figure", "figure"), ("fig", "figure"), ("그림", "figure"),
        ("section", "section"), ("chapter", "section"), ("§", "section"),
    ):
        if t.startswith(prefix):
            return kind
    low = (label or "").strip().lower()
    for prefix, kind in (
        ("eq:", "equation"), ("eq-", "equation"), ("eqn:", "equation"), ("eqn-", "equation"),
        ("thm:", "theorem"), ("thm-", "theorem"),
        ("lem:", "lemma"), ("lem-", "lemma"),
        ("def:", "definition"), ("def-", "definition"), ("defn:", "definition"), ("defn-", "definition"),
        ("prop:", "proposition"), ("prop-", "proposition"),
        ("cor:", "corollary"), ("cor-", "corollary"),
        ("rem:", "remark"), ("rem-", "remark"),
        ("ex:", "example"), ("ex-", "example"),
        ("fig:", "figure"), ("fig-", "figure"),
        ("sec:", "section"), ("sec-", "section"), ("ch:", "section"), ("ch-", "section"),
    ):
        if low.startswith(prefix):
            return kind
    return "block"


def _humanize_label(label):
    cleaned = label.replace("_", " ").replace("-", " ")
    if ":" in cleaned:
        prefix, rest = cleaned.split(":", 1)
        prefix_map = {
            "eq": "Equation", "eqn": "Equation",
            "thm": "Theorem", "lem": "Lemma",
            "def": "Definition", "defn": "Definition",
            "prop": "Proposition", "cor": "Corollary",
            "rem": "Remark", "ex": "Example",
            "fig": "Figure", "sec": "Section", "ch": "Chapter",
        }
        mapped = prefix_map.get(prefix.strip().lower())
        if mapped:
            return f"{mapped} {rest.strip()}".strip()
    return cleaned.strip() or label


def _clean_preview(text):
    collapsed = " ".join(text.split())
    if len(collapsed) > MAX_PREVIEW_CHARS:
        return collapsed[:MAX_PREVIEW_CHARS - 1].rstrip() + "…"
    return collapsed


class _HtmlGraphParser(HTMLParser):
    """Extract labeled blocks, anchors, previews and mentions from compiled HTML."""

    VOID = frozenset({"area", "base", "br", "col", "embed", "hr", "img", "input",
                      "link", "meta", "param", "source", "track", "wbr"})

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.nodes = {}  # label -> {anchor, preview, kind}
        self.internal_mentions = []  # (source_label, target_label)
        self.cross_mentions = []  # (source_label, project_key, target_label)
        self._stack = []  # (tag, label_or_none, excluded)
        self._label_stack = []  # active [label, text_parts, anchor, kind]
        self._last_label = None

    def _current_source(self):
        if self._label_stack:
            return self._label_stack[-1][0]
        return self._last_label

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        excluded = (bool(self._stack and self._stack[-1][2])
                    or tag in {"svg", "script", "style", "nav"})
        classes = attributes.get("class", "").split()
        label = attributes.get("data-flow-label")
        if label is None:
            elem_id = attributes.get("id")
            if elem_id and is_exportable_label(elem_id):
                if (tag in {"h1", "h2", "h3", "h4", "h5", "h6", "figure", "section"}
                        or "flow-equation" in classes or "flow-callout" in classes):
                    label = elem_id
        if label and is_exportable_label(label) and not excluded:
            hint = ""
            if "flow-equation" in classes:
                hint = "equation"
            elif tag in {"h1", "h2", "h3", "h4", "h5", "h6"}:
                hint = "section"
            elif tag == "figure":
                hint = "figure"
            anchor = attributes.get("id") or attributes.get("data-reader-key") or label
            self._label_stack.append([label, [], anchor, hint])
            self._last_label = label
        else:
            label = None
            if self._label_stack and not excluded:
                # Capture first concrete navigable anchor inside a wrapper <div data-flow-label="...">
                current = self._label_stack[-1]
                candidate = attributes.get("id") or attributes.get("data-reader-key")
                if candidate and current[2] == current[0]:
                    current[2] = candidate

        if not excluded:
            source = self._current_source()
            proj_key = attributes.get("data-project-ref-project") or attributes.get("data-project-ref-key")
            proj_label = attributes.get("data-project-ref-label")
            if proj_key and proj_label and is_exportable_label(proj_label):
                self.cross_mentions.append((source, proj_key, proj_label))
            elif tag == "a":
                href = attributes.get("href", "")
                if href.startswith("#") and len(href) > 1:
                    target = href[1:]
                    if is_exportable_label(target) and source and target != source:
                        self.internal_mentions.append((source, target))

        if tag not in self.VOID:
            self._stack.append((tag, label, excluded))
        elif label:
            self._finish_label()

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in self.VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if not self._stack or self._stack[-1][0] != tag:
            return
        _, label, _ = self._stack.pop()
        if label:
            self._finish_label()

    def _finish_label(self):
        if not self._label_stack:
            return
        label, parts, anchor, hint = self._label_stack.pop()
        preview = _clean_preview("".join(parts))
        existing = self.nodes.get(label)
        if existing is None:
            self.nodes[label] = {"anchor": anchor, "preview": preview, "hint": hint}
        else:
            if not existing["preview"] and preview:
                existing["preview"] = preview
            if not existing["hint"] and hint:
                existing["hint"] = hint

    def handle_data(self, data):
        if self._label_stack and self._stack and not self._stack[-1][2]:
            for entry in self._label_stack:
                if sum(map(len, entry[1])) < MAX_PREVIEW_CHARS * 2:
                    entry[1].append(data)


def _strip_typst_comments_and_raw(source):
    """Replace comments and raw code blocks with spaces, preserving offsets."""
    n = len(source)
    out = []
    i = 0
    while i < n:
        ch = source[i]
        if source.startswith("//", i):
            end = source.find("\n", i)
            end = n if end < 0 else end
            out.append(" " * (end - i))
            i = end
        elif source.startswith("/*", i):
            start = i
            depth, i = 1, i + 2
            while i < n and depth:
                if source.startswith("/*", i):
                    depth += 1
                    i += 2
                elif source.startswith("*/", i):
                    depth -= 1
                    i += 2
                else:
                    i += 1
            out.append(" " * (i - start))
        elif ch == "`":
            start = i
            count = 0
            while i < n and source[i] == "`":
                count += 1
                i += 1
            end = source.find("`" * count, i)
            i = n if end < 0 else end + count
            out.append(" " * (i - start))
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _mask_quoted_strings(source):
    """Replace quoted string literals with spaces while preserving offsets."""
    n = len(source)
    out = []
    i = 0
    while i < n:
        ch = source[i]
        if ch == "\\" and i + 1 < n:
            out.append(source[i:i + 2])
            i += 2
        elif ch == '"':
            start = i
            i += 1
            while i < n:
                if source[i] == "\\":
                    i += 2
                elif source[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            out.append(" " * (i - start))
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def scan_typst_graph(source):
    """Extract exportable <label> definitions, @label mentions and #project-ref calls."""
    cleaned = _strip_typst_comments_and_raw(source)
    n = len(cleaned)
    labels = {}  # label -> {preview, hint}
    # Track bracketed [...] and $...$ spans so labels immediately following them
    # claim the mentions inside those spans.
    span_stack = []
    completed_spans = []  # (start, end, label)
    label_positions = []  # (pos, label)

    i = 0
    in_math = False
    math_start = None
    while i < n:
        ch = cleaned[i]
        if ch == "\\":
            i += 2
            continue
        if ch == '"':
            i += 1
            while i < n:
                if cleaned[i] == "\\":
                    i += 2
                elif cleaned[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            continue
        if ch == "$":
            if not in_math:
                in_math = True
                math_start = i
            else:
                in_math = False
                span_end = i + 1
                ws = span_end
                while ws < n and cleaned[ws] in " \t":
                    ws += 1
                m = _LABEL_RE.match(cleaned, ws)
                if m and is_exportable_label(m.group(1)):
                    lbl = m.group(1)
                    if not _TAG_ARG_RE.search(cleaned[max(0, ws - 16):ws]):
                        completed_spans.append((math_start, m.end(), lbl))
                        label_positions.append((m.start(), lbl))
                        snippet = _clean_preview(cleaned[math_start:span_end])
                        labels.setdefault(lbl, {"preview": snippet, "hint": "equation"})
                        i = m.end()
                        continue
            i += 1
            continue
        if not in_math:
            if ch == "[":
                span_stack.append(i)
                i += 1
                continue
            if ch == "]" and span_stack:
                start = span_stack.pop()
                span_end = i + 1
                ws = span_end
                while ws < n and cleaned[ws] in " \t":
                    ws += 1
                m = _LABEL_RE.match(cleaned, ws)
                if m and is_exportable_label(m.group(1)):
                    lbl = m.group(1)
                    if not _TAG_ARG_RE.search(cleaned[max(0, ws - 16):ws]):
                        completed_spans.append((start, m.end(), lbl))
                        label_positions.append((m.start(), lbl))
                        snippet = _clean_preview(cleaned[start + 1:i])
                        labels.setdefault(lbl, {"preview": snippet, "hint": ""})
                        i = m.end()
                        continue
                i += 1
                continue
            if ch == "<":
                m = _LABEL_RE.match(cleaned, i)
                if m:
                    lbl = m.group(1)
                    before = cleaned[max(0, i - 24):i]
                    if is_exportable_label(lbl) and not _TAG_ARG_RE.search(before):
                        # Avoid treating <label> inside #project-ref("...", <label>) as a definition.
                        line_start = cleaned.rfind("\n", 0, i) + 1
                        line_prefix = cleaned[line_start:i]
                        if "project-ref(" not in line_prefix:
                            label_positions.append((i, lbl))
                            hint = "section" if line_prefix.lstrip().startswith("=") else ""
                            snippet = _clean_preview(line_prefix.lstrip("= \t"))
                            labels.setdefault(lbl, {"preview": snippet, "hint": hint})
                    i = m.end()
                    continue
        i += 1

    # Helper to find the innermost labeled span or nearest preceding label for an offset.
    completed_spans.sort(key=lambda s: (s[1] - s[0]))
    label_positions.sort(key=lambda item: item[0])

    def owner_at(offset):
        for start, end, lbl in completed_spans:
            if start <= offset < end:
                return lbl
        owner = None
        for pos, lbl in label_positions:
            if pos <= offset:
                owner = lbl
            else:
                break
        return owner

    internal_mentions = []
    cross_mentions = []

    # Collect cross-project references first and record their spans so @ doesn't collide.
    for match in _PROJECT_REF_RE.finditer(cleaned):
        proj_key = match.group(1).strip()
        target_label = match.group(2).strip()
        if proj_key and is_exportable_label(target_label):
            cross_mentions.append((owner_at(match.start()), proj_key, target_label))

    # Collect @label references, skipping quoted string literals, comments, and raw blocks.
    cleaned_no_strings = _mask_quoted_strings(cleaned)
    for match in _REF_RE.finditer(cleaned_no_strings):
        pos = match.start()
        if pos > 0 and (cleaned_no_strings[pos - 1].isalnum() or cleaned_no_strings[pos - 1] in "_"):
            continue
        target_label = match.group(1).rstrip(".:")
        if not is_exportable_label(target_label):
            continue
        source_label = owner_at(pos)
        if source_label and source_label != target_label:
            internal_mentions.append((source_label, target_label))

    return labels, internal_mentions, cross_mentions


def _iter_typ_files(root):
    try:
        root_path = Path(root).resolve(strict=True)
    except OSError:
        return []
    if not root_path.is_dir():
        return []
    files = []
    for path in sorted(root_path.rglob("*.typ")):
        if len(files) >= MAX_TYP_FILES:
            break
        try:
            rel = path.relative_to(root_path)
            if any(part.startswith(".") for part in rel.parts):
                continue
            resolved = path.resolve(strict=True)
            if not resolved.is_relative_to(root_path) or not resolved.is_file():
                continue
            info = resolved.stat()
            if info.st_size > MAX_TYP_BYTES:
                continue
            files.append((resolved, str(rel), info.st_mtime_ns, info.st_size))
        except (OSError, ValueError):
            continue
    return files


class HomeGraphIndex:
    """Revision-cached Math-Block & Mention graph across mounted projects."""

    def __init__(self, inventory, documents=None):
        self.inventory = inventory
        self._explicit_documents = documents
        self._lock = threading.RLock()
        self._html_cache = {}   # doc_key -> (revision, parsed_data)
        self._typ_cache = {}    # doc_key -> (sig, parsed_data)

    def _documents_map(self):
        if self._explicit_documents is not None:
            return self._explicit_documents
        loaded = getattr(self.inventory, "loaded", None)
        if loaded is not None and len(loaded) >= 3 and isinstance(loaded[2], dict):
            return loaded[2]
        return {}

    def _extract_html(self, doc_key, state):
        bundle, revision = None, None
        lock = getattr(state, "lock", None)
        if lock is not None:
            with lock:
                bundle = getattr(state, "bundle", None)
                revision = getattr(state, "revision", None)
        else:
            bundle = getattr(state, "bundle", None)
            revision = getattr(state, "revision", None)
        if bundle is None or not revision:
            return {}, [], []
        with self._lock:
            cached = self._html_cache.get(doc_key)
            if cached is not None and cached[0] == revision:
                return cached[1]
        parser = _HtmlGraphParser()
        for raw_doc in (bundle.documents or {}).values():
            try:
                html_text = raw_doc.decode("utf-8", errors="ignore") if isinstance(raw_doc, bytes) else str(raw_doc)
                parser.feed(html_text)
            except Exception:
                continue
        result = (parser.nodes, parser.internal_mentions, parser.cross_mentions)
        with self._lock:
            self._html_cache[doc_key] = (revision, result)
        return result

    def _extract_typ(self, doc_key, root):
        if not root:
            return {}, [], []
        files = _iter_typ_files(root)
        sig = tuple((rel, mtime, size) for _, rel, mtime, size in files)
        with self._lock:
            cached = self._typ_cache.get(doc_key)
            if cached is not None and cached[0] == sig:
                return cached[1]
        all_labels = {}
        all_internal = []
        all_cross = []
        for path, _, _, _ in files:
            try:
                source = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            labels, internal, cross = scan_typst_graph(source)
            for lbl, meta in labels.items():
                all_labels.setdefault(lbl, meta)
            all_internal.extend(internal)
            all_cross.extend(cross)
        result = (all_labels, all_internal, all_cross)
        with self._lock:
            self._typ_cache[doc_key] = (sig, result)
        return result

    def _load_catalog(self, docs_map):
        for state in docs_map.values():
            project = getattr(state, "project", None)
            packages = getattr(project, "packages", None)
            if not packages:
                continue
            availability = getattr(state, "catalog_availability", None)
            try:
                if availability is not None:
                    return availability.load(packages)
                return CrossProjectCatalog.load(packages)
            except ValueError:
                continue
        return None

    def graph(self, *, local=False):
        snap = self.inventory.snapshot(local=local)
        docs_map = self._documents_map()
        with self.inventory.lock:
            meta_by_id = {
                d["id"]: {
                    "services": list(d.get("services", [])),
                    "projectRefKey": d.get("projectRefKey"),
                }
                for d in self.inventory.documents
            }
            parents_by_id = {}
            if self.inventory.loaded is not None:
                parents_by_id = {p["id"]: p for p in self.inventory.loaded[0]}

        catalog = self._load_catalog(docs_map)

        # Build area records & alias lookup table (matching peer_registry policy).
        areas = []
        area_aliases = []  # (area_id, explicit_ref_key, fallback_aliases)
        area_data = {}     # area_id -> {html_url, pdf_url, nodes_by_nfc, raw_internal, raw_cross}

        for doc in snap.get("documents", []):
            area_id = doc["id"]
            name = doc.get("name", "")
            meta = meta_by_id.get(area_id, {})
            parent = parents_by_id.get(area_id, {})
            project_ref_key = meta.get("projectRefKey") or parent.get("projectRefKey")
            variants = doc.get("variants", [])
            html_url = next((v["url"] for v in variants if v["kind"] == "html" and v.get("url")), None)
            pdf_url = next((v["url"] for v in variants if v["kind"] == "paged" and v.get("url")), None)
            base_url = html_url or pdf_url

            state_key, state = None, None
            for sid in meta.get("services", []):
                if sid in docs_map:
                    state_key, state = sid, docs_map[sid]
                    break
            if state is None and area_id in docs_map:
                state_key, state = area_id, docs_map[area_id]

            project = getattr(state, "project", None)
            root = parent.get("root") or getattr(project, "root", None)
            root_name = Path(root).name if root else ""
            fallback_aliases = {a for a in (_norm_key(root_name), _norm_key(name), _norm_key(area_id)) if a}
            area_aliases.append((area_id, project_ref_key, fallback_aliases))

            html_nodes, html_internal, html_cross = (
                self._extract_html(state_key, state) if state is not None else ({}, [], [])
            )
            typ_nodes, typ_internal, typ_cross = self._extract_typ(state_key or area_id, root)

            nodes_map = {}  # nfc_label -> node_record
            for lbl, info in html_nodes.items():
                key = _nfc(lbl)
                nodes_map[key] = {
                    "label": lbl,
                    "anchor": info.get("anchor") or lbl,
                    "preview": info.get("preview", ""),
                    "hint": info.get("hint", ""),
                    "title": "",
                    "page": None,
                }
            for lbl, info in typ_nodes.items():
                key = _nfc(lbl)
                existing = nodes_map.get(key)
                if existing is None:
                    nodes_map[key] = {
                        "label": lbl,
                        "anchor": lbl,
                        "preview": info.get("preview", ""),
                        "hint": info.get("hint", ""),
                        "title": "",
                        "page": None,
                    }
                else:
                    if not existing["preview"] and info.get("preview"):
                        existing["preview"] = info["preview"]
                    if not existing["hint"] and info.get("hint"):
                        existing["hint"] = info["hint"]

            area_data[area_id] = {
                "html_url": base_url,
                "pdf_url": pdf_url,
                "nodes": nodes_map,
                "internal": [*html_internal, *typ_internal],
                "cross": [*html_cross, *typ_cross],
            }
            areas.append({
                "id": area_id,
                "name": name,
                "projectRefKey": project_ref_key,
                "url": base_url,
                "pdfUrl": pdf_url,
                "state": doc.get("state", "unknown"),
                "nodeCount": 0,
            })

        def resolve_area(key):
            norm = _norm_key(key)
            if not norm:
                return None
            exact = [aid for aid, ref_key, _ in area_aliases
                     if ref_key and _nfc(ref_key) == _nfc(key)]
            if len(exact) == 1:
                return exact[0]
            if exact:
                return None
            matches = [aid for aid, ref_key, aliases in area_aliases
                       if not ref_key and norm in aliases]
            if len(matches) == 1:
                return matches[0]
            # Also match explicit ref_key normalized if exact didn't match.
            norm_exact = [aid for aid, ref_key, _ in area_aliases
                          if ref_key and _norm_key(ref_key) == norm]
            return norm_exact[0] if len(norm_exact) == 1 else None

        # Enrich nodes with projects.json catalog display titles & pages.
        if catalog is not None:
            for proj_key, proj_entry in catalog.projects.items():
                target_area = resolve_area(proj_key)
                if target_area is None:
                    continue
                nodes_map = area_data[target_area]["nodes"]
                for lbl, ref_entry in proj_entry.get("references", {}).items():
                    if not is_exportable_label(lbl):
                        continue
                    key = _nfc(lbl)
                    existing = nodes_map.get(key)
                    if existing is None:
                        nodes_map[key] = {
                            "label": lbl,
                            "anchor": lbl,
                            "preview": "",
                            "hint": "",
                            "title": ref_entry.get("text", ""),
                            "page": ref_entry.get("page"),
                        }
                    else:
                        if ref_entry.get("text"):
                            existing["title"] = ref_entry["text"]
                        if ref_entry.get("page"):
                            existing["page"] = ref_entry["page"]

        # Finalize nodes and resolve directed edges.
        nodes_out = {}  # node_id -> node dict
        for area in areas:
            area_id = area["id"]
            data = area_data[area_id]
            base_url = data["html_url"]
            pdf_url = data["pdf_url"]
            for nfc_lbl, record in data["nodes"].items():
                lbl = record["label"]
                node_id = f"{area_id}::{lbl}"
                title = record["title"] or _humanize_label(lbl)
                kind = infer_node_kind(lbl, title, record["hint"])
                anchor = record["anchor"]
                node_url = (f"{base_url}#{quote(anchor, safe='')}"
                            if base_url and anchor else base_url)
                node_pdf = (f"{pdf_url}#page={record['page']}"
                            if pdf_url and record.get("page") else pdf_url)
                nodes_out[node_id] = {
                    "id": node_id,
                    "areaId": area_id,
                    "label": lbl,
                    "title": title,
                    "kind": kind,
                    "preview": record["preview"],
                    "inDegree": 0,
                    "internalMentions": 0,
                    "crossMentions": 0,
                    "url": node_url,
                    "pdfUrl": node_pdf,
                }
            area["nodeCount"] = len(data["nodes"])

        edges_seen = set()
        edges_out = []

        for area in areas:
            area_id = area["id"]
            data = area_data[area_id]
            nodes_map = data["nodes"]
            fallback_source_label = next((r["label"] for r in nodes_map.values()), None)

            for src_lbl, dst_lbl in data["internal"]:
                src_rec = nodes_map.get(_nfc(src_lbl)) if src_lbl else None
                dst_rec = nodes_map.get(_nfc(dst_lbl)) if dst_lbl else None
                if src_rec is None or dst_rec is None:
                    continue
                if src_rec["label"] == dst_rec["label"]:
                    continue
                src_id = f"{area_id}::{src_rec['label']}"
                dst_id = f"{area_id}::{dst_rec['label']}"
                edge_key = (src_id, dst_id, "internal")
                if edge_key in edges_seen:
                    continue
                edges_seen.add(edge_key)
                edges_out.append({
                    "source": src_id,
                    "target": dst_id,
                    "kind": "internal",
                    "sourceLabel": src_rec["label"],
                    "targetLabel": dst_rec["label"],
                })
                nodes_out[dst_id]["internalMentions"] += 1
                nodes_out[dst_id]["inDegree"] += 1

            for src_lbl, target_proj_key, target_lbl in data["cross"]:
                target_area = resolve_area(target_proj_key)
                if target_area is None or target_area == area_id:
                    continue
                target_nodes = area_data[target_area]["nodes"]
                dst_rec = target_nodes.get(_nfc(target_lbl))
                if dst_rec is None:
                    continue
                src_rec = nodes_map.get(_nfc(src_lbl)) if src_lbl else None
                resolved_src_lbl = src_rec["label"] if src_rec is not None else fallback_source_label
                if resolved_src_lbl is None:
                    continue
                src_id = f"{area_id}::{resolved_src_lbl}"
                dst_id = f"{target_area}::{dst_rec['label']}"
                edge_key = (src_id, dst_id, "cross")
                if edge_key in edges_seen:
                    continue
                edges_seen.add(edge_key)
                edges_out.append({
                    "source": src_id,
                    "target": dst_id,
                    "kind": "cross",
                    "sourceLabel": resolved_src_lbl,
                    "targetLabel": dst_rec["label"],
                })
                nodes_out[dst_id]["crossMentions"] += 1
                nodes_out[dst_id]["inDegree"] += 1

        internal_count = sum(1 for e in edges_out if e["kind"] == "internal")
        cross_count = len(edges_out) - internal_count
        return {
            "areas": areas,
            "nodes": list(nodes_out.values()),
            "edges": edges_out,
            "stats": {
                "areaCount": len(areas),
                "nodeCount": len(nodes_out),
                "edgeCount": len(edges_out),
                "internalEdgeCount": internal_count,
                "crossEdgeCount": cross_count,
            },
        }
