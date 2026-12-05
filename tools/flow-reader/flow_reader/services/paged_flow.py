"""Versioned accepted-input proof and exact paged Flow queries."""

import json
import os
from pathlib import Path
import stat
import struct

from flow_reader.compiler.packages import package_cache_root
from flow_reader.resources import READER_ROOT

MAX_INPUTS = 512
MAX_BYTES = 8 * 1024 * 1024
MAX_TARGETS = 256
MASK = (1 << 64) - 1


def _sip128(data):
    """SipHash-1-3-128 with zero keys, matching tinymist_std::hash::hash128."""
    a, b, c, d = (0x736f6d6570736575, 0x646f72616e646f83,
                  0x6c7967656e657261, 0x7465646279746573)

    def rol(value, count):
        return ((value << count) | (value >> (64 - count))) & MASK

    def round_():
        nonlocal a, b, c, d
        a = (a + b) & MASK
        b = rol(b, 13) ^ a
        a = rol(a, 32)
        c = (c + d) & MASK
        d = rol(d, 16) ^ c
        a = (a + d) & MASK
        d = rol(d, 21) ^ a
        c = (c + b) & MASK
        b = rol(b, 17) ^ c
        c = rol(c, 32)

    def absorb(word):
        nonlocal a, d
        d ^= word
        round_()
        a ^= word

    end = len(data) // 8 * 8
    for (word,) in struct.iter_unpack("<Q", memoryview(data)[:end]):
        absorb(word)
    absorb((len(data) & 255) << 56 | int.from_bytes(data[end:], "little"))
    c ^= 0xee
    for _ in range(3):
        round_()
    low = a ^ b ^ c ^ d
    b ^= 0xdd
    for _ in range(3):
        round_()
    return f"{a ^ b ^ c ^ d:016x}{low:016x}"


def accepted_input_proof(project, dependencies):
    """Hash only the accepted file graph, with canonical project and entry."""
    try:
        root = project.root.resolve(strict=True)
        entry = (root / project.entry).resolve(strict=True)
        packages = project.packages.resolve()
        package_cache = package_cache_root()
        if not entry.is_relative_to(root):
            return None
        # The HTML compiler unconditionally adds these presentation packages
        # through apply-reader. They remain in the HTML snapshot freshness check.
        # The paged proof still binds every package its own compiler reads.
        adapters = READER_ROOT / "packages"
        wrapper_inputs = tuple(path.resolve() for path in (
            adapters / "local/flow-reader/0.1.0",
            adapters / "local/flow-inputs/0.1.0",
            adapters / "preview/mannot/0.4.0",
            package_cache / "preview/tiptoe/0.4.0",
        ))
        names = {entry}
        for dependency in dependencies:
            path = Path(dependency).resolve(strict=True)
            if path.is_relative_to(root) or not any(path.is_relative_to(adapter) for adapter in wrapper_inputs):
                names.add(path)
        if len(names) > MAX_INPUTS:
            return None
        body = bytearray(b"paged-flow-v1\0")

        def append(value):
            body.extend(struct.pack("<Q", len(value)))
            body.extend(value)

        append(str(root).encode())
        append(str(entry).encode())
        for path in sorted(names, key=str):
            if not any(path.is_relative_to(base) for base in (root, packages, package_cache)):
                return None
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
                before = os.fstat(stream.fileno())
                if not stat.S_ISREG(before.st_mode) or before.st_size > MAX_BYTES - len(body):
                    return None
                raw = stream.read(before.st_size + 1)
                after = os.fstat(stream.fileno())
                if (len(raw) != before.st_size or before.st_mtime_ns != after.st_mtime_ns
                        or before.st_ctime_ns != after.st_ctime_ns):
                    return None
            append(str(path).encode())
            append(raw)
            if len(body) > MAX_BYTES:
                return None
        return "v1:" + _sip128(body)
    except (OSError, UnicodeError, ValueError, RuntimeError):
        return None


def paged_payload(root, dependencies, proof, token, flow):
    """Project extractor data onto exact file/line/label queries for the engine."""
    count = 0

    def target(file, lines, label=None):
        nonlocal count
        count += 1
        if count > MAX_TARGETS:
            raise ValueError("Too many paged Flow targets")
        if (file is None or len(file.encode()) > 512 or lines[1] > 10_000_000
                or label and len(label.encode()) > 256):
            return None
        return {"file": file, "lines": lines, "label": label or None}

    def node(raw, file, depth):
        if depth > 24:
            raise ValueError("Paged Flow nesting limit exceeded")
        return {**{name: raw[name] for name in ("id", "kind", "role", "title", "lines", "label", "gist", "refs")},
                "target": target(file, raw["lines"], raw["label"]),
                "children": [node(child, file, depth + 1) for child in raw["children"]]}

    files = []
    try:
        root = root.resolve(strict=True)
        paths = {Path(path).resolve() for path in dependencies}
        for record in flow["files"]:
            path = (root / record["file"]).resolve()
            file = path.relative_to(root).as_posix() if path in paths and path.is_relative_to(root) else None
            sections = []
            for section in record["sections"]:
                first = section["lines"][0]
                sections.append({**{name: section[name] for name in
                                    ("section_id", "subsection_id", "title", "lines", "summary")},
                                 "target": target(file, [first, first]),
                                 "nodes": [node(item, file, 0) for item in section["nodes"]]})
            files.append({"file": file, "title": record["title"], "sections": sections})
        payload = json.dumps({"available": True, "proof": proof, "flowToken": token,
                              "files": files}, ensure_ascii=True).encode()
        return payload if len(payload) <= 1024 * 1024 else None
    except (OSError, ValueError, RuntimeError, UnicodeError):
        return None
