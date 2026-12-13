"""Versioned accepted-input proof and exact paged Flow queries."""

from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import re
import struct

from flow_reader.compiler.inputs import (
    HTML_INPUT_FINGERPRINT_PREFIX, HTML_INPUT_LIMITS,
    MetadataBudget, disk_evidence_fingerprint, paged_input_records,
)
from flow_reader.compiler.packages import package_cache_root
from flow_reader.resources import READER_ROOT

MAX_INPUTS = 512
MAX_BYTES = 8 * 1024 * 1024
MAX_TARGETS = 256
MASK = (1 << 64) - 1


@dataclass(frozen=True)
class PagedInputs:
    entry: str
    proof: str
    fingerprint: str
    # Workspace path -> (extractor SHA-256, engine source proof).
    sources: dict[str, tuple[str, str]]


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


def accepted_paged_inputs(project, dependencies, source_stamp, fingerprint):
    """Project the saved bytes only after they match the compiler's evidence."""
    if not isinstance(fingerprint, str) or not re.fullmatch(
        HTML_INPUT_FINGERPRINT_PREFIX + r"[a-f0-9]{64}", fingerprint,
    ):
        return None
    try:
        with MetadataBudget(HTML_INPUT_LIMITS[0]) as budget:
            inputs = _accepted_paged_inputs(project, dependencies, source_stamp, fingerprint, budget)
            if inputs is not None:
                budget.recheck()
            return inputs
    except (OSError, UnicodeError, ValueError, RuntimeError, NotImplementedError):
        return None


def _accepted_paged_inputs(project, dependencies, source_stamp, fingerprint, budget):
    root = budget.resolve(project.root)
    entry = budget.resolve(root / project.entry)
    packages = budget.resolve(project.packages, strict=False)
    package_cache = budget.resolve(package_cache_root(resolve=False), strict=False)
    if not entry.is_relative_to(root):
        return None
    # These HTML presentation packages stay in the freshness fingerprint.
    adapters = READER_ROOT / "packages"
    wrapper_inputs = tuple(budget.resolve(path, strict=False) for path in (
        adapters / "local/flow-reader/0.1.0",
        adapters / "local/flow-inputs/0.1.0",
        adapters / "preview/mannot/0.4.0",
        package_cache / "preview/tiptoe/0.4.0",
    ))
    records = paged_input_records(project, dependencies, source_stamp, budget)
    if disk_evidence_fingerprint(records) != fingerprint:
        return None
    files = {
        Path(name): record for name, record in records["files"].items()
        if Path(name).is_relative_to(root)
        or not any(Path(name).is_relative_to(adapter) for adapter in wrapper_inputs)
    }
    if len(files) > MAX_INPUTS or entry not in files:
        return None
    body = bytearray(b"paged-flow-v1\0")
    sources = {}

    def append(value):
        if len(value) > MAX_BYTES - len(body) - 8:
            raise ValueError("Paged Flow proof exceeds the byte limit")
        body.extend(struct.pack("<Q", len(value)))
        body.extend(value)

    append(str(root).encode())
    append(str(entry).encode())
    for path, (raw, digest) in sorted(files.items(), key=lambda item: str(item[0])):
        if not any(path.is_relative_to(base) for base in (root, packages, package_cache)):
            return None
        append(str(path).encode())
        append(raw)
        if path.suffix == ".typ" and path.is_relative_to(root):
            sources[path.relative_to(root).as_posix()] = digest, "v1:" + _sip128(raw)
    return PagedInputs(entry.relative_to(root).as_posix(), "v1:" + _sip128(body),
                       fingerprint, sources)


def paged_payload(inputs, token, flow):
    """Project extractor data onto exact file/line/label queries for the engine."""
    count = 0

    def target(file, lines, source_proof, label=None):
        nonlocal count
        count += 1
        if count > MAX_TARGETS:
            raise ValueError("Too many paged Flow targets")
        if (file is None or len(file.encode()) > 512 or lines[1] > 10_000_000
                or label and len(label.encode()) > 256):
            return None
        if label:
            return {"file": file, "lines": lines, "label": label}
        if source_proof:
            return {"file": file, "lines": lines, "sourceProof": source_proof}

    def node(raw, file, source_proof, depth):
        if depth > 24:
            raise ValueError("Paged Flow nesting limit exceeded")
        return {**{name: raw[name] for name in ("id", "kind", "role", "title", "lines", "label", "gist", "refs")},
                "target": target(file, raw["lines"], source_proof, raw["label"]),
                "children": [node(child, file, source_proof, depth + 1) for child in raw["children"]]}

    files = []
    try:
        # The project-local store supplies root ownership. An explicit extractor
        # entry must also agree with the accepted managed entry.
        if (len(flow["files"]) > MAX_INPUTS
                or ("entry" in flow and flow["entry"] != inputs.entry)):
            return None
        for record in flow["files"]:
            # The extractor must name a canonical relative path in the accepted
            # graph. A live alias can never retarget an old Flow record.
            file = record["file"]
            evidence = inputs.sources.get(file)
            if evidence is None:
                file = None
            source_proof = None
            if evidence and flow.get("entry") == inputs.entry:
                digest, wire_proof = evidence
                if record.get("source_hash") == digest:
                    source_proof = wire_proof
            sections = []
            for section in record["sections"]:
                first = section["lines"][0]
                sections.append({**{name: section[name] for name in
                                    ("section_id", "subsection_id", "title", "lines", "summary")},
                                 "target": target(file, [first, first], source_proof),
                                 "nodes": [node(item, file, source_proof, 0) for item in section["nodes"]]})
            files.append({"file": file, "title": record["title"], "sections": sections})
        payload = json.dumps({"available": True, "proof": inputs.proof, "flowToken": token,
                              "files": files}, ensure_ascii=True).encode()
        return payload if len(payload) <= 1024 * 1024 else None
    except (OSError, ValueError, RuntimeError, UnicodeError):
        return None
