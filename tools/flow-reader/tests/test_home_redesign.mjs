import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { sanitizeProjectName, statusCategory, statusLabel } from "../web/home/icons.js";
import { filterTitleMatches, highlightSegments, mergeSearchResults } from "../web/home/search.js";
import { Quadtree, computeClusterLayout, convexHull, nodeRadius } from "../web/home/graph.js";

test("index.html removes legacy heading, inline search, bottom refresh, and Paged wording", () => {
  const html = readFileSync(new URL("../web/home/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /id="documents-title"/);
  assert.doesNotMatch(html, /id="document-search"/);
  assert.doesNotMatch(html, /id="refresh"/);
  assert.doesNotMatch(html, /상태 새로고침/);
  assert.doesNotMatch(html, /Paged\s+(Viewer|Reader)/i);
  assert.match(html, /id="search-open"/);
  assert.match(html, /id="graph-open"/);
  assert.match(html, /id="settings-open"/);
  assert.match(html, /id="pull-refresh"/);
  assert.match(html, /id="search-overlay"/);
  assert.match(html, /id="graph-view"/);
  assert.match(html, /Typst 함수 제외 · 순수 본문 검색/);
});

test("sanitizeProjectName strips legacy Typst always preview prefixes", () => {
  assert.equal(
    sanitizeProjectName("Typst always preview · Partial Differential Equations"),
    "Partial Differential Equations",
  );
  assert.equal(sanitizeProjectName("typst-always-preview - Ewald Summation"), "Ewald Summation");
  assert.equal(sanitizeProjectName("Fourier Analysis"), "Fourier Analysis");
});

test("statusCategory maps compiling, ready, and warning states cleanly", () => {
  assert.equal(statusCategory("ready"), "ready");
  assert.equal(statusCategory("compiling"), "compiling");
  assert.equal(statusCategory("starting"), "compiling");
  assert.equal(statusCategory("stale"), "warning");
  assert.equal(statusCategory("error"), "warning");
  assert.equal(statusLabel("ready"), "준비 완료");
});

test("search helpers filter titles, merge remote hits, and highlight matches", () => {
  const docs = [
    {
      id: "pde",
      name: "Typst always preview · Partial Differential Equations",
      state: "ready",
      defaultViewer: "html",
      variants: [
        { kind: "html", url: "https://example.test/d/pde/" },
        { kind: "paged", url: "https://example.test/p/pde/" },
      ],
    },
    {
      id: "fourier",
      name: "Fourier Analysis",
      state: "ready",
      variants: [{ kind: "html", url: "https://example.test/d/fourier/" }],
    },
  ];
  const titleHits = filterTitleMatches(docs, "partial");
  assert.equal(titleHits.length, 1);
  assert.equal(titleHits[0].name, "Partial Differential Equations");
  assert.equal(titleHits[0].url, "https://example.test/d/pde/");

  const merged = mergeSearchResults(
    titleHits,
    [
      {
        id: "fourier",
        name: "Fourier Analysis",
        url: "https://example.test/d/fourier/",
        hits: [
          {
            section: "3.2 L² Theory",
            snippet: "The partial sum converges in L2 norm.",
            matchStart: 4,
            matchLength: 7,
            url: "https://example.test/d/fourier/#p-12",
          },
        ],
      },
    ],
    "all",
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[1].hits.length, 1);

  const bodyOnly = mergeSearchResults(titleHits, [merged[1]], "body");
  assert.equal(bodyOnly.length, 1);
  assert.equal(bodyOnly[0].id, "fourier");

  const segs = highlightSegments("The partial sum", "partial", 4, 7);
  assert.deepEqual(segs, [
    { text: "The ", mark: false },
    { text: "partial", mark: true },
    { text: " sum", mark: false },
  ]);
});

test("graph layout computes areas, logarithmic node radii, hulls, and quadtree queries", () => {
  assert.ok(nodeRadius(10) > nodeRadius(1));
  assert.ok(nodeRadius(1) > nodeRadius(0));

  const hull = convexHull([
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 5, y: 5 },
    { x: 10, y: 10 },
    { x: 0, y: 10 },
  ]);
  assert.equal(hull.length, 4);

  const qt = new Quadtree({ x: -100, y: -100, w: 200, h: 200 }, 2);
  qt.insert({ id: "n1", x: 10, y: 10, r: 5 });
  qt.insert({ id: "n2", x: -50, y: -50, r: 5 });
  qt.insert({ id: "n3", x: 14, y: 12, r: 5 });
  const near = qt.queryCircle(11, 11, 8);
  assert.equal(near.length, 2);

  const layout = computeClusterLayout({
    areas: [
      { id: "pde", name: "Typst always preview · PDE", url: "/d/pde/", pdfUrl: "/p/pde/" },
      { id: "fa", name: "Fourier Analysis", url: "/d/fa/", pdfUrl: "/p/fa/" },
    ],
    nodes: [
      { id: "pde:thm1", areaId: "pde", label: "thm1", title: "Theorem 1.1", kind: "Theorem", inDegree: 5 },
      { id: "pde:eq1", areaId: "pde", label: "eq1", title: "Equation (1.2)", kind: "Equation", inDegree: 1 },
      { id: "fa:def1", areaId: "fa", label: "def1", title: "Definition 2.1", kind: "Definition", inDegree: 3 },
    ],
    edges: [
      { source: "pde:eq1", target: "pde:thm1", kind: "internal" },
      { source: "pde:thm1", target: "fa:def1", kind: "cross" },
    ],
  });
  assert.equal(layout.areas[0].name, "PDE");
  assert.equal(layout.nodes.length, 3);
  assert.equal(layout.edges.length, 2);
  assert.equal(layout.nodeById.get("pde:thm1").hasCrossEdge, true);
  assert.equal(layout.nodeById.get("pde:eq1").hasCrossEdge, false);
});
