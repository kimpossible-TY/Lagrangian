"""Tests for Math-Block & Mention HomeGraphIndex and GET /api/home/graph."""
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from flow_reader.document.sections import split_document
from flow_reader.server.home import handler_for_home
from flow_reader.services.home_account import HomeAccount
from flow_reader.services.home_graph import HomeGraphIndex, is_exportable_label, scan_typst_graph
from flow_reader.services.homepage import HomeInventory
from test_homepage import FakeAuth, FakeProvider


class _GraphManager:
    def __init__(self, parents, profiles):
        self._parents = parents
        self._profiles = profiles

    def parent_profiles(self):
        return [dict(p) for p in self._parents]

    def profiles(self):
        return [dict(p) for p in self._profiles]


class HomeGraphTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="home-graph-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

        self.packages = self.root / "packages"
        catalog_dir = self.packages / "local/project-references/0.1.0"
        catalog_dir.mkdir(parents=True)
        (catalog_dir / "projects.json").write_text(json.dumps({
            "schema": 1,
            "projects": {
                "pde": {
                    "title": "Partial Differential Equations",
                    "pdf_url": "https://paged.example/pde.pdf",
                    "ambiguous_labels": [],
                    "references": {
                        "eq:heat": {"page": 12, "text": "Equation (2.1)"},
                        "thm:energy": {"page": 14, "text": "Theorem 2.3"},
                    },
                },
                "fourier": {
                    "title": "Fourier Analysis",
                    "pdf_url": "https://paged.example/fourier.pdf",
                    "ambiguous_labels": [],
                    "references": {
                        "thm:plancherel": {"page": 5, "text": "Theorem 1.2"},
                    },
                },
            },
        }), encoding="utf-8")

        self.pde_dir = self.root / "pde"
        self.pde_dir.mkdir()
        (self.pde_dir / "main.typ").write_text(
            "= Heat Equation <sec:heat>\n"
            "$ partial_t u = Delta u $ <eq:heat>\n"
            "#theorem[Using @eq:heat and #project-ref(\"fourier\", <thm:plancherel>), energy decays.] <thm:energy>\n"
            "#mark($x$, tag: #<mannot-scope-1>)\n"
            "#mark($y$, tag: #<flow-native-annotation-4>)\n"
            "<local-scope-2>\n"
            "<_mannot-7>\n",
            encoding="utf-8",
        )

        self.fourier_dir = self.root / "fourier"
        self.fourier_dir.mkdir()
        (self.fourier_dir / "main.typ").write_text(
            "= Fourier Transform <sec:fourier>\n"
            "#theorem[The Fourier transform preserves the L2 norm.] <thm:plancherel>\n",
            encoding="utf-8",
        )

        pde_html = (
            "<!doctype html><html><body>"
            "<div data-flow-label='eq:heat' id='eq:heat' class='flow-equation'>Heat equation.</div>"
            "<div data-flow-label='thm:energy' id='thm:energy'><p>Energy decays.</p>"
            "<a href='#eq:heat'>Heat equation</a>"
            "<a data-project-ref-project='fourier' data-project-ref-label='thm:plancherel'>Fourier</a></div>"
            "<div data-flow-label='flow-native-annotation-1'><p>Internal</p></div>"
            "</body></html>"
        )
        pde_bundle = split_document(pde_html, "rev-pde")
        self.pde_state = SimpleNamespace(
            lock=threading.RLock(),
            bundle=pde_bundle,
            revision="rev-pde",
            compiling=False,
            project=SimpleNamespace(root=self.pde_dir, packages=self.packages),
            public=lambda: {"revision": "rev-pde", "compiling": False},
        )
        self.fourier_state = SimpleNamespace(
            lock=threading.RLock(),
            bundle=None,
            revision=None,
            compiling=True,
            project=SimpleNamespace(root=self.fourier_dir, packages=self.packages),
            public=lambda: {"revision": None, "compiling": True},
        )
        parents = [
            {"id": "pde", "name": "Partial Differential Equations", "projectRefKey": "pde",
             "root": str(self.pde_dir), "port": 25201, "publicURL": "https://paged.example"},
            {"id": "fourier", "name": "Fourier Analysis", "projectRefKey": "fourier",
             "root": str(self.fourier_dir), "port": 25202, "publicURL": ""},
        ]
        profiles = [
            {"id": "pde-reader", "parentID": "pde", "port": 8769, "publicURL": "https://reader.example"},
            {"id": "fourier-reader", "parentID": "fourier", "port": 8769, "publicURL": "https://reader.example"},
        ]
        documents = {"pde-reader": self.pde_state, "fourier-reader": self.fourier_state}
        self.inventory = HomeInventory(
            _GraphManager(parents, profiles),
            loaded=(parents, profiles, documents),
            preview_origins=("https://reader.example", "http://127.0.0.1:8769/"),
        )
        self.inventory.observe()
        self.inventory.started = time.time()
        self.addCleanup(self.inventory.close)
        self.index = HomeGraphIndex(self.inventory, documents)

    def test_internal_mannot_tags_are_excluded(self):
        for internal in ("flow-native-annotation-1", "mannot-scope-2", "local-scope-3", "_mannot-4", "loc-12"):
            self.assertFalse(is_exportable_label(internal))
        self.assertTrue(is_exportable_label("thm:energy"))
        self.assertTrue(is_exportable_label("eq:heat"))
        self.assertTrue(is_exportable_label("x" * 200))
        self.assertFalse(is_exportable_label("e\u0301" * 101))

        labels, _, _ = scan_typst_graph((self.pde_dir / "main.typ").read_text(encoding="utf-8"))
        self.assertIn("eq:heat", labels)
        self.assertIn("thm:energy", labels)
        for forbidden in ("mannot-scope-1", "flow-native-annotation-4", "local-scope-2", "_mannot-7"):
            self.assertNotIn(forbidden, labels)

    def test_graph_areas_nodes_edges_and_degrees(self):
        data = self.index.graph(local=True)
        raw = json.dumps(data)
        self.assertNotIn(str(self.root), raw)

        areas = {a["id"]: a for a in data["areas"]}
        self.assertEqual(set(areas), {"pde", "fourier"})
        self.assertGreaterEqual(areas["pde"]["nodeCount"], 2)
        self.assertGreaterEqual(areas["fourier"]["nodeCount"], 1)

        nodes = {n["id"]: n for n in data["nodes"]}
        self.assertIn("pde::eq:heat", nodes)
        self.assertIn("pde::thm:energy", nodes)
        self.assertIn("fourier::thm:plancherel", nodes)
        self.assertNotIn("pde::sec:heat", nodes)
        self.assertNotIn("fourier::sec:fourier", nodes)

        heat = nodes["pde::eq:heat"]
        self.assertEqual(heat["title"], "Equation (2.1)")
        self.assertEqual(heat["kind"], "equation")
        self.assertEqual(heat["internalMentions"], 1)
        self.assertEqual(heat["crossMentions"], 0)
        self.assertEqual(heat["inDegree"], 1)
        self.assertTrue(heat["pdfUrl"].endswith("#page=12"))

        plancherel = nodes["fourier::thm:plancherel"]
        self.assertEqual(plancherel["title"], "Theorem 1.2")
        self.assertEqual(plancherel["kind"], "theorem")
        self.assertEqual(plancherel["crossMentions"], 1)
        self.assertEqual(plancherel["inDegree"], 1)

        edges = {(e["source"], e["target"], e["kind"]) for e in data["edges"]}
        self.assertIn(("pde::thm:energy", "pde::eq:heat", "internal"), edges)
        self.assertIn(("pde::thm:energy", "fourier::thm:plancherel", "cross"), edges)
        self.assertEqual(data["stats"]["crossEdgeCount"], 1)
        self.assertEqual(data["stats"]["internalEdgeCount"], 1)

    def test_published_pref_keeps_the_math_endpoint_for_prose_citations(self):
        html = (
            "<html><body><figure id='fig:unrelated'>A previous figure</figure><p>"
            "<a data-project-ref-project='fourier' data-project-ref-label='thm:plancherel'>A theorem</a>"
            "<a data-project-ref-project='fourier' data-project-ref-label='thm:plancherel'>Same theorem</a>"
            "<a data-project-ref-project='fourier' data-project-ref-label='sec:fourier'>A section</a>"
            "<a data-project-ref-project='missing' data-project-ref-label='eq:unknown'>An unmounted target</a>"
            "</p><div data-flow-label='thm:source'>"
            "<a data-project-ref-project='fourier' data-project-ref-label='sec:fourier'>A section</a>"
            "</div></body></html>"
        )
        self.pde_state.bundle = split_document(html, "rev-pref")
        self.pde_state.revision = "rev-pref"
        graph = self.index.graph(local=True)
        self.assertEqual(graph["projectEdges"], [
            {"source": "pde", "target": "fourier", "count": 1},
            {"source": "pde", "target": "fourier", "count": 2, "targetNodeId": "fourier::thm:plancherel"},
            {"source": "pde", "target": "fourier", "count": 1, "sourceNodeId": "pde::thm:source"},
        ])
        self.assertEqual(graph["stats"]["crossEdgeCount"], 3)
        self.assertEqual(graph["stats"]["crossCitationCount"], 4)
        target = next(node for node in graph["nodes"] if node["id"] == "fourier::thm:plancherel")
        self.assertEqual((target["crossMentions"], target["inDegree"]), (2, 2))
        self.assertFalse(any(node["label"] == "fig:unrelated" for node in graph["nodes"]))

    def test_uncompiled_pref_targets_do_not_become_local_nodes(self):
        source = (
            '#pref ("fourier",\n <thm:plancherel>)\n'
            '#let fake = "pref(\\"fourier\\", <thm:quoted>)"\n'
            '// #pref("fourier", <thm:commented>)\n'
        )
        labels, _, references = scan_typst_graph(source)
        self.assertEqual(labels, {})
        self.assertEqual(references, [(None, "fourier", "thm:plancherel")])

    def test_http_graph_endpoint_and_graph_route(self):
        account = HomeAccount(FakeAuth(self.root), FakeProvider())
        server = ThreadingHTTPServer(
            ("127.0.0.1", 0),
            handler_for_home(self.inventory, account, capability="proof", graph_index=self.index),
        )
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close(), thread.join()))

        conn = HTTPConnection("127.0.0.1", server.server_port, timeout=3)
        conn.request("GET", "/api/home/graph", headers={"Host": f"127.0.0.1:{server.server_port}"})
        resp = conn.getresponse()
        payload = json.loads(resp.read())
        conn.close()
        self.assertEqual(resp.status, 200)
        self.assertEqual(payload["stats"]["areaCount"], 2)

        for route in ("/graph", "/graph?from=home", "/?from=home", "/index.html?from=home"):
            with self.subTest(route=route):
                conn = HTTPConnection("127.0.0.1", server.server_port, timeout=3)
                conn.request("GET", route, headers={"Host": f"127.0.0.1:{server.server_port}"})
                resp = conn.getresponse()
                body = resp.read()
                conn.close()
                self.assertEqual(resp.status, 200)
                self.assertIn(b'id="graph-open"', body)

    def test_accepted_graph_ignores_edits_not_in_the_published_revision(self):
        path = self.pde_dir / "main.typ"
        with path.open("a", encoding="utf-8") as source:
            source.write("\n$ x = 0 $ <eq:unpublished>\n")
        data = self.index.graph(local=True)
        labels = {node["label"] for node in data["nodes"]}
        self.assertIn("eq:heat", labels)
        self.assertNotIn("eq:unpublished", labels)

    def test_symlink_outside_root_and_string_comment_mentions_are_ignored(self):
        outside = self.root / "outside-graph.typ"
        outside.write_text("$ z = 0 $ <eq:outside-secret>\n", encoding="utf-8")
        (self.fourier_dir / "leak.typ").symlink_to(outside)

        labels, internal, cross = scan_typst_graph(
            "= Intro <sec:intro>\n"
            "#let example = \"@thm:target\"\n"
            "// @thm:target\n"
            "/* @thm:target */\n"
            "`@thm:target`\n"
            "#theorem[Statement] <thm:target>\n"
        )
        self.assertIn("thm:target", labels)
        self.assertEqual(internal, [])
        self.assertEqual(cross, [])

        data = self.index.graph(local=True)
        node_ids = {n["id"] for n in data["nodes"]}
        self.assertNotIn("fourier::eq:outside-secret", node_ids)
        self.assertNotIn("outside-secret", json.dumps(data))

    def test_profile_key_matching_disallows_id_alias_and_fails_closed_on_duplicates(self):
        from flow_reader.services.home_shared import match_profile_key, normalize_profile_key

        entries = [
            ("area-a", "exact-key", {normalize_profile_key("root-a"), normalize_profile_key("Canonical A")}),
            ("area-b", None, {normalize_profile_key("root-b"), normalize_profile_key("Canonical B")}),
            ("area-c", "dup-key", set()),
            ("area-d", "dup-key", set()),
        ]
        self.assertEqual(match_profile_key("exact-key", entries), "area-a")
        # Normalized projectRefKey fallback and ID aliasing are forbidden.
        self.assertIsNone(match_profile_key("EXACT_KEY", entries))
        self.assertIsNone(match_profile_key("area-a", entries))
        self.assertIsNone(match_profile_key("area-b", entries))
        # Profiles without explicit key match root basename or canonical name only.
        self.assertEqual(match_profile_key("canonical-b", entries), "area-b")
        self.assertEqual(match_profile_key("root_b", entries), "area-b")
        # Duplicate explicit keys fail closed.
        self.assertIsNone(match_profile_key("dup-key", entries))

    def test_raw_delimiters_hide_graph_labels_and_mentions(self):
        fixture = Path(__file__).parent / "fixtures" / "home-search-code.typ"
        labels, internal, cross = scan_typst_graph(fixture.read_text(encoding="utf-8"))
        self.assertEqual((labels, internal, cross), ({}, [], []))

    def test_url_scheme_in_string_preserves_following_labels_and_case_insensitive_exclusions(self):
        labels, internal, _ = scan_typst_graph(
            '#link("https://example.com")[See reference] $ a = b $ <eq:a>\n'
            '#theorem[See #link("https://example.org/docs") and @eq:a.] <thm:b>\n'
        )
        self.assertIn("eq:a", labels)
        self.assertIn("thm:b", labels)
        self.assertIn(("thm:b", "eq:a"), internal)

        for excluded in (
            "mannot-1", "MANNOT-99", "Mannot-Scope-2", "Flow-Native-Annotation-3",
            "Local-Scope-4", "_Mannot-5", "LOC-12", "Reader-xyz",
            "flow-svg-1", "canvas-2", "graphic-3", "decoration-4",
        ):
            self.assertFalse(is_exportable_label(excluded), excluded)


if __name__ == "__main__":
    unittest.main()
