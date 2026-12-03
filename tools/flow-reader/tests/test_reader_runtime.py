"""Shared lifecycle contracts; fake states, isolated sockets/data, no compiler."""
from contextlib import redirect_stderr
from http.client import HTTPConnection
import io
import json
import os
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import Mock, patch

from test_homepage import FakeAuth
from flow_reader.server.cli import ReaderRuntime, argument_parser, create_state
from flow_reader.services.paragraph_chat import ParagraphChat
from flow_reader.services.chat_provider import ResponsesProvider
from flow_reader.services.chat_auth import ChatAuth
from flow_reader.services.chat_storage import read_json


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="reader-runtime-test-")
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.args = argument_parser().parse_args(["--managed", "--chat-data", str(self.work / "private")])
        self.manager = Mock()
        self.manager.shared_settings.return_value = {"port": 0}
        self.profiles = [{"id": key, "parentID": key, "name": key, "port": 0} for key in ("first", "second")]
        self.manager.profiles.side_effect = lambda: [dict(p) for p in self.profiles]
        self.manager.parent_profiles.return_value = [{"id": key, "name": key, "port": 31001 + index} for index, key in enumerate(("first", "second"))]
        self.manager.document_arguments.side_effect = lambda p: ["python", "serve.py", "--root", str(self.work / p["id"]),
            "--original-url", "https://paged.example/", "--port", "0"]
        self.states, self.providers = {}, []
        for key in ("first", "second"):
            (self.work / key).mkdir()
        self.closed_auth = []

    def factory(self, plan, provider, directory):
        key = plan.root.name
        state = SimpleNamespace(original_url=plan.original_url, compile=Mock(), close=Mock(), compiling=False,
                                public=lambda: {"revision": key, "documentID": key, "pid": os.getpid()})
        self.states[key] = state
        self.providers.append(provider)
        return state

    def runtime(self):
        with patch("flow_reader.server.cli.ChatAuth", FakeAuth):
            runtime = ReaderRuntime(self.args, self.manager, state_factory=self.factory)
        self.addCleanup(runtime.close)
        return runtime

    def get(self, server, path):
        connection = HTTPConnection("127.0.0.1", server.server_port, timeout=3)
        connection.request("GET", path)
        response = connection.getresponse()
        result = response.status, response.read(), dict(response.getheaders())
        connection.close()
        return result

    def test_managed_implicit_engine_shares_daemon_and_respects_browser_opt_in(self):
        engine = str(self.work / "installed-flow-engine")
        assets = str(self.work / "browser-assets")
        arguments = self.manager.document_arguments.side_effect
        self.manager.document_arguments.side_effect = lambda profile: [
            *arguments(profile), "--browser-compiler", assets,
        ]
        for enabled in (False, True):
            with self.subTest(enabled=enabled):
                self.args.enable_browser_compiler = enabled
                resident = Mock()
                with patch("flow_reader.server.cli.ChatAuth", FakeAuth), \
                        patch("flow_reader.server.cli.resolve_engine", return_value=engine) as resolve, \
                        patch("flow_reader.server.cli.resolve_compile_executable", return_value=engine) as probe, \
                        patch("flow_reader.server.cli.ResidentCompileDaemon", return_value=resident) as daemon, \
                        patch("flow_reader.server.cli.CompilerAssets") as browser, \
                        patch("flow_reader.server.cli.create_state", side_effect=lambda plan, provider, directory, **_: (
                            self.factory(plan, provider, directory)
                        )) as create:
                    runtime = ReaderRuntime(self.args, self.manager, state_factory=create)
                    try:
                        daemon.assert_called_once_with(engine)
                        self.assertEqual([call.args for call in resolve.call_args_list], [(None,), (None,)])
                        self.assertEqual([call.args for call in probe.call_args_list], [(engine,), (engine,)])
                        self.assertEqual([call.args[0].engine for call in create.call_args_list], [engine, engine])
                        self.assertTrue(all(call.kwargs["compile_daemon"] is resident for call in create.call_args_list))
                        if enabled:
                            browser.assert_called_once_with(Path(assets))
                            self.assertTrue(all(call.kwargs["shared_compiler_assets"] is browser.return_value
                                                for call in create.call_args_list))
                        else:
                            browser.assert_not_called()
                            self.assertTrue(all(call.args[0].browser_compiler is None
                                                for call in create.call_args_list))
                    finally:
                        runtime.close()
                resident.close.assert_called_once()

    def test_missing_shared_rejects_before_states_or_occupied_legacy_port_binds(self):
        from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
        occupied = ThreadingHTTPServer(("127.0.0.1", 0), BaseHTTPRequestHandler)
        self.addCleanup(occupied.server_close)
        self.profiles[0]["port"] = occupied.server_port
        self.args.port = occupied.server_port  # An explicit port does not opt into shared mode.
        self.manager.shared_settings.return_value = None
        factory = Mock(side_effect=AssertionError("Document state must not be created"))
        with patch("flow_reader.server.cli.ThreadingHTTPServer") as server, \
                patch("flow_reader.server.cli.ChatAuth") as auth:
            with self.assertRaisesRegex(ValueError, r'--managed requires.*shared:.*port'):
                ReaderRuntime(self.args, self.manager, state_factory=factory)
        factory.assert_not_called()
        server.assert_not_called()
        auth.assert_not_called()
        self.manager.profiles.assert_not_called()
        self.manager.parent_profiles.assert_not_called()
        self.manager.document_arguments.assert_not_called()
        self.assertFalse((self.work / "private").exists())

    def test_managed_and_home_cli_report_missing_shared_without_binding(self):
        from flow_reader.server.cli import main as reader_main
        from flow_reader.server.home import main as home_main
        self.manager.shared_settings.return_value = None
        for entrypoint in ("reader", "home"):
            with self.subTest(entrypoint=entrypoint), \
                    patch("flow_reader.server.cli.ReaderManager", return_value=self.manager), \
                    patch("flow_reader.server.cli.ThreadingHTTPServer") as server, \
                    patch("flow_reader.server.cli.create_state") as state, \
                    patch("flow_reader.server.cli.signal.signal"), \
                    patch("sys.argv", ["home.py", "--chat-data", str(self.args.chat_data)]), \
                    redirect_stderr(io.StringIO()) as errors:
                with self.assertRaises(SystemExit) as exited:
                    if entrypoint == "reader":
                        reader_main(["--managed", "--chat-data", str(self.args.chat_data)])
                    else:
                        home_main()
                self.assertEqual(exited.exception.code, 2)
                self.assertIn('shared: {"port": ...}', errors.getvalue())
                self.assertNotIn("Traceback", errors.getvalue())
                server.assert_not_called()
                state.assert_not_called()
        self.manager.profiles.assert_not_called()

    def test_one_auth_owner_all_documents_and_redirect_sockets_share_process(self):
        runtime = self.runtime()
        self.assertEqual(len(runtime.servers), 3)
        self.assertIs(self.providers[0], self.providers[1])
        self.assertIs(self.providers[0].auth, runtime.auth)
        self.assertFalse(any(s.compile.called for s in self.states.values()))
        result = runtime.start()
        self.assertEqual(set(result["documents"]), {"first", "second"})
        self.assertEqual(self.get(runtime.admin, "/")[0], 200)
        for key in self.states:
            status, raw, _ = self.get(runtime.admin, f"/d/{key}/api/state")
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(raw)["pid"], os.getpid())
        for key, server in zip(self.states, runtime.servers[1:]):
            status, _, headers = self.get(server, "/?mode=terminal")
            self.assertEqual(status, 307)
            self.assertEqual(headers["Location"], result["documents"][key] + "?mode=terminal")
        capability_file = runtime.capability_path
        self.assertTrue(read_json(capability_file, {})["capability"])
        runtime.close()
        self.assertFalse(capability_file.exists())
        self.assertTrue(all(state.close.called for state in self.states.values()))
        self.assertEqual(runtime.auth.calls, ["cancel"])
        self.assertFalse(runtime.threads)

    def test_loaded_inventory_links_and_status_use_current_states_without_launchctl(self):
        runtime = self.runtime()
        runtime.start()
        runtime.inventory.observe()
        inventory = json.loads(self.get(runtime.admin, "/api/home/documents")[1])
        self.assertEqual(len(inventory["documents"]), 2)
        for item in inventory["documents"]:
            self.assertEqual({v["kind"]: v["url"] for v in item["variants"]}, {
                "html": runtime.origin + f"d/{item['id']}/", "paged": runtime.origin + f"p/{item['id']}/"})
        self.manager.control.assert_not_called()
        self.manager.job_pid.assert_not_called()
        self.manager.request.assert_not_called()

    def test_mounted_inventory_adopts_updated_native_metadata_without_rebinding(self):
        runtime = self.runtime()
        runtime.start()
        runtime.inventory.observe()
        original = json.loads(self.get(runtime.admin, "/api/home/documents")[1])["documents"][0]

        self.manager.parent_profiles.return_value = [
            {"id": "first", "name": "Native rename", "defaultViewer": "pdf", "port": 31999},
            {"id": "second", "name": "Second", "port": 31002},
        ]
        runtime.inventory.observe()
        actual = json.loads(self.get(runtime.admin, "/api/home/documents")[1])["documents"][0]
        self.assertEqual(actual["name"], "Native rename")
        self.assertEqual(actual["defaultViewer"], "pdf")
        self.assertEqual(actual["variants"], original["variants"])
        result = json.loads(self.get(runtime.admin, "/api/home/search?q=Native")[1])["groups"][0]
        self.assertEqual(result["url"], runtime.origin + "p/first/")
        self.assertIs(runtime.documents["first"], self.states["first"])
        self.manager.control.assert_not_called()
        self.manager.job_pid.assert_not_called()

    def test_production_auth_leaves_homepage_navigation_to_browser(self):
        opened = Mock()
        metadata = {"issuer": "https://auth.openai.com", **{
            field: "https://auth.openai.com/" + path for field, path in (
                ("authorization_endpoint", "authorize"), ("token_endpoint", "token"),
                ("jwks_uri", "jwks"), ("revocation_endpoint", "revoke"))}}
        # Keep the production runtime composition and real ChatAuth; inject only
        # discovery and the OS opener so no external requests/windows occur.
        with patch("flow_reader.server.cli.ChatAuth", side_effect=lambda directory:
                   ChatAuth(directory, request=lambda *_: metadata, open_browser=opened)):
            runtime = ReaderRuntime(self.args, self.manager, state_factory=self.factory)
        self.addCleanup(runtime.close)
        runtime.start()

        def post(path, body, headers=None):
            connection = HTTPConnection("127.0.0.1", runtime.admin.server_port, timeout=3)
            connection.request("POST", path, json.dumps(body), {
                "Origin": runtime.origin.rstrip("/"), "Content-Type": "application/json", **(headers or {})})
            response = connection.getresponse()
            result = response.status, json.loads(response.read()), dict(response.getheaders())
            connection.close()
            return result

        code, session, headers = post("/api/home/session", {"purpose": "oauth"})
        self.assertEqual(code, 200)
        code, result, _ = post("/api/home/account", {"operation": "login"}, {
            "Cookie": headers["Set-Cookie"].split(";")[0], "X-Reader-CSRF": session["csrf"]})
        self.assertEqual(code, 200)
        self.assertTrue(result["authUrl"].startswith("https://auth.openai.com/authorize?"))
        opened.assert_not_called()
        terminal = runtime.auth.login()
        opened.assert_called_once_with(terminal["authUrl"])

    def test_startup_failure_disposes_previous_states_lease_and_capability(self):
        self.manager.document_arguments.side_effect = [
            ["python", "serve.py", "--root", str(self.work / "first"), "--original-url", "https://paged.example/"],
            ["python", "serve.py", "--root", str(self.work / "second"), "--original-url", "https://paged.example/"]]
        count = 0
        def factory(*args):
            nonlocal count
            count += 1
            if count == 2:
                raise ValueError("fixture state failed")
            return self.factory(*args)
        with patch("flow_reader.server.cli.ChatAuth", FakeAuth):
            with self.assertRaisesRegex(ValueError, "fixture state failed"):
                ReaderRuntime(self.args, self.manager, state_factory=factory)
        self.assertTrue(self.states["first"].close.called)
        self.assertEqual(list((self.work / "private").glob("home-capability-*.json")), [])
        from flow_reader.server.home import claim_host
        with claim_host(self.work / "private"):
            pass

    def test_source_local_storage_is_rejected_before_creation(self):
        target = self.work / "second" / "private"
        self.args.chat_data = target
        with patch("flow_reader.server.cli.ChatAuth") as auth:
            with self.assertRaisesRegex(ValueError, "outside the source"):
                ReaderRuntime(self.args, self.manager, state_factory=self.factory)
        auth.assert_not_called()
        self.assertFalse(target.exists())

    def test_bind_failure_closes_all_states_without_compiling(self):
        from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
        occupied = ThreadingHTTPServer(("127.0.0.1", 0), BaseHTTPRequestHandler)
        self.addCleanup(occupied.server_close)
        self.manager.shared_settings.return_value = {"port": occupied.server_port}
        with patch("flow_reader.server.cli.ChatAuth", FakeAuth):
            with self.assertRaises(OSError):
                ReaderRuntime(self.args, self.manager, state_factory=self.factory)
        self.assertTrue(all(state.close.called for state in self.states.values()))
        self.assertFalse(any(state.compile.called for state in self.states.values()))
        self.assertEqual(list((self.work / "private").glob("home-capability-*.json")), [])

    def test_home_entrypoint_is_an_alias_for_the_managed_reader(self):
        from flow_reader.server.home import main
        with patch("sys.argv", ["home.py", "--port", "8769"]), \
                patch("flow_reader.server.cli.main") as reader_main:
            main()
        reader_main.assert_called_once_with(["--managed", "--port", "8769"])

    def test_real_state_creation_injects_one_provider_into_lazy_conversations(self):
        auth = FakeAuth(self.work)
        provider = ResponsesProvider(auth)
        states = []
        for key in ("first", "second"):
            (self.work / key / "main.typ").write_text("Fixture")
            plan = argument_parser().parse_args(["--root", str(self.work / key), "--package-path", str(self.work),
                "--output", str(self.work / (key + "-output")), "--original-url", "https://paged.example/"])
            history = Mock(engine=self.work / "flow-engine")
            with patch("flow_reader.server.cli.SourceHistoryClient", return_value=history):
                state = create_state(plan, provider, self.work / "private")
            states.append(state)
            self.addCleanup(state.close)
            self.assertEqual(state.project.engine, history.engine)
            self.assertIs(state.paragraph_chat.auth, auth)
            self.assertIs(state.paragraph_chat.provider, provider)
        states[0].close()
        self.assertEqual(auth.calls, [])
        self.assertFalse(states[1].paragraph_chat.closed)

    def test_document_disposal_does_not_close_injected_account_owner(self):
        state = SimpleNamespace(project=SimpleNamespace(root=self.work / "first"), document_id="first")
        auth = FakeAuth(self.work)
        chat = ParagraphChat(state, directory=self.work / "private", provider=ResponsesProvider(auth))
        chat.close()
        self.assertEqual(auth.calls, [])

    def test_bounded_prewarm_pool_limits_concurrent_compiles(self):
        import threading
        import time
        keys = [f"doc-{i}" for i in range(6)]
        self.profiles = [{"id": k, "parentID": k, "name": k, "port": 0, "legacyPort": None} for k in keys]
        self.manager.parent_profiles.return_value = [
            {"id": k, "name": k, "port": 31100 + i} for i, k in enumerate(keys)
        ]
        for k in keys:
            (self.work / k).mkdir(exist_ok=True)
        lock = threading.Lock()
        active = 0
        peak = 0
        done = threading.Event()
        completed = 0

        def make_state(plan, provider, directory):
            key = plan.root.name
            def compile_fn(*, cancellation):
                nonlocal active, peak, completed
                with lock:
                    active += 1
                    peak = max(peak, active)
                time.sleep(0.03)
                with lock:
                    active -= 1
                    completed += 1
                    if completed == len(keys):
                        done.set()
            state = SimpleNamespace(original_url=plan.original_url, compile=compile_fn, close=Mock(), compiling=False,
                                    public=lambda: {"revision": key, "documentID": key, "pid": os.getpid()})
            self.states[key] = state
            return state

        with patch("flow_reader.server.cli.ChatAuth", FakeAuth):
            runtime = ReaderRuntime(self.args, self.manager, state_factory=make_state, prewarm_workers=2)
        self.addCleanup(runtime.close)
        # Auto-provisioned profiles (legacyPort=None) only bind the admin server.
        self.assertEqual(len(runtime.servers), 1)
        runtime.start()
        self.assertTrue(done.wait(timeout=5))
        self.assertLessEqual(peak, 2)
        self.assertEqual(completed, 6)

    def test_close_waits_for_active_prewarm_before_closing_state(self):
        import threading
        runtime = self.runtime()
        compile_started = threading.Event()
        release_compile = threading.Event()
        state_closed = threading.Event()
        calls = []

        def compile_project(*, cancellation):
            compile_started.set()
            release_compile.wait(timeout=3)
            calls.append("compiled")

        def close_state():
            calls.append("closed")
            state_closed.set()

        self.states["first"].compile.side_effect = compile_project
        self.states["first"].close.side_effect = close_state
        runtime.start()
        try:
            self.assertTrue(compile_started.wait(timeout=2))
            closer = threading.Thread(target=runtime.close)
            closer.start()
            try:
                self.assertTrue(runtime.stopped.wait(timeout=2))
                self.assertFalse(state_closed.wait(timeout=0.75))
            finally:
                release_compile.set()
                closer.join(timeout=3)
            self.assertFalse(closer.is_alive())
            self.assertEqual(calls, ["compiled", "closed"])
        finally:
            release_compile.set()

    def test_close_cancels_real_prewarm_compiler_before_disposing_state(self):
        import sys
        import time
        from flow_reader.compiler.project import Project
        from flow_reader.server.state import ReaderState

        started = self.work / "compiler-pid"
        (self.work / "packages").mkdir()
        executable = self.work / "blocking-compiler"
        executable.write_text(
            f"#!{sys.executable}\n"
            "import os, time\n"
            "from pathlib import Path\n"
            f"Path({str(started)!r}).write_text(str(os.getpid()))\n"
            "time.sleep(10)\n"
        )
        executable.chmod(0o700)
        for key in ("first", "second"):
            (self.work / key / "main.typ").write_text("Test document.\n", encoding="utf-8")

        def factory(plan, provider, directory):
            project = Project(plan.root, plan.entry, self.work / "packages", compiler=str(executable))
            return ReaderState(project, self.work / "output" / plan.root.name, plan.original_url, False)

        with patch("flow_reader.server.cli.ChatAuth", FakeAuth):
            runtime = ReaderRuntime(self.args, self.manager, state_factory=factory, prewarm_workers=1)
        self.addCleanup(runtime.close)
        runtime.start()
        deadline = time.monotonic() + 4
        while (not started.exists() or not started.stat().st_size) and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(started.exists(), "the prewarm compiler never started")
        compiler_pid = int(started.read_text())
        begin = time.monotonic()
        runtime.close()
        self.assertLess(time.monotonic() - begin, 4)
        with self.assertRaises(ProcessLookupError):
            os.kill(compiler_pid, 0)
        for state in runtime.documents.values():
            self.assertTrue(state.closed)
            self.assertEqual(state.report, {})
            self.assertFalse((state.output / "document.html").exists())

    def test_prewarm_reuses_restored_snapshots_and_orders_pending_by_recency(self):
        import threading
        keys = ["older", "cached", "newest"]
        self.profiles = [{"id": k, "parentID": k, "name": k, "port": 0, "legacyPort": None} for k in keys]
        self.manager.parent_profiles.return_value = [
            {"id": k, "name": k, "port": 31200 + i} for i, k in enumerate(keys)
        ]
        mtimes = {"older": 1_700_000_000, "cached": 1_700_000_500, "newest": 1_700_001_000}
        for k in keys:
            d = self.work / k
            d.mkdir(exist_ok=True)
            entry = d / "main.typ"
            entry.write_text(f"Doc {k}", encoding="utf-8")
            os.utime(entry, (mtimes[k], mtimes[k]))

        compile_order = []
        done = threading.Event()

        def make_state(plan, provider, directory):
            key = plan.root.name
            def compile_fn(*, cancellation):
                compile_order.append(key)
                if len(compile_order) == 2:
                    done.set()
            state = SimpleNamespace(
                original_url=plan.original_url,
                compile=compile_fn,
                try_restore_snapshot=(lambda k=key: k == "cached"),
                close=Mock(),
                compiling=False,
                public=lambda: {"revision": key, "documentID": key, "pid": os.getpid()},
            )
            self.states[key] = state
            return state

        with patch("flow_reader.server.cli.ChatAuth", FakeAuth):
            runtime = ReaderRuntime(self.args, self.manager, state_factory=make_state, prewarm_workers=1)
        self.addCleanup(runtime.close)
        runtime.start()
        self.assertTrue(done.wait(timeout=5))
        # 'cached' skipped compile via snapshot reuse; 'newest' compiled before 'older'.
        self.assertEqual(compile_order, ["newest", "older"])

    def test_state_try_restore_snapshot_reuses_unchanged_and_rejects_modified(self):
        from flow_reader.compiler.inputs import input_fingerprint, source_signature
        from flow_reader.compiler.project import Project
        from flow_reader.server.state import ReaderState

        proj_dir = self.work / "snap-proj"
        proj_dir.mkdir()
        entry = proj_dir / "main.typ"
        entry.write_text("Hello snapshot", encoding="utf-8")
        packages = self.work / "snap-pkgs"
        packages.mkdir()
        out_dir = self.work / "snap-out"
        out_dir.mkdir()

        project = Project(proj_dir.resolve(), Path("main.typ"), packages.resolve(), (), "typst", False)
        state1 = ReaderState(project, out_dir, "https://paged.example/", False)
        self.addCleanup(state1.close)
        (out_dir / "document.html").write_text("<!doctype html><html><body><p>Hello snapshot</p></body></html>", encoding="utf-8")
        (out_dir / "report.json").write_text(json.dumps({
            "exitCode": 0, "contentGatePassed": True, "revision": "rev-abc", "dependencies": [],
        }), encoding="utf-8")
        stamp = source_signature(project, set())
        state1.load_result(stamp)
        self.assertTrue((out_dir / "snapshot-meta.json").is_file())

        # Fresh ReaderState restores immediately without compiling when unchanged.
        state2 = ReaderState(project, out_dir, "https://paged.example/", False)
        self.addCleanup(state2.close)
        self.assertTrue(state2.try_restore_snapshot())
        self.assertIsNotNone(state2.revision)
        self.assertIsNotNone(state2.bundle)
        self.assertFalse(state2.compiling)

        # An interrupted publication can leave a new document beside the old report.
        document = out_dir / "document.html"
        accepted_document = document.read_bytes()
        document.write_text("<p>Unpaired document</p>", encoding="utf-8")
        interrupted = ReaderState(project, out_dir, "https://paged.example/", False)
        self.addCleanup(interrupted.close)
        self.assertFalse(interrupted.try_restore_snapshot())
        self.assertIsNone(interrupted.bundle)
        document.write_bytes(accepted_document)

        # Modifying source invalidates cached snapshot.
        entry.write_text("Hello modified snapshot", encoding="utf-8")
        state3 = ReaderState(project, out_dir, "https://paged.example/", False)
        self.addCleanup(state3.close)
        self.assertFalse(state3.try_restore_snapshot())
        self.assertIsNone(state3.revision)

        # Config change (e.g. semantic_canvases / allow_incomplete) invalidates cached snapshot
        # and failed restore does not mutate self.dependencies.
        entry.write_text("Hello snapshot", encoding="utf-8")
        stamp2 = source_signature(project, set())
        state1.load_result(stamp2)
        alt_project = Project(proj_dir.resolve(), Path("main.typ"), packages.resolve(), (), "typst", True)
        state4 = ReaderState(alt_project, out_dir, "https://paged.example/", False)
        self.addCleanup(state4.close)
        state4.dependencies = {"original-dep"}
        self.assertFalse(state4.try_restore_snapshot())
        self.assertEqual(state4.dependencies, {"original-dep"})


if __name__ == "__main__":
    unittest.main()
