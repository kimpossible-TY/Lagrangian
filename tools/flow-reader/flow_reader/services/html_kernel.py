"""Fail-closed client for the Rust `flow-engine reader-html` HTML kernel."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading

from flow_reader.compiler.execution import CompileCancelled
from flow_reader.document.sections import SectionBundle

PROTOCOL_VERSION = "reader-html-v1"
PROBE_TIMEOUT_SECONDS = 10
DEFAULT_KERNEL_TIMEOUT_SECONDS = 180

_PROBE_LOCK = threading.Lock()
_PROBE_CACHE: dict[tuple[str, int, int], bool] = {}


class HtmlKernelError(ValueError):
    """Fail-closed error from a selected reader-html-capable engine."""


def clear_probe_cache() -> None:
    """Clear cached capability probes (intended for tests)."""
    with _PROBE_LOCK:
        _PROBE_CACHE.clear()


def _resolve_candidate_path(candidate: str) -> str | None:
    expanded = str(Path(candidate).expanduser())
    executable = shutil.which(expanded)
    if not executable:
        return None
    try:
        return str(Path(executable).resolve())
    except OSError:
        return None


def _probe_capability(executable: str) -> bool:
    try:
        info = Path(executable).stat()
    except OSError:
        return False
    cache_key = (executable, info.st_mtime_ns, info.st_size)
    with _PROBE_LOCK:
        cached = _PROBE_CACHE.get(cache_key)
    if cached is not None:
        return cached
    capable = False
    try:
        result = subprocess.run(
            [executable, "reader-html", "--help"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=PROBE_TIMEOUT_SECONDS,
        )
        capable = result.returncode == 0 and PROTOCOL_VERSION in (result.stdout + "\n" + result.stderr)
    except (OSError, subprocess.SubprocessError):
        capable = False
    with _PROBE_LOCK:
        _PROBE_CACHE[cache_key] = capable
    return capable


def resolve_kernel(explicit: str | None = None, *, allow_default: bool = False) -> HtmlKernelClient | None:
    """Return a verified Rust kernel client when a reader-html-v1 engine is available.

    Resolution order:
    1. Explicit engine path (`Project.engine` / `--engine`)
    2. `FLOW_TEST_ENGINE` environment variable (test parity override)
    3. `FLOW_ENGINE_PATH` environment variable (app/launcher-supplied engine)
    4. Default installed/PATH engine via `resolve_engine(None)` when `allow_default=True`

    Returns `None` only when no engine is configured or the configured engine
    lacks `reader-html-v1` capability. Once a client is returned, all calls are
    strictly fail-closed and never fall back to Python.
    """
    candidates: list[str] = []
    if explicit:
        candidates.append(explicit)
    else:
        for env_var in ("FLOW_TEST_ENGINE", "FLOW_ENGINE_PATH"):
            value = os.environ.get(env_var)
            if value:
                candidates.append(value)
                break
        if not candidates and allow_default:
            from flow_reader.services.edit_location import resolve_engine
            try:
                candidates.append(resolve_engine(None))
            except ValueError:
                return None

    for candidate in candidates:
        resolved = _resolve_candidate_path(candidate)
        if resolved and _probe_capability(resolved):
            return HtmlKernelClient(resolved)
    return None


class HtmlKernelClient:
    """Stateless, file-backed, strictly fail-closed IPC client for `reader-html`."""

    def __init__(self, executable: str):
        self.executable = executable

    def _run_json(
        self,
        arguments: list[str],
        *,
        timeout: float = DEFAULT_KERNEL_TIMEOUT_SECONDS,
        cancellation=None,
    ) -> dict:
        command = [self.executable, "reader-html", *arguments]
        subcommand = arguments[0] if arguments else "reader-html"
        if cancellation is not None:
            cancellation.check()
        try:
            if cancellation is not None:
                result = cancellation.run(command, input=None, cwd=None, timeout=timeout)
            else:
                result = subprocess.run(
                    command,
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    text=True,
                    timeout=timeout,
                    start_new_session=True,
                )
        except CompileCancelled:
            raise
        except subprocess.TimeoutExpired as error:
            raise HtmlKernelError(f"Rust HTML kernel `{subcommand}` timed out after {timeout}s") from error
        except (OSError, subprocess.SubprocessError) as error:
            raise HtmlKernelError(f"Rust HTML kernel `{subcommand}` failed to execute: {error}") from error

        if result.returncode != 0:
            detail = result.stderr.strip() or result.stdout.strip() or f"exit {result.returncode}"
            raise HtmlKernelError(f"Rust HTML kernel `{subcommand}` rejected input: {detail}")

        try:
            payload = json.loads(result.stdout)
        except ValueError as error:
            raise HtmlKernelError(f"Rust HTML kernel `{subcommand}` emitted malformed JSON") from error
        if not isinstance(payload, dict):
            raise HtmlKernelError(f"Rust HTML kernel `{subcommand}` emitted non-object JSON")
        return payload

    def normalize_and_audit(
        self,
        html_path: Path,
        output_path: Path,
        diagnostic_text: str = "",
        *,
        validate_only: bool = False,
        timeout: float = DEFAULT_KERNEL_TIMEOUT_SECONDS,
        cancellation=None,
    ) -> tuple[str, dict]:
        """Run normalize_content + ContentAudit (+ compiler diagnostic gate)."""
        html_path = Path(html_path)
        output_path = Path(output_path)
        output_path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".html-kernel-", dir=output_path.parent) as temporary:
            temp_path = Path(temporary)
            staged = temp_path / "normalized.html"
            arguments = ["normalize-audit", "--input", str(html_path), "--output", str(staged)]
            if validate_only:
                arguments.append("--validate-only")
            if diagnostic_text:
                diag_path = temp_path / "diagnostic.log"
                diag_path.write_text(diagnostic_text, encoding="utf-8")
                arguments.extend(["--diagnostic-file", str(diag_path)])
            payload = self._run_json(arguments, timeout=timeout, cancellation=cancellation)

            revision = payload.get("revision")
            report = payload.get("report")
            if (
                not isinstance(revision, str)
                or not revision
                or not isinstance(report, dict)
                or not isinstance(report.get("contentGatePassed"), bool)
            ):
                raise HtmlKernelError("Rust HTML kernel `normalize-audit` returned invalid schema")
            if not staged.is_file():
                raise HtmlKernelError("Rust HTML kernel `normalize-audit` did not write output file")
            try:
                staged_bytes = staged.read_bytes()
            except OSError as error:
                raise HtmlKernelError("Rust HTML kernel `normalize-audit` produced unreadable output") from error
            if hashlib.sha256(staged_bytes).hexdigest() != revision:
                raise HtmlKernelError("Rust HTML kernel `normalize-audit` output hash mismatch")
            os.replace(staged, output_path)
        return revision, report

    def split_document_kernel(
        self,
        doc_path: Path,
        revision: str,
        *,
        max_chars: int = 180000,
        max_blocks: int = 140,
        gzip_output: bool = False,
        source_map=None,
        source_nav_map=None,
        work_dir: Path | None = None,
        timeout: float = DEFAULT_KERNEL_TIMEOUT_SECONDS,
        cancellation=None,
    ) -> tuple[SectionBundle, dict | None]:
        """Run asset separation, block IDs, section slicing, passages, and optional gzip."""
        doc_path = Path(doc_path)
        base_dir = Path(work_dir) if work_dir is not None else doc_path.parent
        with tempfile.TemporaryDirectory(prefix="reader-html-split-", dir=base_dir) as temporary:
            temp_path = Path(temporary)
            out_dir = temp_path / "out"
            out_dir.mkdir()
            arguments = [
                "split-document",
                "--input", str(doc_path),
                "--revision", revision,
                "--out-dir", str(out_dir),
                "--max-chars", str(max_chars),
                "--max-blocks", str(max_blocks),
            ]
            if gzip_output:
                arguments.append("--gzip")
            if source_map is not None or source_nav_map is not None:
                sm_path = temp_path / "source-map.json"
                sm_path.write_text(
                    json.dumps(
                        {"sourceMap": source_map, "sourceNavigationMap": source_nav_map},
                        ensure_ascii=False,
                    ),
                    encoding="utf-8",
                )
                arguments.extend(["--source-map", str(sm_path)])

            payload = self._run_json(arguments, timeout=timeout, cancellation=cancellation)
            if payload.get("ok") is not True or not isinstance(payload.get("metaPath"), str):
                raise HtmlKernelError("Rust HTML kernel `split-document` returned invalid status")
            out_root = out_dir.resolve()
            meta_path = Path(payload["metaPath"]).resolve()
            if not meta_path.is_relative_to(out_root) or not meta_path.is_file():
                raise HtmlKernelError("Rust HTML kernel `split-document` metaPath outside output directory")
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as error:
                raise HtmlKernelError("Rust HTML kernel `split-document` produced unreadable metadata") from error
            if (
                not isinstance(meta, dict)
                or not isinstance(meta.get("manifest"), dict)
                or not isinstance(meta.get("passages"), list)
                or not isinstance(meta.get("sectionIds"), list)
                or not isinstance(meta.get("assetIds"), list)
            ):
                raise HtmlKernelError("Rust HTML kernel `split-document` metadata schema invalid")

            documents: dict[str, bytes] = {}
            section_gz: dict[str, bytes] = {}
            for section_id in meta["sectionIds"]:
                if (
                    not isinstance(section_id, str)
                    or not section_id
                    or section_id in {".", ".."}
                    or Path(section_id).name != section_id
                ):
                    raise HtmlKernelError("Invalid section ID in split-document output")
                try:
                    documents[section_id] = (out_dir / "sections" / f"{section_id}.html").read_bytes()
                    if gzip_output:
                        section_gz[section_id] = (out_dir / "sections" / f"{section_id}.html.gz").read_bytes()
                except OSError as error:
                    raise HtmlKernelError(f"Missing split-document section file for {section_id}") from error

            assets: dict[str, bytes] = {}
            asset_gz: dict[str, bytes] = {}
            for asset_id in meta["assetIds"]:
                if (
                    not isinstance(asset_id, str)
                    or not asset_id
                    or asset_id in {".", ".."}
                    or Path(asset_id).name != asset_id
                ):
                    raise HtmlKernelError("Invalid asset ID in split-document output")
                try:
                    assets[asset_id] = (out_dir / "assets" / asset_id).read_bytes()
                    if gzip_output and asset_id.endswith(".svg"):
                        asset_gz[asset_id] = (out_dir / "assets" / f"{asset_id}.gz").read_bytes()
                except OSError as error:
                    raise HtmlKernelError(f"Missing split-document asset file for {asset_id}") from error

            doc_gz = None
            if gzip_output:
                try:
                    doc_gz = (out_dir / "document.html.gz").read_bytes()
                except OSError as error:
                    raise HtmlKernelError("Missing split-document compressed document") from error

            passages = []
            for item in meta["passages"]:
                if not isinstance(item, dict):
                    raise HtmlKernelError("Invalid passage entry in split-document metadata")
                passage = dict(item)
                eq_ranges = passage.get("equation_number_ranges")
                if isinstance(eq_ranges, list):
                    passage["equation_number_ranges"] = [tuple(pair) for pair in eq_ranges]
                passages.append(passage)

            navigation_ranges = meta.get("navigationRanges", [])
            if not isinstance(navigation_ranges, list):
                raise HtmlKernelError("Invalid navigationRanges in split-document metadata")

            bundle = SectionBundle(
                meta["manifest"],
                documents,
                assets,
                passages,
                navigation_ranges,
            )
            gz_payload = (
                {"document": doc_gz, "sections": section_gz, "assets": asset_gz}
                if gzip_output
                else None
            )
            return bundle, gz_payload

    def extract_source_map_kernel(
        self,
        baseline_path: Path,
        annotated_path: Path,
        carriers,
        *,
        annotated_normalized: bool = False,
        work_dir: Path | None = None,
        timeout: float = DEFAULT_KERNEL_TIMEOUT_SECONDS,
        cancellation=None,
    ) -> dict:
        """Run full source-map normalization, navigation container matching, and carrier extraction."""
        baseline_path = Path(baseline_path)
        annotated_path = Path(annotated_path)
        base_dir = Path(work_dir) if work_dir is not None else annotated_path.parent
        with tempfile.TemporaryDirectory(prefix="reader-html-sourcemap-", dir=base_dir) as temporary:
            temp_path = Path(temporary)
            carriers_path = temp_path / "carriers.json"
            output_path = temp_path / "source-map-result.json"
            carriers_path.write_text(
                json.dumps(
                    {
                        "attribute": carriers.attribute,
                        "navigationAttribute": carriers.navigation_attribute,
                        "ranges": carriers.ranges,
                        "navigationSources": carriers.navigation_sources,
                        "annotatedNormalized": annotated_normalized,
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            arguments = [
                "extract-source-map",
                "--baseline", str(baseline_path),
                "--annotated", str(annotated_path),
                "--carriers", str(carriers_path),
                "--output", str(output_path),
            ]
            if annotated_normalized:
                arguments.append("--annotated-normalized")
            payload = self._run_json(arguments, timeout=timeout, cancellation=cancellation)
            if payload.get("ok") is not True:
                raise HtmlKernelError("Rust HTML kernel `extract-source-map` returned invalid status")
            try:
                result = json.loads(output_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as error:
                raise HtmlKernelError("Rust HTML kernel `extract-source-map` produced unreadable output") from error

        status = result.get("sourceMapStatus")
        source_map = result.get("sourceMap")
        navigation_map = result.get("sourceNavigationMap")
        complete = result.get("complete")
        verified = result.get("verified")
        if (
            status not in {"verified", "partial", "unmapped"}
            or not isinstance(source_map, dict)
            or not isinstance(navigation_map, list)
            or not isinstance(complete, bool)
            or not isinstance(verified, bool)
        ):
            raise HtmlKernelError("Rust HTML kernel `extract-source-map` returned invalid schema")

        carriers.complete = complete
        carriers.verified = verified
        carriers.navigation = navigation_map
        return {
            "sourceMapStatus": status,
            "complete": complete,
            "verified": verified,
            "sourceMap": source_map,
            "sourceNavigationMap": navigation_map,
        }

    def marked_passages_kernel(
        self,
        marked_path: Path,
        token: str,
        *,
        timeout: float = DEFAULT_KERNEL_TIMEOUT_SECONDS,
        cancellation=None,
    ) -> dict:
        """Verify edit markers and extract passage texts and intervals in one Rust call."""
        payload = self._run_json(
            ["marked-passages", "--input", str(marked_path), "--token", token],
            timeout=timeout,
            cancellation=cancellation,
        )
        valid = payload.get("valid")
        start_markers = payload.get("startMarkers")
        end_markers = payload.get("endMarkers")
        marking = payload.get("marking")
        texts = payload.get("texts")
        raw_intervals = payload.get("intervals")
        if (
            not isinstance(valid, bool)
            or type(start_markers) is not int
            or type(end_markers) is not int
            or not isinstance(marking, bool)
            or not isinstance(texts, list)
            or any(not isinstance(t, str) for t in texts)
            or not isinstance(raw_intervals, list)
        ):
            raise HtmlKernelError("Rust HTML kernel `marked-passages` returned invalid schema")
        intervals: list[tuple[int, int, int]] = []
        for entry in raw_intervals:
            if (
                not isinstance(entry, list)
                or len(entry) != 3
                or any(type(v) is not int for v in entry)
            ):
                raise HtmlKernelError("Rust HTML kernel `marked-passages` returned invalid interval")
            intervals.append((entry[0], entry[1], entry[2]))
        return {
            "valid": valid,
            "startMarkers": start_markers,
            "endMarkers": end_markers,
            "marking": marking,
            "texts": texts,
            "intervals": intervals,
        }

    def passage_texts_kernel(
        self,
        final_path: Path,
        *,
        timeout: float = DEFAULT_KERNEL_TIMEOUT_SECONDS,
        cancellation=None,
    ) -> list[str]:
        """Extract ordered non-empty passage texts from a compiled HTML document."""
        payload = self._run_json(
            ["passage-texts", "--input", str(final_path)],
            timeout=timeout,
            cancellation=cancellation,
        )
        texts = payload.get("texts")
        if not isinstance(texts, list) or any(not isinstance(t, str) for t in texts):
            raise HtmlKernelError("Rust HTML kernel `passage-texts` returned invalid schema")
        return texts
