"""The managed paged projection observes accepted bytes and exact extractor locations."""

import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from flow_reader.compiler.inputs import input_fingerprint, source_signature
from flow_reader.server.state import ReaderState
from flow_reader.services.chapter_flow import ChapterFlowStore
from flow_reader.services.paged_flow import HTML_INPUT_LIMITS, accepted_paged_inputs, paged_payload


def accepted(project, dependencies):
    return accepted_paged_inputs(project, dependencies, input_fingerprint(project, dependencies))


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
            project = SimpleNamespace(root=root, entry=entry.name, packages=packages)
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
            project = SimpleNamespace(root=root, entry=a.name, packages=root / "packages")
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
            original_fingerprint = input_fingerprint(project, [])
            inputs = accepted(project, [])
            flow = chapter()
            record = flow["files"][0]

            def targets():
                section = json.loads(paged_payload(inputs, "token", flow))["files"][0]["sections"][0]
                return [section["target"], *(node["target"] for node in section["nodes"])]

            label_query = {"file": "main.typ", "lines": [5, 6], "label": "proof-label"}
            self.assertEqual(targets(), [None, label_query, None])
            record["file"] = "other/main.typ"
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
            self.assertIsNone(accepted_paged_inputs(project, [], original_fingerprint))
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
                accepted_inputs=input_fingerprint(project, []),
            )

            def request(proof=inputs.proof):
                return ReaderState.paged_flow_payload(state, proof)

            owner = "flow_reader.server.state"
            with (patch(f"{owner}.source_signature") as signature,
                  patch(f"{owner}.input_fingerprint") as fingerprint):
                self.assertIsNone(request("v1:" + "0" * 32))
                self.assertIsNone(request())  # No chapter Flow metadata.
                state.compiling = True
                self.assertIsNone(request())
                state.compiling = False
                signature.assert_not_called()
                fingerprint.assert_not_called()

            data = json.dumps(chapter())
            flow.path.write_text(data)

            def fingerprint(project, dependencies, *, limits):
                self.assertFalse(state.lock.locked())
                self.assertFalse(state._flow_lock.locked())
                self.assertEqual(limits, HTML_INPUT_LIMITS)
                return input_fingerprint(project, dependencies, limits=limits)

            with patch(f"{owner}.input_fingerprint", side_effect=fingerprint):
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
                        return fingerprint(*args, **kwargs)

                    with patch(f"{owner}.input_fingerprint", side_effect=supersede):
                        self.assertIsNone(request())
                    state.paged_inputs = inputs

            flow.path.write_text(data)
            with patch(f"{owner}.input_fingerprint", side_effect=ValueError):
                self.assertIsNone(request())
            # The accepted contents remain stale even when the dependency set stays fixed.
            entry.write_bytes(b"= Replaced\n")
            self.assertIsNone(request())

    def test_bounded_snapshot_fingerprint_rejects_oversized_inputs(self):
        with TemporaryDirectory() as tmp:
            entry, project = self.set_up_project(Path(tmp))
            with self.assertRaisesRegex(ValueError, "oversized compiler input"):
                input_fingerprint(project, [entry], limits=(1, 2))
            with self.assertRaisesRegex(ValueError, "Too many accepted compiler inputs"):
                input_fingerprint(project, [entry], limits=(0, 100))
