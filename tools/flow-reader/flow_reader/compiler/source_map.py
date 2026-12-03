"""Compile-only source carriers, accepted only when the exported HTML agrees.

The scanner deliberately recognizes a subset of markup. Isolated compilation
must carry each range into a corresponding accepted block with the same identity
and canonical text. Carriers are discarded before publication.
"""

from collections import Counter, defaultdict
from dataclasses import replace
from html.parser import HTMLParser
import hashlib
import json
import re
from threading import Lock
import time
import uuid

from flow_reader.compiler.audit import diagnostic_warnings, unhandled_warnings
from flow_reader.compiler.inputs import shadow_sources, source_paths
from flow_reader.document.content import MathHtmlEmbedding, namespace_svg_ids, unwrap_label_wrappers
from flow_reader.document.figures import stamp_canvas_identities
from flow_reader.document.passages import PassageIndex, map_raw_range
from flow_reader.document.sections import assign_block_ids, separate_assets
from flow_reader.services.compile_daemon import ResidentCompileDaemon, ResidentCompileError
from flow_reader.services.html_kernel import resolve_kernel

MAX_RANGES = 100000
MAX_CACHED_CARRIER_BYTES = 64 * 1024 * 1024
SOURCE_MAP_TIMEOUT = 180


def compile_source_map(project, dependencies, request, baseline, work, *,
                       baseline_path=None, baseline_passages=None, carrier_cache=None):
    """Build optional correspondence without making carrier failure a compile failure."""
    started = time.monotonic()
    root = project.root.resolve()
    carriers, sources = (carrier_cache or SourceCarrierCache()).prepare(
        root, source_paths(project, dependencies), request.cancellation,
    )
    request = replace(request, timeout=SOURCE_MAP_TIMEOUT, purpose="source-map")
    executor = project.execute
    if isinstance(executor, ResidentCompileDaemon) and executor.supports_source_maps:
        return resident_source_map(executor, request, sources, carriers, baseline, baseline_path, work, started)
    shadow = work / "source-root"
    shadow_sources(root, shadow, sources)
    compile_started = time.monotonic()
    result = executor(replace(request, root=shadow))
    compile_seconds = round(time.monotonic() - compile_started, 3)
    if result.returncode or unhandled_warnings(diagnostic_warnings(result.stderr)):
        return {
            "sourceMap": {},
            "sourceMapStatus": "compiler-rejected",
            "sourceMapTimings": {
                "compileSeconds": compile_seconds,
                "extractSeconds": 0.0,
                "totalSeconds": round(time.monotonic() - started, 3),
            },
        }
    extract_started = time.monotonic()
    kernel = resolve_kernel(getattr(project, "engine", None))
    if kernel is not None:
        annotated_path = work / "source-map-annotated.raw.html"
        annotated_path.write_bytes(result.artifact)
        if baseline_path is None:
            baseline_path = work / "source-map-baseline.html"
            baseline_path.write_text(baseline, encoding="utf-8")
        extracted = kernel.extract_source_map_kernel(
            baseline_path,
            annotated_path,
            carriers,
            annotated_normalized=False,
            work_dir=work,
            cancellation=request.cancellation,
        )
        extract_seconds = round(time.monotonic() - extract_started, 3)
        return {
            "sourceMap": extracted["sourceMap"],
            "sourceNavigationMap": extracted["sourceNavigationMap"],
            "sourceMapStatus": extracted["sourceMapStatus"],
            "sourceMapTimings": {
                "compileSeconds": compile_seconds,
                "extractSeconds": extract_seconds,
                "totalSeconds": round(time.monotonic() - started, 3),
                "htmlKernel": "rust",
            },
        }
    baseline_text = baseline if baseline is not None else baseline_path.read_text(encoding="utf-8")
    annotated = carriers.normalize(result.artifact.decode("utf-8"))
    mapping = carriers.extract(baseline_text, annotated, baseline_passages=baseline_passages)
    extract_seconds = round(time.monotonic() - extract_started, 3)
    return {"sourceMap": mapping, "sourceNavigationMap": carriers.navigation,
            "sourceMapStatus": "verified" if carriers.complete else "partial" if mapping else "unmapped",
            "sourceMapTimings": {
                "compileSeconds": compile_seconds,
                "extractSeconds": extract_seconds,
                "totalSeconds": round(time.monotonic() - started, 3),
                "htmlKernel": "python",
            }}


def resident_source_map(executor, request, sources, carriers, baseline, baseline_path, work, started):
    if baseline_path is None:
        baseline_path = work / "source-map-baseline.html"
        baseline_path.write_text(baseline, encoding="utf-8")
    carriers_path = work / "source-map-carriers.json"
    carriers_path.write_text(json.dumps(carriers.payload(), ensure_ascii=False), encoding="utf-8")
    response, output = executor.compile_source_map(request, sources, carriers_path, baseline_path, work)
    compile_seconds = round(response.get("compileMillis", 0) / 1000, 3)
    extract_seconds = round(response.get("auditMillis", 0) / 1000, 3)
    if response.get("returncode") != 0 or unhandled_warnings(diagnostic_warnings(response.get("stderr", ""))):
        result = {"sourceMap": {}, "sourceMapStatus": "compiler-rejected"}
    else:
        try:
            result = carriers.result(json.loads(output.read_text(encoding="utf-8")))
        except (OSError, ValueError) as error:
            raise ResidentCompileError("Invalid source map from resident compiler") from error
        result.pop("complete")
        result.pop("verified")
    result["sourceMapTimings"] = {
        "compileSeconds": compile_seconds,
        "extractSeconds": extract_seconds,
        "totalSeconds": round(time.monotonic() - started, 3),
        "htmlKernel": "resident-rust",
    }
    return result


def markup_ranges(source, *, invocations=False, include_labels=True):
    """Recognize prose/content calls, computed references and whole equations.

    Unknown hash expressions are skipped through their line and balanced code
    delimiters. Content arguments of direct calls such as #proof[...] recurse
    in markup mode, including content returned by closures in call arguments.
    Definitions, raw code and strings do not become prose candidates.
    Excerpts can exclude attached labels while carriers retain them.
    """
    length = len(source)
    call_pattern = re.compile(r"#[\w-]+(?:\.[\w-]+)*")
    reference_pattern = re.compile(r"#\s*\(\s*s\.ref\s*\)\s*\(")
    label_reference_pattern = re.compile(r"@[\w.:-]+")
    ident_pattern = re.compile(r"[^\W\d][\w-]*(?:\.[^\W\d][\w-]*)*")
    code_keywords = frozenset({
        "let", "set", "show", "if", "for", "while", "import", "include", "context",
    })

    def is_frame_call(name):
        return name in {"canvas", "html.frame"} or name.endswith(".canvas")

    def skip_comment(position):
        if source.startswith("//", position):
            end = source.find("\n", position)
            return length if end < 0 else end
        if source.startswith("/*", position):
            depth, position = 1, position + 2
            while position < length and depth:
                if source.startswith("/*", position):
                    depth, position = depth + 1, position + 2
                elif source.startswith("*/", position):
                    depth, position = depth - 1, position + 2
                else:
                    position += 1
            return position
        return position

    def skip_ws_comments(position):
        while position < length:
            if source[position].isspace():
                position += 1
            elif source.startswith(("//", "/*"), position):
                position = skip_comment(position)
            else:
                break
        return position

    def opaque(position, closing=None, *, stop_chars="\n"):
        while position < length:
            if source.startswith(("//", "/*"), position):
                position = skip_comment(position)
            elif source[position] == '"':
                position += 1
                while position < length:
                    if source[position] == "\\":
                        position += 2
                    elif source[position] == '"':
                        position += 1
                        break
                    else:
                        position += 1
            elif source[position] == "`":
                count = len(source[position:]) - len(source[position:].lstrip("`"))
                end = source.find("`" * count, position + count)
                position = length if end < 0 else end + count
            elif source[position] in "([{":
                position = opaque(position + 1, {"(": ")", "[": "]", "{": "}"}[source[position]])
            elif closing and source[position] == closing:
                return position + 1
            elif not closing and (source[position] in ")]}" or source[position] in stop_chars):
                return position
            else:
                position += 1
        return position

    def skip_frame_arguments(position):
        if position < length and source[position] == "(":
            position = opaque(position + 1, ")")
        while position < length and source[position] == "[":
            position = opaque(position + 1, "]")
        return position

    def arguments(position, closing):
        while position < length:
            character = source[position]
            if character == closing:
                return position + 1
            if character == "[":
                position = yield from markup(position + 1, True)
            elif character in "({":
                position = yield from arguments(position + 1, {"(": ")", "{": "}"}[character])
            elif character == '"':
                position += 1
                while position < length:
                    if source[position] == "\\":
                        position += 2
                    elif source[position] == '"':
                        position += 1
                        break
                    else:
                        position += 1
            elif character == "`":
                count = len(source[position:]) - len(source[position:].lstrip("`"))
                end = source.find("`" * count, position + count)
                position = length if end < 0 else end + count
            elif source.startswith(("//", "/*"), position):
                position = skip_comment(position)
            elif character.isdigit():
                while position < length and (source[position].isalnum() or source[position] in "._"):
                    position += 1
            elif character.isalpha() or character == "_":
                ident = ident_pattern.match(source, position)
                name = ident[0]
                end = ident.end()
                if name in code_keywords:
                    if closing == ")":
                        position = opaque(end, stop_chars=",;")
                    else:
                        position = opaque(skip_ws_comments(end), stop_chars=";\n")
                        if name == "if":
                            while True:
                                nxt = skip_ws_comments(position)
                                nxt_ident = ident_pattern.match(source, nxt)
                                if not nxt_ident or nxt_ident[0] != "else":
                                    break
                                position = opaque(skip_ws_comments(nxt_ident.end()), stop_chars=";\n")
                elif is_frame_call(name):
                    position = skip_frame_arguments(end)
                else:
                    position = end
            else:
                position += 1
        return position

    def attached_label_end(position):
        label = re.match(r"\s*#?<[^<>\s]+>", source[position:])
        if label:
            position += label.end()
        # Computed labels must attach to the original element, rather than an
        # empty carrier emitted between the element and the label expression.
        tail = re.match(r"[ \t]*#(?:[\w.-]+|\([\w.-]+\))", source[position:])
        if tail:
            position += tail.end()
            while position < length and source[position] in "([":
                position = opaque(position + 1, {"(": ")", "[": "]"}[source[position]])
        return position

    def markup(position, closing=False):
        initial = position
        while position < length:
            character = source[position]
            if position == initial or source[position - 1] == "\n":
                prefix = re.match(r"[ \t]*(?:(?:[-+/]|[0-9]+\.)[ \t]+)?", source[position:])
                if prefix.end():
                    position += prefix.end()
                    continue
            if character == "]" and closing:
                return position + 1
            if character == "=" and not source[source.rfind("\n", 0, position) + 1:position].strip():
                position = opaque(position)
                continue
            if (character in "-+" and source[position + 1:position + 2].isspace()
                    and not source[source.rfind("\n", 0, position) + 1:position].strip()):
                position += 1
                continue
            if source.startswith(("//", "/*"), position):
                # Reuse the code skipper, without consuming the next prose line.
                position = opaque(position)
            elif character == "`":
                count = len(source[position:]) - len(source[position:].lstrip("`"))
                end = source.find("`" * count, position + count)
                position = length if end < 0 else end + count
            elif character == "\\":
                position += 2
            elif character == "$":
                end = position + 1
                while end < length and source[end] != "$":
                    if source[end] == "\\":
                        end += 2
                    elif source[end] == "#":
                        call = call_pattern.match(source, end)
                        end = call.end() if call else end + 1
                        while end < length and source[end] in "([{":
                            end = opaque(end + 1, {"(": ")", "[": "]", "{": "}"}[source[end]])
                    else:
                        end += 1
                if end < length:
                    # Labels must stay attached to the equation, inside its
                    # carrier; attaching them to html.elem changes references.
                    if include_labels:
                        end = attached_label_end(end + 1) - 1
                    yield position, end + 1, "math"
                position = min(length, end + 1)
            elif character == "#":
                reference = reference_pattern.match(source, position)
                if reference:
                    end = opaque(reference.end(), ")")
                    yield position, end, "reference"
                    position = end
                    continue
                invocation_start = position
                call = call_pattern.match(source, position)
                if not call:
                    end = position + 1
                    if end < length and source[end] in "({":
                        end = opaque(end + 1, {"(": ")", "{": "}"}[source[end]])
                        while end < length and source[end] in "([":
                            end = opaque(end + 1, {"(": ")", "[": "]"}[source[end]])
                        position = end
                    elif end < length and source[end] == "<":
                        end = source.find(">", end + 1)
                        position = length if end < 0 else end + 1
                    else:
                        position = opaque(end)
                    continue
                end = call.end()
                name = call[0][1:]
                if name in code_keywords:
                    position = opaque(skip_ws_comments(end))
                    continue
                if is_frame_call(name):
                    position = skip_frame_arguments(end)
                else:
                    if end < length and source[end] == "(":
                        end = yield from arguments(end + 1, ")")
                    if end < length and source[end] == "[":
                        position = yield from markup(end + 1, True)
                    else:
                        # A variable or unknown expression is not literal prose.
                        position = end
                if invocations and position > call.end():
                    if include_labels:
                        position = attached_label_end(position)
                    yield invocation_start, position, "invocation"
            elif character == "[":
                position = yield from markup(position + 1, True)
            elif character in "\n\r*<>@_{}]":
                if character == "<":
                    end = source.find(">", position + 1)
                    position = length if end < 0 else end + 1
                elif character == "@":
                    label = label_reference_pattern.match(source, position)
                    body = source[position + 1:label.end()].rstrip(".:") if label else ""
                    if body:
                        end = position + 1 + len(body)
                        if end < length and source[end] == "[":
                            end = opaque(end + 1, "]")
                        yield position, end, "reference"
                        position = end
                    else:
                        position += 1
                else:
                    position += 1
            else:
                end = position + 1
                while (end < length and source[end] not in '#$[]{}*_<>@`\\\n\r'
                       and not source.startswith(("//", "/*"), end)):
                    end += 1
                start = position
                while start < end and source[start].isspace():
                    start += 1
                stop = end
                while stop > start and source[stop - 1].isspace():
                    stop -= 1
                if stop > start:
                    yield start, stop, "text"
                position = end
        return position

    yield from markup(0)


class SourceCarriers:
    """Private carrier identities and their original saved source ranges."""

    def __init__(self, attribute=None, navigation_attribute=None):
        self.attribute = attribute or "data-flow-source-" + uuid.uuid4().hex
        self.navigation_attribute = navigation_attribute or "data-flow-navigation-" + uuid.uuid4().hex
        self.ranges = {}
        self.navigation_sources = {}
        self.navigation = []
        self.verified = False
        self.complete = False

    def instrument(self, path):
        _, content, ranges, navigation_sources = instrument_source(
            path, path.read_bytes(), self.attribute, self.navigation_attribute, str(path),
        )
        self.register(ranges, navigation_sources)
        return content

    def register(self, ranges, navigation_sources):
        if len(self.ranges) + len(self.navigation_sources) + len(ranges) + len(navigation_sources) > MAX_RANGES:
            raise ValueError("Source range carrier limit exceeded")
        self.ranges.update(ranges)
        self.navigation_sources.update(navigation_sources)

    def payload(self):
        return {
            "attribute": self.attribute,
            "navigationAttribute": self.navigation_attribute,
            "ranges": self.ranges,
            "navigationSources": self.navigation_sources,
        }

    def result(self, result):
        if (not isinstance(result, dict)
                or result.get("sourceMapStatus") not in {"verified", "partial", "unmapped"}
                or not isinstance(result.get("sourceMap"), dict)
                or not isinstance(result.get("sourceNavigationMap"), list)
                or not isinstance(result.get("complete"), bool)
                or not isinstance(result.get("verified"), bool)):
            raise ValueError("Invalid carrier result schema")
        self.complete = result["complete"]
        self.verified = result["verified"]
        self.navigation = result["sourceNavigationMap"]
        return {key: result[key] for key in (
            "sourceMapStatus", "sourceMap", "sourceNavigationMap", "complete", "verified",
        )}

    def normalize(self, content):
        """Keep compile-only empty markers native to their exported namespace."""
        parser = CarrierMathHtml(self.attribute)
        parser.feed(content)
        return stamp_canvas_identities(unwrap_label_wrappers(namespace_svg_ids("".join(parser.output))))

    def extract(self, baseline, annotated, *, baseline_passages=None):
        """Keep only uniquely corresponding accepted block identities and text.

        Empty carriers can change Typst's paragraph/whitespace scaffolding. The
        original HTML is always delivered. Changed or missing blocks are never
        mapped; duplicate identities require the complete ordered block sequence
        to agree so an earlier change cannot shift their occurrence numbers.
        """
        self.verified = self.complete = False
        base_keyed = assign_block_ids(separate_assets(baseline)[0])
        ann_keyed = assign_block_ids(separate_assets(annotated)[0])
        self.navigation = navigation_mapping(
            baseline, annotated, self,
            baseline_prepared=base_keyed, annotated_prepared=ann_keyed,
        )
        dummy_blocks = defaultdict(lambda: "")
        index = CarrierPassages(ann_keyed, dummy_blocks, self)
        if not index.valid or index.carrier_stack:
            return {}
        accepted = (
            baseline_passages
            if baseline_passages is not None
            else PassageIndex(base_keyed, dummy_blocks).passages
        )
        original = {part["key"]: part["text"] for part in accepted}
        def signature(part):
            return part["key"].rsplit("-", 1)[0], part["text"]
        before, after = list(map(signature, accepted)), list(map(signature, index.passages))
        counts = Counter(before + after)
        self.complete = before == after
        result = {part["key"]: {"text": part["text"], "ranges": part["source_ranges"]}
                for part in index.passages
                if part.get("source_ranges") and original.get(part["key"]) == part["text"]
                and (self.complete or counts[signature(part)] == 2)}
        self.verified = bool(result)
        return result



class SourceCarrierCache:
    """Reuse the latest instrumentation per dependency in one reader session."""

    def __init__(self):
        self.attribute = "data-flow-source-" + uuid.uuid4().hex
        self.navigation_attribute = "data-flow-navigation-" + uuid.uuid4().hex
        self._files = {}
        self._lock = Lock()

    def prepare(self, root, paths, cancellation=None):
        carriers = SourceCarriers(self.attribute, self.navigation_attribute)
        sources, records = {}, {}
        budget = MAX_CACHED_CARRIER_BYTES
        with self._lock:
            for path in paths:
                if cancellation is not None:
                    cancellation.check()
                raw = path.read_bytes()
                digest = hashlib.sha256(raw).hexdigest()
                relative = path.relative_to(root)
                record = self._files.get(path)
                if record is None or record[0] != digest:
                    record = instrument_source(
                        path, raw, self.attribute, self.navigation_attribute, relative.as_posix(),
                        digest=digest,
                    )
                _, content, ranges, navigation_sources = record
                carriers.register(ranges, navigation_sources)
                if content is not None:
                    sources[relative] = content
                # Allow for Python's widest Unicode storage per character.
                cost = 4 * len(content or "")
                if cost <= budget:
                    records[path] = record
                    budget -= cost
            self._files = records
        return carriers, sources


def instrument_source(path, raw, attribute, navigation_attribute, identity, *, digest=None):
    digest = digest or hashlib.sha256(raw).hexdigest()
    try:
        source = raw.decode("utf-8")
    except UnicodeDecodeError:
        return digest, None, {}, {}
    # A file uses the same marker ids regardless of dependency order. The full
    # digest avoids aliases between files without maintaining a path registry.
    file_tag = hashlib.sha256(identity.encode()).hexdigest()
    events, ranges, navigation_sources = [], {}, {}
    for index, (start, end, kind) in enumerate(markup_ranges(source, invocations=True)):
        if index >= MAX_RANGES:
            raise ValueError("Source range carrier limit exceeded")
        identifier = f"{file_tag}_{index}"
        navigation = kind == "invocation"
        target = navigation_sources if navigation else ranges
        target[identifier] = {"path": str(path), "source_hash": digest,
                              "start": start, "end": end, "kind": kind}
        body = source[start:end]
        tag = "div" if (kind == "math" and body[1:2].isspace()
                        and body.rsplit("$", 1)[0][-1:].isspace()) else "span"
        marker_attribute = navigation_attribute if navigation else attribute

        def edge(name):
            return (f'#html.elem("{tag}", attrs: ({json.dumps(marker_attribute)}: "{identifier}", '
                    f'"data-flow-source-edge": "{name}"), []);')

        events.extend(((start, 1, -end, edge("start")), (end, 0, -start, edge("end"))))
    pieces, previous = [], 0
    for position, _, _, marker in sorted(events):
        pieces.extend((source[previous:position], marker))
        previous = position
    pieces.append(source[previous:])
    return digest, "".join(pieces), ranges, navigation_sources


_NAV_EXCLUDED_TAGS = frozenset({"nav", "svg", "math"})
_NAV_PAINT_TAGS = frozenset({"svg", "img", "hr", "canvas"})


class NavigationContainers(HTMLParser):
    """Index complete compiler-bracketed containers without selection ranges."""

    def __init__(self, source, carriers, *, prepared=False):
        super().__init__(convert_charrefs=True)
        self.carriers = carriers
        self.stack, self.scopes, self.containers = [], [], []
        self.container_scopes, self.coverage = {}, {}
        self.content_containers = set()
        self.valid = True
        self._body_depth = 0
        self._excluded_depth = 0
        self._container_stack = []
        self._node_stack = []
        self.feed(source if prepared else assign_block_ids(separate_assets(source)[0]))

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        marker = self.carriers.attribute in attributes or self.carriers.navigation_attribute in attributes
        identifier = attributes.get(self.carriers.navigation_attribute)
        if identifier in self.carriers.navigation_sources:
            if attributes.get("data-flow-source-edge") == "start":
                self.scopes.append(identifier)
            elif self.scopes and self.scopes[-1] == identifier:
                self.scopes.pop()
            else:
                self.valid = False
        is_container = False
        node = None
        if not marker:
            if self._body_depth > 0 and self._excluded_depth == 0:
                callout = tag == "div" and "flow-callout" in attributes.get("class", "").split()
                figure = tag == "figure" or "data-flow-canvas" in attributes
                if (callout or figure) and attributes.get("id"):
                    is_container = True
            if is_container or self._container_stack:
                node = [tag, sorted(attrs), []]
                if self._node_stack:
                    self._node_stack[-1][2].append(node)
            if is_container:
                self.containers.append({
                    "target": attributes["id"],
                    "node": node,
                    "carriers": list(self.scopes),
                    "ancestors": list(self._container_stack),
                })
                self.container_scopes[id(node)] = set(self.scopes)
            elif tag in _NAV_PAINT_TAGS:
                self.check_containment()
        if tag not in MathHtmlEmbedding.VOID:
            self.stack.append((tag, node, is_container))
            if node is not None:
                self._node_stack.append(node)
            if is_container:
                self._container_stack.append(id(node))
            if tag == "body":
                self._body_depth += 1
            elif tag in _NAV_EXCLUDED_TAGS:
                self._excluded_depth += 1

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in MathHtmlEmbedding.VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if self.stack and self.stack[-1][0] == tag:
            _, node, is_container = self.stack[-1]
            if is_container and id(node) not in self.content_containers:
                # Empty containers can still paint a border or background.
                self.check_containment()
            self.stack.pop()
            if node is not None:
                self._node_stack.pop()
            if is_container:
                self._container_stack.pop()
            if tag == "body":
                self._body_depth -= 1
            elif tag in _NAV_EXCLUDED_TAGS:
                self._excluded_depth -= 1

    def handle_data(self, data):
        if data.strip():
            self.check_containment()
        if self._node_stack:
            children = self._node_stack[-1][2]
            if children and isinstance(children[-1], str):
                children[-1] += data
            else:
                children.append(data)

    def check_containment(self):
        if not self._container_stack and not self.scopes:
            return
        if self._container_stack:
            self.content_containers.update(self._container_stack)
        for identifier in self.scopes:
            covered = {cid for cid in self._container_stack
                       if identifier in self.container_scopes[cid]}
            if identifier in self.coverage:
                self.coverage[identifier].intersection_update(covered)
            else:
                self.coverage[identifier] = covered


_GENERATED_READER_ID = re.compile(r"reader-(?:callout-|figure-)?[0-9a-f]{20}-[0-9]+")
_GENERATED_TOKEN = re.compile(r"(?:loc|flow-svg|canvas|graphic|decoration)-\d+")
_NORMALIZED_NAV_ATTRS = frozenset({
    "id", "href", "xlink:href", "clip-path", "filter", "mask", "style", "aria-labelledby",
})


def navigation_signature(node):
    """Compare accepted paint/structure while discarding private empty markers."""
    if isinstance(node, str):
        return " ".join(node.split())
    tag, attributes, children = node
    accepted_attributes = []
    for name, value in attributes:
        if name == "data-reader-key" or (name == "id" and _GENERATED_READER_ID.fullmatch(value or "")):
            continue
        if name in _NORMALIZED_NAV_ATTRS:
            value = _GENERATED_TOKEN.sub("generated", value or "")
        accepted_attributes.append((name, value))
    children = [value for child in children if (value := navigation_signature(child))]
    return [tag, accepted_attributes, children]


def navigation_mapping(baseline, annotated, carriers, *, baseline_prepared=None, annotated_prepared=None):
    """Bind invocation ranges only to matching complete accepted containers."""
    accepted = NavigationContainers(
        baseline_prepared if baseline_prepared is not None else baseline,
        carriers,
        prepared=baseline_prepared is not None,
    )
    mapped = NavigationContainers(
        annotated_prepared if annotated_prepared is not None else annotated,
        carriers,
        prepared=annotated_prepared is not None,
    )
    if not mapped.valid or mapped.scopes:
        return []
    def signature(container):
        return json.dumps(navigation_signature(container["node"]), ensure_ascii=False)
    before, after = list(map(signature, accepted.containers)), list(map(signature, mapped.containers))
    complete = before == after
    before_index = None
    if not complete:
        before_index = {}
        for i, value in enumerate(before):
            before_index.setdefault(value, []).append(i)
    candidates = {}
    for number, container in enumerate(mapped.containers):
        if complete:
            target = accepted.containers[number]["target"]
        else:
            matches = before_index.get(after[number], ())
            target = accepted.containers[matches[0]]["target"] if len(matches) == 1 else None
        if target is not None:
            for identifier in container["carriers"]:
                if id(container["node"]) in mapped.coverage.get(identifier, ()):
                    candidates.setdefault(identifier, []).append({**container, "target": target})
    result = []
    for identifier, entries in candidates.items():
        # A callout can own all paint inside its wrapper figure. Only discard
        # ancestors: sibling figures or paint outside the callout must remain
        # separate output rather than inheriting its navigation destination.
        ancestors = {ancestor for entry in entries for ancestor in entry["ancestors"]}
        preferred = [entry for entry in entries if id(entry["node"]) not in ancestors]
        if len(preferred) == 1:
            result.append({**carriers.navigation_sources[identifier], "target": preferred[0]["target"]})
    return result


class CarrierMathHtml(MathHtmlEmbedding):
    """Empty carriers inside math must not create HTML integration wrappers."""

    def __init__(self, attribute):
        super().__init__()
        self.attribute, self.retagged, self.tag_text = attribute, [], None

    def get_starttag_text(self):
        return self.tag_text or super().get_starttag_text()

    def start(self, tag, self_closing, attrs):
        in_math = (self.stack and self.stack[-1][1] == "math"
                   and self.stack[-1][0] not in self.TOKENS)
        if in_math and self.attribute in dict(attrs):
            self.tag_text = re.sub(r"^<[^\s>]+", "<mrow", super().get_starttag_text())
            if not self_closing:
                self.retagged.append((len(self.stack), tag))
            tag = "mrow"
        try:
            super().start(tag, self_closing, attrs)
        finally:
            self.tag_text = None

    def handle_endtag(self, tag):
        if self.retagged and self.retagged[-1] == (len(self.stack) - 1, tag):
            self.retagged.pop()
            tag = "mrow"
        super().handle_endtag(tag)


class CarrierPassages(PassageIndex):
    """Translate compiler-carried ranges into normalized HTML block offsets."""

    def __init__(self, source, blocks, carriers):
        self.carriers, self.carrier_stack, self.raw_ranges = carriers, [], {}
        self.valid = True
        super().__init__(source, blocks)

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        identifier = attributes.get(self.carriers.attribute)
        super().handle_starttag(tag, attrs)
        if identifier in self.carriers.ranges:
            if attributes.get("data-flow-source-edge") == "start":
                if self.carrier_stack:
                    self.valid = False
                self.carrier_stack.append(identifier)
            elif self.carrier_stack and self.carrier_stack[-1] == identifier:
                self.carrier_stack.pop()
            else:
                self.valid = False

    def handle_data(self, data):
        if (self.active and self.stack and not self.stack[-1][1]
                and self.carrier_stack and not self.in_equation_number):
            passage = self.active[-1]
            offset = self._passage_raw_length(passage)
            ranges = self.raw_ranges.setdefault(id(passage), [])
            identifier = self.carrier_stack[-1]
            if ranges and ranges[-1][2] == identifier and ranges[-1][1] == offset:
                ranges[-1][1] += len(data)
            else:
                ranges.append([offset, offset + len(data), identifier])
        super().handle_data(data)

    def _finalize_passage(self, passage, text, offsets):
        result = []
        for start, end, identifier in self.raw_ranges.pop(id(passage), ()):
            mapped = map_raw_range(text, offsets, start, end, strip_whitespace=False)
            if mapped is not None:
                result.append({**self.carriers.ranges[identifier],
                               "text_start": mapped[0], "text_end": mapped[1]})
        passage["source_ranges"] = result
