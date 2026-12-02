"""Tests for fast prose-only HomeSearchIndex and GET /api/home/search."""
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from flow_reader.document.sections import split_document
from flow_reader.server.home import handler_for_home
from flow_reader.services.home_account import HomeAccount
from flow_reader.services.home_search import HomeSearchIndex, extract_typst_prose
from flow_reader.services.home_shared import MAX_TYP_BYTES, iter_typ_files, read_typ_source
from flow_reader.services.homepage import HomeInventory
from test_homepage import FakeAuth, FakeProvider


class _SearchManager:
    def __init__(self, parents, profiles):
        self._parents = parents
        self._profiles = profiles

    def parent_profiles(self):
        return [dict(p) for p in self._parents]

    def profiles(self):
        return [dict(p) for p in self._profiles]


class HomeSearchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="home-search-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

        self.compiled_dir = self.root / "pde"
        self.compiled_dir.mkdir()
        self.fallback_dir = self.root / "fourier"
        self.fallback_dir.mkdir()
        (self.fallback_dir / "main.typ").write_text(
            "// secret_comment_token should never appear\n"
            "#import \"@preview/cetz:0.3.0\": canvas\n"
            "#let helper_macro(x) = x + 1\n"
            "#set page(paper: \"a4\")\n"
            "#show heading: it => it\n"
            "= Harmonic Analysis <sec:harmonic>\n"
            "The Plancherel theorem states that the Fourier transform is unitary on L2.\n\n"
            "#canvas({ draw.line((0, 0), (1, 1)) })\n"
            "#theorem[Every Schwartz function decays rapidly at infinity.] <thm:schwartz>\n",
            encoding="utf-8",
        )

        html = (
            "<!doctype html><html><body>"
            "<h1 id='sec-elliptic'>3.2 Elliptic Regularity</h1>"
            "<p>By the Lax-Milgram lemma, weak solutions exist uniquely in Sobolev spaces.</p>"
            "<p>Green identities connect boundary fluxes with interior divergence.</p>"
            "</body></html>"
        )
        bundle = split_document(html, "rev-1")
        self.compiled_state = SimpleNamespace(
            lock=threading.RLock(),
            bundle=bundle,
            revision="rev-1",
            compiling=False,
            project=SimpleNamespace(root=self.compiled_dir),
            public=lambda: {"revision": "rev-1", "compiling": False},
        )
        self.fallback_state = SimpleNamespace(
            lock=threading.RLock(),
            bundle=None,
            revision=None,
            compiling=True,
            project=SimpleNamespace(root=self.fallback_dir),
            public=lambda: {"revision": None, "compiling": True},
        )
        parents = [
            {"id": "pde", "name": "Typst always preview · Partial Differential Equations", "port": 25101,
             "publicURL": "https://paged.example"},
            {"id": "fourier", "name": "Fourier Analysis", "port": 25102, "publicURL": ""},
        ]
        profiles = [
            {"id": "pde-reader", "parentID": "pde", "port": 8769, "publicURL": "https://reader.example"},
            {"id": "fourier-reader", "parentID": "fourier", "port": 8769, "publicURL": "https://reader.example"},
        ]
        documents = {"pde-reader": self.compiled_state, "fourier-reader": self.fallback_state}
        self.inventory = HomeInventory(
            _SearchManager(parents, profiles),
            loaded=(parents, profiles, documents),
            preview_origins=("https://reader.example", "http://127.0.0.1:8769/"),
        )
        self.inventory.observe()
        self.inventory.started = time.time()
        self.addCleanup(self.inventory.close)
        self.index = HomeSearchIndex(self.inventory, documents)
        self.index.refresh_fallback()

    def test_typst_prose_extractor_skips_code_keywords_comments_and_canvas(self):
        source = (self.fallback_dir / "main.typ").read_text(encoding="utf-8")
        passages = extract_typst_prose(source)
        combined = "\n".join(p["text"] for p in passages)
        self.assertIn("Plancherel theorem", combined)
        self.assertIn("Every Schwartz function decays rapidly", combined)
        for forbidden in ("secret_comment_token", "helper_macro", "draw.line", "paper", "#let", "#set", "#show", "#import"):
            self.assertNotIn(forbidden, combined)

    def test_prose_exclusion_matches_native_for_code_constructs(self):
        fixture = Path(__file__).parent / "fixtures" / "home-search-code.typ"
        prose = " ".join(row["text"] for row in extract_typst_prose(fixture.read_text(encoding="utf-8")))
        self.assertIn("Ordinary paragraph outside the code.", prose)
        self.assertIn("followed by visible prose.", prose)
        self.assertIn("Prose after both raw delimiters.", prose)
        for name in ("range", "condition_probe", "loop_condition", "hidden_raw_double", "hidden_raw_fence"):
            self.assertNotIn(name, prose)

    def test_compiled_bundle_and_fallback_search_with_offsets_and_cache(self):
        result = self.index.search("Lax-Milgram", local=True)
        self.assertEqual(result["totalMatches"], 1)
        self.assertEqual(len(result["groups"]), 1)
        group = result["groups"][0]
        self.assertEqual(group["id"], "pde")
        self.assertEqual(group["name"], "Partial Differential Equations")
        self.assertFalse(group["titleMatch"])
        self.assertEqual(group["matchCount"], 1)
        hit = group["hits"][0]
        self.assertEqual(hit["section"], "3.2 Elliptic Regularity")
        self.assertTrue(hit["passageKey"])
        self.assertEqual(
            hit["snippet"][hit["matchStart"]:hit["matchStart"] + hit["matchLength"]].lower(),
            "lax-milgram",
        )
        self.assertIn("#", hit["url"])

        # Pre-compile fallback finds prose in .typ but excludes Typst functions/comments.
        fallback = self.index.search("Plancherel", local=True)
        self.assertEqual(fallback["totalMatches"], 1)
        self.assertEqual(fallback["groups"][0]["id"], "fourier")
        self.assertEqual(fallback["groups"][0]["hits"][0]["section"], "Harmonic Analysis")
        self.assertTrue(fallback["groups"][0]["hits"][0]["url"].endswith("#sec%3Aharmonic"))
        self.assertEqual(self.index.search("helper_macro", local=True)["totalMatches"], 0)
        self.assertEqual(self.index.search("secret_comment_token", local=True)["totalMatches"], 0)

        # Scope filtering: title vs body.
        title_only = self.index.search("Fourier", scope="title", local=True)
        self.assertEqual(len(title_only["groups"]), 1)
        self.assertTrue(title_only["groups"][0]["titleMatch"])
        self.assertEqual(title_only["groups"][0]["hits"], [])

        body_only = self.index.search("Fourier", scope="body", local=True)
        self.assertEqual(len(body_only["groups"]), 1)
        self.assertFalse(body_only["groups"][0]["titleMatch"])
        self.assertEqual(len(body_only["groups"][0]["hits"]), 1)

    def test_http_search_endpoint_and_validation(self):
        account = HomeAccount(FakeAuth(self.root), FakeProvider())
        server = ThreadingHTTPServer(
            ("127.0.0.1", 0),
            handler_for_home(self.inventory, account, capability="proof", search_index=self.index),
        )
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close(), thread.join()))

        def get(path):
            conn = HTTPConnection("127.0.0.1", server.server_port, timeout=3)
            conn.request("GET", path, headers={"Host": f"127.0.0.1:{server.server_port}"})
            resp = conn.getresponse()
            data = resp.read()
            conn.close()
            return resp.status, json.loads(data)

        status, payload = get("/api/home/search?q=" + quote("Sobolev") + "&scope=all&limit=10")
        self.assertEqual(status, 200)
        self.assertEqual(payload["totalMatches"], 1)
        self.assertEqual(payload["groups"][0]["id"], "pde")
        self.assertIsInstance(payload["elapsedMs"], float)

        status, empty = get("/api/home/search?q=")
        self.assertEqual(status, 200)
        self.assertEqual(empty["groups"], [])

        for bad in ("/api/home/search?q=a&scope=invalid", "/api/home/search?q=a&limit=0", "/api/home/search?q=a&limit=abc"):
            status, _ = get(bad)
            self.assertEqual(status, 400, bad)

    def test_symlink_outside_root_is_never_read_or_leaked(self):
        outside = self.root / "outside-secret.typ"
        outside.write_text("SECRET_OUTSIDE_TOKEN should never leak\n", encoding="utf-8")
        (self.fallback_dir / "leak.typ").symlink_to(outside)
        self.index.refresh_fallback("fourier-reader")
        result = self.index.search("SECRET_OUTSIDE_TOKEN", local=True)
        self.assertEqual(result["totalMatches"], 0)
        self.assertEqual(result["groups"], [])

    def test_fallback_limits_directory_walks_and_reads(self):
        wide = self.root / "wide"
        wide.mkdir()
        for index in range(6):
            child = wide / str(index)
            child.mkdir()
            (child / "doc.typ").write_text("A bounded test", encoding="utf-8")
        with patch("flow_reader.services.home_shared.os.scandir", wraps=os.scandir) as scan:
            self.assertEqual(iter_typ_files(wide, max_entries=2), [])
            scan.assert_called_once_with(wide.resolve())
        self.assertEqual(len(iter_typ_files(wide)), 6)
        growing = wide / "growing.typ"
        growing.write_bytes(b"x" * (MAX_TYP_BYTES + 1))
        self.assertEqual(read_typ_source(growing), "")

    def test_repeated_queries_perform_zero_per_query_directory_walks(self):
        with patch("flow_reader.services.home_search._iter_typ_files",
                   side_effect=AssertionError("search() must not walk disk")) as walker:
            first = self.index.search("Plancherel", local=True)
            second = self.index.search("Plancherel", local=True)
            third = self.index.search("Schwartz", local=True)
        walker.assert_not_called()
        self.assertEqual(first["totalMatches"], 1)
        self.assertEqual(second["totalMatches"], 1)
        self.assertEqual(third["totalMatches"], 1)

    def test_cold_search_returns_memory_hits_without_walking_disk(self):
        cold = HomeSearchIndex(self.inventory)
        with patch("flow_reader.services.home_search._iter_typ_files",
                   side_effect=AssertionError("cold search must not walk disk")):
            self.assertEqual(cold.search("Plancherel", local=True)["totalMatches"], 0)
            self.assertEqual(cold.search("Lax-Milgram", local=True)["totalMatches"], 1)
        cold.refresh_fallback()
        self.assertEqual(cold.search("Plancherel", local=True)["totalMatches"], 1)

    def test_saved_source_refreshes_in_background_before_first_publication(self):
        stopped = threading.Event()
        worker = threading.Thread(target=self.index.maintain_fallback, args=(stopped,),
                                  kwargs={"interval": 0.01}, daemon=True)
        worker.start()
        try:
            path = self.fallback_dir / "main.typ"
            path.write_text("= New fallback <sec:updated>\nThe Mellin transform from a later save.\n", encoding="utf-8")
            end = time.monotonic() + 2
            while time.monotonic() < end:
                result = self.index.search("Mellin", scope="body", local=True)
                if result["totalMatches"]:
                    break
                stopped.wait(0.01)
            self.assertEqual(result["totalMatches"], 1)
            self.assertEqual(self.index.search("Plancherel", scope="body", local=True)["totalMatches"], 0)
            self.assertTrue(result["groups"][0]["hits"][0]["url"].endswith("#sec%3Aupdated"))
        finally:
            stopped.set()
            worker.join(timeout=2)
        self.assertFalse(worker.is_alive())

    def test_title_search_preserves_default_viewer_and_utf16_match_offsets(self):
        self.inventory.update_project("pde", default_viewer="pdf")
        result = self.index.search("Partial Differential", scope="all", local=True)
        self.assertEqual(len(result["groups"]), 1)
        group = result["groups"][0]
        self.assertTrue(group["titleMatch"])
        self.assertEqual(group["defaultViewer"], "pdf")
        self.assertTrue(group["url"].endswith("/p/pde/"))

        body_result = self.index.search("Sobolev", scope="body", local=True)
        self.assertIn("/d/pde-reader/#", body_result["groups"][0]["hits"][0]["url"])

        # UTF-16 surrogate pair offset check: '😀' is 2 UTF-16 code units.
        from flow_reader.services.home_search import _build_snippet
        snippet, m_start, m_len = _build_snippet("😀 alpha query omega", 8, 5)
        self.assertEqual(m_start, 9)
        self.assertEqual(m_len, 5)
        # Verify JS-style UTF-16 slicing produces exact 'query'.
        utf16_bytes = snippet.encode("utf-16-le")
        sliced = utf16_bytes[m_start * 2:(m_start + m_len) * 2].decode("utf-16-le")
        self.assertEqual(sliced, "query")


if __name__ == "__main__":
    unittest.main()
