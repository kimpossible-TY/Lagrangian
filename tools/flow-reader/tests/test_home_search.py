"""Tests for fast prose-only HomeSearchIndex and GET /api/home/search."""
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
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from flow_reader.document.sections import split_document
from flow_reader.server.home import handler_for_home
from flow_reader.services.home_account import HomeAccount
from flow_reader.services.home_search import HomeSearchIndex, extract_typst_prose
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

    def test_typst_prose_extractor_skips_code_keywords_comments_and_canvas(self):
        source = (self.fallback_dir / "main.typ").read_text(encoding="utf-8")
        passages = extract_typst_prose(source)
        combined = "\n".join(p["text"] for p in passages)
        self.assertIn("Plancherel theorem", combined)
        self.assertIn("Every Schwartz function decays rapidly", combined)
        for forbidden in ("secret_comment_token", "helper_macro", "draw.line", "paper", "#let", "#set", "#show", "#import"):
            self.assertNotIn(forbidden, combined)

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


if __name__ == "__main__":
    unittest.main()
