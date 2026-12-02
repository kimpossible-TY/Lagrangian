"""Shared atomic persistence, bounded .typ walker, and profile-key matcher."""
import json
import os
from pathlib import Path
import re
import tempfile
import unicodedata

MAX_TYP_FILES = 128
MAX_TYP_BYTES = 512 * 1024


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


def iter_typ_files(root, *, max_files=MAX_TYP_FILES, max_bytes=MAX_TYP_BYTES):
    """Bounded .typ discovery that rejects symlinks escaping the project root."""
    try:
        root_path = Path(root).resolve(strict=True)
    except OSError:
        return []
    if not root_path.is_dir():
        return []
    files = []
    for path in sorted(root_path.rglob("*.typ")):
        if len(files) >= max_files:
            break
        try:
            rel = path.relative_to(root_path)
            if any(part.startswith(".") for part in rel.parts):
                continue
            resolved = path.resolve(strict=True)
            if not resolved.is_relative_to(root_path) or not resolved.is_file():
                continue
            info = resolved.stat()
            if info.st_size > max_bytes:
                continue
            files.append((resolved, str(rel), info.st_mtime_ns, info.st_size))
        except (OSError, ValueError):
            continue
    return files


def documents_map(inventory, explicit_documents=None):
    """Return mounted service_id -> ReaderState map from explicit dict or inventory."""
    if explicit_documents is not None:
        return explicit_documents
    loaded = getattr(inventory, "loaded", None)
    if loaded is not None and len(loaded) >= 3 and isinstance(loaded[2], dict):
        return loaded[2]
    return {}


def normalize_profile_key(value):
    if not isinstance(value, str):
        return ""
    value = unicodedata.normalize("NFC", value)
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
    nfc_key = unicodedata.normalize("NFC", key)
    matches = [
        entry[0]
        for entry in entries
        if entry[1] and unicodedata.normalize("NFC", entry[1]) == nfc_key
    ]
    if not matches:
        matches = [
            entry[0]
            for entry in entries
            if not entry[1] and normalized_key in entry[2]
        ]
    return matches[0] if len(matches) == 1 else None
