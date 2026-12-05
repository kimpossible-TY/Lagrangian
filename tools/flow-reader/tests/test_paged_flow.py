"""The managed paged projection observes accepted bytes and exact extractor locations."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from flow_reader.services.paged_flow import accepted_input_proof, paged_payload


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

    def test_projection_preserves_independent_proof_targets_and_refuses_basename_fallback(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            query = {"kind": "proof_step", "role": "move", "title": "One", "id": "proof",
                     "gist": "", "refs": [], "children": [], "label": "proof-label", "lines": [5, 6]}
            section = {"section_id": "a", "subsection_id": "b", "title": "Two", "lines": [4, 8],
                       "summary": "", "nodes": [query]}
            flow = {"files": [{"title": "A", "file": "other/main.typ", "sections": [section]}]}
            args = (root, [root / "main.typ"], "proof", "token")
            result = json.loads(paged_payload(*args, flow))
            self.assertIsNone(result["files"][0]["sections"][0]["nodes"][0]["target"])
            flow["files"][0]["file"] = "main.typ"
            result = json.loads(paged_payload(*args, flow))
            self.assertEqual(result["files"][0]["sections"][0]["nodes"][0]["target"],
                             {"file": "main.typ", "lines": [5, 6], "label": "proof-label"})
            section["nodes"] = [query] * 256
            self.assertIsNone(paged_payload(*args, flow))
