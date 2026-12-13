"""Isolated HTML compilation with shared content acceptance."""
from __future__ import annotations
import argparse
from dataclasses import replace
from collections import Counter
from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import time
from flow_reader.compiler.audit import audit_compiled_html
from flow_reader.compiler.inputs import evidence_fingerprint
from flow_reader.compiler.project import Project
from flow_reader.compiler.execution import CompileRequest
from flow_reader.compiler.packages import ensure_prepared_packages, prepare_packages
from flow_reader.compiler.source_map import compile_source_map
from flow_reader.resources import READER_ROOT as HERE
from flow_reader.services.compile_daemon import (
    ResidentCompileError, resident_compile_available, selected_compile_executor,
)
from flow_reader.services.html_kernel import HtmlKernelError, resolve_kernel


@contextmanager
def document_request(project: Project, output: Path, *, geometry=None, canvases=None,
                     decorations=None, overlays=(), package_cache_dir: Path | None = None,
                     reuse_packages: bool | None = None, timestamp=None, system_fonts=None):
    """Own the prepared HTML request and its temporary or cached package overlay lifetime."""
    root = project.root.resolve()
    entry = project.relative_entry()
    output.mkdir(parents=True, exist_ok=True)
    if reuse_packages is None:
        reuse_packages = resident_compile_available(project)
    wrapper = ('#import "@local/flow-reader:0.1.0": apply-reader\n'
               '#show: apply-reader\n'
               f'#include {json.dumps("/" + entry, ensure_ascii=False)}\n')
    # The temporary package overlay lives beside the result, outside the source.
    with tempfile.TemporaryDirectory(prefix="compile-", dir=output) as temporary:
        work = Path(temporary)
        if reuse_packages:
            packages_dir = ensure_prepared_packages(
                project.packages.resolve(),
                (package_cache_dir or output).resolve(),
                preparer=prepare_packages,
            )
        else:
            packages_dir = work / "packages"
            prepare_packages(project.packages.resolve(), packages_dir)
        inputs = [("flow-reader", "true")]
        if project.semantic_canvases:
            inputs.append(("flow-native-labels", "true"))
        for key, value in (("flow-geometry", geometry), ("flow-decorations", decorations),
                           ("flow-canvases", canvases)):
            if value is not None:
                inputs.append((key, json.dumps(value, separators=(",", ":"))))
        purpose = ("graphics" if geometry is not None else "canvases" if canvases is not None
                   else "decorations" if decorations is not None else "document")
        request = CompileRequest(
            compiler=project.compiler, root=root, packages=packages_dir, target="html",
            source=wrapper, fonts=tuple((root / font).resolve() for font in project.fonts),
            overlays=tuple(overlays),
            timestamp=timestamp if timestamp is not None else int(time.time()),
            system_fonts=True if system_fonts is None else system_fonts,
            inputs=tuple(inputs), purpose=purpose, timeout=180 if purpose == "document" else 90)
        yield request, work


def compile_document_source_map(project: Project, output: Path, dependencies, baseline: str | None, *,
                                request=None, work=None, timestamp=None, system_fonts=None,
                                cancellation=None, baseline_path: Path | None = None,
                                baseline_passages=None, carrier_cache=None) -> dict:
    """Compile optional correspondence with the same inputs as an ordinary document."""
    try:
        executor = selected_compile_executor(project)
        if executor is not project.execute:
            project = replace(project, execute=executor)
        if cancellation is not None:
            cancellation.check()
        if request is not None:
            if work is None:
                raise ValueError("A prepared request needs its live work directory")
            if cancellation is not None:
                request = replace(request, cancellation=cancellation)
            return compile_source_map(
                project, dependencies, request, baseline, work,
                baseline_path=baseline_path, baseline_passages=baseline_passages, carrier_cache=carrier_cache,
            )
        with document_request(project, output, timestamp=timestamp,
                              system_fonts=system_fonts) as (request, work):
            if cancellation is not None:
                request = replace(request, cancellation=cancellation)
            return compile_source_map(
                project, dependencies, request, baseline, work,
                baseline_path=baseline_path, baseline_passages=baseline_passages, carrier_cache=carrier_cache,
            )
    except (HtmlKernelError, ResidentCompileError):
        raise
    except (OSError, ValueError, RecursionError, subprocess.TimeoutExpired):
        return {"sourceMap": {}, "sourceMapStatus": "unavailable"}


def _audit_artifact(artifact: bytes, diagnostic: str, work: Path, kernel, cancellation):
    """Run normalization and content audit once, via Rust kernel (fail-closed) or Python."""
    started = time.monotonic()
    document_path = work / "document.html"
    if kernel is not None:
        raw_path = work / "raw-document.html"
        raw_path.write_bytes(artifact)
        revision, audit = kernel.normalize_and_audit(
            raw_path, document_path, diagnostic, cancellation=cancellation,
        )
        return "rust", None, revision, audit, round(time.monotonic() - started, 3)
    content, audit = audit_compiled_html(artifact.decode("utf-8"), diagnostic)
    document_path.write_text(content, encoding="utf-8")
    revision = hashlib.sha256(content.encode("utf-8")).hexdigest()
    return "python", content, revision, audit, round(time.monotonic() - started, 3)


def compile_project(project: Project, output: Path, *, geometry: dict | None = None,
                    canvases: dict | None = None, decorations: dict | None = None,
                    overlays: tuple[tuple[str, bytes], ...] = (),
                    package_cache_dir: Path | None = None,
                    map_sources: bool = True, cancellation=None,
                    capture_input_evidence: bool = False) -> dict:
    if cancellation is not None:
        cancellation.check()
    root = project.root.resolve()
    entry = project.relative_entry()
    started = time.monotonic()
    kernel = resolve_kernel(project.engine)
    executor = selected_compile_executor(project)
    with document_request(project, output, geometry=geometry, canvases=canvases,
                          decorations=decorations, overlays=overlays,
                          package_cache_dir=package_cache_dir) as (request, work):
        if cancellation is not None or capture_input_evidence:
            request = replace(request, cancellation=cancellation,
                              capture_input_evidence=capture_input_evidence)
        compile_started = time.monotonic()
        pre_audited = None
        compile_and_audit = getattr(executor, "compile_and_audit", None)
        if callable(compile_and_audit):
            result, fused_rev, fused_audit, fused_audit_sec = compile_and_audit(
                request, work / "document.html",
            )
            if result.returncode == 0:
                pre_audited = ("rust", None, fused_rev, fused_audit, fused_audit_sec)
        else:
            result = executor(request)
        if cancellation is not None:
            cancellation.check()
        document_compile_seconds = round(time.monotonic() - compile_started, 3)
        (output / "compile.log").write_text(result.stderr)
        timings = {
            "documentCompileSeconds": document_compile_seconds,
            "compileExecutor": "resident-rust" if result.executor == "resident" else (result.executor or "cli"),
        }
        report = {
            "schemaVersion": 1,
            "root": str(root),
            "entry": entry,
            "compiler": project.compiler,
            "compileInputs": {"timestamp": request.timestamp, "systemFonts": request.system_fonts},
            "exitCode": result.returncode,
            "elapsedSeconds": round(time.monotonic() - started, 3),
            "compiledAt": time.time(),
            "warnings": dict(Counter(line for line in result.stderr.splitlines()
                                     if line.startswith("warning:"))),
            "timings": timings,
        }
        entry_path = str((root / entry).resolve())
        dependencies = {entry_path}
        dependency_paths = {}
        evidence = result.input_evidence
        observed_paths = evidence.get("observedPaths") if isinstance(evidence, dict) else None
        overlay_root = request.packages.resolve()
        for filename in result.dependencies:
            path = Path(filename)
            if path.name == "<stdin>":
                continue
            if not path.is_absolute():
                path = root / path
            # Map the prepared overlay back to the maintained package files.
            compiler_path = path
            path = path.resolve()
            observed = isinstance(observed_paths, dict) and observed_paths.get(filename) == str(path)
            if path.is_relative_to(overlay_root):
                relative = path.relative_to(overlay_root)
                adapter = HERE / "packages" / relative
                adapter_manifest = HERE / "packages" / Path(*relative.parts[:3]) / "typst.toml"
                path = adapter if adapter_manifest.exists() else project.packages / relative
            canonical = str(path.resolve())
            dependencies.add(canonical)
            # The persisted graph has canonical paths only. A later scan
            # cannot attest to a workspace alias used by the compiler.
            if capture_input_evidence and observed and (
                    not compiler_path.is_relative_to(root) or str(compiler_path) == canonical):
                dependency_paths[filename] = canonical
        report["dependencies"] = sorted(dependencies)
        if result.returncode == 0:
            if pre_audited is not None:
                kernel_kind, content, revision, audit, audit_seconds = pre_audited
            else:
                kernel_kind, content, revision, audit, audit_seconds = _audit_artifact(
                    result.artifact, result.stderr, work, kernel, cancellation,
                )
            timings["auditSeconds"] = audit_seconds
            timings["htmlKernel"] = kernel_kind
            report.update(audit)
            if map_sources and report["contentGatePassed"] and all(
                    value is None for value in (geometry, canvases, decorations)):
                sm_started = time.monotonic()
                mapped = compile_document_source_map(project, output, dependencies, content,
                                                     request=request, work=work,
                                                     cancellation=cancellation,
                                                     baseline_path=work / "document.html")
                sm_timings = mapped.pop("sourceMapTimings", None)
                if sm_timings:
                    timings["sourceMap"] = sm_timings
                timings["sourceMapSeconds"] = round(time.monotonic() - sm_started, 3)
                if (mapped.get("sourceMapStatus") in {"verified", "partial"}
                        or not report.get("sourceMapProvisional")):
                    report.update(mapped)
                report.pop("sourceMapProvisional", None)
            report["revision"] = revision
        else:
            report["contentGatePassed"] = False
        if cancellation is not None:
            cancellation.check()
        if result.returncode == 0:
            (work / "document.html").replace(output / "document.html")
        report.update(elapsedSeconds=round(time.monotonic() - started, 3), compiledAt=time.time())
        (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        if (capture_input_evidence and callable(compile_and_audit) and not request.overlays
                and report.get("contentGatePassed") and entry_path in dependency_paths.values()):
            fingerprint = evidence_fingerprint(
                {name: value for name, value in evidence.items() if name != "observedPaths"},
                dependency_paths,
            )
            if fingerprint is not None:
                # Only this invocation can hand its evidence to the publisher.
                return {**report, "pagedInputFingerprint": fingerprint}
        return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--entry", type=Path, default=Path("main.typ"))
    parser.add_argument("--package-path", type=Path, required=True)
    parser.add_argument("--font-path", type=Path, action="append", default=[])
    parser.add_argument("--compiler", default="typst")
    parser.add_argument("--engine", help="Flow engine executable for Rust HTML kernel acceleration")
    parser.add_argument("--semantic-canvases", action="store_true",
                        help="Evaluate native figure labels independently of vector geometry")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    engine = args.engine
    if engine is None:
        default_kernel = resolve_kernel(None, allow_default=True)
        if default_kernel is not None:
            engine = default_kernel.executable
    project = Project(args.root, args.entry, args.package_path, tuple(args.font_path), args.compiler,
                      args.semantic_canvases, engine=engine)
    report = compile_project(project, args.output.resolve())
    print(json.dumps(report, ensure_ascii=False, indent=2))
    # Compiling alone is not proof of faithful output; callers must check the gate.
    return 0 if report["contentGatePassed"] else 1
