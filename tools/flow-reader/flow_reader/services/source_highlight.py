"""Prove an explicit source highlight against the complete compiled HTML body."""

from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, replace
import hashlib
import os
from pathlib import Path
import re
import stat
import tempfile
import time
import unicodedata
import uuid

from flow_reader.compiler.build import compile_project
from flow_reader.compiler.execution import CompileCancellation, CompileCancelled, CompileRequest
from flow_reader.compiler.inputs import artifact_signature, shadow_sources, source_paths
from flow_reader.document.passages import PassageIndex, locate_passages, normalized, normalized_offsets, occurrences, validate_fragments
from flow_reader.document.sections import assign_block_ids
from flow_reader.services.source_mapping import mapped_source_range


MAX_SELECTION_SEGMENTS = 128


@dataclass(frozen=True)
class VerifiedHighlightArtifact:
    """Compiled final HTML artifact proven during source-highlight validation."""

    path: Path
    dependencies: frozenset[str]
    expected_artifact_signature: tuple
    document: bytes
    report: dict
    compile_log: str


class StaleSelection(ValueError):
    """The accepted inputs changed while an explicit edit was being verified."""



def selection_pattern(fragments):
    """Candidates are hints only; compilation must prove their rendered origin."""
    patterns, mathematical = [], False
    for fragment in fragments:
        parts = fragment.get("segments", [{"text": fragment["exact"]}])
        if not isinstance(parts, list) or not 1 <= len(parts) <= MAX_SELECTION_SEGMENTS:
            raise ValueError("Invalid source selection segments")
        if any(not isinstance(part, dict) or not isinstance(part.get("text"), str) for part in parts):
            raise ValueError("Invalid source selection segment")
        if normalized("".join(part.get("text", "") for part in parts)) != normalized(fragment["exact"]):
            raise ValueError("Selection segments do not match their quotation")
        pattern = []
        for number, part in enumerate(parts):
            if part.get("math"):
                if part.get("complete") is not True:
                    return None, True
                mathematical = True
                pattern.append(r"\$(?:[^$\\]|\\.){1,16384}\$")
            else:
                value = part["text"]
                if number == 0:
                    value = value.lstrip()
                if number == len(parts) - 1:
                    value = value.rstrip()
                text, _ = normalized_offsets(value, True)
                # Keep boundary spaces between text and mathematical segments.
                if value[:1].isspace():
                    text = " " + text
                if text.strip() and value[-1:].isspace():
                    text += " "
                pattern.append(re.escape(text))
        patterns.append("".join(pattern))
    return re.compile(" ".join(patterns)), mathematical


class MarkedPassages(PassageIndex):
    """Keep marker intervals in canonical passage coordinates after HTML parsing."""

    def __init__(self, source, block_sections, token):
        self.token = token
        self.marking = False
        self.start_markers = 0
        self.end_markers = 0
        self.valid = True
        self.marked = {}
        self.raw = {}
        super().__init__(source, block_sections)

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        super().handle_starttag(tag, attrs)
        if attributes.get("data-flow-source-edit") == self.token:
            edge = attributes.get("data-flow-source-edit-edge")
            if edge == "start":
                if self.marking:
                    self.valid = False
                else:
                    self.marking = True
                    self.start_markers += 1
            elif edge == "end":
                if not self.marking:
                    self.valid = False
                else:
                    self.marking = False
                    self.end_markers += 1
            else:
                self.valid = False

    def handle_data(self, data):
        if self.active and self.stack and not self.stack[-1][1]:
            passage = self.active[-1]
            if self.marking and not self.in_equation_number:
                start = sum(map(len, passage["text"]))
                interval = self.marked.setdefault(id(passage), [start, start])
                interval[1] = start + len(data)
        super().handle_data(data)

    def handle_endtag(self, tag):
        if self.stack and self.stack[-1][0] == tag:
            passage = self.stack[-1][2]
            if passage:
                self.raw[id(passage)] = "".join(passage["text"])
        super().handle_endtag(tag)

    def intervals(self):
        result = []
        for ordinal, passage in enumerate(self.passages):
            interval = self.marked.get(id(passage))
            if interval is None:
                continue
            text, offsets = normalized_offsets(self.raw[id(passage)])
            selected = [i for i, offset in enumerate(offsets)
                        if interval[0] <= offset < interval[1] and not text[i].isspace()]
            if selected:
                result.append((ordinal, selected[0], selected[-1] + 1))
        return result


def shadow_project(root, entry, relative, destination, updated):
    """Copy only the changed path; all other inputs remain read-only links."""
    files = {Path(entry): (root / entry).read_text(), relative: updated}
    shadow_sources(root, destination, files)


def source_candidates(project, dependencies, pattern):
    for path in source_paths(project, dependencies):
        original = path.read_bytes()
        try:
            source = original.decode("utf-8")
        except UnicodeDecodeError:
            continue
        text, offsets = normalized_offsets(source, True)
        for match in pattern.finditer(text):
            if match.start() == match.end():
                continue
            start, end = offsets[match.start()], offsets[match.end() - 1] + 1
            if end - start <= 65536:
                yield path, original, source, start, end


def math_hint(text):
    """Rank candidates only; this never authorizes a source edit."""
    result = []
    for character in unicodedata.normalize("NFKD", text):
        name = unicodedata.name(character, "")
        if name.startswith(("GREEK SMALL LETTER ", "GREEK CAPITAL LETTER ")):
            result.append(name.rsplit(" ", 1)[-1].lower())
        elif character.isalnum():
            result.append(character.lower())
    return "".join(result)


def paged_candidate_compiles(project, destination, *, cancellation=None):
    """The shared source must also compile with the original paged packages."""
    result = project.execute(CompileRequest(
        compiler=project.compiler, root=project.root, packages=project.packages.resolve(),
        target="pdf", entry=project.root / project.relative_entry(),
        fonts=tuple((project.root / font).resolve() for font in project.fonts),
        cancellation=cancellation))
    if result.returncode == 0:
        destination.write_bytes(result.artifact)
    return result.returncode == 0


def _rebase_candidate_report(report, shadow, root):
    """Translate shadow-root paths in a verified candidate report back to workspace root."""
    shadow_root = shadow.resolve()
    workspace_root = root.resolve()
    rebased_deps = []
    for item in report.get("dependencies", ()):
        candidate = Path(item).resolve()
        if candidate.is_relative_to(shadow_root):
            candidate = (workspace_root / candidate.relative_to(shadow_root)).resolve()
        rebased_deps.append(str(candidate))
    return {**report, "root": str(workspace_root), "dependencies": sorted(set(rebased_deps))}


def apply_highlight(project, output, bundle, dependencies, fragments, fresh, writer=None,
                    *, on_verified=None, timings=None):
    total_started = time.monotonic()
    clean = validate_fragments(fragments)
    locations = locate_passages(bundle.passages, clean)
    if any(location["state"] != "located" for location in locations):
        return "unmapped"
    expected = []
    for fragment, location in zip(clean, locations):
        ordinal = next(i for i, passage in enumerate(bundle.passages)
                       if passage["key"] == location["key"])
        passage = bundle.passages[ordinal]
        text = passage["text"]
        start = list(occurrences(text, fragment["exact"]))[location["occurrence"]]
        end = start + len(fragment["exact"])
        ignored = set()
        for eq_start, eq_end in passage.get("equation_number_ranges", ()):
            ignored.update(range(eq_start, eq_end))
        selected = [i for i in range(start, end)
                    if i not in ignored and not text[i].isspace()]
        if not selected:
            return "unmapped"
        expected.append((ordinal, selected[0], selected[-1] + 1))
    pattern, mathematical = selection_pattern(fragments)
    if pattern is None:
        return "unsupported"
    search_started = time.monotonic()
    candidates, best = [], -1
    prefix, _ = normalized_offsets(clean[0]["prefix"], True)
    suffix, _ = normalized_offsets(clean[-1]["suffix"], True)
    math_text = "".join(part["text"] for fragment in fragments
                        for part in fragment.get("segments", []) if part.get("math"))
    hint = math_hint(math_text)
    # Rendered references (for example, "Equation (3.4.25)") do not appear
    # literally in Typst source. Prefer the compiler-carried source intervals
    # when they cover this exact selection, then keep the same isolated compile
    # proof below before writing anything.
    mapped = mapped_source_range(project, dependencies, bundle, clean)
    mapped_candidate = None
    if mapped and mapped.get("status") == "located":
        path = mapped["path"]
        spans = mapped["spans"]
        raw = path.read_bytes()
        source = raw.decode("utf-8")
        if hashlib.sha256(raw).hexdigest() != mapped["source_hash"]:
            return "stale"
        start = min(span[1] for span in spans)
        end = max(span[2] for span in spans)
        if 0 <= start < end <= len(source):
            mapped_candidate = (path, raw, source, start, end)

    candidates_to_check = (
        [mapped_candidate]
        if mapped_candidate is not None
        else source_candidates(project, dependencies, pattern)
    )
    for candidate in candidates_to_check:
        _, _, source, start, end = candidate
        before, _ = normalized_offsets(source[max(0, start - 256):start], True)
        after, _ = normalized_offsets(source[end:end + 256], True)
        score = 0
        for context, observed, preceding in ((prefix, before, True), (suffix, after, False)):
            if not context:
                continue
            matches = observed.endswith if preceding else observed.startswith
            if matches(context):
                score += 2
            elif len(context) >= 12 and matches(context[-12:] if preceding else context[:12]):
                score += 1
        if hint:
            equations = re.findall(r"\$(?:[^$\\]|\\.)+\$", source[start:end])
            if math_hint("".join(equations)) == hint:
                score += 4
        if score > best:
            candidates, best = [], score
        if score == best and len(candidates) <= 24:
            candidates.append(candidate)
    search_seconds = round(time.monotonic() - search_started, 3)
    if len(candidates) > 24:
        return "unsupported"
    baseline = [passage["text"] for passage in bundle.passages]
    verified = []
    token = uuid.uuid4().hex
    root = project.root.resolve()
    marked_compile_total = marked_check_total = 0.0
    final_compile_total = paged_compile_total = parallel_verify_total = final_check_total = 0.0
    attempts = 0
    block_sections = defaultdict(lambda: "candidate")
    for path, original, source, start, end in candidates:
        for function in (["highlighted"] if mathematical else ["highlighted", "highlight"]):
            attempts += 1
            fresh()
            highlighted = f"#{function}[{source[start:end]}]"
            start_marker = (f'#html.elem("span", attrs: ("data-flow-source-edit": "{token}", '
                            f'"data-flow-source-edit-edge": "start"), []);')
            end_marker = (f'#html.elem("span", attrs: ("data-flow-source-edit": "{token}", '
                          f'"data-flow-source-edit-edge": "end"), []);')
            marked = f"{start_marker}{highlighted}{end_marker}"
            updated = source[:start] + marked + source[end:]
            with tempfile.TemporaryDirectory(prefix="source-highlight-", dir=output) as temporary:
                work = Path(temporary)
                shadow = work / "project"
                shadow_project(root, project.relative_entry(), path.relative_to(root), shadow, updated)
                # An absolute entry must still point into the verified shadow project.
                candidate_project = replace(project, root=shadow,
                                            entry=Path(project.relative_entry()))
                t0 = time.monotonic()
                report = compile_project(candidate_project, work / "marked", map_sources=False)
                marked_compile_total += time.monotonic() - t0
                fresh()
                if not report["contentGatePassed"]:
                    continue
                t0 = time.monotonic()
                document = (work / "marked/document.html").read_text()
                # Parse one complete document after globally assigning reading keys.
                keyed = assign_block_ids(document)
                index = MarkedPassages(keyed, block_sections, token)
                marked_ok = (index.valid and index.start_markers == 1 and index.end_markers == 1
                             and not index.marking and [item["text"] for item in index.passages] == baseline
                             and index.intervals() == expected)
                marked_check_total += time.monotonic() - t0
                if not marked_ok:
                    continue
                final = source[:start] + highlighted + source[end:]
                (shadow / path.relative_to(root)).write_text(final, encoding="utf-8")
                html_cancel = CompileCancellation()
                pdf_cancel = CompileCancellation()

                def run_final_html():
                    t_html = time.monotonic()
                    try:
                        final_report = compile_project(
                            candidate_project, work / "final", map_sources=False,
                            cancellation=html_cancel)
                    except CompileCancelled:
                        return False, None, None, time.monotonic() - t_html
                    if not final_report["contentGatePassed"]:
                        return False, final_report, None, time.monotonic() - t_html
                    final_bytes = (work / "final/document.html").read_bytes()
                    return True, final_report, final_bytes, time.monotonic() - t_html

                def run_paged_pdf():
                    t_pdf = time.monotonic()
                    try:
                        ok = paged_candidate_compiles(
                            candidate_project, work / "candidate.pdf",
                            cancellation=pdf_cancel)
                    except CompileCancelled:
                        return False, time.monotonic() - t_pdf
                    return ok, time.monotonic() - t_pdf

                t_parallel = time.monotonic()
                html_ok = pdf_ok = False
                final_report = final_bytes = None
                with ThreadPoolExecutor(max_workers=2) as pool:
                    html_future = pool.submit(run_final_html)
                    pdf_future = pool.submit(run_paged_pdf)
                    try:
                        for done in as_completed((html_future, pdf_future)):
                            if done is html_future:
                                html_ok, final_report, final_bytes, dt = done.result()
                                final_compile_total += dt
                                if not html_ok:
                                    pdf_cancel.cancel()
                            else:
                                pdf_ok, dt = done.result()
                                paged_compile_total += dt
                                if not pdf_ok:
                                    html_cancel.cancel()
                    except BaseException:
                        html_cancel.cancel()
                        pdf_cancel.cancel()
                        raise
                parallel_verify_total += time.monotonic() - t_parallel
                fresh()
                if not (html_ok and pdf_ok and final_bytes is not None and final_report is not None):
                    continue
                t0 = time.monotonic()
                final_passages = PassageIndex(assign_block_ids(final_bytes.decode("utf-8")), block_sections).passages
                passages_match = [item["text"] for item in final_passages] == baseline
                final_check_total += time.monotonic() - t0
                if not passages_match:
                    continue
                fresh()
                rebased_report = _rebase_candidate_report(final_report, shadow, root)
                compile_log = (work / "final/compile.log").read_text() if (work / "final/compile.log").exists() else ""
                verified.append((path, original, final, final_bytes, rebased_report, compile_log))
                break
        if len(verified) > 1:
            return "unmapped"
    if not verified:
        return "unmapped"
    path, original, updated, final_bytes, rebased_report, compile_log = verified[0]
    fresh()
    if path.read_bytes() != original:
        raise StaleSelection("Source changed during highlight verification")
    mode = stat.S_IMODE(path.stat().st_mode)
    if not mode & 0o222:
        return "unsupported"
    write_started = time.monotonic()
    updated_bytes = updated.encode("utf-8")
    expected_artifact_signature = (
        artifact_signature(project, rebased_report["dependencies"], overrides={path.resolve(): updated_bytes})
        if on_verified is not None
        else None
    )
    if expected_artifact_signature is not None:
        fresh()
    if writer is not None:
        outcome = writer(path, original, updated_bytes)
    else:
        descriptor, temporary = tempfile.mkstemp(prefix=".flow-highlight-", dir=path.parent)
        try:
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(updated_bytes)
                stream.flush()
                os.fsync(stream.fileno())
            os.chmod(temporary, mode)
            # A temporary file changes directory entry names; the final source byte
            # comparison still protects a concurrent editor save before replacement.
            if path.read_bytes() != original:
                raise StaleSelection("Source changed before highlight save")
            os.replace(temporary, path)
            outcome = "highlighted"
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
    write_seconds = round(time.monotonic() - write_started, 3)
    if outcome == "highlighted" and on_verified is not None:
        on_verified(VerifiedHighlightArtifact(
            path=path.resolve(),
            dependencies=frozenset(rebased_report["dependencies"]),
            expected_artifact_signature=expected_artifact_signature,
            document=final_bytes,
            report=rebased_report,
            compile_log=compile_log,
        ))
    if timings is not None:
        timings.update({
            "candidateSearchSeconds": search_seconds,
            "markedCompileSeconds": round(marked_compile_total, 3),
            "markedCheckSeconds": round(marked_check_total, 3),
            "finalCompileSeconds": round(final_compile_total, 3),
            "pagedCompileSeconds": round(paged_compile_total, 3),
            "parallelVerifySeconds": round(parallel_verify_total, 3),
            "finalCheckSeconds": round(final_check_total, 3),
            "writeSeconds": write_seconds,
            "totalSeconds": round(time.monotonic() - total_started, 3),
            "attempts": attempts,
        })
    return outcome
