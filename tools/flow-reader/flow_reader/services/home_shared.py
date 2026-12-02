"""Shared atomic persistence, bounded .typ walker, profile-key matcher, and Typst helpers."""
from collections import deque
from itertools import islice
import json
import os
from pathlib import Path
import re
import tempfile
import unicodedata

MAX_TYP_FILES = 128
MAX_TYP_BYTES = 512 * 1024
MAX_TYP_ENTRIES = 4096

ROUTE_ID_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")

EXCLUDED_LABEL_PREFIXES = (
    "flow-native-annotation-",
    "mannot-scope-",
    "mannot-",
    "local-scope-",
    "_mannot-",
)
GENERATED_ID_RE = re.compile(
    r"^(?:loc|reader|flow-svg|canvas|graphic|decoration)-",
    re.IGNORECASE,
)


def nfc(value):
    return unicodedata.normalize("NFC", value)


def is_exportable_label(label):
    if not isinstance(label, str):
        return False
    cleaned = label.strip()
    if not cleaned or len(cleaned) > 200:
        return False
    lowered = cleaned.lower()
    if any(lowered.startswith(prefix) for prefix in EXCLUDED_LABEL_PREFIXES):
        return False
    if GENERATED_ID_RE.match(cleaned):
        return False
    return True


def strip_typst_comments_and_raw(source):
    """Replace // comments, /* */ comments, and raw backtick spans with spaces.

    Tracks quoted string literals ("..." with \\" escapes) and preserves '://'
    so URLs such as #link("https://example.com") are never truncated as comments.
    """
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
                if source[i] == "\\" and i + 1 < n:
                    i += 2
                elif source[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            out.append(source[start:i])
        elif source.startswith("//", i) and not (i > 0 and source[i - 1] == ":"):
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


def atomic_write_bytes(path, content, *, mode=0o600, prefix=".tmp-"):
    """Atomically write bytes via mkstemp + fchmod + fsync + os.replace."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=prefix, dir=target.parent)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
    finally:
        Path(temporary).unlink(missing_ok=True)


def atomic_write_json(path, data, *, mode=0o600, prefix=".tmp-", indent=2, trailing_newline=True):
    text = json.dumps(data, ensure_ascii=False, indent=indent)
    if trailing_newline:
        text += "\n"
    atomic_write_bytes(path, text.encode("utf-8"), mode=mode, prefix=prefix)


def iter_typ_files(root, *, max_files=MAX_TYP_FILES, max_bytes=MAX_TYP_BYTES,
                   max_entries=MAX_TYP_ENTRIES):
    """Bounded .typ discovery that rejects symlinks escaping the project root."""
    try:
        root_path = Path(root).resolve(strict=True)
    except (OSError, RuntimeError):
        return []
    directories = deque([root_path])
    files = []
    while directories and max_entries > 0 and len(files) < max_files:
        directory = directories.popleft()
        try:
            if directory.resolve(strict=True) != directory:
                continue
            with os.scandir(directory) as scan:
                entries = sorted(islice(scan, max_entries), key=lambda entry: entry.name)
        except (OSError, RuntimeError):
            continue
        max_entries -= len(entries)
        for entry in entries:
            if len(files) >= max_files:
                break
            if entry.name.startswith("."):
                continue
            path = Path(entry.path)
            try:
                if entry.is_dir(follow_symlinks=False):
                    directories.append(path)
                elif path.suffix == ".typ":
                    resolved = path.resolve(strict=True)
                    if resolved.is_relative_to(root_path) and resolved.is_file():
                        info = resolved.stat()
                        if info.st_size <= max_bytes:
                            files.append((resolved, str(path.relative_to(root_path)), info.st_mtime_ns, info.st_size))
            except (OSError, RuntimeError):
                continue
    return sorted(files, key=lambda item: item[1])


def read_typ_source(path):
    with path.open("rb") as source:
        content = source.read(MAX_TYP_BYTES + 1)
    if len(content) > MAX_TYP_BYTES:
        return ""
    return content.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")


def documents_map(inventory, explicit_documents=None):
    """Return mounted service_id -> ReaderState map from explicit dict or inventory."""
    if explicit_documents is not None:
        return explicit_documents
    loaded = getattr(inventory, "loaded", None)
    if loaded is not None and len(loaded) >= 3 and isinstance(loaded[2], dict):
        return loaded[2]
    return {}


def capture_bundle_revision(state):
    """Safely read (bundle, revision) under state.lock when present."""
    lock = getattr(state, "lock", None)
    if lock is not None:
        with lock:
            return getattr(state, "bundle", None), getattr(state, "revision", None)
    return getattr(state, "bundle", None), getattr(state, "revision", None)


def service_state_for_document(doc_id, service_ids, docs_map):
    """Resolve (state_key, ReaderState) for a project's mounted service."""
    for sid in service_ids:
        if sid in docs_map:
            return sid, docs_map[sid]
    if doc_id in docs_map:
        return doc_id, docs_map[doc_id]
    return None, None


def extract_variant_urls(variants, default_viewer="html"):
    """Return (html_url, pdf_url, title_url, body_base_url) from document variants."""
    html_url = next((v["url"] for v in variants if v["kind"] == "html" and v.get("url")), None)
    pdf_url = next((v["url"] for v in variants if v["kind"] == "paged" and v.get("url")), None)
    title_url = (pdf_url or html_url) if default_viewer == "pdf" else (html_url or pdf_url)
    body_base_url = html_url or pdf_url
    return html_url, pdf_url, title_url, body_base_url


def normalize_profile_key(value):
    if not isinstance(value, str):
        return ""
    value = nfc(value)
    return "-".join(filter(None, re.split(r"[\s_-]+", value.strip().lower())))


def match_profile_key(key, entries):
    """Match CrossProjectReference profile key strictly; fail closed on duplicates.

    Each entry is ``(payload, explicit_project_ref_key, fallback_aliases)`` where
    ``fallback_aliases`` contains only normalized root basename and canonical
    parent profile name for profiles without an explicit ``projectRefKey``.
    """
    normalized_key = normalize_profile_key(key)
    if not normalized_key:
        return None
    nfc_key = nfc(key)
    matches = [
        entry[0]
        for entry in entries
        if entry[1] and nfc(entry[1]) == nfc_key
    ]
    if not matches:
        matches = [
            entry[0]
            for entry in entries
            if not entry[1] and normalized_key in entry[2]
        ]
    return matches[0] if len(matches) == 1 else None
