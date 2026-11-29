"""Digest deltas preserve immutable snapshots, lease authority and native fallback."""
import base64
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
import hashlib
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from flow_reader.compiler.execution import CompileRequest, CompileResult
from flow_reader.compiler.pool import BrowserCompilePool, Job, MAX_KNOWN_DIGESTS, checked_known_digests
from flow_reader.compiler.project import Project
from flow_reader.compiler.snapshot import CompileSnapshot, SnapshotFile


def file(path, content):
    return SnapshotFile(path, hashlib.sha256(content).hexdigest(), content)


class SnapshotDeltaTests(unittest.TestCase):
    def setUp(self):
        self.source = file("/workspace/main.typ", b"source")
        self.font = file("font-0", b"font")
        self.snapshot = CompileSnapshot("identity", "engine", "html", self.source.path,
                                        (("theme", "dark"),), 123, (self.source,), (self.font,),
                                        ((self.source.path, "/private/project/main.typ"),))

    def test_file_exact_legacy_and_delta_shapes(self):
        full = {"path": self.source.path, "sha256": self.source.digest,
                "data": base64.b64encode(self.source.content).decode("ascii")}
        for known in (None, [], (), set(), frozenset(), [self.font.digest]):
            with self.subTest(known=known):
                self.assertEqual(self.source.wire(known), full)
        self.assertEqual(self.source.wire({self.source.digest}),
                         {"path": self.source.path, "sha256": self.source.digest, "cached": True})

    def test_snapshot_preserves_metadata_and_never_leaks_host_paths(self):
        full = self.snapshot.wire()
        for known in (None, [], (), set(), frozenset()):
            self.assertEqual(self.snapshot.wire(known), full)
        # A one-shot iterable must be normalized once for both files and fonts.
        delta = self.snapshot.wire(iter([self.source.digest, self.font.digest]))
        self.assertEqual(delta, {**full, "files": [self.source.wire({self.source.digest})],
                               "fonts": [self.font.wire({self.font.digest})]})
        self.assertNotIn("/private", json.dumps(delta))
        self.assertNotIn("paths", delta)
        self.assertEqual(self.snapshot.dependencies([self.source.path]),
                         ("/private/project/main.typ",))


class KnownDigestValidationTests(unittest.TestCase):
    def test_optional_supported_containers_and_boundary(self):
        self.assertIsNone(checked_known_digests(None))
        for container in (list, tuple, set, frozenset):
            self.assertEqual(set(checked_known_digests(container(["a" * 64]))), {"a" * 64})
            self.assertEqual(len(checked_known_digests(container())), 0)
        self.assertEqual(len(checked_known_digests(["a" * 64] * MAX_KNOWN_DIGESTS)),
                         MAX_KNOWN_DIGESTS)

    def test_rejects_invalid_types_values_and_oversized_duplicate_lists(self):
        for value in ("a" * 64, b"a" * 64, {"a" * 64: True}, 1, False, iter([]),
                      [None], [1], [b"a" * 64], [["a" * 64]], ["A" * 64], ["g" * 64],
                      ["a" * 63], ["a" * 65], ["a" * 64 + "\n"],
                      ["a" * 64] * (MAX_KNOWN_DIGESTS + 1)):
            with self.subTest(value=type(value).__name__), self.assertRaisesRegex(
                    ValueError, "^Invalid known digests$"):
                checked_known_digests(value)


class PoolDeltaTests(unittest.TestCase):
    def setUp(self):
        self.root = Path("/private/project")
        self.entry = self.root / "main.typ"
        self.font = self.root / "body.ttf"
        packages = self.root / "packages"
        self.project = Project(self.root, Path("main.typ"), packages)
        self.request = CompileRequest("typst", self.root, packages, "html", entry=self.entry,
                                      fonts=(self.font,), system_fonts=False, timestamp=123)
        self.now = 10
        self.native = []
        def fallback(request):
            self.native.append(request)
            return CompileResult(0, "", b"native", (), 0)
        self.pool = BrowserCompilePool(self.project, lambda: [self.entry], "engine",
                                      clock=lambda: self.now, heartbeat_timeout=3, fallback=fallback)
        self.addCleanup(self.pool.close)
        source = file("/workspace/main.typ", b"Original")
        self.snapshot = CompileSnapshot("identity", "engine", "html", source.path, (), 123,
                                        (source,), (file("font-0", b"font bytes"),),
                                        ((source.path, str(self.entry)),))
        self.digests = [item.digest for item in (*self.snapshot.files, *self.snapshot.fonts)]
        self.worker = self.pool.register("engine")["worker"]

    def enqueue(self, identifier="job", snapshot=None, **kwargs):
        job = Job(snapshot or self.snapshot, self.now + 30, record={}, **kwargs)
        self.pool.jobs[identifier] = job
        return job

    def result(self, task, worker=None, **overrides):
        return self.pool.submit(worker or self.worker, task["job"], task["lease"], {
            "identity": self.snapshot.identity, "returncode": 0, "stderr": "",
            "artifact": base64.b64encode(b"browser").decode(),
            "dependencies": [self.snapshot.entry], **overrides})

    def test_legacy_always_gets_full_bytes_even_with_confirmed_digests(self):
        self.enqueue()
        self.pool.worker_digests[self.worker] = dict.fromkeys(self.digests)
        task = self.pool.poll(self.worker)
        self.assertEqual(task["snapshot"], self.snapshot.wire(None))

    def test_reported_digests_control_both_files_and_fonts(self):
        self.enqueue()
        task = self.pool.poll(self.worker, self.digests)
        self.assertEqual(task["snapshot"], self.snapshot.wire(self.digests))
        self.assertTrue(all(item["cached"] for item in task["snapshot"]["files"] +
                            task["snapshot"]["fonts"]))
        self.assertEqual(set(self.pool.worker_digests[self.worker]), set(self.digests))

    def test_empty_report_clears_stale_entries_and_forces_full_bytes(self):
        self.pool.poll(self.worker, self.digests)
        self.enqueue()
        task = self.pool.poll(self.worker, [])
        self.assertEqual(self.pool.worker_digests[self.worker], {})
        self.assertEqual(task["snapshot"], self.snapshot.wire())

    def test_partial_report_replaces_server_history_not_unions(self):
        self.pool.poll(self.worker, self.digests)
        self.enqueue()
        task = self.pool.poll(self.worker, [self.digests[0]])
        self.assertEqual(task["snapshot"]["files"][0]["cached"], True)
        self.assertIn("data", task["snapshot"]["fonts"][0])
        self.assertEqual(list(self.pool.worker_digests[self.worker]), self.digests[:1])

    def test_validation_precedes_heartbeat_or_leasing_and_busy_poll_still_syncs(self):
        job = self.enqueue()
        self.now += 1
        with self.assertRaisesRegex(ValueError, "Invalid known digests"):
            self.pool.poll(self.worker, ["invalid"])
        self.assertIsNone(job.worker)
        self.assertEqual(self.pool.workers[self.worker], 10)
        task = self.pool.poll(self.worker, self.digests)
        self.assertIsNone(self.pool.poll(self.worker, []))
        self.assertEqual(self.pool.worker_digests[self.worker], {})
        self.assertEqual(job.lease, task["lease"])

    def test_valid_result_records_both_kinds_and_evicts_oldest_at_limit(self):
        old = [f"{index:064x}" for index in range(MAX_KNOWN_DIGESTS)]
        self.pool.poll(self.worker, old)
        self.enqueue()
        task = self.pool.poll(self.worker)
        self.assertTrue(self.result(task)["accepted"])
        known = self.pool.worker_digests[self.worker]
        self.assertEqual(len(known), MAX_KNOWN_DIGESTS)
        self.assertEqual(list(known), old[len(self.digests):] + self.digests)
        self.assertFalse(self.result(task)["accepted"])
        self.assertNotIn(self.worker, json.dumps(self.pool.status()))
        self.assertNotIn(self.digests[0], json.dumps(self.pool.status()))

    def test_confirmation_does_not_reorder_existing_oldest_entries(self):
        self.pool.poll(self.worker, self.digests)
        extra = file("/workspace/extra", b"extra")
        self.enqueue(snapshot=replace(self.snapshot, files=(*self.snapshot.files, extra)))
        self.result(self.pool.poll(self.worker))
        self.assertEqual(list(self.pool.worker_digests[self.worker]), self.digests + [extra.digest])

    def test_invalid_or_wrong_lease_results_do_not_confirm_inputs(self):
        for override in ({"identity": "wrong"}, {"returncode": 1}, {"artifact": "!"},
                         {"dependencies": ["/workspace/missing"]}):
            self.pool.jobs.clear()
            self.enqueue()
            task = self.pool.poll(self.worker, [])
            self.assertFalse(self.pool.submit(self.worker, "job", "wrong", {})["accepted"])
            self.assertFalse(self.result(task, **override)["accepted"])
            self.assertEqual(self.pool.worker_digests[self.worker], {})

    def test_worker_reports_and_result_confirmations_are_isolated(self):
        second = self.pool.register("engine")["worker"]
        self.assertEqual(self.pool.worker_digests[second], {})
        self.pool.poll(self.worker, self.digests)
        self.enqueue()
        task = self.pool.poll(second, [])
        self.assertEqual(task["snapshot"], self.snapshot.wire())
        self.assertFalse(self.result(task, self.worker)["accepted"])
        self.assertEqual(self.pool.worker_digests[second], {})
        self.assertTrue(self.result(task, second)["accepted"])
        self.pool.poll(self.worker, [])
        self.assertEqual(self.pool.worker_digests[self.worker], {})
        self.assertEqual(list(self.pool.worker_digests[second]), self.digests)

    def test_expired_job_result_cannot_confirm_digests_or_refresh_worker(self):
        job = self.enqueue()
        job.deadline = self.now + 1
        task = self.pool.poll(self.worker, [])
        self.now += 1
        self.assertFalse(self.result(task)["accepted"])
        self.assertIsNone(job.result)
        self.assertEqual(self.pool.worker_digests[self.worker], {})
        self.assertEqual(self.pool.workers[self.worker], 10)

    def test_expired_worker_result_cannot_restore_digests_or_poison_reassignment(self):
        self.enqueue()
        old = self.pool.poll(self.worker, self.digests)
        self.now += 3
        self.assertFalse(self.result(old)["accepted"])
        self.assertNotIn(self.worker, self.pool.worker_digests)
        second = self.pool.register("engine")["worker"]
        new = self.pool.poll(second, [])
        self.assertEqual(new["snapshot"], self.snapshot.wire())
        self.assertFalse(self.result(old)["accepted"])
        self.assertEqual(self.pool.worker_digests[second], {})
        self.assertTrue(self.result(new, second)["accepted"])

    def test_reassignment_uses_new_workers_report_and_rejects_old_lease(self):
        second = self.pool.register("engine")["worker"]
        self.enqueue()
        old = self.pool.poll(self.worker, self.digests)
        self.pool.release(self.worker)
        self.assertNotIn(self.worker, self.pool.worker_digests)
        new = self.pool.poll(second, [])
        self.assertEqual(old["job"], new["job"])
        self.assertNotEqual(old["lease"], new["lease"])
        self.assertEqual(new["snapshot"], self.snapshot.wire())
        self.assertFalse(self.result(old)["accepted"])
        self.assertTrue(self.result(new, second)["accepted"])

    def test_expiry_and_close_discard_private_digest_state(self):
        self.pool.poll(self.worker, self.digests)
        self.now += 3
        self.pool.status()
        self.assertNotIn(self.worker, self.pool.worker_digests)
        with self.assertRaises(ValueError):
            self.pool.poll(self.worker, [])
        second = self.pool.register("engine")["worker"]
        self.pool.poll(second, self.digests)
        self.pool.close()
        self.assertEqual(self.pool.worker_digests, {})

    def test_cache_miss_failure_unblocks_native_fallback_without_timeout(self):
        with patch("flow_reader.compiler.pool.capture_snapshot", return_value=self.snapshot) as capture, \
                ThreadPoolExecutor(max_workers=1) as threads:
            future = threads.submit(self.pool, self.request)
            with self.pool.condition:
                self.assertTrue(self.pool.condition.wait_for(lambda: bool(self.pool.jobs), 2))
            task = self.pool.poll(self.worker, self.digests)
            self.assertFalse(self.result(task, returncode=1, stderr="cache miss", artifact="",
                                         dependencies=[])["accepted"])
            self.assertEqual(future.result(2).artifact, b"native")
        capture.assert_called_once_with(self.request, self.project, [self.entry], "engine")
        self.assertEqual(len(self.native), 1)
        self.assertEqual(self.now, 10)
        self.assertEqual(self.pool.worker_digests[self.worker], dict.fromkeys(self.digests))
        self.pool.poll(self.worker, [])
        self.assertEqual(self.pool.worker_digests[self.worker], {})


if __name__ == "__main__":
    unittest.main()
