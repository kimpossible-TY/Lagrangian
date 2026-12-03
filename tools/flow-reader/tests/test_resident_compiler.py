"""Contract, isolation, cancellation, memory-sharing, and parity tests for `reader-compile-v1`."""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
import hashlib
from types import SimpleNamespace
import json
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from flow_reader.compiler.audit import audit_compiled_html
from flow_reader.compiler.build import compile_project
from flow_reader.compiler.execution import (
    CompileCancellation,
    CompileCancelled,
    CompileRequest,
    local_compile,
)
from flow_reader.compiler.inputs import source_signature
from flow_reader.compiler.packages import ensure_prepared_packages
from flow_reader.compiler.project import Project
from flow_reader.rendering.service import DynamicRenderer
from flow_reader.server import compiler_assets as compiler_assets_mod
from flow_reader.server.compiler_assets import CompilerAssets
from flow_reader.server.state import ReaderState
from flow_reader.services.compile_daemon import (
    PROTOCOL_VERSION,
    ResidentCompileDaemon,
    ResidentCompileError,
    clear_probe_cache,
    resolve_compile_executable,
)
from flow_reader.services.source_highlight import paged_candidate_compiles


def _write_executable(path: Path, script_body: str) -> Path:
    path.write_text(script_body, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


def _make_mock_engine(directory: Path, mode: str = "normal") -> Path:
    """Create a Python-backed mock `flow-engine` implementing `reader-compile` and `source-history`."""
    script = f"""#!{sys.executable}
import json, os, pathlib, signal, subprocess, sys, time

MODE = {mode!r}
args = sys.argv[1:]

if args[:1] == ["source-history"]:
    out = pathlib.Path(args[args.index("--root") + 1]).resolve() / ".history.json"
    if "--path-only" in args:
        print(json.dumps({{"path": str(out)}}))
        sys.exit(0)
    _ = sys.stdin.read()
    print(json.dumps({{"path": str(out), "sequence": 1}}))
    sys.exit(0)

if args[:1] == ["reader-html"]:
    sys.exit(1)

if args[:1] != ["reader-compile"]:
    sys.exit(2)

if "--help" in args or args[1:2] == ["capability"]:
    if MODE == "incapable":
        print("tinymist legacy help")
        sys.exit(0)
    print("{PROTOCOL_VERSION}")
    print(json.dumps({{"protocol": "{PROTOCOL_VERSION}", "operations": ["compile", "compile-and-audit", "ping", "evict"]}}))
    sys.exit(0)

if args[1:2] == ["serve"]:
    pid_log = os.environ.get("MOCK_ENGINE_PID_LOG")
    if pid_log:
        with open(pid_log, "a", encoding="utf-8") as fh:
            fh.write(f"{{os.getpid()}}\\n")
    child = None
    if MODE == "hang":
        child_pid_file = os.environ.get("MOCK_ENGINE_CHILD_PID")
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        if child_pid_file:
            pathlib.Path(child_pid_file).write_text(str(child.pid), encoding="utf-8")
    if MODE == "stall-before-read":
        time.sleep(60)
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        req = json.loads(raw)
        req_id = req.get("id")
        if MODE == "hang":
            time.sleep(60)
        if MODE == "crash":
            sys.exit(17)
        if MODE == "malformed":
            sys.stdout.write("not-json\\n")
            sys.stdout.flush()
            continue
        if MODE == "error-response":
            sys.stdout.write(json.dumps({{"ok": False, "id": req_id, "error": "boom"}}) + "\\n")
            sys.stdout.flush()
            continue
        op = req["op"]
        if op == "ping":
            response = json.dumps({{"ok": True, "id": req_id, "protocol": "{PROTOCOL_VERSION}", "mode": MODE}}) + "\\n"
            if MODE == "split-frame":
                sys.stdout.write(response[:8])
                sys.stdout.flush()
                time.sleep(0.02)
                response = response[8:]
            if MODE == "extra-frame":
                response += "unexpected\\n"
            sys.stdout.write(response)
            sys.stdout.flush()
            continue
        root = pathlib.Path(req["root"])
        overlays = {{item["path"]: item.get("content", "") for item in req.get("overlays", [])}}
        body_text = overlays.get("main.typ")
        if body_text is None and (root / "main.typ").is_file():
            body_text = (root / "main.typ").read_text(encoding="utf-8")
        html = f"<!doctype html><html><body><p>{{body_text or 'ok'}}</p></body></html>"
        if op == "compile-and-audit":
            norm_path = pathlib.Path(req["normalizedOutputPath"])
            norm_path.parent.mkdir(parents=True, exist_ok=True)
            norm_path.write_text(html, encoding="utf-8")
            rev = __import__("hashlib").sha256(html.encode("utf-8")).hexdigest()
            if MODE == "tampered-audit":
                rev = "0" * 64
            report = {{
                "elements": {{"html": 1, "body": 1, "p": 1}},
                "missingLinkTargets": [],
                "duplicateIds": [],
                "annotations": 0,
                "unresolvedAnnotationTargets": [],
                "unsupported": {{}},
                "graphics": {{}},
                "canvases": [],
                "decorations": {{}},
                "compilerLossWarnings": [],
                "contentGatePassed": True,
            }}
            sys.stdout.write(json.dumps({{
                "ok": True,
                "id": req_id,
                "returncode": 0,
                "stderr": "",
                "dependencies": "invalid" if MODE == "bad-dependencies" else [str(root / "main.typ")],
                "compileMillis": 4,
                "auditMillis": 1,
                "revision": rev,
                "auditReport": report,
                "restartRecommended": MODE == "rotate",
            }}) + "\\n")
            sys.stdout.flush()
        else:
            out_path = pathlib.Path(req["outputPath"])
            out_path.parent.mkdir(parents=True, exist_ok=True)
            payload = b"%PDF-1.7 mock" if req["target"] == "pdf" else html.encode("utf-8")
            out_path.write_bytes(payload)
            sys.stdout.write(json.dumps({{
                "ok": True,
                "id": req_id,
                "returncode": False if MODE == "bad-status" else 0,
                "stderr": "",
                "dependencies": [str(root / "main.typ")],
                "compileMillis": 3,
                "restartRecommended": MODE == "rotate",
            }}) + "\\n")
            sys.stdout.flush()
"""
    return _write_executable(directory / f"mock-engine-{mode}.py", textwrap.dedent(script))


class ResidentCompilerContractTests(unittest.TestCase):
    def setUp(self):
        clear_probe_cache()
        compiler_assets_mod._cached_raw.cache_clear()
        compiler_assets_mod._cached_gzip.cache_clear()

    def tearDown(self):
        clear_probe_cache()

    def test_capability_probe_caches_by_stat_and_rejects_incapable_binary(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            incapable = _make_mock_engine(work, "incapable")
            self.assertIsNone(resolve_compile_executable(str(incapable)))

            capable = _make_mock_engine(work, "normal")
            resolved = resolve_compile_executable(str(capable))
            self.assertEqual(resolved, str(capable.resolve()))
            # Cached hit still resolves identically.
            self.assertEqual(resolve_compile_executable(str(capable)), str(capable.resolve()))

            # Replacing binary with incapable content updates size/mtime and invalidates probe cache.
            _write_executable(capable, incapable.read_text(encoding="utf-8") + "\n# changed\n")
            self.assertIsNone(resolve_compile_executable(str(capable)))

    def test_daemon_reuses_worker_rotates_on_rss_signal_and_reaps_when_idle(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            root = work / "root"
            packages = work / "packages"
            out = work / "out"
            root.mkdir()
            packages.mkdir()
            (root / "main.typ").write_text("Hello world", encoding="utf-8")

            pid_log = work / "pids.log"
            old_env = os.environ.get("MOCK_ENGINE_PID_LOG")
            os.environ["MOCK_ENGINE_PID_LOG"] = str(pid_log)
            try:
                engine = _make_mock_engine(work, "normal")
                daemon = ResidentCompileDaemon(str(engine), idle_timeout=0.2)
                try:
                    project = Project(root, Path("main.typ"), packages, execute=daemon)
                    r1 = compile_project(project, out, map_sources=False)
                    r2 = compile_project(project, out, map_sources=False)
                    self.assertTrue(r1["contentGatePassed"])
                    self.assertEqual(r1["revision"], r2["revision"])
                    self.assertEqual(r1["timings"]["compileExecutor"], "resident-rust")
                    pids = [line for line in pid_log.read_text().splitlines() if line.strip()]
                    self.assertEqual(len(pids), 1, "Warm worker must be reused across sequential compiles")

                    # Wait for idle reaper to terminate worker cleanly, then verify automatic respawn.
                    time.sleep(0.35)
                    r3 = compile_project(project, out, map_sources=False)
                    self.assertEqual(r3["revision"], r1["revision"])
                    pids_after_idle = [line for line in pid_log.read_text().splitlines() if line.strip()]
                    self.assertEqual(len(pids_after_idle), 2, "Idle-reaped worker must respawn on demand")
                finally:
                    daemon.close()

                # Verify `restartRecommended: true` rotates the worker after completing the request.
                pid_log.write_text("", encoding="utf-8")
                rotating_engine = _make_mock_engine(work, "rotate")
                rot_daemon = ResidentCompileDaemon(str(rotating_engine), idle_timeout=60.0)
                try:
                    rot_project = Project(root, Path("main.typ"), packages, execute=rot_daemon)
                    compile_project(rot_project, out, map_sources=False)
                    compile_project(rot_project, out, map_sources=False)
                    rot_pids = [line for line in pid_log.read_text().splitlines() if line.strip()]
                    self.assertEqual(len(rot_pids), 2, "restartRecommended must rotate worker cleanly")
                finally:
                    rot_daemon.close()
            finally:
                if old_env is None:
                    os.environ.pop("MOCK_ENGINE_PID_LOG", None)
                else:
                    os.environ["MOCK_ENGINE_PID_LOG"] = old_env

    def test_worker_rotates_when_the_engine_is_replaced_at_the_same_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            engine = _make_mock_engine(work)
            entry = work / "main.typ"
            entry.write_text("Hello")
            project = Project(work, entry, work, compiler=str(engine), engine=str(engine))
            daemon = ResidentCompileDaemon(str(engine))
            self.addCleanup(daemon.close)
            first = daemon._send_transaction({"op": "ping"}, timeout=5)
            worker = daemon._process
            signature = source_signature(project)
            original = engine.stat()

            staging = work / "staging"
            staging.mkdir()
            replacement = _make_mock_engine(staging, "second")
            os.utime(replacement, ns=(original.st_atime_ns, original.st_mtime_ns))
            replacement.replace(engine)
            staging.rmdir()
            self.assertEqual(engine.stat().st_size, original.st_size)
            self.assertNotEqual(source_signature(project), signature)

            next_response = daemon._send_transaction({"op": "ping"}, timeout=5)
            self.assertEqual(first["mode"], "normal")
            self.assertEqual(next_response["mode"], "second")
            self.assertIsNotNone(worker.poll())

    def test_full_stdin_pipe_honors_timeout(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            daemon = ResidentCompileDaemon(str(_make_mock_engine(work, "stall-before-read")))
            self.addCleanup(daemon.close)
            with self.assertRaises(subprocess.TimeoutExpired):
                daemon._send_transaction({"op": "ping", "payload": "a" * 1024 * 1024},
                                         timeout=0.2)
            self.assertIsNone(daemon._process)

    def test_partial_stdout_frame_is_buffered_and_extra_frame_retires_worker(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            split = ResidentCompileDaemon(str(_make_mock_engine(work, "split-frame")))
            extra = ResidentCompileDaemon(str(_make_mock_engine(work, "extra-frame")))
            self.addCleanup(split.close)
            self.addCleanup(extra.close)
            self.assertTrue(split._send_transaction({"op": "ping"}, timeout=5)["ok"])
            with self.assertRaisesRegex(ResidentCompileError, "Extra bytes"):
                extra._send_transaction({"op": "ping"}, timeout=5)
            self.assertIsNone(extra._process)

    def test_capable_daemon_fails_closed_without_cli_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            root = work / "root"
            packages = work / "packages"
            out = work / "out"
            root.mkdir()
            packages.mkdir()
            (root / "main.typ").write_text("Fail closed check", encoding="utf-8")

            for mode in ("crash", "malformed", "error-response"):
                engine = _make_mock_engine(work, mode)
                daemon = ResidentCompileDaemon(str(engine))
                try:
                    project = Project(
                        root, Path("main.typ"), packages,
                        compiler="/nonexistent-cli-must-never-be-called",
                        execute=daemon,
                    )
                    with self.assertRaises(ResidentCompileError):
                        compile_project(project, out, map_sources=False)
                finally:
                    daemon.close()

    def test_fused_audit_rejects_unbound_output_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            engine = _make_mock_engine(work, "tampered-audit")
            packages = work / "packages"
            packages.mkdir()
            (work / "main.typ").write_text("A paragraph.")
            daemon = ResidentCompileDaemon(str(engine))
            self.addCleanup(daemon.close)
            project = Project(work, Path("main.typ"), packages, execute=daemon)
            output = work / "out"
            with self.assertRaisesRegex(ResidentCompileError, "output hash mismatch"):
                compile_project(project, output, map_sources=False)
            self.assertFalse((output / "document.html").exists())
            self.assertIsNone(daemon._process)

    def test_raw_and_fused_compiles_reject_malformed_response_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            packages = work / "packages"
            packages.mkdir()
            (work / "main.typ").write_text("A paragraph.")
            request = CompileRequest("typst", work, packages, "html", entry=work / "main.typ")
            for mode in ("bad-status", "bad-dependencies"):
                with self.subTest(mode=mode):
                    daemon = ResidentCompileDaemon(str(_make_mock_engine(work, mode)))
                    self.addCleanup(daemon.close)
                    with self.assertRaisesRegex(ResidentCompileError, "returned invalid"):
                        if mode == "bad-status":
                            daemon(request)
                        else:
                            daemon.compile_and_audit(request, work / "document.html")
                    self.assertIsNone(daemon._process)

    def test_cancellation_terminates_worker_process_group_and_recovers(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            root = work / "root"
            packages = work / "packages"
            root.mkdir()
            packages.mkdir()
            (root / "main.typ").write_text("Cancel check", encoding="utf-8")
            child_pid_file = work / "child.pid"
            old_child_env = os.environ.get("MOCK_ENGINE_CHILD_PID")
            os.environ["MOCK_ENGINE_CHILD_PID"] = str(child_pid_file)
            try:
                hang_engine = _make_mock_engine(work, "hang")
                daemon = ResidentCompileDaemon(str(hang_engine))
                cancellation = CompileCancellation()

                def cancel_soon():
                    deadline = time.monotonic() + 3.0
                    while not child_pid_file.is_file() and time.monotonic() < deadline:
                        time.sleep(0.02)
                    cancellation.cancel()

                t = threading.Thread(target=cancel_soon, daemon=True)
                t.start()
                started = time.monotonic()
                try:
                    with self.assertRaises(CompileCancelled):
                        daemon(CompileRequest(
                            compiler="typst",
                            root=root,
                            packages=packages,
                            target="html",
                            entry=root / "main.typ",
                            cancellation=cancellation,
                        ))
                    self.assertLess(time.monotonic() - started, 3.0)
                    child_pid = int(child_pid_file.read_text(encoding="utf-8").strip())
                    # Process group leader and spawned child must both be gone.
                    time.sleep(0.05)
                    with self.assertRaises(ProcessLookupError):
                        os.kill(child_pid, 0)
                finally:
                    t.join(timeout=2)
                    daemon.close()
            finally:
                if old_child_env is None:
                    os.environ.pop("MOCK_ENGINE_CHILD_PID", None)
                else:
                    os.environ["MOCK_ENGINE_CHILD_PID"] = old_child_env

    def test_prepared_packages_reuse_and_dynamic_renderer_skips_watch_when_resident(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            root = work / "root"
            packages = work / "packages"
            out = work / "out"
            root.mkdir()
            packages.mkdir()
            (root / "main.typ").write_text("Dynamic check", encoding="utf-8")

            p1 = ensure_prepared_packages(packages, out)
            p2 = ensure_prepared_packages(packages, out)
            self.assertEqual(p1, p2, "Prepared package overlay path must remain stable across runs")

            engine = _make_mock_engine(work, "normal")
            project = Project(root, Path("main.typ"), packages, engine=str(engine))
            state = ReaderState(project, out, "http://127.0.0.1:9999", False)
            try:
                renderer = DynamicRenderer(state)
                for executor in (state.project.execute, SimpleNamespace(fallback=state.project.execute)):
                    state.project = replace(state.project, execute=executor)
                    renderer.warm()
                    self.assertIsNone(
                        renderer.dynamic_compiler,
                        "DynamicRenderer must not spawn typst watch with a resident compiler",
                    )
            finally:
                state.close()

    def test_compiler_assets_lazy_deduplication_and_tamper_detection(self):
        with tempfile.TemporaryDirectory() as tmp:
            browser = Path(tmp) / "compiler-assets"
            browser.mkdir()
            js_bytes = b"export default () => {};\n"
            wasm_bytes = b"\x00asm\x01\x00\x00\x00" * 512
            (browser / "compiler.js").write_bytes(js_bytes)
            (browser / "compiler_bg.wasm").write_bytes(wasm_bytes)
            files = {
                "compiler.js": hashlib.sha256(js_bytes).hexdigest(),
                "compiler_bg.wasm": hashlib.sha256(wasm_bytes).hexdigest(),
            }
            manifest = {
                "schemaVersion": 1,
                "files": files,
                "engine": hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest(),
            }
            (browser / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")

            compiler_assets_mod._cached_raw.cache_clear()
            compiler_assets_mod._cached_gzip.cache_clear()
            instances = [CompilerAssets(browser) for _ in range(8)]
            self.assertEqual(
                compiler_assets_mod._cached_raw.cache_info().currsize, 0,
                "Idle CompilerAssets instances must not eagerly load 40 MiB WASM buffers at startup",
            )
            self.assertEqual(
                compiler_assets_mod._cached_gzip.cache_info().currsize, 0,
                "Idle CompilerAssets instances must not run gzip.compress at startup",
            )
            from email.message import Message
            headers = Message()
            headers["Accept-Encoding"] = "gzip"
            ready = threading.Barrier(len(instances), timeout=5)
            read_bytes = Path.read_bytes

            def slow_read(path):
                time.sleep(0.03)
                return read_bytes(path)

            def load(item):
                index, inst = item
                ready.wait()
                return inst.response(
                    "/compiler-assets/compiler_bg.wasm",
                    f"engine={inst.engine}",
                    headers if index % 2 else Message(),
                )

            with (patch.object(Path, "read_bytes", autospec=True, side_effect=slow_read) as read,
                  patch.object(compiler_assets_mod.gzip, "compress",
                               wraps=compiler_assets_mod.gzip.compress) as compress,
                  ThreadPoolExecutor(max_workers=len(instances)) as workers):
                responses = list(workers.map(load, enumerate(instances)))
                self.assertEqual(read.call_count, 1)
                self.assertEqual(compress.call_count, 1)
            for index, (body, _, compressed, cache, _) in enumerate(responses):
                self.assertEqual(compressed, bool(index % 2))
                self.assertEqual(cache, "public, max-age=31536000, immutable")
                self.assertIs(body, responses[index % 2][0])
            self.assertEqual(compiler_assets_mod._cached_raw.cache_info().currsize, 1)
            self.assertEqual(compiler_assets_mod._cached_gzip.cache_info().currsize, 1)

            # Tampering on disk still fails initialization immediately.
            (browser / "compiler_bg.wasm").write_bytes(b"tampered")
            with self.assertRaisesRegex(ValueError, "do not match"):
                CompilerAssets(browser)

    def test_same_size_and_mtime_package_update_invalidates_prepared_overlay(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            original = work / "original"
            package = work / "packages" / "local" / "demo" / "0.1.0"
            original.mkdir()
            package.mkdir(parents=True)
            (package / "typst.toml").write_text("[package]\n")
            source = package / "lib.typ"
            source.write_bytes(b"first")
            os.utime(source, ns=(0, 0))
            with patch("flow_reader.compiler.packages.HERE", work):
                first = ensure_prepared_packages(original, work / "cache")
                source.write_bytes(b"later")
                os.utime(source, ns=(0, 0))
                second = ensure_prepared_packages(original, work / "cache")
                self.assertNotEqual(first, second)
                self.assertEqual((second / "local/demo/0.1.0/lib.typ").read_bytes(), b"later")

    def test_renderer_close_cancels_work_without_closing_the_shared_worker(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work / "main.typ").write_text("Geometry")
            engine = _make_mock_engine(work)
            daemon = ResidentCompileDaemon(str(engine))
            self.addCleanup(daemon.close)
            project = Project(work, Path("main.typ"), work, execute=daemon)
            state = ReaderState(project, work, "", False, compile_daemon=daemon)
            state.revision = "geometry"
            state.graphics = {"shape": []}
            state.source_stamp = source_signature(project)
            started = threading.Event()

            def wait_for_close(*args, cancellation=None, **kwargs):
                self.assertIsNotNone(cancellation)
                started.set()
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    cancellation.check()
                    time.sleep(0.01)
                self.fail("Renderer compilation was not cancelled")

            geometry = {"shape": {"width": 10, "height": 10, "markers": {}}}
            with patch("flow_reader.rendering.service.compile_project", side_effect=wait_for_close):
                with ThreadPoolExecutor() as pool:
                    render = pool.submit(state.renderer.render, state.revision, geometry, "graphics")
                    self.assertTrue(started.wait(2))
                    pool.submit(state.close).result(timeout=2)
                    with self.assertRaisesRegex(ValueError, "Reader is stopping"):
                        render.result(timeout=2)
            self.assertTrue(daemon._send_transaction({"op": "ping"}, timeout=5)["ok"])

    def test_live_rust_resident_compiler_parity_when_engine_configured(self):
        engine = resolve_compile_executable(None)
        typst_bin = os.environ.get("FLOW_READER_TYPST") or shutil.which("typst")
        if engine is None or typst_bin is None:
            self.skipTest("Both a resident engine and the Typst CLI are required")
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            root = work / "root"
            packages = Path(os.environ.get("FLOW_READER_PACKAGES") or (work / "empty-packages"))
            root.mkdir()
            packages.mkdir(exist_ok=True)
            (root / "part.typ").write_text("Initial value $x^2 + 1$.", encoding="utf-8")
            (root / "main.typ").write_text(
                '= Heading <sec-intro>\n\n#include "part.typ"\n',
                encoding="utf-8",
            )

            cli_out = work / "cli-out"
            res_out = work / "res-out"
            cli_project = Project(root, Path("main.typ"), packages, compiler=typst_bin,
                                  execute=lambda request: local_compile(request), engine=None)
            daemon = ResidentCompileDaemon(engine)
            try:
                res_project = Project(
                    root, Path("main.typ"), packages, compiler=typst_bin,
                    engine=engine, execute=daemon,
                )
                # Fix creation timestamp for deterministic comparison.
                r_cli = compile_project(cli_project, cli_out, map_sources=False)
                r_res = compile_project(res_project, res_out, map_sources=False)
                self.assertTrue(r_cli["contentGatePassed"], r_cli)
                self.assertEqual(r_cli["timings"]["compileExecutor"], "cli")
                self.assertTrue(r_res["contentGatePassed"])
                self.assertEqual(r_res["timings"]["compileExecutor"], "resident-rust")
                self.assertEqual((cli_out / "document.html").read_bytes(), (res_out / "document.html").read_bytes())
                self.assertEqual(r_cli["revision"], r_res["revision"])

                # Overlay candidate check leaves disk untouched and matches updated content.
                ovl_out = work / "ovl-out"
                r_ovl = compile_project(
                    res_project, ovl_out,
                    overlays=(("part.typ", b"Overlaid candidate $y^3$."),),
                    package_cache_dir=res_out,
                    map_sources=False,
                )
                self.assertTrue(r_ovl["contentGatePassed"])
                self.assertIn("Overlaid candidate", (ovl_out / "document.html").read_text(encoding="utf-8"))
                self.assertIn("Initial value", (root / "part.typ").read_text(encoding="utf-8"))

                # Subsequent clean compile still matches original revision.
                r_res_clean = compile_project(res_project, res_out, map_sources=False)
                self.assertEqual(r_res_clean["revision"], r_cli["revision"])

                if os.name != "nt":
                    (root / "alias.typ").symlink_to("main.typ")
                    request = CompileRequest(typst_bin, root, packages, "html", entry=Path("alias.typ"),
                                             overlays=(("alias.typ", b"Aliased entry."),))
                    for execute in (local_compile, daemon):
                        result = execute(request)
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertIn(b"Aliased entry.", result.artifact)

                pdf_dest = work / "candidate.pdf"
                with patch.dict(os.environ, {"SOURCE_DATE_EPOCH": "0"}):
                    for project in (cli_project, res_project):
                        self.assertTrue(paged_candidate_compiles(
                            project, pdf_dest,
                            overlays=(("part.typ", b"Overlaid PDF check."),),
                        ))
                        pdf = pdf_dest.read_bytes()
                        self.assertTrue(pdf.startswith(b"%PDF"))
                        for field in (b"CreationDate", b"ModDate"):
                            self.assertIn(b"/" + field + b"(D:19700101000000Z)", pdf)
            finally:
                daemon.close()


if __name__ == "__main__":
    unittest.main()
