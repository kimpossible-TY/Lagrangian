"""Incremental carrier preparation and resident extraction regressions."""
from contextlib import closing
from dataclasses import replace
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from flow_reader.compiler.build import compile_document_source_map, compile_project
from flow_reader.compiler.project import Project
from flow_reader.compiler import source_map
from flow_reader.services.compile_daemon import ResidentCompileDaemon, resolve_compile_executable


class IncrementalSourceMapTests(unittest.TestCase):
    def test_edit_reuses_other_carriers_and_removed_files_leave_no_ranges(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            first, second = root / "first.typ", root / "second.typ"
            first.write_text("First paragraph.\n")
            second.write_text("Second paragraph with $x$.\n")
            cache = source_map.SourceCarrierCache()
            initial, sources = cache.prepare(root, [first, second])
            first.write_text("Longer first paragraph.\n\nNew paragraph.\n")
            with patch.object(source_map, "instrument_source", wraps=source_map.instrument_source) as instrument:
                current, updated = cache.prepare(root, [second, first])
                self.assertEqual([call.args[0] for call in instrument.call_args_list], [first])
            self.assertEqual(initial.attribute, current.attribute)
            self.assertEqual(sources[Path(second.name)], updated[Path(second.name)])
            self.assertNotEqual(sources[Path(first.name)], updated[Path(first.name)])
            removed, _ = cache.prepare(root, [first])
            self.assertEqual({entry["path"] for entry in removed.ranges.values()}, {str(first)})

    def test_live_resident_mapping_matches_cold_kernel_across_source_edits(self):
        engine = resolve_compile_executable(os.environ.get("FLOW_TEST_ENGINE"))
        if engine is None:
            self.skipTest("FLOW_TEST_ENGINE must provide the resident compiler")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            packages = root / "packages"
            packages.mkdir()
            entry = root / "main.typ"
            child = root / "child.typ"
            entry.write_text('= Overview <overview>\n\n#include "child.typ"\n')
            child.write_text("Plain 한글 prose and $x^2$.\n")
            project = Project(root, entry, packages, engine=engine)

            def compile_cold(request):
                # A fresh process consuming the legacy materialized source tree
                # isolates mapping parity from differences between Typst builds.
                with closing(ResidentCompileDaemon(engine)) as cold:
                    return cold(request)

            with closing(ResidentCompileDaemon(engine)) as daemon:
                resident = replace(project, execute=daemon)
                reference = replace(project, execute=compile_cold)
                cache = source_map.SourceCarrierCache()
                output = root / "output"
                for index in range(4):
                    if index == 1:
                        child.write_text("Edited 한글 prose and $y^3$.\n")
                    if index == 2:
                        entry.write_text("= Overview <overview>\n\nA standalone paragraph.\n")
                        child.unlink()
                    if index == 3:
                        entry.write_text(
                            '#html.elem("div", attrs: ("data-flow-targets": "[]"))[#html.elem("p")[Shared sentence.]]\n\n'
                            '*Shared sentence.*\n\nA standalone paragraph.\n'
                        )
                    with self.subTest(index=index):
                        report = compile_project(resident, output, map_sources=False)
                        self.assertTrue(report["contentGatePassed"])
                        if index >= 2:
                            self.assertTrue(report.get("sourceMapProvisional"), report)
                            self.assertEqual(report["sourceMapStatus"], "partial")
                            texts = [part["text"] for part in report["sourceMap"].values()]
                            self.assertIn("A standalone paragraph.", texts)
                            if index == 3:
                                self.assertNotIn("Shared sentence.", texts)
                        baseline = (output / "document.html").read_text()
                        self.assertNotIn("data-flow-preliminary-source", baseline)
                        options = dict(timestamp=report["compileInputs"]["timestamp"],
                                       system_fonts=report["compileInputs"]["systemFonts"])
                        expected = compile_document_source_map(
                            reference, output, report["dependencies"], baseline, **options)
                        actual = compile_document_source_map(
                            resident, output, report["dependencies"], baseline, carrier_cache=cache, **options)
                        self.assertEqual(actual["sourceMapTimings"]["htmlKernel"], "resident-rust")
                        self.assertTrue(expected["sourceMap"], (expected, actual))
                        for key in ("sourceMap", "sourceMapStatus", "sourceNavigationMap"):
                            self.assertEqual(actual[key], expected[key])
                        self.assertEqual(compile_project(resident, output, map_sources=False)["revision"],
                                         report["revision"])


if __name__ == "__main__":
    unittest.main()
