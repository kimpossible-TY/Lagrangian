"""Parity, edge-case, capability-probe, and fail-closed contract tests for the HTML kernel."""

from collections import defaultdict
from dataclasses import replace
import base64
import gzip
import hashlib
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from flow_reader.compiler.audit import audit_compiled_html, audit_content, normalize_content, validate_content
from flow_reader.compiler.build import compile_project
from flow_reader.compiler.execution import CompileCancellation, CompileCancelled, CompileResult
from flow_reader.compiler.project import Project
from flow_reader.compiler.source_map import (
    CarrierMathHtml,
    CarrierPassages,
    NavigationContainers,
    SourceCarriers,
    navigation_mapping,
)
from flow_reader.document.content import namespace_svg_ids, normalize_math_html, unwrap_label_wrappers
from flow_reader.document.figures import geometry_identity, stamp_canvas_identities
from flow_reader.document.passages import PassageIndex, map_raw_range, normalized_offsets
from flow_reader.document.sections import assign_block_ids, separate_assets, split_document
from flow_reader.server.state import ReaderState
from flow_reader.services.html_kernel import (
    PROTOCOL_VERSION,
    HtmlKernelError,
    clear_probe_cache,
    resolve_kernel,
)
from flow_reader.services.source_highlight import MarkedPassages, _strip_data_image_payloads


def _sample_rich_raw_html() -> str:
    """Rich synthetic HTML exercising every normalization, asset, section, and passage invariant."""
    png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
    png_b64 = base64.b64encode(png_bytes).decode("ascii")
    large_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="200" aria-label="Large plot">'
        '<defs><clipPath id="clip"><rect width="10" height="10"/></clipPath></defs>'
        + '<path clip-path="url(#clip)" d="M0 0L10 20"/>' * 900
        + "</svg>"
    )
    assert len(large_svg) >= 30000
    linked_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="100">'
        + '<path d="M0 0L5 5"/>' * 1600
        + '<a href="#named-heading"><path d="M0 0L1 1"/></a></svg>'
    )
    assert len(linked_svg) >= 30000
    canvas_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100">'
        '<defs><linearGradient id="g1"><stop offset="0"/></linearGradient></defs>'
        '<path id="p1" fill="url(\'#g1\')" d="M0 0L10 20"/>'
        '<use xlink:href="#p1"/>'
        f'<image href="data:image/png;base64,{png_b64}" width="10" height="10"/>'
        "</svg>"
    )
    return (
        '<!doctype html><html lang="en"><head><title>Parity &amp; Test</title>'
        "<style>.x > svg { color: red; }</style></head><body lang=\"ko\">"
        '<div id="outer-wrap" data-flow-label="outer-lbl">'
        '<div data-flow-label="inner-lbl"><h2 id="named-heading">Intro &amp; Setup</h2></div></div>'
        '<div data-flow-label="cascade-lbl"><div id="mid-id"><h3>Cascade Heading</h3></div></div>'
        '<p id="loc-7">Alpha\u00a0\u00a0beta &amp; gamma '
        '<math><mrow><mi>x</mi><sup><a href="#note-1">1</a></sup>'
        '<mrow data-flow-cancel="updiagonalstrike" notation="updiagonalstrike"><mi>y</mi></mrow>'
        '<mrow accent="true" data-flow-overline="true"><mi>a</mi><mo>+</mo><mi>b</mi></mrow>'
        '<mrow data-flow-mark="term-1"><mi>z</mi></mrow>'
        "</mrow></math></p>"
        '<p>Intervening prose before note.</p>'
        '<span data-flow-targets=\'["term-1"]\'>Explains z</span>'
        '<div class="flow-equation" id="eq-1"><math><mi>u</mi><mo>=</mo><mn>0</mn></math>'
        '<div class="flow-equation-number"> (<span class="flow-equation-number">1</span>.2) </div></div>'
        '<figure><div class="flow-callout flow-note"><div class="flow-callout-title">Note</div>'
        "<p>Callout body paragraph.</p></div></figure>"
        '<div id="flow-canvas-1" data-flow-canvas="canvas-1" data-flow-canvas-model="{}">'
        f'<div class="flow-canvas-stage">{canvas_svg}</div>'
        '<div class="flow-canvas-label-body">Outer<div class="flow-canvas-label-body">Leaf label</div></div>'
        "</div>"
        f'<figure>{large_svg}</figure>'
        f'<figure>{linked_svg}</figure>'
        f'<p><img width="40" src="data:image/png;base64,{png_b64}" ismap></p>'
        "<table><tr><td>Leaf cell</td><td><p>Paragraph in cell</p></td>"
        '<td><div class="flow-callout">Callout in cell</div></td></tr></table>'
        '<div role="heading" aria-level="7">Deep ARIA Heading</div>'
        '<p>After deep heading.</p>'
        '<section role="doc-endnotes"><p id="note-1">Footnote body.</p></section>'
        "</body></html>"
    )


def _multibyte_max_chars_fixture() -> tuple[str, int]:
    """HTML whose first block exceeds max_chars in UTF-8 bytes but not Unicode chars."""
    block0 = '<p id="b0">' + ("한글수식∫" * 16) + "</p>"
    block1 = '<p id="b1">' + ("편미분방정식∑" * 10) + "</p>"
    block2 = '<p id="b2">Tail block</p>'
    return f"<!doctype html><html><body>{block0}{block1}{block2}</body></html>", 250


def _write_fake_engine(directory: Path, name: str, script_body: str) -> Path:
    path = directory / name
    path.write_text(
        f"#!{sys.executable}\nimport sys as _sys\n_sys.dont_write_bytecode = True\n{script_body}",
        encoding="utf-8",
    )
    path.chmod(0o755)
    return path


class PythonPipelineEdgeCaseTests(unittest.TestCase):
    def test_single_pass_unwrap_label_wrappers_matches_all_nesting_and_escape_cases(self):
        cases = [
            (
                '<div id="outer" data-flow-label="a"><div data-flow-label="b"><h2>X</h2></div></div>',
                '<h2 data-flow-label="b" id="outer">X</h2>',
            ),
            (
                '<div id="outer" data-flow-label="a"><div id="mid"><h2>X</h2></div></div>',
                '<h2 data-flow-label="a" id="mid">X</h2>',
            ),
            (
                '<div data-flow-label="a"><div id="mid"><h2 data-flow-label="h">X</h2></div></div>',
                '<h2 data-flow-label="h" id="mid">X</h2>',
            ),
            (
                '<div data-flow-label="q&amp;\'&quot;"><img src="a.png"/></div>',
                '<img src="a.png" data-flow-label="q&amp;&#x27;&quot;"/>',
            ),
            (
                '<div data-flow-label="keep"><!-- comment --><p>X</p></div>',
                '<div data-flow-label="keep"><!-- comment --><p>X</p></div>',
            ),
            (
                '<div data-flow-label="keep" class="flow-equation"><p>X</p></div>',
                '<div data-flow-label="keep" class="flow-equation"><p>X</p></div>',
            ),
            (
                '<div data-flow-label="keep"><p>A</p><p>B</p></div>',
                '<div data-flow-label="keep"><p>A</p><p>B</p></div>',
            ),
            (
                '<div data-flow-label="outer"><div data-flow-label="inner"><p>A</p><p>B</p></div></div>',
                '<div data-flow-label="inner"><p>A</p><p>B</p></div>',
            ),
        ]
        for raw, expected in cases:
            with self.subTest(raw=raw):
                actual = unwrap_label_wrappers(raw)
                self.assertEqual(actual, expected)
                self.assertEqual(unwrap_label_wrappers(actual), actual)

        # Scaling check: 1,000 wrappers unwrap linearly in one pass.
        many = "<html><body>" + "".join(
            f'<div id="id-{i}" data-flow-label="lbl-{i}"><p>Para {i}</p></div>' for i in range(1000)
        ) + "</body></html>"
        result = unwrap_label_wrappers(many)
        self.assertNotIn("<div", result)
        self.assertEqual(result.count('data-flow-label="lbl-'), 1000)
        self.assertEqual(result.count('id="id-'), 1000)

    def test_fused_separate_assets_handles_svg_and_data_images_and_svg_embedded_img(self):
        png = b"\x89PNG\r\n\x1a\n1234"
        b64 = base64.b64encode(png).decode("ascii")
        large_svg = (
            '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" aria-label="">'
            + '<path d="M0 0L1 1"/>' * 2000
            + "</svg>"
        )
        source = (
            f'<html><body><figure>{large_svg}</figure>'
            f'<img width="10" src="data:image/png;base64,{b64}" ismap>'
            f'<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,{b64}"/></svg>'
            "</body></html>"
        )
        out, assets = separate_assets(source)
        self.assertEqual(len(assets), 2)
        svg_key = hashlib.sha256(large_svg.encode()).hexdigest() + ".svg"
        png_key = hashlib.sha256(png).hexdigest() + ".png"
        self.assertEqual(assets[svg_key], large_svg.encode())
        self.assertEqual(assets[png_key], png)
        self.assertIn(f'src="api/assets/{svg_key}"', out)
        self.assertIn('alt=""', out)
        self.assertIn(f'<img width="10" src="api/assets/{png_key}" ismap loading="lazy" decoding="async">', out)
        # SVG <image href="data:..."> must stay untouched.
        self.assertIn(f'<image href="data:image/png;base64,{b64}"/>', out)

    def test_map_raw_range_and_nbsp_unicode_offsets(self):
        raw = "  a\u00a0\u00a0b\t\nc  "
        text, offsets = normalized_offsets(raw)
        self.assertEqual(text, "a b c")
        self.assertEqual(offsets, [2, 3, 5, 6, 8])
        self.assertEqual(map_raw_range(text, offsets, 2, 6, strip_whitespace=True), (0, 3))
        self.assertEqual(map_raw_range(text, offsets, 3, 5, strip_whitespace=True), None)
        self.assertEqual(map_raw_range(text, offsets, 3, 5, strip_whitespace=False), (1, 2))

    def test_strip_data_image_payloads_preserves_marked_passages_and_passage_index(self):
        token = "tok123"
        start = f'<span data-flow-source-edit="{token}" data-flow-source-edit-edge="start"></span>'
        end = f'<span data-flow-source-edit="{token}" data-flow-source-edit-edge="end"></span>'
        png = base64.b64encode(b"fake-png-bytes").decode("ascii")
        html = (
            "<html><body>"
            "<h2>Title</h2>"
            f"<p>Before {start}selected text{end} after.</p>"
            f'<div class="flow-equation">{start}<math><mi>x</mi><mo>=</mo><mn>1</mn></math>'
            f'<div class="flow-equation-number">(1)</div>{end}</div>'
            f'<p><img src="data:image/png;base64,{png}">After image</p>'
            f'<p><img alt="single" src=\'data:image/jpeg;base64,{png}\'>Second image</p>'
            f'<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,{png}"/></svg>'
            "<table><tr><td>Leaf cell</td><td>Outer<p>Inner para</p></td>"
            '<td><div class="flow-callout">Callout in cell</div></td>'
            '<td><span data-flow-targets=\'["m"]\'><p>Annotated hidden</p></span></td></tr></table>'
            '<div class="flow-canvas-label-body">Outer<div class="flow-canvas-label-body">Leaf</div></div>'
            "</body></html>"
        )
        # Single valid marker run
        valid_html = html.replace(start, "", 1).replace(end, "", 1)
        stripped_html = _strip_data_image_payloads(valid_html)
        self.assertIn('<img src="">', stripped_html)
        self.assertIn("<img alt=\"single\" src=''>", stripped_html)
        self.assertIn(f'<image href="data:image/png;base64,{png}"/>', stripped_html)

        block_sections = defaultdict(lambda: "candidate")
        ref_keyed = assign_block_ids(valid_html)
        stripped_keyed = assign_block_ids(stripped_html)

        ref_marked = MarkedPassages(ref_keyed, block_sections, token)
        stripped_marked = MarkedPassages(stripped_keyed, block_sections, token)
        self.assertEqual(stripped_marked.valid, ref_marked.valid)
        self.assertEqual(stripped_marked.start_markers, ref_marked.start_markers)
        self.assertEqual(stripped_marked.end_markers, ref_marked.end_markers)
        self.assertEqual(stripped_marked.marking, ref_marked.marking)
        self.assertEqual(
            [p["text"] for p in stripped_marked.passages],
            [p["text"] for p in ref_marked.passages],
        )
        self.assertEqual(stripped_marked.intervals(), ref_marked.intervals())

        ref_passages = PassageIndex(ref_keyed, block_sections).passages
        stripped_passages = PassageIndex(stripped_keyed, block_sections).passages
        self.assertEqual(stripped_passages, ref_passages)

    def test_browser_accepted_artifact_is_audited_once_not_twice(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "main.typ").write_text("Hello", encoding="utf-8")
            packages = root / "packages"
            packages.mkdir()

            class BrowserExecutor:
                def __call__(self, request):
                    return CompileResult(
                        0, "", b"<html><body><p>Hello</p></body></html>",
                        (str(root / "main.typ"),), 0.01, executor="browser",
                    )

                def fallback_after_rejection(self, request):
                    raise AssertionError("accepted browser output must not retry")

            project = Project(root, Path("main.typ"), packages, execute=BrowserExecutor())
            with patch("flow_reader.compiler.build.resolve_kernel", return_value=None), \
                 patch("flow_reader.compiler.build.audit_compiled_html", wraps=audit_compiled_html) as spy:
                report = compile_project(project, root / "out", map_sources=False)
            self.assertTrue(report["contentGatePassed"])
            self.assertEqual(spy.call_count, 1)
            self.assertEqual(report["timings"]["htmlKernel"], "python")

    def test_source_carriers_extract_with_preparsed_baseline_and_partial_navigation(self):
        carriers = SourceCarriers()
        carriers.ranges = {
            "0": {"path": "/p/main.typ", "source_hash": "a" * 64, "start": 0, "end": 5, "kind": "text"},
            "1": {"path": "/p/main.typ", "source_hash": "a" * 64, "start": 6, "end": 12, "kind": "math"},
        }
        carriers.navigation_sources = {
            "0": {"path": "/p/main.typ", "source_hash": "a" * 64, "start": 20, "end": 40, "kind": "invocation"},
        }
        ts = lambda cid, edge: f'<span {carriers.attribute}="{cid}" data-flow-source-edge="{edge}"></span>'
        ns = lambda cid, edge: f'<span {carriers.navigation_attribute}="{cid}" data-flow-source-edge="{edge}"></span>'
        baseline = (
            "<html><body>"
            "<p>Hello <math><mi>x</mi></math></p>"
            '<figure><div class="flow-callout">Unique note</div></figure>'
            "</body></html>"
        )
        annotated_raw = (
            "<html><body>"
            f'<p>{ts("0", "start")}Hello{ts("0", "end")} '
            f'<math>{ts("1", "start")}<mi>x</mi>{ts("1", "end")}</math></p>'
            f'{ns("0", "start")}<figure><div class="flow-callout">Unique note</div></figure>{ns("0", "end")}'
            "</body></html>"
        )
        normalized_ann = carriers.normalize(annotated_raw)
        self.assertNotIn("<mtext><span", normalized_ann)
        bundle = split_document(baseline, "rev")
        mapping = carriers.extract(baseline, normalized_ann, baseline_passages=bundle.passages)
        self.assertTrue(carriers.complete)
        self.assertTrue(carriers.verified)
        self.assertEqual(len(mapping), 1)
        self.assertEqual(len(carriers.navigation), 1)
        self.assertTrue(carriers.navigation[0]["target"].startswith("reader-callout-"))

    def test_split_document_max_chars_counts_unicode_chars_not_utf8_bytes(self):
        html, max_chars = _multibyte_max_chars_fixture()
        keyed = assign_block_ids(html)
        first_end = keyed.index("</p>") + len("</p>")
        second_end = keyed.index("</p>", first_end) + len("</p>")
        body_start = keyed.index("<body>") + len("<body>")
        block0_keyed = keyed[body_start:first_end]
        block01_keyed = keyed[body_start:second_end]
        # Verify the fixture actually straddles the Unicode-char vs UTF-8-byte boundary.
        self.assertLess(len(block0_keyed), max_chars)
        self.assertGreater(len(block0_keyed.encode("utf-8")), max_chars)
        self.assertGreaterEqual(len(block01_keyed), max_chars)

        bundle = split_document(html, "rev-utf8", max_chars=max_chars, max_blocks=140)
        self.assertEqual(list(bundle.documents.keys()), ["section-0", "section-1"])
        self.assertEqual(bundle.manifest["anchors"]["b0"], "section-0")
        self.assertEqual(bundle.manifest["anchors"]["b1"], "section-0")
        self.assertEqual(bundle.manifest["anchors"]["b2"], "section-1")
        self.assertEqual([s["id"] for s in bundle.manifest["sections"]], ["section-0", "section-1"])

    def test_state_publication_uses_deterministic_level6_gzip(self):
        raw = _sample_rich_raw_html()
        norm_html, _ = audit_compiled_html(raw, "")
        doc_bytes = norm_html.encode("utf-8")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "main.typ").write_text("Hello", encoding="utf-8")
            packages = root / "packages"
            packages.mkdir()
            project = Project(root, Path("main.typ"), packages, engine=None)
            state = ReaderState(project, root / "out", "", False)
            self.addCleanup(state.close)
            observed_calls: list[tuple[int | None, int | None]] = []
            real_compress = gzip.compress

            def spy_compress(data, *args, **kwargs):
                observed_calls.append((kwargs.get("compresslevel"), kwargs.get("mtime")))
                return real_compress(data, *args, **kwargs)

            with patch("flow_reader.server.state.resolve_kernel", return_value=None), patch(
                "flow_reader.server.state.gzip.compress", side_effect=spy_compress
            ):
                (
                    bundle,
                    _edit_stamp,
                    doc_gz,
                    sec_gz,
                    asset_gz,
                    manifest_bytes,
                    manifest_gz,
                ) = state._build_publication_payload(doc_bytes, "rev-gz", None, None, set())

        self.assertGreaterEqual(len(observed_calls), 4)
        self.assertTrue(all(call == (6, 0) for call in observed_calls), observed_calls)
        self.assertEqual(struct.unpack("<I", doc_gz[4:8])[0], 0)
        self.assertEqual(gzip.decompress(doc_gz), doc_bytes)
        self.assertEqual(struct.unpack("<I", manifest_gz[4:8])[0], 0)
        self.assertEqual(gzip.decompress(manifest_gz), manifest_bytes)
        for sec in bundle.manifest["sections"]:
            sid = sec["id"]
            self.assertEqual(struct.unpack("<I", sec_gz[sid][4:8])[0], 0)
            decompressed = gzip.decompress(sec_gz[sid])
            self.assertEqual(decompressed, bundle.documents[sid])
            self.assertEqual(hashlib.sha256(decompressed).hexdigest()[:16], sec["contentHash"])
        svg_assets = {k: v for k, v in bundle.assets.items() if k.endswith(".svg")}
        self.assertEqual(set(asset_gz), set(svg_assets))
        for aid, raw_svg in svg_assets.items():
            self.assertEqual(struct.unpack("<I", asset_gz[aid][4:8])[0], 0)
            self.assertEqual(gzip.decompress(asset_gz[aid]), raw_svg)


class HtmlKernelClientContractTests(unittest.TestCase):
    def setUp(self):
        clear_probe_cache()
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(clear_probe_cache)
        self.root = Path(self.temp.name).resolve()

    def test_capability_probe_caches_by_stat_and_rejects_incapable_engine(self):
        probe_log = self.root / "probe.log"
        engine = _write_fake_engine(
            self.root,
            "capable-engine",
            f"""
import sys
from pathlib import Path
if sys.argv[1:3] == ["reader-html", "--help"]:
    with Path({str(probe_log)!r}).open("a", encoding="utf-8") as fh:
        fh.write("probe\\n")
    print("Flow Reader HTML kernel ({PROTOCOL_VERSION})")
    sys.exit(0)
sys.exit(1)
""",
        )
        client1 = resolve_kernel(str(engine))
        client2 = resolve_kernel(str(engine))
        self.assertIsNotNone(client1)
        self.assertIsNotNone(client2)
        self.assertEqual(len(probe_log.read_text().splitlines()), 1)

        # Updating size/mtime invalidates the cache entry.
        engine.write_text(engine.read_text() + "\n# touch\n", encoding="utf-8")
        client3 = resolve_kernel(str(engine))
        self.assertIsNotNone(client3)
        self.assertEqual(len(probe_log.read_text().splitlines()), 2)

        old_engine = _write_fake_engine(
            self.root,
            "old-engine",
            'import sys\nprint("no such subcommand", file=sys.stderr)\nsys.exit(2)\n',
        )
        self.assertIsNone(resolve_kernel(str(old_engine)))

    def test_fail_closed_never_falls_back_to_python_on_error_or_malformed_json(self):
        for mode in ("exit-nonzero", "malformed-json", "bad-schema"):
            with self.subTest(mode=mode):
                clear_probe_cache()
                engine = _write_fake_engine(
                    self.root,
                    f"broken-{mode}",
                    f"""
import sys
if sys.argv[1:3] == ["reader-html", "--help"]:
    print("{PROTOCOL_VERSION}")
    sys.exit(0)
mode = {mode!r}
if mode == "exit-nonzero":
    print("simulated kernel crash", file=sys.stderr)
    sys.exit(1)
elif mode == "malformed-json":
    print("{{not json")
    sys.exit(0)
else:
    print("{{}}")
    sys.exit(0)
""",
                )
                project_root = self.root / f"proj-{mode}"
                project_root.mkdir()
                (project_root / "main.typ").write_text("Hello", encoding="utf-8")
                packages = project_root / "packages"
                packages.mkdir()

                def fake_exec(request):
                    return CompileResult(
                        0, "", b"<html><body><p>Hello</p></body></html>",
                        (str(project_root / "main.typ"),), 0.01,
                    )

                project = Project(
                    project_root, Path("main.typ"), packages,
                    execute=fake_exec, engine=str(engine),
                )
                # 1. compile_project MUST fail closed (never call Python audit_compiled_html).
                with patch(
                    "flow_reader.compiler.build.audit_compiled_html",
                    side_effect=AssertionError("MUST NOT fall back to Python"),
                ):
                    with self.assertRaises(HtmlKernelError):
                        compile_project(project, project_root / "out", map_sources=False)

                # 1b. Browser-WASM pre-audit MUST fail closed immediately on HtmlKernelError
                # without invoking fallback_after_rejection or Python audit.
                class BrowserExecutor:
                    def __call__(inner, request):
                        return replace(fake_exec(request), executor="browser")

                    def fallback_after_rejection(inner, request):
                        raise AssertionError("HtmlKernelError must not trigger fallback_after_rejection")

                browser_project = Project(
                    project_root, Path("main.typ"), packages,
                    execute=BrowserExecutor(), engine=str(engine),
                )
                with patch(
                    "flow_reader.compiler.build.audit_compiled_html",
                    side_effect=AssertionError("MUST NOT fall back to Python"),
                ):
                    with self.assertRaises(HtmlKernelError):
                        compile_project(browser_project, project_root / "browser-out", map_sources=False)

                # 2. ReaderState._build_publication_payload MUST fail closed (never call Python split_document).
                state = ReaderState(project, project_root / "state-out", "", False)
                self.addCleanup(state.close)
                with patch(
                    "flow_reader.server.state.split_document",
                    side_effect=AssertionError("MUST NOT fall back to Python"),
                ):
                    with self.assertRaises(HtmlKernelError):
                        state._build_publication_payload(
                            b"<html><body><p>Hello</p></body></html>", "rev", None, None, set()
                        )

                # 3. Direct kernel calls and compile_document_source_map MUST fail closed.
                from flow_reader.compiler.build import compile_document_source_map
                with self.assertRaises(HtmlKernelError):
                    compile_document_source_map(
                        project, project_root / "sm-out", {str(project_root / "main.typ")},
                        "<html><body><p>Hello</p></body></html>",
                    )
                kernel = resolve_kernel(str(engine))
                self.assertIsNotNone(kernel)
                sample = project_root / "sample.html"
                sample.write_text("<html><body><p>Hello</p></body></html>", encoding="utf-8")
                carriers = SourceCarriers()
                with self.assertRaises(HtmlKernelError):
                    kernel.extract_source_map_kernel(sample, sample, carriers)
                with self.assertRaises(HtmlKernelError):
                    kernel.marked_passages_kernel(sample, "tok")
                with self.assertRaises(HtmlKernelError):
                    kernel.passage_texts_kernel(sample)

    def test_file_output_staging_rejects_stale_or_mismatched_outputs(self):
        stale_bytes = b"<html><body><p>STALE PRIOR OUTPUT</p></body></html>"
        stale_rev = hashlib.sha256(stale_bytes).hexdigest()
        input_path = self.root / "input.html"
        input_path.write_text("<html><body><p>Fresh input</p></body></html>", encoding="utf-8")
        output_path = self.root / "document.normalized.html"
        output_path.write_bytes(stale_bytes)

        # 1. Engine exits 0 with valid JSON (even matching the stale file's hash)
        # without writing --output: staged temp file is absent -> MUST raise HtmlKernelError.
        omit_engine = _write_fake_engine(
            self.root,
            "omit-output-engine",
            f"""
import json, sys
if sys.argv[1:3] == ["reader-html", "--help"]:
    print("{PROTOCOL_VERSION}")
    sys.exit(0)
print(json.dumps({{"revision": {stale_rev!r}, "report": {{"contentGatePassed": True}}}}))
""",
        )
        omit_kernel = resolve_kernel(str(omit_engine))
        self.assertIsNotNone(omit_kernel)
        with self.assertRaises(HtmlKernelError):
            omit_kernel.normalize_and_audit(input_path, output_path, validate_only=True)
        self.assertEqual(output_path.read_bytes(), stale_bytes)

        # 2. Engine writes --output with bytes whose SHA-256 disagrees with JSON revision:
        # MUST raise HtmlKernelError and must not replace output_path.
        mismatch_engine = _write_fake_engine(
            self.root,
            "mismatch-hash-engine",
            f"""
import json, sys
from pathlib import Path
if sys.argv[1:3] == ["reader-html", "--help"]:
    print("{PROTOCOL_VERSION}")
    sys.exit(0)
args = sys.argv[3:]
out_file = Path(args[args.index("--output") + 1])
out_file.write_text("<html><body><p>Different bytes</p></body></html>", encoding="utf-8")
print(json.dumps({{"revision": "0" * 64, "report": {{"contentGatePassed": True}}}}))
""",
        )
        mismatch_kernel = resolve_kernel(str(mismatch_engine))
        self.assertIsNotNone(mismatch_kernel)
        with self.assertRaises(HtmlKernelError):
            mismatch_kernel.normalize_and_audit(input_path, output_path)
        self.assertEqual(output_path.read_bytes(), stale_bytes)

        # 3. In-place normalize_and_audit (html_path == output_path) succeeds atomically
        # when staged output matches revision.
        fresh_html = "<html><body><p>Normalized in place</p></body></html>"
        fresh_rev = hashlib.sha256(fresh_html.encode("utf-8")).hexdigest()
        inplace_engine = _write_fake_engine(
            self.root,
            "inplace-engine",
            f"""
import json, sys
from pathlib import Path
if sys.argv[1:3] == ["reader-html", "--help"]:
    print("{PROTOCOL_VERSION}")
    sys.exit(0)
args = sys.argv[3:]
out_file = Path(args[args.index("--output") + 1])
out_file.write_text({fresh_html!r}, encoding="utf-8")
print(json.dumps({{"revision": {fresh_rev!r}, "report": {{"contentGatePassed": True}}}}))
""",
        )
        inplace_kernel = resolve_kernel(str(inplace_engine))
        self.assertIsNotNone(inplace_kernel)
        rev, rep = inplace_kernel.normalize_and_audit(output_path, output_path)
        self.assertEqual(rev, fresh_rev)
        self.assertTrue(rep["contentGatePassed"])
        self.assertEqual(output_path.read_text(encoding="utf-8"), fresh_html)

        # 4. split_document_kernel rejects metaPath pointing outside its fresh out_dir.
        stale_meta = self.root / "stale-meta.json"
        stale_meta.write_text(
            json.dumps({
                "manifest": {},
                "passages": [],
                "navigationRanges": [],
                "sectionIds": [],
                "assetIds": [],
            }),
            encoding="utf-8",
        )
        stale_split_engine = _write_fake_engine(
            self.root,
            "stale-split-engine",
            f"""
import json, sys
if sys.argv[1:3] == ["reader-html", "--help"]:
    print("{PROTOCOL_VERSION}")
    sys.exit(0)
print(json.dumps({{"ok": True, "metaPath": {str(stale_meta)!r}}}))
""",
        )
        stale_split_kernel = resolve_kernel(str(stale_split_engine))
        self.assertIsNotNone(stale_split_kernel)
        with self.assertRaises(HtmlKernelError):
            stale_split_kernel.split_document_kernel(input_path, fresh_rev)

    def test_cancellation_aborts_running_kernel_process(self):
        engine = _write_fake_engine(
            self.root,
            "slow-engine",
            f"""
import sys, time
if sys.argv[1:3] == ["reader-html", "--help"]:
    print("{PROTOCOL_VERSION}")
    sys.exit(0)
time.sleep(30)
""",
        )
        kernel = resolve_kernel(str(engine))
        self.assertIsNotNone(kernel)
        sample = self.root / "slow.html"
        sample.write_text("<html><body><p>Hello</p></body></html>", encoding="utf-8")
        cancellation = CompileCancellation()

        def trigger_cancel():
            time.sleep(0.15)
            cancellation.cancel()

        worker = threading.Thread(target=trigger_cancel, daemon=True)
        worker.start()
        started = time.monotonic()
        with self.assertRaises(CompileCancelled):
            kernel.passage_texts_kernel(sample, cancellation=cancellation)
        worker.join(5)
        self.assertLess(time.monotonic() - started, 5.0)

    def test_timeout_without_cancellation_terminates_process_group_and_fails_closed(self):
        child_pid_file = self.root / "grandchild.pid"
        engine = _write_fake_engine(
            self.root,
            "timeout-pg-engine",
            f"""
import subprocess, sys, time
from pathlib import Path
if sys.argv[1:3] == ["reader-html", "--help"]:
    print("{PROTOCOL_VERSION}")
    sys.exit(0)
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(15)"])
Path({str(child_pid_file)!r}).write_text(str(child.pid), encoding="utf-8")
time.sleep(15)
""",
        )
        kernel = resolve_kernel(str(engine))
        self.assertIsNotNone(kernel)
        sample = self.root / "timeout.html"
        sample.write_text("<html><body><p>Hello</p></body></html>", encoding="utf-8")
        with patch("flow_reader.compiler.execution.os.killpg", wraps=os.killpg) as killpg_spy:
            with self.assertRaises(HtmlKernelError) as context:
                kernel.passage_texts_kernel(sample, timeout=0.8, cancellation=None)
        self.assertIn("timed out", str(context.exception))
        self.assertTrue(killpg_spy.called)
        self.assertTrue(child_pid_file.exists(), "engine did not spawn grandchild before timeout")
        grandchild_pid = int(child_pid_file.read_text(encoding="utf-8").strip())
        deadline = time.monotonic() + 2.0
        alive = True
        while time.monotonic() < deadline:
            try:
                os.kill(grandchild_pid, 0)
            except ProcessLookupError:
                alive = False
                break
            time.sleep(0.02)
        self.assertFalse(alive, f"grandchild process {grandchild_pid} survived timeout killpg")

    def test_capable_engine_end_to_end_wiring_through_build_state_and_sourcemap(self):
        # A fake reader-html-v1 engine implemented by delegating to the Python reference
        # proves the full file-backed IPC, --gzip publication, timing tags, and exit-0
        # contentGatePassed=False semantics end-to-end without calling Python in-process.
        engine = _write_fake_engine(
            self.root,
            "reference-shim-engine",
            f"""
import gzip, hashlib, json, sys
from pathlib import Path

sys.path.insert(0, {str(ROOT)!r})
from flow_reader.compiler.audit import audit_compiled_html, validate_content
from flow_reader.document.sections import split_document
from flow_reader.compiler.source_map import SourceCarriers

argv = sys.argv[1:]
if argv[:2] == ["reader-html", "--help"]:
    print("Flow Reader HTML kernel ({PROTOCOL_VERSION})")
    sys.exit(0)
assert argv[0] == "reader-html", argv
sub = argv[1]
args = argv[2:]
def opt(flag, default=None):
    return args[args.index(flag) + 1] if flag in args else default

if sub == "normalize-audit":
    raw = Path(opt("--input")).read_text("utf-8")
    diag = Path(opt("--diagnostic-file")).read_text("utf-8") if "--diagnostic-file" in args else ""
    if "--validate-only" in args:
        norm = validate_content(raw, diag)
        Path(opt("--output")).write_text(norm, "utf-8")
        _, rep = audit_compiled_html(norm, diag)
    else:
        norm, rep = audit_compiled_html(raw, diag)
        Path(opt("--output")).write_text(norm, "utf-8")
    rev = hashlib.sha256(norm.encode("utf-8")).hexdigest()
    print(json.dumps({{"revision": rev, "report": rep}}))
elif sub == "split-document":
    doc = Path(opt("--input")).read_text("utf-8")
    rev = opt("--revision")
    out_dir = Path(opt("--out-dir"))
    max_chars = int(opt("--max-chars", "180000"))
    max_blocks = int(opt("--max-blocks", "140"))
    sm = snav = None
    if "--source-map" in args:
        sm_data = json.loads(Path(opt("--source-map")).read_text("utf-8"))
        sm, snav = sm_data.get("sourceMap"), sm_data.get("sourceNavigationMap")
    bundle = split_document(doc, rev, max_chars=max_chars, max_blocks=max_blocks,
                            source_map=sm, source_navigation_map=snav)
    (out_dir / "sections").mkdir(parents=True, exist_ok=True)
    (out_dir / "assets").mkdir(parents=True, exist_ok=True)
    use_gz = "--gzip" in args
    for sid, data in bundle.documents.items():
        (out_dir / "sections" / f"{{sid}}.html").write_bytes(data)
        if use_gz:
            (out_dir / "sections" / f"{{sid}}.html.gz").write_bytes(gzip.compress(data, compresslevel=6, mtime=0))
    for aid, data in bundle.assets.items():
        (out_dir / "assets" / aid).write_bytes(data)
        if use_gz and aid.endswith(".svg"):
            (out_dir / "assets" / f"{{aid}}.gz").write_bytes(gzip.compress(data, compresslevel=6, mtime=0))
    if use_gz:
        (out_dir / "document.html.gz").write_bytes(gzip.compress(doc.encode("utf-8"), compresslevel=6, mtime=0))
    meta = {{
        "manifest": bundle.manifest,
        "passages": bundle.passages,
        "navigationRanges": bundle.navigation_ranges,
        "sectionIds": list(bundle.documents.keys()),
        "assetIds": list(bundle.assets.keys()),
    }}
    meta_path = out_dir / "bundle-meta.json"
    meta_path.write_text(json.dumps(meta, ensure_ascii=False), "utf-8")
    print(json.dumps({{"ok": True, "metaPath": str(meta_path)}}))
elif sub == "extract-source-map":
    base = Path(opt("--baseline")).read_text("utf-8")
    ann = Path(opt("--annotated")).read_text("utf-8")
    cdata = json.loads(Path(opt("--carriers")).read_text("utf-8"))
    carriers = SourceCarriers()
    carriers.attribute = cdata["attribute"]
    carriers.navigation_attribute = cdata["navigationAttribute"]
    carriers.ranges = cdata["ranges"]
    carriers.navigation_sources = cdata["navigationSources"]
    if not ("--annotated-normalized" in args or cdata.get("annotatedNormalized")):
        ann = carriers.normalize(ann)
    mapping = carriers.extract(base, ann)
    status = "verified" if carriers.complete else "partial" if mapping else "unmapped"
    out = {{
        "sourceMapStatus": status,
        "complete": carriers.complete,
        "verified": carriers.verified,
        "sourceMap": mapping,
        "sourceNavigationMap": carriers.navigation,
    }}
    Path(opt("--output")).write_text(json.dumps(out, ensure_ascii=False), "utf-8")
    print(json.dumps({{"ok": True, "sourceMapStatus": status}}))
else:
    sys.exit(2)
""",
        )
        project_root = self.root / "e2e-proj"
        project_root.mkdir()
        (project_root / "main.typ").write_text("Hello world", encoding="utf-8")
        packages = project_root / "packages"
        packages.mkdir()

        def fake_exec(request):
            return CompileResult(
                0, "", b'<html><body><p>Hello world</p></body></html>',
                (str(project_root / "main.typ"),), 0.01,
            )

        project = Project(project_root, Path("main.typ"), packages, execute=fake_exec, engine=str(engine))
        out_dir = project_root / "out"
        with patch("flow_reader.compiler.build.audit_compiled_html",
                   side_effect=AssertionError("in-process Python audit must not run")):
            report = compile_project(project, out_dir, map_sources=True)
        self.assertTrue(report["contentGatePassed"])
        self.assertEqual(report["timings"]["htmlKernel"], "rust")
        self.assertEqual(report["timings"]["sourceMap"]["htmlKernel"], "rust")

        from flow_reader.compiler.inputs import source_signature
        state = ReaderState(project, out_dir, "", False)
        self.addCleanup(state.close)
        state.dependencies.add(str(project_root / "main.typ"))
        stamp = source_signature(state.project, state.dependencies)
        with patch("flow_reader.server.state.split_document",
                   side_effect=AssertionError("in-process Python split_document must not run")):
            state.load_result(stamp)
        self.assertEqual(state.report["timings"]["publishHtmlKernel"], "rust")
        self.assertEqual(gzip.decompress(state.compressed), state.document)
        self.assertEqual(len(state.bundle.passages), 1)
        self.assertEqual(state.bundle.passages[0]["text"], "Hello world")

        # Also verify exit-0 contentGatePassed=False path through compile_project.
        def bad_exec(request):
            return CompileResult(
                0, "", b'<html><body><a href="#missing">broken</a></body></html>',
                (str(project_root / "main.typ"),), 0.01,
            )

        bad_project = replace(project, execute=bad_exec)
        bad_report = compile_project(bad_project, project_root / "bad-out", map_sources=False)
        self.assertFalse(bad_report["contentGatePassed"])
        self.assertEqual(bad_report["missingLinkTargets"], ["missing"])
        self.assertEqual(bad_report["timings"]["htmlKernel"], "rust")


class RustPythonParityTests(unittest.TestCase):
    """Cross-language parity tests executed when a reader-html-v1 engine is available."""

    @classmethod
    def setUpClass(cls):
        clear_probe_cache()
        explicit = os.environ.get("FLOW_TEST_ENGINE")
        if explicit:
            cls.kernel = resolve_kernel(explicit)
            if cls.kernel is None:
                raise AssertionError(
                    f"FLOW_TEST_ENGINE={explicit!r} does not advertise {PROTOCOL_VERSION}"
                )
            return
        cls.kernel = resolve_kernel(None, allow_default=True)
        if cls.kernel is None:
            raise unittest.SkipTest(
                "Set FLOW_TEST_ENGINE to a reader-html-v1-capable flow-engine binary to run Rust/Python parity tests"
            )

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.work = Path(self.temp.name).resolve()

    def test_normalize_audit_and_validate_only_parity(self):
        raw = _sample_rich_raw_html()
        diag = (
            "warning: html export is under active development and incomplete\n"
            "warning: page set rule was ignored during HTML export\n"
        )
        py_html, py_report = audit_compiled_html(raw, diag)
        py_rev = hashlib.sha256(py_html.encode("utf-8")).hexdigest()

        raw_path = self.work / "raw.html"
        out_path = self.work / "norm.html"
        raw_path.write_text(raw, encoding="utf-8")
        rs_rev, rs_report = self.kernel.normalize_and_audit(raw_path, out_path, diag)
        rs_html = out_path.read_text(encoding="utf-8")

        self.assertEqual(rs_report, py_report)
        self.assertTrue(rs_report["contentGatePassed"])
        # Verify canvas geometry identities match bit-for-bit.
        py_bundle = split_document(py_html, "rev")
        rs_bundle = split_document(rs_html, "rev")
        self.assertEqual(rs_bundle.manifest["canvasIdentities"], py_bundle.manifest["canvasIdentities"])
        self.assertEqual(rs_bundle.manifest["blocks"], py_bundle.manifest["blocks"])
        self.assertEqual(rs_bundle.passages, py_bundle.passages)
        if rs_html == py_html:
            self.assertEqual(rs_rev, py_rev)

        # Gate failure in normal mode exits 0 with contentGatePassed == False.
        bad_gate = self.work / "bad-gate.html"
        bad_gate.write_text('<html><body><a href="#missing">x</a></body></html>', encoding="utf-8")
        _, bad_py = audit_compiled_html(bad_gate.read_text("utf-8"), "warning: unknown loss\n")
        _, bad_rs = self.kernel.normalize_and_audit(bad_gate, self.work / "bad-out.html", "warning: unknown loss\n")
        self.assertEqual(bad_rs, bad_py)
        self.assertFalse(bad_rs["contentGatePassed"])

        # --validate-only MUST reject failed gate with non-zero exit.
        with self.assertRaises(HtmlKernelError):
            self.kernel.normalize_and_audit(
                bad_gate, self.work / "bad-val.html", "warning: unknown loss\n", validate_only=True,
            )

        # Hard errors (non-phrasing MathML, missing canvas geometry) MUST fail closed.
        for bad_name, bad_html in (
            ("non-phrasing", "<math><mrow><div>bad</div></mrow></math>"),
            ("missing-geom", '<div data-flow-canvas-model="{}"></div>'),
        ):
            with self.subTest(bad_name=bad_name):
                p = self.work / f"{bad_name}.html"
                p.write_text(bad_html, encoding="utf-8")
                with self.assertRaises(ValueError):
                    normalize_content(bad_html)
                with self.assertRaises(HtmlKernelError):
                    self.kernel.normalize_and_audit(p, self.work / f"{bad_name}.out.html")

    def test_split_document_and_gzip_parity(self):
        raw = _sample_rich_raw_html()
        norm_html, _ = audit_compiled_html(raw, "")
        doc_path = self.work / "document.html"
        doc_path.write_text(norm_html, encoding="utf-8")

        py_bundle = split_document(norm_html, "rev-parity", max_chars=250, max_blocks=3)
        rs_bundle, gz = self.kernel.split_document_kernel(
            doc_path, "rev-parity", max_chars=250, max_blocks=3, gzip_output=True, work_dir=self.work,
        )
        self.assertEqual(rs_bundle.manifest, py_bundle.manifest)
        self.assertEqual(rs_bundle.documents, py_bundle.documents)
        self.assertEqual(rs_bundle.assets, py_bundle.assets)
        self.assertEqual(rs_bundle.passages, py_bundle.passages)
        self.assertEqual(rs_bundle.navigation_ranges, py_bundle.navigation_ranges)

        # Verify both Rust and Python level-6 mtime=0 gzip streams decompress to
        # identical original bytes and matching contentHash digests (without
        # requiring byte-for-byte identical deflate framing across zlib encoders).
        self.assertIsNotNone(gz)
        doc_bytes = norm_html.encode("utf-8")
        py_doc_gz = gzip.compress(doc_bytes, compresslevel=6, mtime=0)
        self.assertEqual(struct.unpack("<I", py_doc_gz[4:8])[0], 0)
        self.assertEqual(struct.unpack("<I", gz["document"][4:8])[0], 0)
        self.assertEqual(gzip.decompress(gz["document"]), gzip.decompress(py_doc_gz))
        self.assertEqual(gzip.decompress(gz["document"]), doc_bytes)
        self.assertEqual(set(gz["sections"]), set(py_bundle.documents))
        py_section_hashes = {s["id"]: s["contentHash"] for s in py_bundle.manifest["sections"]}
        rs_section_hashes = {s["id"]: s["contentHash"] for s in rs_bundle.manifest["sections"]}
        self.assertEqual(rs_section_hashes, py_section_hashes)
        for sid, raw_bytes in py_bundle.documents.items():
            py_sec_gz = gzip.compress(raw_bytes, compresslevel=6, mtime=0)
            self.assertEqual(struct.unpack("<I", py_sec_gz[4:8])[0], 0)
            self.assertEqual(struct.unpack("<I", gz["sections"][sid][4:8])[0], 0)
            rs_decompressed = gzip.decompress(gz["sections"][sid])
            self.assertEqual(rs_decompressed, gzip.decompress(py_sec_gz))
            self.assertEqual(hashlib.sha256(rs_decompressed).hexdigest()[:16], py_section_hashes[sid])
        svg_assets = {k: v for k, v in py_bundle.assets.items() if k.endswith(".svg")}
        self.assertEqual(set(gz["assets"]), set(svg_assets))
        for aid, raw_bytes in svg_assets.items():
            py_asset_gz = gzip.compress(raw_bytes, compresslevel=6, mtime=0)
            self.assertEqual(struct.unpack("<I", py_asset_gz[4:8])[0], 0)
            self.assertEqual(struct.unpack("<I", gz["assets"][aid][4:8])[0], 0)
            self.assertEqual(gzip.decompress(gz["assets"][aid]), gzip.decompress(py_asset_gz))

    def test_split_document_multibyte_utf8_max_chars_parity(self):
        html, max_chars = _multibyte_max_chars_fixture()
        doc_path = self.work / "multibyte.html"
        doc_path.write_text(html, encoding="utf-8")

        py_bundle = split_document(html, "rev-utf8", max_chars=max_chars, max_blocks=140)
        rs_bundle, _ = self.kernel.split_document_kernel(
            doc_path, "rev-utf8", max_chars=max_chars, max_blocks=140, work_dir=self.work,
        )
        self.assertEqual(len(py_bundle.documents), 2)
        self.assertEqual(len(rs_bundle.documents), 2)
        self.assertEqual(rs_bundle.manifest, py_bundle.manifest)
        self.assertEqual(rs_bundle.documents, py_bundle.documents)
        self.assertEqual(rs_bundle.passages, py_bundle.passages)

    def test_extract_source_map_marked_passages_and_passage_texts_parity(self):
        carriers_py = SourceCarriers()
        carriers_py.ranges = {
            "0": {"path": "/p/main.typ", "source_hash": "b" * 64, "start": 0, "end": 5, "kind": "text"},
            "1": {"path": "/p/main.typ", "source_hash": "b" * 64, "start": 6, "end": 13, "kind": "math"},
        }
        carriers_py.navigation_sources = {
            "0": {"path": "/p/main.typ", "source_hash": "b" * 64, "start": 20, "end": 50, "kind": "invocation"},
        }
        ts = lambda cid, edge: f'<span {carriers_py.attribute}="{cid}" data-flow-source-edge="{edge}"></span>'
        ns = lambda cid, edge: f'<span {carriers_py.navigation_attribute}="{cid}" data-flow-source-edge="{edge}"></span>'
        baseline = (
            "<html><body>"
            "<p>Hello <math><mi>x</mi><mo>+</mo><mi>y</mi></math></p>"
            '<div class="flow-equation"><math><mi>z</mi></math>'
            '<div class="flow-equation-number">(1)</div></div>'
            '<figure><div class="flow-callout">Box body</div></figure>'
            "</body></html>"
        )
        annotated_raw = (
            "<html><body>"
            f'<p>{ts("0", "start")}Hello{ts("0", "end")} '
            f'<math>{ts("1", "start")}<mi>x</mi><mo>+</mo><mi>y</mi>{ts("1", "end")}</math></p>'
            '<div class="flow-equation"><math><mi>z</mi></math>'
            '<div class="flow-equation-number">(1)</div></div>'
            f'{ns("0", "start")}<figure><div class="flow-callout">Box body</div></figure>{ns("0", "end")}'
            "</body></html>"
        )
        py_ann = carriers_py.normalize(annotated_raw)
        py_map = carriers_py.extract(baseline, py_ann)
        py_nav = carriers_py.navigation

        carriers_rs = SourceCarriers()
        carriers_rs.attribute = carriers_py.attribute
        carriers_rs.navigation_attribute = carriers_py.navigation_attribute
        carriers_rs.ranges = dict(carriers_py.ranges)
        carriers_rs.navigation_sources = dict(carriers_py.navigation_sources)

        base_path = self.work / "base.html"
        ann_path = self.work / "ann.raw.html"
        base_path.write_text(baseline, encoding="utf-8")
        ann_path.write_text(annotated_raw, encoding="utf-8")
        rs_res = self.kernel.extract_source_map_kernel(
            base_path, ann_path, carriers_rs, annotated_normalized=False, work_dir=self.work,
        )
        self.assertEqual(rs_res["complete"], carriers_py.complete)
        self.assertEqual(rs_res["verified"], carriers_py.verified)
        self.assertEqual(rs_res["sourceMap"], py_map)
        self.assertEqual(rs_res["sourceNavigationMap"], py_nav)

        # marked-passages & passage-texts parity
        token = "edit-parity-tok"
        ms = f'<span data-flow-source-edit="{token}" data-flow-source-edit-edge="start"></span>'
        me = f'<span data-flow-source-edit="{token}" data-flow-source-edit-edge="end"></span>'
        marked_html = baseline.replace("Hello", f"{ms}Hello{me}")
        marked_path = self.work / "marked.html"
        marked_path.write_text(marked_html, encoding="utf-8")
        py_marked = MarkedPassages(assign_block_ids(marked_html), defaultdict(lambda: "candidate"), token)
        rs_marked = self.kernel.marked_passages_kernel(marked_path, token)
        self.assertEqual(rs_marked["valid"], py_marked.valid)
        self.assertEqual(rs_marked["startMarkers"], py_marked.start_markers)
        self.assertEqual(rs_marked["endMarkers"], py_marked.end_markers)
        self.assertEqual(rs_marked["marking"], py_marked.marking)
        self.assertEqual(rs_marked["texts"], [p["text"] for p in py_marked.passages])
        self.assertEqual(rs_marked["intervals"], py_marked.intervals())

        rs_texts = self.kernel.passage_texts_kernel(base_path)
        py_texts = [p["text"] for p in PassageIndex(assign_block_ids(baseline), defaultdict(lambda: "")).passages]
        self.assertEqual(rs_texts, py_texts)


if __name__ == "__main__":
    unittest.main()
