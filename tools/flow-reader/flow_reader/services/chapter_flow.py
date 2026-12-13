"""Bounded chapter-flow input and projection onto accepted reader targets."""

from bisect import bisect_right
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import unicodedata

from flow_reader.compiler.inputs import declared_source_paths, source_paths


def _lines(value):
    return (isinstance(value, list) and len(value) == 2
            and all(type(line) is int for line in value) and 1 <= value[0] <= value[1])


def _strings(value, names):
    return all(isinstance(value.get(name), str) for name in names)


def _valid_node(node):
    return (isinstance(node, dict)
            and _strings(node, ("id", "title", "gist"))
            and node.get("kind") in ("beat", "proof_step")
            and node.get("role") in ("motivation", "gap", "setup", "tool", "move", "result", "example")
            and _lines(node.get("lines")) and "label" in node
            and (node["label"] is None or isinstance(node["label"], str))
            and isinstance(node.get("refs"), list)
            and all(isinstance(ref, str) for ref in node["refs"])
            and isinstance(node.get("children"), list)
            and all(_valid_node(child) for child in node["children"]))


def _valid_map(data):
    if (not isinstance(data, dict) or type(data.get("schema_version")) is not int
            or data["schema_version"] != 1 or not isinstance(data.get("files"), list)):
        return False
    sections = 0
    for file in data["files"]:
        if (not isinstance(file, dict) or not _strings(file, ("file", "title"))
                or not isinstance(file.get("sections"), list)):
            return False
        for section in file["sections"]:
            if (not isinstance(section, dict)
                    or not _strings(section, ("section_id", "subsection_id", "title", "summary"))
                    or not _lines(section.get("lines"))
                    or not isinstance(section.get("nodes"), list)
                    or not all(_valid_node(node) for node in section["nodes"])):
                return False
            sections += 1
    return sections > 0


def _stamp(info):
    return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size, info.st_ctime_ns


class ChapterFlowStore:
    def __init__(self, project_root, max_bytes=16 * 1024 * 1024):
        self.root = Path(project_root).resolve()
        self.path = self.root / ".lagrangian" / "chapter-flow.json"
        self.max_bytes = max_bytes
        self._stamp = None
        self.token = None
        self.data = None

    @contextmanager
    def _open(self):
        # Anchor the file lookup to the opened directory, including during renames.
        directory = os.open(self.path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            if (not stat.S_ISDIR(os.fstat(directory).st_mode)
                    or not self.path.resolve().is_relative_to(self.root.resolve())):
                raise ValueError("Chapter flow is outside the project")
            descriptor = os.open(self.path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                                 dir_fd=directory)
            try:
                if not stat.S_ISREG(os.fstat(descriptor).st_mode):
                    raise ValueError("Chapter flow must be a regular file")
                yield descriptor
            finally:
                os.close(descriptor)
        finally:
            os.close(directory)

    def stamp(self):
        version = self._file_version()
        return version[:4] if version is not None else None

    def _file_version(self):
        try:
            with self._open() as descriptor:
                return _stamp(os.fstat(descriptor))
        except (OSError, ValueError, RuntimeError):
            return None

    def refresh(self):
        stamp = self._file_version()
        if stamp == self._stamp:
            return
        self._stamp = stamp
        self.token = self.data = None
        if stamp is None:
            return
        try:
            with self._open() as descriptor:
                before = _stamp(os.fstat(descriptor))
                self._stamp = before
                if before[3] > self.max_bytes:
                    return
                with os.fdopen(os.dup(descriptor), "rb") as source:
                    raw = source.read(self.max_bytes + 1)
                if _stamp(os.fstat(descriptor)) != before:
                    self._stamp = None
                    return
            if len(raw) > self.max_bytes:
                return
            parsed = json.loads(raw)
            if _valid_map(parsed):
                self.data = parsed
                self.token = hashlib.sha256(raw).hexdigest()[:16]
        except (OSError, ValueError, RuntimeError, RecursionError):
            pass

    def current(self, token):
        return token is not None and token == self.token and self._file_version() == self._stamp


def _title(value):
    return " ".join(unicodedata.normalize("NFKC", value).casefold().split())


def _relative_file(root, value):
    """Expose only project-relative names, including for unmatched extractor input."""
    path = Path(value)
    try:
        return (root / path).resolve().relative_to(root).as_posix()
    except (ValueError, OSError, RuntimeError):
        return path.name


def resolve_flow_map(project, dependencies, bundle, flow_map, *, flow_token, source_map_status,
                     allow_source_ranges=True):
    """Return the accepted-target projection and whether its sources are cacheable."""
    root = project.root.resolve()
    cacheable = allow_source_ranges
    declared = set()
    try:
        if allow_source_ranges:
            dependencies = tuple(dependencies)
            declared = set(declared_source_paths(project, dependencies))
        accepted = set(source_paths(project, dependencies)) if allow_source_ranges else set()
    except OSError:
        # Discovery can fail after yielding some paths. Discard all ranges so
        # unverifiable dependencies cannot leave a partial source projection.
        accepted = set()
        cacheable = False
    by_name = {}
    # Missing sources must retain their identity and basename ambiguity.
    for path in sorted(declared):
        by_name.setdefault(path.name, []).append(path)
    anchors = bundle.manifest["anchors"]

    def label_location(label):
        if label in anchors:
            return {"section": anchors[label], "target": label}
        return bundle.flow_labels.get(label)

    files = []
    for file_flow in flow_map["files"]:
        file_rel = file_flow["file"]
        try:
            path = (root / file_rel).resolve()
        except (OSError, ValueError, RuntimeError):
            path = None
        if path not in declared:
            matches = by_name.get(Path(file_rel).name, [])
            path = matches[0] if len(matches) == 1 else None
        if path is not None and path not in accepted:
            path = None
            cacheable = False

        passages, targets, passage_targets = [], [], []
        if path is not None:
            try:
                # Carriers use character offsets into decoded original bytes.
                # Preserve CRLF and validate every span against those same bytes:
                # an accepted document can outlive edits to its saved sources.
                raw = path.read_bytes()
                digest = hashlib.sha256(raw).hexdigest()
                source = raw.decode("utf-8")
            except (OSError, UnicodeError):
                source = None
                cacheable = False
            if source is not None:
                starts = [0, *(match.end() for match in re.finditer("\n", source))]

                def line_span(span):
                    nonlocal cacheable
                    if span.get("path") != str(path):
                        return None
                    if span.get("source_hash") != digest:
                        cacheable = False
                        return None
                    if not 0 <= span["start"] < span["end"] <= len(source):
                        return None
                    return (bisect_right(starts, span["start"]),
                            bisect_right(starts, span["end"] - 1))

                for span in bundle.navigation_ranges:
                    lines = line_span(span)
                    if lines and span.get("target") in anchors:
                        targets.append((span["start"], lines, span["target"]))
                for passage in bundle.passages:
                    ranges = []
                    for span in passage.get("source_ranges", []):
                        lines = line_span(span)
                        if lines:
                            ranges.append(lines)
                            if passage.get("id") in anchors:
                                passage_targets.append((span["start"], lines, passage["id"]))
                    if ranges:
                        passages.append((passage["key"], ranges))
                targets.extend(passage_targets)
                targets.sort(key=lambda item: item[0])
                passage_targets.sort(key=lambda item: item[0])

        def overlaps(left, right):
            return left[0] <= right[1] and right[0] <= left[1]

        def source_location(lines, candidates):
            return next(({"section": anchors[target], "target": target}
                         for _, span, target in candidates if overlaps(span, lines)), None)

        def resolve_node(node, parent):
            location = source_location(node["lines"], targets)
            keys = list(dict.fromkeys(key for key, spans in passages
                                     if any(overlaps(span, node["lines"]) for span in spans)))
            if location is None:
                location = label_location(node["label"]) if node["label"] else None
            if location is None:
                location = parent
                keys = []
            result = {name: node[name] for name in
                      ("id", "kind", "role", "title", "lines", "label", "gist", "refs")}
            result.update(location, keys=keys)
            inherited = location if node["kind"] == "beat" else parent
            result["children"] = [resolve_node(child, inherited) for child in node["children"]]
            return result

        sections = []
        for section in file_flow["sections"]:
            location = source_location([section["lines"][0]] * 2, passage_targets)
            if location is None:
                location = next(({"section": heading["section"], "target": heading["id"]}
                                 for heading in bundle.manifest["outline"]
                                 if _title(heading["title"]) == _title(section["title"])), None)
            location = location or {"section": None, "target": None}
            resolved = {name: section[name] for name in
                        ("section_id", "subsection_id", "title", "lines", "summary")}
            resolved.update(location)
            resolved["nodes"] = [resolve_node(node, location) for node in section["nodes"]]
            sections.append(resolved)
        files.append({"file": path.relative_to(root).as_posix() if path else _relative_file(root, file_rel),
                      "title": file_flow["title"], "sections": sections})

    return {"available": True, "flowToken": flow_token, "revision": bundle.manifest["revision"],
            "sourceMapStatus": source_map_status, "schemaVersion": 1,
            "extractorVersion": str(flow_map.get("extractor_version", "")),
            "lang": str(flow_map.get("lang", "en")),
            "generatedAt": str(flow_map.get("generated_at", "")), "files": files}, cacheable
