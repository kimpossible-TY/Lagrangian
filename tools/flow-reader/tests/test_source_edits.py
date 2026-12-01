"""Real compiler proof for explicit HTML source highlights."""

import os
from dataclasses import replace
from types import SimpleNamespace
from pathlib import Path
import shutil
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import json
import threading

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from flow_reader.compiler.build import Project
from flow_reader.server.state import ReaderState
from flow_reader.server.http import handler_for
from flow_reader.services.source_highlight import MAX_SELECTION_SEGMENTS, selection_pattern


class SourceHighlightTests(unittest.TestCase):
    def setUp(self):
        packages = os.environ.get("FLOW_READER_PACKAGES")
        compiler = os.environ.get("FLOW_READER_TYPST") or shutil.which("typst")
        if not packages or not compiler:
            self.skipTest("Set FLOW_READER_PACKAGES and optionally FLOW_READER_TYPST")
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.work = Path(self.temporary.name)
        self.root = self.work / "source"
        self.root.mkdir()
        self.entry = self.root / "main.typ"
        self.project = Project(self.root, Path("main.typ"), Path(packages), compiler=compiler)

    def compile(self, source):
        self.entry.write_text(source)
        state = ReaderState(self.project, self.work / "output", "https://example.test/paged/", False)
        self.addCleanup(lambda: (state.close(), state.wait_for_source_map(10)))
        state.compile()
        state.wait_for_source_map(30)
        self.assertTrue(state.report["contentGatePassed"], state.report)
        return state

    def fragment(self, state, exact, occurrence=0):
        passage = [part for part in state.bundle.passages if exact in part["text"]][occurrence]
        start = passage["text"].index(exact)
        return {"key": passage["key"], "exact": exact,
                "prefix": passage["text"][:start][-64:],
                "suffix": passage["text"][start + len(exact):][:64]}

    def test_generated_reference_and_prose_highlight_the_verified_source(self):
        source = ('#let s = (ref: name => [Equation (3.4.28)],)\n'
                  'We verify the image series #(s.ref)("interval-images") before continuing.\n')
        state = self.compile(source)
        fragment = self.fragment(state, "the image series Equation (3.4.28) before continuing")
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        self.assertIn('#highlight[the image series #(s.ref)("interval-images") before continuing]',
                      self.entry.read_text())

    def test_mixed_prose_math_and_generated_reference_highlights_verified_source(self):
        source = ('#import "@local/text-utils:0.1.2": highlighted\n'
                  '#let s = (ref: name => [Equation (3.4.28)],)\n'
                  'We verify $alpha + beta$ by the image series '
                  '#(s.ref)("interval-images") before continuing.\n')
        state = self.compile(source)
        passage = next(part for part in state.bundle.passages if part["text"].startswith("We verify"))
        exact = passage["text"]
        math_end = exact.index(" by the image series")
        fragment = self.fragment(state, exact)
        fragment["segments"] = [
            {"text": exact[:10]},
            {"text": exact[10:math_end], "math": True, "complete": True},
            {"text": exact[math_end:]},
        ]
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        self.assertIn('#highlighted[We verify $alpha + beta$ by the image series '
                      '#(s.ref)("interval-images") before continuing.]', self.entry.read_text())

    def test_literal_highlight_changes_source_and_preserves_permissions(self):
        state = self.compile("Before selected ordinary text after.")
        self.entry.chmod(0o640)
        fragment = self.fragment(state, "selected ordinary text")
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        self.assertEqual(self.entry.read_text(), "Before #highlight[selected ordinary text] after.")
        self.assertEqual(self.entry.stat().st_mode & 0o777, 0o640)

    def test_absolute_entry_and_absolute_font_directory_use_the_shadow_candidate(self):
        fonts = self.work / "external-fonts"
        fonts.mkdir()
        marker = fonts / "preserve.txt"
        marker.write_text("Original font directory contents")
        self.project = replace(self.project, entry=self.entry.resolve(), fonts=(fonts.resolve(),))
        state = self.compile("Before selected ordinary text after.")
        fragment = self.fragment(state, "selected ordinary text")
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        self.assertEqual(self.entry.read_text(), "Before #highlight[selected ordinary text] after.")
        self.assertEqual(marker.read_text(), "Original font directory contents")
        state.compile()
        self.assertTrue(state.report["contentGatePassed"], state.report)

    def test_verified_highlight_refused_by_editor_never_falls_back_to_disk_write(self):
        source = "Before selected ordinary text after."
        state = self.compile(source)
        fragment = self.fragment(state, "selected ordinary text")
        edits = []
        def reject_dirty(path, original, updated):
            edits.append((path, original, updated))
            return "modified"
        state.editor = SimpleNamespace(write=reject_dirty)
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "modified")
        self.assertEqual(self.entry.read_text(), source)
        self.assertEqual(edits, [(self.entry.resolve(), source.encode(),
                                 b"Before #highlight[selected ordinary text] after.")])

    def test_navigation_survives_a_verified_partial_source_highlight(self):
        state = self.compile("한글 before selected ordinary text after.")
        fragment = self.fragment(state, "selected ordinary text")
        before = state.source(state.revision, [fragment])
        self.assertEqual(before["status"], "located")
        self.assertEqual(before["column"], len("한글 before ".encode()))
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        state.compile()
        state.wait_for_source_map(30)
        fragment = self.fragment(state, "selected ordinary text")
        after = state.source(state.revision, [fragment])
        self.assertEqual(after["status"], "located")
        self.assertEqual(after["column"], len("한글 before #highlight[".encode()))
        cursor = state.cursor(state.revision, str(self.entry), after["line"], after["column"])
        self.assertEqual(cursor["status"], "located")
        self.assertEqual(cursor["exact"], "한글 before selected ordinary text after.")

    def test_imported_source_and_smart_quotes_are_verified(self):
        part = self.root / "part.typ"
        part.write_text('Before "quoted text" after.')
        state = self.compile('#include "part.typ"')
        fragment = self.fragment(state, "“quoted text”")
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        self.assertEqual(part.read_text(), 'Before #highlight["quoted text"] after.')
        self.assertEqual(self.entry.read_text(), '#include "part.typ"')

    def test_repeated_source_text_uses_the_actual_compiled_target(self):
        state = self.compile("First repeated words here.\n\nSecond repeated words there.")
        fragment = self.fragment(state, "repeated words", 1)
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        self.assertEqual(self.entry.read_text(),
                         "First repeated words here.\n\nSecond #highlight[repeated words] there.")

    def test_common_words_use_context_before_compiler_verification(self):
        state = self.compile("\n\n".join(f"Paragraph {i}: common word in passage {i}." for i in range(40)))
        fragment = self.fragment(state, "common word", 27)
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        self.assertEqual(self.entry.read_text().count("#highlight["), 1)
        self.assertIn("Paragraph 27: #highlight[common word]", self.entry.read_text())

    def test_a_complete_formula_is_ranked_among_many_other_equations(self):
        state = self.compile('#import "@local/text-utils:0.1.2": highlighted\n' +
                             "\n\n".join(f"$alpha^{i} + beta$" for i in range(40)))
        exact = state.bundle.passages[27]["text"]
        fragment = self.fragment(state, exact)
        fragment["segments"] = [{"text": exact, "math": True, "complete": True}]
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        self.assertIn("#highlighted[$alpha^27 + beta$]", self.entry.read_text())

    def test_read_only_source_is_retained(self):
        state = self.compile("Before selected text after.")
        fragment = self.fragment(state, "selected text")
        self.entry.chmod(0o444)
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "unsupported")
        self.assertEqual(self.entry.read_text(), "Before selected text after.")

    def test_a_reused_macro_body_cannot_edit_only_one_visible_occurrence(self):
        source = "#let repeated() = [Shared literal words]\n#repeated()\n\n#repeated()"
        state = self.compile(source)
        fragment = self.fragment(state, "literal words")
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "unmapped")
        self.assertEqual(self.entry.read_text(), source)

    def test_a_highlight_that_breaks_paged_output_is_not_saved(self):
        state = self.compile("Before selected text after.")
        fragment = self.fragment(state, "selected text")
        with patch("flow_reader.services.source_highlight.paged_candidate_compiles", return_value=False):
            self.assertEqual(state.highlight(state.revision, [fragment])["status"], "unmapped")
        self.assertEqual(self.entry.read_text(), "Before selected text after.")

    def test_code_string_lookalikes_are_not_source_text(self):
        source = '#let value = "Selected words"\n#value'
        state = self.compile(source)
        fragment = self.fragment(state, "Selected words")
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "unmapped")
        self.assertEqual(self.entry.read_text(), source)

    def test_math_uses_the_document_helper_and_rejects_partial_formulas(self):
        source = ('#import "@local/text-utils:0.1.2": highlighted\n'
                  'Before $alpha^2 + beta$ after.')
        state = self.compile(source)
        text = state.bundle.passages[0]["text"]
        exact = text.removeprefix("Before ").removesuffix(" after.")
        fragment = self.fragment(state, exact)
        fragment["segments"] = [{"text": exact, "math": True, "complete": False}]
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "unsupported")
        fragment["segments"][0]["complete"] = True
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        self.assertIn("#highlighted[$alpha^2 + beta$]", self.entry.read_text())

    def test_stale_revision_or_changed_disk_never_writes(self):
        state = self.compile("Before selected text after.")
        fragment = self.fragment(state, "selected text")
        self.assertEqual(state.highlight("old-revision", [fragment])["status"], "stale")
        self.entry.write_text("A newer editor save.")
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "stale")
        self.assertEqual(self.entry.read_text(), "A newer editor save.")

    def test_display_equation_does_not_require_its_generated_number(self):
        state = self.compile('#import "@local/text-utils:0.1.2": highlighted\n'
                             '#set math.equation(numbering: "(1)")\n$ alpha^2 + beta + 1 $')
        exact = state.bundle.passages[0]["text"].removesuffix("(1)")
        fragment = self.fragment(state, exact)
        fragment["segments"] = [{"text": exact, "math": True, "complete": True}]
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        self.assertIn("#highlighted[$ alpha^2 + beta + 1 $]", self.entry.read_text())

    def test_display_equation_with_generated_number_segment_highlights_equation(self):
        source = ('#import "@local/text-utils:0.1.2": highlighted\n'
                  '#set math.equation(numbering: "(1)")\n$ alpha^2 + beta + 1 $')
        state = self.compile(source)
        passage = state.bundle.passages[0]
        self.assertTrue(passage["text"].endswith("(1)"))
        self.assertTrue(passage.get("equation_number_ranges"))
        eq_text = passage["text"].removesuffix("(1)")

        number_only = self.fragment(state, "(1)")
        number_only["segments"] = [{"text": "(1)"}]
        self.assertEqual(state.highlight(state.revision, [number_only])["status"], "unmapped")
        self.assertEqual(self.entry.read_text(), source)

        fragment = self.fragment(state, passage["text"])
        fragment["segments"] = [
            {"text": eq_text, "math": True, "complete": True},
            {"text": "(1)"},
        ]
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        self.assertIn("#highlighted[$ alpha^2 + beta + 1 $]", self.entry.read_text())

    def test_twenty_three_segment_math_and_text_selection_highlights(self):
        terms = [f"term {i} $x_{i}$" for i in range(11)]
        sentence = " ".join(terms) + " end."
        source = f'#import "@local/text-utils:0.1.2": highlighted\n{sentence}\n'
        state = self.compile(source)
        passage = state.bundle.passages[0]
        spans = sorted(passage["source_ranges"], key=lambda span: span["text_start"])
        segments = []
        cursor = 0
        for span in spans:
            if span["text_start"] > cursor:
                segments.append({"text": passage["text"][cursor:span["text_start"]]})
            part = {"text": passage["text"][span["text_start"]:span["text_end"]]}
            if span["kind"] == "math":
                part.update(math=True, complete=True)
            segments.append(part)
            cursor = span["text_end"]
        if cursor < len(passage["text"]):
            segments.append({"text": passage["text"][cursor:]})
        # Merge adjacent non-math segments so the selection has exactly 23 segments
        # (11 math segments interleaved with 12 text segments).
        merged = []
        for part in segments:
            if merged and not part.get("math") and not merged[-1].get("math"):
                merged[-1]["text"] += part["text"]
            else:
                merged.append(part)
        self.assertEqual(len(merged), 23)
        fragment = self.fragment(state, passage["text"])
        fragment["segments"] = merged
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        self.assertIn(f"#highlighted[{sentence}]", self.entry.read_text())

        too_many = [{"text": "a"}] * (MAX_SELECTION_SEGMENTS + 1)
        with self.assertRaisesRegex(ValueError, "Invalid source selection segments"):
            selection_pattern([{"exact": "a" * (MAX_SELECTION_SEGMENTS + 1), "segments": too_many}])

    def test_multiblock_paragraph_and_numbered_display_equation_highlight(self):
        source = (
            '#import "@local/text-utils:0.1.2": highlighted\n'
            '#set math.equation(numbering: "(1)")\n\n'
            'Intro paragraph before equation.\n\n'
            '$ alpha^2 + beta + 1 $\n\n'
            'Outro paragraph after equation.\n'
        )
        state = self.compile(source)
        intro, equation, outro = state.bundle.passages[:3]
        eq_text = equation["text"].removesuffix("(1)")
        fragments = [
            {**self.fragment(state, intro["text"]), "segments": [{"text": intro["text"]}]},
            {
                **self.fragment(state, equation["text"]),
                "segments": [
                    {"text": eq_text, "math": True, "complete": True},
                    {"text": "(1)"},
                ],
            },
            {**self.fragment(state, outro["text"]), "segments": [{"text": outro["text"]}]},
        ]

        # When paged compilation rejects the multi-block highlight, return unmapped
        # with zero source mutations.
        with patch("flow_reader.services.source_highlight.paged_candidate_compiles", return_value=False):
            rejected = state.highlight(state.revision, fragments)
        self.assertEqual(rejected["status"], "unmapped")
        self.assertEqual(self.entry.read_text(), source)

        # With real HTML + paged PDF compilation, never raise ValueError and
        # assert the deterministic status observed from Typst.
        result = state.highlight(state.revision, fragments)
        self.assertEqual(result["status"], "highlighted")
        self.assertIn(
            '#highlighted[Intro paragraph before equation.\n\n'
            '$ alpha^2 + beta + 1 $\n\n'
            'Outro paragraph after equation.]',
            self.entry.read_text(),
        )

    def test_multiblock_equation_and_dense_paragraph_with_at_label_references_highlight(self):
        source = (
            '#import "@local/text-utils:0.1.2": highlighted\n'
            '#set heading(numbering: "1.1")\n'
            '#set math.equation(numbering: "(1)")\n\n'
            '= Unitary Fourier Transform <unitary_fourier_transform_and_inverse>\n\n'
            '$ norm(hat(f)) = norm(f) $ <Fourier>\n\n'
            '$ u_t - Delta u = 0 $\n\n'
            "By Plancherel's theorem (@Fourier), we have $Lambda^(-s) f$ and $Lambda^(-s) g$. "
            'By @Fourier, see @Fourier[Theorem 1] in @unitary_fourier_transform_and_inverse.\n'
        )
        state = self.compile(source)
        equation = next(
            part for part in state.bundle.passages
            if '(2)' in part['text'] and 'Plancherel' not in part['text']
        )
        paragraph = next(part for part in state.bundle.passages if 'Plancherel' in part['text'])
        eq_text = equation['text'].removesuffix('(2)')

        # Build segments mirroring frontend sourceSegments() output for the paragraph.
        spans = sorted(paragraph['source_ranges'], key=lambda span: span['text_start'])
        segments = []
        cursor = 0
        for span in spans:
            if span['text_start'] > cursor:
                segments.append({'text': paragraph['text'][cursor:span['text_start']]})
            part = {'text': paragraph['text'][span['text_start']:span['text_end']]}
            if span['kind'] == 'math':
                part.update(math=True, complete=True)
            segments.append(part)
            cursor = span['text_end']
        if cursor < len(paragraph['text']):
            segments.append({'text': paragraph['text'][cursor:]})
        merged = []
        for part in segments:
            if merged and not part.get('math') and not merged[-1].get('math'):
                merged[-1]['text'] += part['text']
            else:
                merged.append(part)

        fragments = [
            {
                **self.fragment(state, equation['text']),
                'segments': [
                    {'text': eq_text, 'math': True, 'complete': True},
                    {'text': '(2)'},
                ],
            },
            {**self.fragment(state, paragraph['text']), 'segments': merged},
        ]
        result = state.highlight(state.revision, fragments)
        self.assertEqual(result['status'], 'highlighted', result)
        updated = self.entry.read_text()
        self.assertIn(
            '#highlighted[$ u_t - Delta u = 0 $\n\n'
            "By Plancherel's theorem (@Fourier), we have $Lambda^(-s) f$ and $Lambda^(-s) g$. "
            'By @Fourier, see @Fourier[Theorem 1] in @unitary_fourier_transform_and_inverse.]',
            updated,
        )
        state.compile()
        self.assertTrue(state.report['contentGatePassed'], state.report)

    def _segments_for_passage(self, passage):
        spans = sorted(passage["source_ranges"], key=lambda span: span["text_start"])
        segments = []
        cursor = 0
        for span in spans:
            if span["text_start"] > cursor:
                segments.append({"text": passage["text"][cursor:span["text_start"]]})
            part = {"text": passage["text"][span["text_start"]:span["text_end"]]}
            if span["kind"] == "math":
                part.update(math=True, complete=True)
            segments.append(part)
            cursor = span["text_end"]
        if cursor < len(passage["text"]):
            segments.append({"text": passage["text"][cursor:]})
        merged = []
        for part in segments:
            if merged and not part.get("math") and not merged[-1].get("math"):
                merged[-1]["text"] += part["text"]
            else:
                merged.append(part)
        return merged

    def test_multiblock_highlight_after_paragraph_tab_across_display_equation_and_refs(self):
        source = (
            '#import "@local/text-utils:0.1.2": highlighted, paragraph_tab, apply-paragraph-tabs\n'
            '#show: apply-paragraph-tabs\n'
            '#set heading(numbering: "1.1")\n'
            '#set math.equation(numbering: "(1)")\n\n'
            '= Unitary Fourier Transform <unitary_fourier_transform_and_inverse>\n\n'
            '$ norm(hat(f)) = norm(f) $ <Fourier>\n\n'
            '#paragraph_tab\n'
            'To endow $H^(s)$ with a Hilbert-space structure, we transport the $L^(2)$ inner product:\n'
            '$\n'
            ' (u,v)_(H^(s)):=(Lambda^(s)u,Lambda^(s)v)_(L^(2)),\n'
            ' quad u,v in H^(s).\n'
            '$\n'
            "Because $Lambda^(s)$ is linear, Plancherel's theorem (@Fourier) and "
            '@unitary_fourier_transform_and_inverse give $norm(Lambda^(s)u)_(2)=norm(u)_(H^(s))$.\n'
        )
        state = self.compile(source)
        intro = next(part for part in state.bundle.passages if part["text"].startswith("To endow"))
        equation = next(
            part for part in state.bundle.passages
            if "(2)" in part["text"] and "To endow" not in part["text"] and "Because" not in part["text"]
        )
        outro = next(part for part in state.bundle.passages if part["text"].startswith("Because"))
        eq_text = equation["text"].removesuffix("(2)")
        fragments = [
            {**self.fragment(state, intro["text"]), "segments": self._segments_for_passage(intro)},
            {
                **self.fragment(state, equation["text"]),
                "segments": [
                    {"text": eq_text, "math": True, "complete": True},
                    {"text": "(2)"},
                ],
            },
            {**self.fragment(state, outro["text"]), "segments": self._segments_for_passage(outro)},
        ]
        result = state.highlight(state.revision, fragments)
        self.assertEqual(result["status"], "highlighted", result)
        updated = self.entry.read_text()
        self.assertIn(
            '#paragraph_tab\n'
            '#highlighted[To endow $H^(s)$ with a Hilbert-space structure, we transport the $L^(2)$ inner product:\n'
            '$\n'
            ' (u,v)_(H^(s)):=(Lambda^(s)u,Lambda^(s)v)_(L^(2)),\n'
            ' quad u,v in H^(s).\n'
            '$\n'
            "Because $Lambda^(s)$ is linear, Plancherel's theorem (@Fourier) and "
            '@unitary_fourier_transform_and_inverse give $norm(Lambda^(s)u)_(2)=norm(u)_(H^(s))$.]',
            updated,
        )
        state.compile()
        self.assertTrue(state.report["contentGatePassed"], state.report)

    def test_multiblock_highlight_ending_on_numbered_display_equation(self):
        source = (
            '#import "@local/text-utils:0.1.2": highlighted, paragraph_tab, apply-paragraph-tabs\n'
            '#show: apply-paragraph-tabs\n'
            '#set math.equation(numbering: "(1)")\n\n'
            '#paragraph_tab\n'
            'To endow $H^(s)$ with a Hilbert-space structure:\n'
            '$\n'
            ' (u,v)_(H^(s)):=(Lambda^(s)u,Lambda^(s)v)_(L^(2)).\n'
            '$\n'
            'Following paragraph stays outside the highlight.\n'
        )
        state = self.compile(source)
        intro = next(part for part in state.bundle.passages if part["text"].startswith("To endow"))
        equation = next(part for part in state.bundle.passages if "(1)" in part["text"])
        eq_text = equation["text"].removesuffix("(1)")
        fragments = [
            {**self.fragment(state, intro["text"]), "segments": self._segments_for_passage(intro)},
            {
                **self.fragment(state, equation["text"]),
                "segments": [
                    {"text": eq_text, "math": True, "complete": True},
                    {"text": "(1)"},
                ],
            },
        ]
        result = state.highlight(state.revision, fragments)
        self.assertEqual(result["status"], "highlighted", result)
        updated = self.entry.read_text()
        self.assertIn(
            '#paragraph_tab\n'
            '#highlighted[To endow $H^(s)$ with a Hilbert-space structure:\n'
            '$\n'
            ' (u,v)_(H^(s)):=(Lambda^(s)u,Lambda^(s)v)_(L^(2)).\n'
            '$]\n'
            'Following paragraph stays outside the highlight.\n',
            updated,
        )
        state.compile()
        self.assertTrue(state.report["contentGatePassed"], state.report)

    def test_a_save_during_candidate_compilation_is_not_overwritten(self):
        state = self.compile("Before selected text after.")
        fragment = self.fragment(state, "selected text")
        from flow_reader.services.source_highlight import compile_project
        def compile_and_edit(*args, **kwargs):
            result = compile_project(*args, **kwargs)
            self.entry.write_text("A concurrent editor save.")
            return result
        with patch("flow_reader.services.source_highlight.compile_project", side_effect=compile_and_edit):
            self.assertEqual(state.highlight(state.revision, [fragment])["status"], "stale")
        self.assertEqual(self.entry.read_text(), "A concurrent editor save.")

    def test_http_highlight_requires_matching_origin_and_current_revision(self):
        state = self.compile("Before selected text after.")
        fragment = self.fragment(state, "selected text")
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler_for(state))
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        url = f"http://127.0.0.1:{server.server_port}/api/highlight"
        def request(revision, origin=None):
            headers = {"Content-Type": "application/json"}
            if origin:
                headers["Origin"] = origin
            return Request(url, json.dumps({"revision": revision, "fragments": [fragment]}).encode(), headers)
        try:
            with self.assertRaises(HTTPError) as wrong:
                urlopen(request(state.revision, "https://another-reader.test"))
            self.assertEqual(wrong.exception.code, 403)
            wrong.exception.close()
            with urlopen(request("obsolete")) as response:
                self.assertEqual(json.load(response)["status"], "stale")
            self.assertEqual(self.entry.read_text(), "Before selected text after.")
            with urlopen(request(state.revision)) as response:
                self.assertEqual(json.load(response)["status"], "highlighted")
            self.assertEqual(self.entry.read_text(), "Before #highlight[selected text] after.")
        finally:
            server.shutdown()
            server.server_close()
            worker.join()

    def test_final_html_and_paged_pdf_verify_in_parallel_and_cancel_sibling_on_failure(self):
        state = self.compile("Before selected ordinary text after.")
        fragment = self.fragment(state, "selected ordinary text")
        both_entered = threading.Barrier(2, timeout=5)
        targets = []

        from flow_reader.compiler.execution import local_compile
        def concurrent_execute(request):
            targets.append(request.target)
            if request.cancellation is not None:
                both_entered.wait()
            return local_compile(request)

        original_project = state.project
        state.project = replace(state.project, execute=concurrent_execute)
        result = state.highlight(state.revision, [fragment])
        state.project = original_project
        self.assertEqual(result["status"], "highlighted")
        self.assertEqual(targets[:2], ["html", "html"])
        self.assertEqual(sorted(targets[2:]), ["html", "pdf"])
        self.assertIsNotNone(state.selection.last_highlight_timings)
        self.assertIn("parallelVerifySeconds", state.selection.last_highlight_timings)

        # If PDF verification fails while HTML is still running, HTML is cancelled and source stays untouched.
        state.wait_for_source_map(30)
        state.compile()
        state.wait_for_source_map(30)
        before_text = self.entry.read_text()
        fragment2 = self.fragment(state, "Before")
        html_cancelled = threading.Event()
        html_started = threading.Event()

        def failing_pdf_execute(request):
            if request.target == "pdf":
                self.assertTrue(html_started.wait(5))
                return replace(local_compile(request), returncode=1, artifact=None)
            if request.cancellation is not None:
                html_started.set()
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    if request.cancellation._cancelled.is_set():
                        html_cancelled.set()
                        request.cancellation.check()
                    time.sleep(0.01)
            return local_compile(request)

        state.project = replace(state.project, execute=failing_pdf_execute)
        self.assertEqual(state.highlight(state.revision, [fragment2])["status"], "unmapped")
        self.assertTrue(html_cancelled.is_set())
        self.assertEqual(self.entry.read_text(), before_text)

    def test_verified_highlight_artifact_is_reused_unless_source_changes_again(self):
        state = self.compile("Before selected ordinary text after.")
        fragment = self.fragment(state, "selected ordinary text")
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        with patch("flow_reader.server.state.compile_project",
                   side_effect=AssertionError("Redundant HTML compile after verified highlight")):
            state.compile()
        self.assertTrue(state.report["contentGatePassed"], state.report)
        self.assertTrue(state.report.get("timings", {}).get("reusedVerifiedHighlight"))
        self.assertIn("selected ordinary text", state.document.decode("utf-8"))
        self.assertIn("<mark", state.document.decode("utf-8"))

        # A subsequent external edit invalidates the staged artifact and falls back to compile_project.
        state.wait_for_source_map(30)
        fragment2 = self.fragment(state, "Before")
        self.assertEqual(state.highlight(state.revision, [fragment2])["status"], "highlighted")
        self.entry.write_text(self.entry.read_text() + "\n\nExternal edit after highlight.")
        with patch("flow_reader.server.state.compile_project",
                   wraps=__import__("flow_reader.compiler.build", fromlist=["compile_project"]).compile_project) as spy:
            state.compile()
        self.assertEqual(spy.call_count, 1)
        self.assertFalse(state.report.get("timings", {}).get("reusedVerifiedHighlight"))
        self.assertIn("External edit after highlight.", state.document.decode("utf-8"))

        # Font changes after highlight verification also invalidate staged HTML reuse.
        fonts = self.work / "fonts"
        fonts.mkdir()
        font_file = fonts / "custom.ttf"
        font_file.write_bytes(b"font-v1")
        self.project = replace(self.project, fonts=(fonts,))
        font_state = self.compile("Font reuse test paragraph.")
        font_frag = self.fragment(font_state, "reuse test")
        self.assertEqual(font_state.highlight(font_state.revision, [font_frag])["status"], "highlighted")
        font_file.write_bytes(b"font-v2-changed")
        with patch("flow_reader.server.state.compile_project",
                   wraps=__import__("flow_reader.compiler.build", fromlist=["compile_project"]).compile_project) as spy:
            font_state.compile()
        self.assertEqual(spy.call_count, 1)
        self.assertFalse(font_state.report.get("timings", {}).get("reusedVerifiedHighlight"))

    def test_dependency_change_during_signature_capture_rejects_save_and_reuse(self):
        helper = self.root / "helper.typ"
        helper.write_text('#let label_text = "alpha"\n')
        source = (
            '#import "helper.typ": label_text\n\n'
            'Before selected ordinary text #label_text after.\n'
        )
        state = self.compile(source)
        fragment = self.fragment(state, "selected ordinary text")
        before_entry = self.entry.read_text()

        from flow_reader.services import source_highlight as sh_module
        real_signature = sh_module.artifact_signature

        def mutate_dependency_before_signature(*args, **kwargs):
            helper.write_text('#let label_text = "beta"\n')
            return real_signature(*args, **kwargs)

        with patch("flow_reader.services.source_highlight.artifact_signature",
                   side_effect=mutate_dependency_before_signature):
            result = state.highlight(state.revision, [fragment])

        self.assertEqual(result["status"], "stale")
        self.assertEqual(self.entry.read_text(), before_entry)
        self.assertIsNone(state._staged_compile)

    def test_watch_wakes_immediately_after_verified_highlight(self):
        from flow_reader.server.watch import watch
        state = self.compile("Before selected ordinary text after.")
        stopped = threading.Event()
        thread = threading.Thread(target=watch, args=(state, stopped), daemon=True)
        thread.start()
        self.addCleanup(lambda: (stopped.set(), state.wake_watch(fast=False), thread.join(5)))
        fragment = self.fragment(state, "selected ordinary text")
        previous_revision = state.revision
        started = time.monotonic()
        self.assertEqual(state.highlight(state.revision, [fragment])["status"], "highlighted")
        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline and state.revision == previous_revision:
            time.sleep(0.01)
        elapsed = time.monotonic() - started
        self.assertNotEqual(state.revision, previous_revision)
        self.assertLess(elapsed, 1.0)
        self.assertTrue(state.report.get("timings", {}).get("reusedVerifiedHighlight"))


class SourceSelectionValidationTests(unittest.TestCase):
    def test_malformed_or_inconsistent_segments_are_rejected(self):
        for segments in ([None], [{"text": "Different"}], [], "not-a-list"):
            with self.assertRaises(ValueError):
                selection_pattern([{"exact": "Selected", "segments": segments}])

    def test_selection_segment_limit_allows_up_to_max_and_rejects_excess(self):
        self.assertEqual(MAX_SELECTION_SEGMENTS, 128)
        at_limit = [{"text": "a"}] * MAX_SELECTION_SEGMENTS
        pattern, mathematical = selection_pattern([{"exact": "a" * MAX_SELECTION_SEGMENTS, "segments": at_limit}])
        self.assertIsNotNone(pattern)
        self.assertFalse(mathematical)

        over_limit = [{"text": "a"}] * (MAX_SELECTION_SEGMENTS + 1)
        with self.assertRaisesRegex(ValueError, "Invalid source selection segments"):
            selection_pattern([{"exact": "a" * (MAX_SELECTION_SEGMENTS + 1), "segments": over_limit}])

        incomplete = [{"text": "x", "math": True, "complete": False}]
        self.assertEqual(selection_pattern([{"exact": "x", "segments": incomplete}]), (None, True))


if __name__ == "__main__":
    unittest.main()
