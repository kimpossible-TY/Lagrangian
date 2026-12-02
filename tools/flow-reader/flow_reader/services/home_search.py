"""Fast in-memory prose-only search across mounted Reader documents."""
from bisect import bisect_right
from pathlib import Path
import re
import threading
import time
import unicodedata
from urllib.parse import quote

from flow_reader.compiler.source_map import markup_ranges

VALID_SCOPES = frozenset({"all", "title", "body"})
MAX_QUERY_CHARS = 200
MAX_FALLBACK_FILES = 128
MAX_FALLBACK_BYTES = 512 * 1024
DEFAULT_LIMIT = 30
MAX_LIMIT = 100
MAX_HITS_PER_GROUP = 8

_HEADING_RE = re.compile(r"(?m)^[ \t]*(=+)[ \t]+(.+?)[ \t]*$")
_TRAILING_LABEL_RE = re.compile(r"\s*<[^<>\s]+>\s*$")


def _nfc(text):
    return unicodedata.normalize("NFC", text)


def _normalize_prose(text):
    return _nfc(" ".join(text.split()))


def _find_match_span(text, folded_text, query_folded):
    """Return (start, length) in `text` for the first match of `query_folded`."""
    pos = folded_text.find(query_folded)
    if pos < 0:
        return None
    if len(text) == len(folded_text):
        return pos, len(query_folded)
    # Map folded offsets back to original string indices when casefold changes length.
    folded_end = pos + len(query_folded)
    orig_start = None
    orig_end = len(text)
    offset = 0
    for idx, ch in enumerate(text):
        ch_len = len(ch.casefold())
        if orig_start is None and offset + ch_len > pos:
            orig_start = idx
        offset += ch_len
        if offset >= folded_end:
            orig_end = idx + 1
            break
    if orig_start is None:
        return None
    return orig_start, max(1, orig_end - orig_start)


def _utf16_len(text):
    return len(text.encode("utf-16-le")) // 2


def _build_snippet(text, start, length, *, before=52, after=108):
    """Extract a readable snippet around [start, start + length) with UTF-16 offsets."""
    n = len(text)
    win_start = max(0, start - before)
    win_end = min(n, start + length + after)
    if win_start > 0:
        space = text.find(" ", win_start, start)
        if 0 <= space < start:
            win_start = space + 1
    if win_end < n:
        space = text.rfind(" ", start + length, win_end)
        if space > start + length:
            win_end = space
    prefix = "…" if win_start > 0 else ""
    suffix = "…" if win_end < n else ""
    snippet = prefix + text[win_start:win_end] + suffix
    cp_start = len(prefix) + (start - win_start)
    match_start = _utf16_len(snippet[:cp_start])
    match_length = _utf16_len(snippet[cp_start:cp_start + length])
    return snippet, match_start, match_length


def extract_typst_prose(source):
    """Extract pure prose passages from Typst source, skipping code/functions/comments."""
    headings = []
    for match in _HEADING_RE.finditer(source):
        title = _TRAILING_LABEL_RE.sub("", match.group(2)).strip()
        if title:
            headings.append((match.start(), _normalize_prose(title)))
    heading_positions = [pos for pos, _ in headings]

    def section_for(offset):
        idx = bisect_right(heading_positions, offset) - 1
        return headings[idx][1] if idx >= 0 else ""

    passages = []
    current_parts = []
    current_section = ""
    last_end = None

    def flush():
        nonlocal current_parts
        if current_parts:
            text = _normalize_prose(" ".join(current_parts))
            if text:
                passages.append({
                    "text": text,
                    "folded": text.casefold(),
                    "section": current_section,
                    "sectionId": None,
                    "passageKey": None,
                    "anchor": None,
                })
            current_parts = []

    for start, end, kind in markup_ranges(source, invocations=False, include_labels=False):
        if kind != "text":
            continue
        chunk = source[start:end].strip()
        if not chunk:
            continue
        sec = section_for(start)
        gap = source[last_end:start] if last_end is not None else ""
        paragraph_break = last_end is not None and ("\n\n" in gap or sec != current_section)
        if paragraph_break:
            flush()
        if not current_parts:
            current_section = sec
        current_parts.append(chunk)
        last_end = end
    flush()
    return passages


def _iter_typ_files(root):
    try:
        root_path = Path(root).resolve(strict=True)
    except OSError:
        return []
    if not root_path.is_dir():
        return []
    files = []
    for path in sorted(root_path.rglob("*.typ")):
        if len(files) >= MAX_FALLBACK_FILES:
            break
        try:
            rel = path.relative_to(root_path)
            if any(part.startswith(".") for part in rel.parts):
                continue
            resolved = path.resolve(strict=True)
            if not resolved.is_relative_to(root_path) or not resolved.is_file():
                continue
            info = resolved.stat()
            if info.st_size > MAX_FALLBACK_BYTES:
                continue
            files.append((resolved, str(rel), info.st_mtime_ns, info.st_size))
        except (OSError, ValueError):
            continue
    return files


class HomeSearchIndex:
    """Revision-cached pure-prose search across mounted ReaderState documents."""

    def __init__(self, inventory, documents=None):
        self.inventory = inventory
        self._explicit_documents = documents
        self._lock = threading.RLock()
        # doc_key -> (revision, list[entry]) for compiled bundles
        self._bundle_cache = {}
        # doc_key -> (sig, list[entry]) for pre-compile fallback (refreshed outside hot search path)
        self._fallback_cache = {}

    def _documents_map(self):
        if self._explicit_documents is not None:
            return self._explicit_documents
        loaded = getattr(self.inventory, "loaded", None)
        if loaded is not None and len(loaded) >= 3 and isinstance(loaded[2], dict):
            return loaded[2]
        return {}

    def _entries_for_bundle(self, bundle):
        manifest = bundle.manifest if isinstance(bundle.manifest, dict) else {}
        section_titles = {
            sec["id"]: sec.get("title", "")
            for sec in manifest.get("sections", [])
            if isinstance(sec, dict) and sec.get("id")
        }
        outline_by_id = {
            item["id"]: item.get("title", "")
            for item in manifest.get("outline", [])
            if isinstance(item, dict) and item.get("id")
        }
        entries = []
        active_heading = {}
        for passage in bundle.passages or ():
            raw_text = passage.get("text", "")
            text = _normalize_prose(raw_text)
            if not text:
                continue
            sec_id = passage.get("section")
            p_id = passage.get("id")
            if p_id and p_id in outline_by_id:
                active_heading[sec_id] = outline_by_id[p_id]
            sec_title = active_heading.get(sec_id) or section_titles.get(sec_id, "")
            entries.append({
                "text": text,
                "folded": text.casefold(),
                "section": sec_title,
                "sectionId": sec_id,
                "passageKey": passage.get("key"),
                "anchor": p_id or passage.get("key"),
            })
        return entries

    def refresh_fallback(self, doc_key=None):
        """Scan .typ fallback prose into memory outside the hot search request path."""
        docs_map = self._documents_map()
        targets = (
            [(doc_key, docs_map[doc_key])] if doc_key is not None and doc_key in docs_map
            else list(docs_map.items())
        )
        for key, state in targets:
            project = getattr(state, "project", None)
            root = getattr(project, "root", None)
            if not root:
                with self._lock:
                    self._fallback_cache[key] = ((), [])
                continue
            files = _iter_typ_files(root)
            sig = tuple((rel, mtime, size) for _, rel, mtime, size in files)
            with self._lock:
                cached = self._fallback_cache.get(key)
                if cached is not None and cached[0] == sig:
                    continue
            entries = []
            for path, _, _, _ in files:
                try:
                    source = path.read_text(encoding="utf-8")
                except (OSError, UnicodeDecodeError):
                    continue
                entries.extend(extract_typst_prose(source))
            with self._lock:
                self._fallback_cache[key] = (sig, entries)

    def warm_fallback_async(self):
        threading.Thread(target=self.refresh_fallback, daemon=True, name="home-search-warm").start()

    def _entries_for_state(self, doc_key, state):
        bundle, revision = None, None
        lock = getattr(state, "lock", None)
        if lock is not None:
            with lock:
                bundle = getattr(state, "bundle", None)
                revision = getattr(state, "revision", None)
        else:
            bundle = getattr(state, "bundle", None)
            revision = getattr(state, "revision", None)

        if bundle is not None and revision:
            with self._lock:
                cached = self._bundle_cache.get(doc_key)
                if cached is not None and cached[0] == revision:
                    return cached[1]
            entries = self._entries_for_bundle(bundle)
            with self._lock:
                self._bundle_cache[doc_key] = (revision, entries)
                self._fallback_cache.pop(doc_key, None)
            return entries

        with self._lock:
            cached = self._fallback_cache.get(doc_key)
            if cached is not None:
                return cached[1]
        # Populate once on cold miss so repeated queries perform zero disk I/O.
        self.refresh_fallback(doc_key)
        with self._lock:
            cached = self._fallback_cache.get(doc_key)
            return cached[1] if cached is not None else []

    def _resolve_state(self, project_id, service_ids, docs_map):
        for sid in service_ids:
            if sid in docs_map:
                return sid, docs_map[sid]
        if project_id in docs_map:
            return project_id, docs_map[project_id]
        return None, None

    def search(self, query, *, scope="all", limit=DEFAULT_LIMIT, local=False):
        started = time.perf_counter()
        if not isinstance(query, str):
            raise ValueError("Invalid search query")
        if scope not in VALID_SCOPES:
            raise ValueError("Invalid search scope")
        if type(limit) is not int or not 1 <= limit <= MAX_LIMIT:
            raise ValueError("Invalid search limit")
        cleaned = _nfc(query.strip())
        if len(cleaned) > MAX_QUERY_CHARS:
            raise ValueError("Search query too long")
        if not cleaned:
            return {"query": "", "elapsedMs": 0.0, "totalMatches": 0, "groups": []}

        query_folded = cleaned.casefold()
        snap = self.inventory.snapshot(local=local)
        docs_map = self._documents_map()
        with self.inventory.lock:
            service_map = {d["id"]: list(d.get("services", [])) for d in self.inventory.documents}

        groups = []
        total_matches = 0

        for order, doc in enumerate(snap.get("documents", [])):
            doc_id = doc["id"]
            name = doc.get("name", "")
            variants = doc.get("variants", [])
            default_viewer = doc.get("defaultViewer", "html")
            html_url = next((v["url"] for v in variants if v["kind"] == "html" and v.get("url")), None)
            pdf_url = next((v["url"] for v in variants if v["kind"] == "paged" and v.get("url")), None)
            title_url = (pdf_url or html_url) if default_viewer == "pdf" else (html_url or pdf_url)
            body_base_url = html_url or pdf_url
            title_match = scope in {"all", "title"} and query_folded in _nfc(name).casefold()

            hits = []
            match_count = 0
            if scope in {"all", "body"}:
                state_key, state = self._resolve_state(doc_id, service_map.get(doc_id, []), docs_map)
                if state is not None:
                    entries = self._entries_for_state(state_key, state)
                    for entry in entries:
                        span = _find_match_span(entry["text"], entry["folded"], query_folded)
                        if span is None:
                            continue
                        match_count += 1
                        if len(hits) < min(MAX_HITS_PER_GROUP, limit):
                            snippet, m_start, m_len = _build_snippet(entry["text"], span[0], span[1])
                            anchor = entry.get("anchor")
                            hit_url = (f"{body_base_url}#{quote(anchor, safe='')}"
                                       if body_base_url and anchor else body_base_url)
                            hits.append({
                                "section": entry["section"],
                                "sectionId": entry["sectionId"],
                                "passageKey": entry["passageKey"],
                                "snippet": snippet,
                                "matchStart": m_start,
                                "matchLength": m_len,
                                "url": hit_url,
                            })

            if title_match or match_count > 0:
                total_matches += match_count + (1 if title_match and match_count == 0 else 0)
                groups.append((
                    0 if title_match else 1,
                    -match_count,
                    order,
                    {
                        "id": doc_id,
                        "name": name,
                        "defaultViewer": default_viewer,
                        "url": title_url,
                        "pdfUrl": pdf_url,
                        "state": doc.get("state", "unknown"),
                        "titleMatch": title_match,
                        "matchCount": match_count,
                        "hits": hits,
                    },
                ))

        groups.sort(key=lambda item: (item[0], item[1], item[2]))
        result_groups = []
        remaining = limit
        for _, _, _, group in groups:
            if group["hits"]:
                if remaining <= 0 and not group["titleMatch"]:
                    continue
                group["hits"] = group["hits"][:max(0, remaining)]
                remaining -= len(group["hits"])
            result_groups.append(group)

        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return {
            "query": cleaned,
            "elapsedMs": elapsed_ms,
            "totalMatches": total_matches,
            "groups": result_groups,
        }
