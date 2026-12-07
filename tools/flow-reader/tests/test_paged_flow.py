"""The managed paged projection observes accepted bytes and exact extractor locations."""

import hashlib
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from flow_reader.compiler.audit import audit_compiled_html
from flow_reader.compiler.execution import CompileResult
from flow_reader.compiler.inputs import (
    HTML_INPUT_LIMITS, MetadataBudget, disk_evidence_fingerprint,
    paged_input_records, read_bounded_input, source_signature,
)
from flow_reader.compiler.project import Project
from flow_reader.server.state import ReaderState
from flow_reader.services.chapter_flow import ChapterFlowStore
from flow_reader.services.paged_flow import accepted_paged_inputs, paged_payload


def accepted(project, dependencies):
    stamp = source_signature(project, dependencies)
    try:
        with MetadataBudget(HTML_INPUT_LIMITS[0]) as budget:
            records = paged_input_records(project, dependencies, stamp, budget)
            budget.recheck()
    except FileNotFoundError:
        return None
    return accepted_paged_inputs(project, dependencies, stamp, disk_evidence_fingerprint(records))


def digest_record(raw):
    return [len(raw), hashlib.sha256(raw).hexdigest()]


class AuditedFixture:
    """Fixture for the daemon's already-captured evidence and audited HTML."""
    def __init__(self, entry, font=None):
        self.entry, self.font = entry, font
        self.dependencies = (entry,)
        self.capture = True
        self.evidence = None

    def compile_and_audit(self, request, output):
        raw = self.entry.read_bytes()
        evidence = self.evidence
        if self.capture and evidence is None and request.capture_input_evidence:
            evidence = {"files": {str(path): digest_record(path.read_bytes())
                                  for path in self.dependencies}, "fonts": {},
                        "observedPaths": {str(path): str(path.resolve()) for path in self.dependencies}}
            if self.font is not None:
                evidence["fonts"][str(self.font)] = digest_record(self.font.read_bytes())
        html, audit = audit_compiled_html("<html><body><p>" + raw.decode() + "</p></body></html>", "")
        output.write_text(html, encoding="utf-8")
        result = CompileResult(0, "", None, tuple(map(str, self.dependencies)), 0.01, "resident", evidence)
        return result, hashlib.sha256(html.encode()).hexdigest(), audit, 0.01


def replace_same_metadata(path, raw):
    info = path.stat()
    assert len(raw) == info.st_size
    path.write_bytes(raw)
    os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))


def accepted_input_proof(project, dependencies):
    snapshot = accepted(project, dependencies)
    return snapshot.proof if snapshot else None


def chapter():
    query = {"kind": "proof_step", "role": "move", "title": "One", "id": "proof",
             "gist": "", "refs": [], "children": [], "label": "proof-label", "lines": [5, 6]}
    section = {"section_id": "a", "subsection_id": "b", "title": "Two", "lines": [4, 8],
               "summary": "", "nodes": [query, {**query, "id": "anonymous", "label": None}]}
    return {"schema_version": 1, "files": [{"title": "A", "file": "main.typ", "sections": [section]}]}


class PagedFlowTests(unittest.TestCase):
    def test_html_wrapper_dependencies_do_not_change_the_common_proof(self):
        with TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root = base / "project"
            root.mkdir()
            entry = root / "main.typ"
            entry.write_text("= Section\n")
            packages = base / "packages"
            project = SimpleNamespace(root=root, entry=entry.name, packages=packages, compiler=None, fonts=())
            reader = base / "reader"
            adapter = reader / "packages/local/flow-reader/0.1.0/lib.typ"
            wrapper_dep = packages / "preview/tiptoe/0.4.0/lib.typ"
            authored_dep = packages / "preview/tiptoe/0.5.0/lib.typ"
            for path in (adapter, wrapper_dep, authored_dep):
                path.parent.mkdir(parents=True)
                path.write_text("package")
            with (patch("flow_reader.services.paged_flow.READER_ROOT", reader),
                  patch("flow_reader.services.paged_flow.package_cache_root", return_value=packages)):
                proof = accepted_input_proof(project, [entry])
                self.assertIsNotNone(proof)
                self.assertEqual(proof, accepted_input_proof(project, [entry, adapter, wrapper_dep]))
                self.assertNotEqual(proof, accepted_input_proof(project, [entry, authored_dep]))

    def test_project_entry_graph_and_raw_bytes_all_participate(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            a, b = root / "a.typ", root / "b.typ"
            a.write_bytes(b"= Section\r\n")
            b.write_bytes(a.read_bytes())
            project = SimpleNamespace(root=root, entry=a.name, packages=root / "packages", compiler=None, fonts=())
            proof = accepted_input_proof(project, [b, a])
            self.assertRegex(proof, r"^v1:[0-9a-f]{32}$")
            self.assertEqual(proof, accepted_input_proof(project, [a, b, a]))
            self.assertNotEqual(proof, accepted_input_proof(project, [a]))
            project.entry = b.name
            self.assertNotEqual(proof, accepted_input_proof(project, [a, b]))
            project.entry = a.name
            b.write_bytes(b"= Section\n")
            self.assertNotEqual(proof, accepted_input_proof(project, [a, b]))
            b.unlink()
            self.assertIsNone(accepted_input_proof(project, [a, b]))

    def set_up_project(self, root):
        entry = root / "main.typ"
        entry.write_bytes(b"= Original\n")
        return entry, SimpleNamespace(root=root, entry=entry.name, packages=root / "packages",
                                      compiler="typst", fonts=())

    def test_extractor_entry_exact_input_and_label_or_source_proof(self):
        with TemporaryDirectory() as tmp:
            entry, project = self.set_up_project(Path(tmp))
            original = entry.read_bytes()
            inputs = accepted(project, [])
            original_fingerprint = inputs.fingerprint
            flow = chapter()
            record = flow["files"][0]

            def targets():
                section = json.loads(paged_payload(inputs, "token", flow))["files"][0]["sections"][0]
                return [section["target"], *(node["target"] for node in section["nodes"])]

            label_query = {"file": "main.typ", "lines": [5, 6], "label": "proof-label"}
            self.assertEqual(targets(), [None, label_query, None])
            record["file"] = "other/main.typ"
            self.assertEqual(targets(), [None, None, None])
            entry.with_name("alias.typ").symlink_to(entry.name)
            record["file"] = "alias.typ"
            self.assertEqual(targets(), [None, None, None])
            record["file"] = "main.typ"
            record["source_hash"] = hashlib.sha256(original).hexdigest()
            self.assertEqual(targets(), [None, label_query, None])
            flow["entry"] = "another.typ"
            self.assertIsNone(paged_payload(inputs, "token", flow))
            flow["entry"] = "main.typ"
            self.assertEqual(targets()[0]["sourceProof"], inputs.sources["main.typ"][1])
            self.assertIsNotNone(targets()[2]["sourceProof"])

            # Both peers can accept a new document while extraction still
            # identifies the old bytes at the same line numbers.
            entry.write_bytes(b"= Replaced\n")
            updated = accepted(project, [])
            self.assertNotEqual(inputs.proof, updated.proof)
            inputs = updated
            self.assertEqual(targets(), [None, label_query, None])
            self.assertIsNone(accepted_paged_inputs(project, [], source_signature(project), original_fingerprint))
            section = record["sections"][0]
            section["nodes"] *= 128
            self.assertIsNone(paged_payload(inputs, "token", flow))

    def test_request_checks_publication_and_availability_before_hashing(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            entry, project = self.set_up_project(root)
            inputs = accepted(project, [])
            flow = ChapterFlowStore(root)
            flow.path.parent.mkdir()
            state = SimpleNamespace(
                lock=threading.Lock(), _flow_lock=threading.Lock(), flow=flow,
                closed=False, compiling=False, revision="accepted", bundle=object(),
                project=project, report={"contentGatePassed": True}, paged_inputs=inputs,
                accepted_dependencies=set(), source_stamp=source_signature(project),
                accepted_inputs=None,
            )

            def request(proof=inputs.proof):
                return ReaderState.paged_flow_payload(state, proof)

            owner = "flow_reader.services.accepted_snapshot"
            with patch(f"{owner}.paged_input_records") as read_records:
                self.assertIsNone(request("v1:" + "0" * 32))
                self.assertIsNone(request())  # No chapter Flow metadata.
                state.compiling = True
                self.assertIsNone(request())
                state.compiling = False
                read_records.assert_not_called()

            data = json.dumps(chapter())
            flow.path.write_text(data)

            def read_records(project, dependencies, stamp, budget):
                self.assertFalse(state.lock.locked())
                self.assertFalse(state._flow_lock.locked())
                self.assertEqual(budget.remaining, HTML_INPUT_LIMITS[0])
                return paged_input_records(project, dependencies, stamp, budget)

            with patch(f"{owner}.paged_input_records", side_effect=read_records):
                self.assertIsNotNone(request())
            for replacement in ("delete", "replace", "publish"):
                with self.subTest(replacement=replacement):
                    flow.path.write_text(data)

                    def supersede(*args, **kwargs):
                        if replacement == "publish":
                            state.paged_inputs = accepted(project, [])
                        elif replacement == "delete":
                            flow.path.unlink()
                        else:
                            new_flow = flow.path.with_suffix(".tmp")
                            new_flow.write_text(data + " ")
                            new_flow.replace(flow.path)
                        return read_records(*args, **kwargs)

                    with patch(f"{owner}.paged_input_records", side_effect=supersede):
                        self.assertIsNone(request())
                    state.paged_inputs = inputs

            flow.path.write_text(data)
            with patch(f"{owner}.paged_input_records", side_effect=ValueError):
                self.assertIsNone(request())
            # The accepted contents remain stale even when the dependency set stays fixed.
            entry.write_bytes(b"= Replaced\n")
            self.assertIsNone(request())

    def test_same_metadata_save_at_publication_cannot_mint_a_new_proof(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            entry, _ = self.set_up_project(root)
            packages = root / "packages"
            packages.mkdir()
            output = root / "output"
            executor = AuditedFixture(entry)
            project = Project(root, Path(entry.name), packages, compiler="missing", execute=executor)
            with patch.dict(os.environ, {"TYPST_FONT_PATHS": ""}):
                state = ReaderState(project, output, "", False, source_map_retry_delay=60)
                state.paged_flow_enabled = True
                self.addCleanup(state.close)
                state.flow.path.parent.mkdir()
                state.flow.path.write_text(json.dumps(chapter()))

                load_result = state.load_result

                def replace_before_publication(stamp, **kwargs):
                    replace_same_metadata(entry, b"= Replaced\n")
                    self.assertEqual(source_signature(project, [entry]), stamp)
                    return load_result(stamp, **kwargs)

                with patch.object(state, "load_result", side_effect=replace_before_publication):
                    state.compile()
                self.assertTrue(state.report["contentGatePassed"])
                self.assertIn(b"Original", state.document)
                self.assertIsNone(state.paged_inputs)
                changed = accepted(project, [entry])
                self.assertIsNone(state.paged_flow_payload(changed.proof))

                def restore():
                    restored = ReaderState(project, output, "", False, source_map_retry_delay=60)
                    self.addCleanup(restored.close)
                    restored.paged_flow_enabled = True
                    return restored, restored.try_restore_snapshot()

                before_recompile, ok = restore()
                self.assertTrue(ok)
                self.assertIn(b"Original", before_recompile.document)
                self.assertIsNone(before_recompile.paged_inputs)
                state.compile()
                current = state.paged_inputs
                self.assertIsNotNone(current)
                self.assertEqual(current.proof, changed.proof)
                self.assertIsNotNone(state.paged_flow_payload(changed.proof))
                restored, ok = restore()
                self.assertTrue(ok)
                self.assertEqual(restored.paged_inputs, current)
                meta_path = output / "snapshot-meta.json"
                meta = json.loads(meta_path.read_text())
                for legacy_fingerprint in (None, "a" * 64, "v1:" + current.fingerprint[3:]):
                    if legacy_fingerprint is None:
                        del meta["pagedInputFingerprint"]
                    else:
                        meta["pagedInputFingerprint"] = legacy_fingerprint
                    meta_path.write_text(json.dumps(meta))
                    legacy, ok = restore()
                    self.assertTrue(ok)
                    self.assertIsNone(legacy.paged_inputs)

    def test_replacing_an_already_read_input_withholds_publication_and_response(self):
        for during in ("publication", "response"):
            with self.subTest(during=during), TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                entry, _ = self.set_up_project(root)
                later = root / "z.typ"
                later.write_bytes(b"Later input")
                packages = root / "packages"
                packages.mkdir()
                executor = AuditedFixture(entry)
                executor.dependencies = (entry, later)
                project = Project(root, Path(entry.name), packages, compiler="missing", execute=executor)
                state = ReaderState(project, root / "output", "", False, source_map_retry_delay=60)
                try:
                    state.paged_flow_enabled = True
                    state.flow.path.parent.mkdir()
                    state.flow.path.write_text(json.dumps(chapter()))
                    if during == "response":
                        state.compile()
                        proof = state.paged_inputs.proof
                        self.assertIsNotNone(state.paged_flow_payload(proof))

                    scanned = []

                    def replace_on_later_read(path, remaining, budget):
                        scanned.append(path)
                        if path == later:
                            # Keep the accepted size and mtime. The earlier
                            # descriptor is already closed and its digest is old.
                            info = entry.stat()
                            replacement = entry.with_suffix(".new")
                            replacement.write_bytes(b"= Replaced\n")
                            os.utime(replacement, ns=(info.st_atime_ns, info.st_mtime_ns))
                            replacement.replace(entry)
                        return read_bounded_input(path, remaining, budget)

                    with patch("flow_reader.compiler.inputs.read_bounded_input",
                               side_effect=replace_on_later_read):
                        if during == "response":
                            self.assertIsNone(state.paged_flow_payload(proof))
                        else:
                            state.compile()
                            self.assertIsNone(state.paged_inputs)
                    self.assertEqual(scanned, [entry, later])
                    self.assertTrue(state.report["contentGatePassed"])
                    self.assertIn(b"Original", state.document)
                finally:
                    state.close()

    def test_matching_request_bounds_metadata_and_font_enumeration_before_bytes(self):
        for scan in ("parent", "fonts"):
            with self.subTest(scan=scan), TemporaryDirectory() as tmp:
                base = Path(tmp).resolve()
                root = base / "project"
                root.mkdir()
                entry, project = self.set_up_project(root)
                project.compiler = "missing"
                parent = root
                if scan == "fonts":
                    parent = base / "fonts"
                    parent.mkdir()
                    project.fonts = (parent,)
                for index in range(20):
                    folder = parent / str(index)
                    folder.mkdir()
                    if scan == "fonts":
                        (folder / "font.otf").touch()
                inputs = accepted(project, [entry])
                flow = ChapterFlowStore(root)
                flow.path.parent.mkdir()
                flow.path.write_text(json.dumps(chapter()))
                state = SimpleNamespace(
                    lock=threading.Lock(), _flow_lock=threading.Lock(), flow=flow,
                    closed=False, compiling=False, revision="accepted", bundle=object(),
                    project=project, report={"contentGatePassed": True}, paged_inputs=inputs,
                    accepted_dependencies={str(entry)}, source_stamp=source_signature(project, [entry]),
                    accepted_inputs=None,
                )
                with (patch("flow_reader.server.state.HTML_INPUT_LIMITS", (8, 1024)),
                      patch("flow_reader.compiler.inputs.read_bounded_input") as read):
                    self.assertIsNone(ReaderState.paged_flow_payload(state, inputs.proof))
                    read.assert_not_called()

    def test_nested_paths_and_symlinks_charge_each_lookup(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            nested = root / "a/b/c"
            nested.mkdir(parents=True)
            target = nested / "font.otf"
            target.touch()
            link = root / "linked.otf"
            link.symlink_to(target.relative_to(root))
            with MetadataBudget(1024) as budget:
                budget.resolve(root)
                with (patch("os.stat", wraps=os.stat) as lookup,
                      patch("os.readlink", wraps=os.readlink) as readlink):
                    budget.remaining = 8
                    with self.assertRaisesRegex(ValueError, "metadata scan"):
                        budget.resolve(link)
                    self.assertEqual(budget.remaining, 0)
                    self.assertEqual([call.args for call in lookup.call_args_list],
                                     [("linked.otf",), ("a",), ("b",)])
                    self.assertTrue(all(call.kwargs["dir_fd"] is not None
                                        and not call.kwargs["follow_symlinks"]
                                        for call in lookup.call_args_list))
                    readlink.assert_called_once()
                budget.remaining = 1024
                self.assertEqual(budget.resolve(link), target)
                link.unlink()
                link.symlink_to("other.otf")
                with self.assertRaisesRegex(ValueError, "changed during scan"):
                    budget.recheck()

    def test_bounded_snapshot_fingerprint_rejects_oversized_inputs(self):
        with TemporaryDirectory() as tmp:
            entry, project = self.set_up_project(Path(tmp))
            stamp = source_signature(project, [entry])
            with MetadataBudget(1024) as budget:
                with self.assertRaisesRegex(ValueError, "oversized compiler input"):
                    paged_input_records(project, [entry], stamp, budget, limits=(1, 2))
                with self.assertRaisesRegex(ValueError, "Too many accepted compiler inputs"):
                    paged_input_records(project, [entry], stamp, budget, limits=(0, 100))

    def test_bounded_input_closes_descriptor_when_a_directory_is_rejected(self):
        with TemporaryDirectory() as tmp:
            descriptor = None
            with MetadataBudget(1024) as budget:
                path = budget.resolve(Path(tmp))
                open_file = os.open

                def record(*args, **kwargs):
                    nonlocal descriptor
                    descriptor = open_file(*args, **kwargs)
                    return descriptor

                with patch("os.open", side_effect=record):
                    with self.assertRaisesRegex(ValueError, "Unsupported or oversized compiler input"):
                        read_bounded_input(path, 1024, budget)
                self.assertIsNotNone(descriptor)
                with self.assertRaises(OSError):
                    os.fstat(descriptor)

    def test_font_bytes_invalidate_paged_flow_with_unchanged_metadata(self):
        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"TYPST_FONT_PATHS": ""}):
            root = Path(tmp).resolve()
            entry, _ = self.set_up_project(root)
            font = root / "configured.otf"
            font.write_bytes(b"first font")
            packages = root / "packages"
            packages.mkdir()
            executor = AuditedFixture(entry, font)
            project = Project(root, Path(entry.name), packages, fonts=(font,),
                              compiler="missing", execute=executor)
            state = ReaderState(project, root / "output", "", False, source_map_retry_delay=60)
            self.addCleanup(state.close)
            state.paged_flow_enabled = True
            state.flow.path.parent.mkdir()
            state.flow.path.write_text(json.dumps(chapter()))

            state.compile()
            self.assertTrue(state.report["contentGatePassed"], state.report)
            proof = state.paged_inputs.proof
            self.assertIsNotNone(state.paged_flow_payload(proof))
            stamp = state.source_stamp
            executor.evidence = {
                "files": {str(entry): digest_record(entry.read_bytes())},
                "fonts": {str(font): digest_record(font.read_bytes())},
                "observedPaths": {str(entry): str(entry)},
            }
            replace_same_metadata(font, b"other font")
            self.assertEqual(source_signature(project, state.dependencies), stamp)
            self.assertIsNone(state.paged_flow_payload(proof))
            state.compile()
            self.assertTrue(state.report["contentGatePassed"], state.report)
            self.assertIsNone(state.paged_inputs)

    def test_missing_malformed_or_unreadable_evidence_preserves_html_publication(self):
        for failure in ("missing", "malformed", "legacy-paths", "retargeted-path", "read-error", "budget"):
            with self.subTest(failure=failure), TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                entry, _ = self.set_up_project(root)
                packages = root / "packages"
                packages.mkdir()
                executor = AuditedFixture(entry)
                if failure == "missing":
                    executor.capture = False
                elif failure == "malformed":
                    executor.evidence = {"files": {}, "fonts": {}}
                elif failure in ("legacy-paths", "retargeted-path"):
                    executor.evidence = {
                        "files": {str(entry): digest_record(entry.read_bytes())}, "fonts": {},
                    }
                    if failure == "retargeted-path":
                        other = root / "former-target.typ"
                        other.write_bytes(entry.read_bytes())
                        executor.evidence["observedPaths"] = {str(entry): str(other)}
                project = Project(root, Path(entry.name), packages, compiler="missing", execute=executor)
                state = ReaderState(project, root / "output", "", False, source_map_retry_delay=60)
                self.addCleanup(state.close)
                state.paged_flow_enabled = True
                read = "flow_reader.compiler.inputs.read_bounded_input"
                error = OSError("fixture read failure") if failure == "read-error" else None
                limits = (8, 2) if failure == "budget" else HTML_INPUT_LIMITS
                with (patch(read, wraps=read_bounded_input, side_effect=error) as bounded_read,
                      patch("flow_reader.services.paged_flow.HTML_INPUT_LIMITS", limits)):
                    state.compile()
                    if failure == "read-error":
                        bounded_read.assert_called_once()
                    else:
                        bounded_read.assert_not_called()
                self.assertTrue(state.report["contentGatePassed"], state.report)
                self.assertIn(b"Original", state.document)
                self.assertIsNone(state.paged_inputs)
                self.assertNotIn("pagedInputFingerprint", json.loads(
                    (state.output / "snapshot-meta.json").read_bytes()))

    def test_sibling_prefix_paths_match_rust_utf8_proof_and_golden_vector(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            entry = root / "main.typ"
            ch1 = root / "ch1.typ"
            ch1_fig = root / "ch1/fig.typ"
            ch1_fig.parent.mkdir()
            entry_bytes = b'#include "ch1/fig.typ"\n#include "ch1.typ"\n'
            ch1_bytes = b"= Chapter 1 <ch1>\n"
            fig_bytes = b"= Figure <fig>\n"
            entry.write_bytes(entry_bytes)
            ch1.write_bytes(ch1_bytes)
            ch1_fig.write_bytes(fig_bytes)
            self.assertLess(ch1_fig.parts, ch1.parts)
            self.assertLess(str(ch1), str(ch1_fig))

            project = SimpleNamespace(
                root=root, entry=entry.name, packages=root / "packages", compiler=None, fonts=(),
            )
            inputs = accepted(project, [ch1_fig, ch1, entry])
            self.assertIsNotNone(inputs)
            self.assertEqual(inputs.proof, accepted_input_proof(project, [entry, ch1, ch1_fig]))
            self.assertEqual(sorted(inputs.sources), ["ch1.typ", "ch1/fig.typ", "main.typ"])

            def build_proof(ordered):
                body = bytearray(b"paged-flow-v1\0")
                for item in [str(root).encode(), str(entry).encode(), *ordered]:
                    body.extend(len(item).to_bytes(8, "little"))
                    body.extend(item)
                from flow_reader.services.paged_flow import _sip128
                return "v1:" + _sip128(body)

            utf8_proof = build_proof([
                str(ch1).encode(), ch1_bytes,
                str(ch1_fig).encode(), fig_bytes,
                str(entry).encode(), entry_bytes,
            ])
            path_component_proof = build_proof([
                str(ch1_fig).encode(), fig_bytes,
                str(ch1).encode(), ch1_bytes,
                str(entry).encode(), entry_bytes,
            ])
            self.assertEqual(inputs.proof, utf8_proof)
            self.assertNotEqual(inputs.proof, path_component_proof)

        # Shared golden vector matching crates/tinymist/src/tool/preview/flow.rs.
        golden_root = Path("/workspace")
        golden_project = SimpleNamespace(
            root=golden_root, entry="main.typ", packages=golden_root / "packages",
            compiler=None, fonts=(),
        )
        golden_records = {
            "files": {
                name: (raw, hashlib.sha256(raw).hexdigest())
                for name, raw in (
                    ("/workspace/main.typ", b'#include "ch1/fig.typ"\n#include "ch1.typ"\n'),
                    ("/workspace/ch1/fig.typ", b"= Figure\n"),
                    ("/workspace/ch1.typ", b"= Chapter 1\n"),
                )
            },
            "fonts": {},
        }

        class FakeBudget:
            def __init__(self, _limit):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return False

            def resolve(self, path, strict=True):
                return Path(path)

            def recheck(self):
                pass

        with (patch("flow_reader.services.paged_flow.MetadataBudget", FakeBudget),
              patch("flow_reader.services.paged_flow.paged_input_records", return_value=golden_records)):
            golden = accepted_paged_inputs(
                golden_project, (), "stamp", disk_evidence_fingerprint(golden_records),
            )
        self.assertIsNotNone(golden)
        self.assertEqual(golden.proof, "v1:bcb3f253c93cfb84b1560d58fd56a6f9")
        self.assertNotEqual(golden.proof, "v1:67dcc35f454b5da4c7a73aad90fae8a7")
