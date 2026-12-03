import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { sanitizeProjectName, statusCategory, statusLabel } from "../web/home/icons.js";
import {
  filterTitleMatches,
  highlightSegments,
  initSearchOverlay,
  mergeSearchResults,
} from "../web/home/search.js";
import {
  Quadtree,
  computeClusterLayout,
  convexHull,
  initGraphView,
  nodeRadius,
} from "../web/home/graph.js";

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

test("graph gives project citations endpoints even without labeled nodes", () => {
  const layout = computeClusterLayout({
    areas: [{ id: "pde" }, { id: "fourier" }],
    projectEdges: [
      { source: "pde", target: "fourier", count: 3 },
      { source: "pde", target: "not-mounted", count: 2 },
    ],
  });
  assert.equal(layout.nodes.length, 0);
  assert.equal(layout.projectEdges.length, 1);
  assert.equal(layout.projectEdges[0].count, 3);
  assert.equal(layout.projectEdges[0].sourceArea, layout.areaById.get("pde"));
  assert.equal(layout.projectEdges[0].targetArea, layout.areaById.get("fourier"));
});

test("a prose citation connects the target block and validates its project", () => {
  const layout = computeClusterLayout({
    areas: [{ id: "pde" }, { id: "fourier" }],
    nodes: [{ id: "plancherel", areaId: "fourier", inDegree: 2 }],
    projectEdges: [
      { source: "pde", target: "fourier", count: 2, targetNodeId: "plancherel" },
      { source: "fourier", target: "pde", count: 1, targetNodeId: "plancherel" },
    ],
  });
  assert.equal(layout.projectEdges.length, 1);
  const [edge] = layout.projectEdges;
  assert.equal(edge.sourceNode, undefined);
  assert.equal(edge.targetNode, layout.nodeById.get("plancherel"));
  assert.equal(edge.targetNode.degree, 1);
  assert.equal(edge.targetNode.hasCrossEdge, true);
});

test("search merge preserves defaultViewer pdf title URL while body hits keep HTML anchors", () => {
  const docs = [
    {
      id: "pde",
      name: "Partial Differential Equations",
      state: "ready",
      defaultViewer: "pdf",
      variants: [
        { kind: "html", url: "https://example.test/d/pde/" },
        { kind: "paged", url: "https://example.test/p/pde/" },
      ],
    },
  ];
  const titleHits = filterTitleMatches(docs, "partial");
  assert.equal(titleHits[0].url, "https://example.test/p/pde/");

  const mergedAll = mergeSearchResults(
    titleHits,
    [
      {
        id: "pde",
        name: "Partial Differential Equations",
        url: "https://example.test/d/pde/",
        pdfUrl: "https://example.test/p/pde/",
        titleMatch: true,
        hits: [
          {
            section: "1.1 Wave Equation",
            snippet: "partial derivatives in space and time",
            matchStart: 0,
            matchLength: 7,
            url: "https://example.test/d/pde/#p-1",
          },
        ],
      },
    ],
    "all",
    docs,
  );
  assert.equal(mergedAll[0].url, "https://example.test/p/pde/");
  assert.equal(mergedAll[0].hits[0].url, "https://example.test/d/pde/#p-1");

  const mergedBody = mergeSearchResults([], mergedAll.map((g) => ({ ...g, url: "https://example.test/d/pde/" })), "body", docs);
  assert.equal(mergedBody[0].url, "https://example.test/p/pde/");
  assert.equal(mergedBody[0].hits[0].url, "https://example.test/d/pde/#p-1");
});

test("highlightSegments uses the API's UTF-16 offsets and falls back for titles", () => {
  const text = "😀 alpha query omega";
  const expected = [
    { text: "😀 alpha ", mark: false },
    { text: "query", mark: true },
    { text: " omega", mark: false },
  ];
  assert.deepEqual(highlightSegments(text, "query", 9, 5), expected);
  assert.deepEqual(highlightSegments(text, "query"), expected);
  assert.deepEqual(highlightSegments(text, "query", 1, 1), expected);
  assert.deepEqual(highlightSegments("😀 Straße", "STRASSE", 3, 6), [
    { text: "😀 ", mark: false },
    { text: "Straße", mark: true },
  ]);
  assert.deepEqual(highlightSegments("ß", "ss", 0, 1), [{ text: "ß", mark: true }]);
});

test("search overlay immediately clears stale remote hits on input change during debounce", async (t) => {
  class MiniEl extends EventTarget {
    constructor(tag = "div") {
      super();
      this.localName = tag;
      this.children = [];
      this.dataset = {};
      this.value = "";
      this.hidden = false;
      this.classList = { toggle() {} };
    }
    append(...kids) {
      this.children.push(...kids);
    }
    replaceChildren(...kids) {
      this.children = [...kids];
    }
    setAttribute(k, v) {
      this[k] = v;
    }
    querySelectorAll() {
      return [];
    }
  }
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origFetch = globalThis.fetch;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new MiniEl(tag),
    createTextNode: (text) => ({ textContent: text }),
  };
  globalThis.window = new EventTarget();
  let fetchCount = 0;
  globalThis.fetch = async (url) => {
    fetchCount++;
    return {
      ok: true,
      json: async () => ({
        elapsedMs: 1.2,
        groups: url.includes("q=alpha")
          ? [
              {
                id: "doc1",
                name: "Doc One",
                url: "https://example.test/d/doc1/",
                hits: [{ section: "1", snippet: "alpha hit", url: "https://example.test/d/doc1/#1" }],
              },
            ]
          : [],
      }),
    };
  };
  const overlay = new MiniEl("div");
  const input = new MiniEl("input");
  const results = new MiniEl("div");
  const status = new MiniEl("p");
  const elapsed = new MiniEl("span");
  const ctrl = initSearchOverlay({
    overlay,
    input,
    resultsContainer: results,
    statusEl: status,
    elapsedEl: elapsed,
    getDocuments: () => [],
  });
  t.after(() => {
    ctrl.dispose();
    globalThis.document = origDoc;
    globalThis.window = origWin;
    globalThis.fetch = origFetch;
  });

  ctrl.open();
  input.value = "alpha";
  input.dispatchEvent(new Event("input"));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(fetchCount, 1);
  assert.equal(results.children.length, 1);

  // Immediately after changing input (before 80ms debounce fires), stale remote results must be gone!
  input.value = "beta";
  input.dispatchEvent(new Event("input"));
  assert.equal(results.children.length, 0);
  assert.equal(elapsed.textContent, "");
});

test("graph view ignores stale late fetch responses after close and reopen", async (t) => {
  class MiniEl extends EventTarget {
    constructor(tag = "div") {
      super();
      this.localName = tag;
      this.children = [];
      this.dataset = {};
      this.style = {};
      this.hidden = true;
      this.classList = { toggle() {}, add() {}, remove() {} };
    }
    setAttribute(k, v) {
      this[k] = v;
    }
    replaceChildren(...kids) {
      this.children = [...kids];
    }
    getBoundingClientRect() {
      return { width: 800, height: 600, left: 0, top: 0 };
    }
    getContext() {
      return null;
    }
  }
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origFetch = globalThis.fetch;
  const origLoc = globalThis.location;
  const origHist = globalThis.history;
  globalThis.document = { documentElement: new MiniEl("html") };
  globalThis.window = Object.assign(new EventTarget(), {
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  });
  globalThis.location = { hash: "", pathname: "/", search: "" };
  globalThis.history = { pushState() {}, replaceState() {} };

  const resolvers = [];
  globalThis.fetch = () =>
    new Promise((resolve) => {
      resolvers.push(resolve);
    });
  const section = new MiniEl("section");
  const canvas = new MiniEl("canvas");
  const stats = new MiniEl("span");
  const status = new MiniEl("p");
  const graph = initGraphView({ section, canvas, statsEl: stats, statusEl: status });
  t.after(() => {
    graph.dispose();
    globalThis.document = origDoc;
    globalThis.window = origWin;
    globalThis.fetch = origFetch;
    globalThis.location = origLoc;
    globalThis.history = origHist;
  });

  // Open #1 -> close -> Open #2
  graph.open();
  graph.close();
  graph.open();
  assert.equal(resolvers.length, 2);

  // Resolve #2 first (fresh data: 2 areas, 2 nodes)
  resolvers[1]({
    ok: true,
    json: async () => ({
      areas: [
        { id: "a", name: "Area A" },
        { id: "b", name: "Area B" },
      ],
      nodes: [
        { id: "a:1", areaId: "a", label: "1", title: "Fresh 1", inDegree: 1 },
        { id: "b:1", areaId: "b", label: "1", title: "Fresh 2", inDegree: 1 },
      ],
      edges: [],
    }),
  });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(stats.textContent, "영역 2 · 블록 2 · 교차 인용 0");

  // Now resolve stale #1 late (1 area, 0 nodes) — MUST NOT overwrite #2!
  resolvers[0]({
    ok: true,
    json: async () => ({
      areas: [{ id: "stale", name: "Stale" }],
      nodes: [],
      edges: [],
    }),
  });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(stats.textContent, "영역 2 · 블록 2 · 교차 인용 0");
});

test("home.css renders a static dashed ring for compiling glyph under prefers-reduced-motion", () => {
  const css = readFileSync(new URL("../web/home/home.css", import.meta.url), "utf8");
  const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(reduced, /\.status-orbital-track\s*\{[^}]*stroke-dasharray:/);
  assert.match(reduced, /\.status-orbital-arc\s*\{[^}]*display:\s*none;/);
});

test("Quadtree.queryCircle hits large-radius nodes across quadrant boundaries", () => {
  const qt = new Quadtree({ x: 0, y: 0, w: 100, h: 100 }, 1);
  // Insert two nodes to force subdivision at x=50, y=50
  qt.insert({ id: "small", x: 10, y: 10, r: 4 });
  qt.insert({ id: "hub", x: 54, y: 54, r: 16 });
  // Click at (47, 54) in left quadrant with tiny zoomed-in radius 1 -> distance to hub is 7 <= 1 + 16!
  const hits = qt.queryCircle(47, 54, 1);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, "hub");
});

test("graph view handles direct /graph load, close URL normalization, and popstate", async (t) => {
  class MiniEl extends EventTarget {
    constructor(tag = "div") {
      super();
      this.localName = tag;
      this.children = [];
      this.dataset = {};
      this.style = {};
      this.hidden = true;
      this.classList = { toggle() {}, add() {}, remove() {} };
    }
    setAttribute(k, v) {
      this[k] = v;
    }
    replaceChildren(...kids) {
      this.children = [...kids];
    }
    getBoundingClientRect() {
      return { width: 800, height: 600, left: 0, top: 0 };
    }
    getContext() {
      return null;
    }
  }
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origFetch = globalThis.fetch;
  const origLoc = globalThis.location;
  const origHist = globalThis.history;

  const pushed = [];
  const replaced = [];
  globalThis.document = { documentElement: new MiniEl("html") };
  globalThis.window = Object.assign(new EventTarget(), {
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  });
  globalThis.location = { hash: "", pathname: "/graph", search: "?from=home" };
  globalThis.history = {
    pushState(_s, _t, url) {
      pushed.push(url);
    },
    replaceState(_s, _t, url) {
      replaced.push(url);
      if (url.startsWith("/")) {
        const [p, q] = url.split("?");
        globalThis.location.pathname = p;
        globalThis.location.search = q ? `?${q}` : "";
      }
    },
  };
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ areas: [], nodes: [], edges: [] }),
  });

  const section = new MiniEl("section");
  const canvas = new MiniEl("canvas");
  let capture = null;
  const releases = [];
  canvas.setPointerCapture = (pointerId) => { capture = pointerId; };
  canvas.hasPointerCapture = (pointerId) => capture === pointerId;
  canvas.releasePointerCapture = (pointerId) => {
    releases.push(pointerId);
    capture = null;
  };
  let inspectorRenders = 0;
  const inspectorEl = { replaceChildren() { inspectorRenders++; } };
  const graph = initGraphView({ section, canvas, inspectorEl });
  t.after(() => {
    graph.dispose();
    globalThis.document = origDoc;
    globalThis.window = origWin;
    globalThis.fetch = origFetch;
    globalThis.location = origLoc;
    globalThis.history = origHist;
  });

  // Direct /graph load must open immediately without pushing #graph
  assert.equal(graph.isOpen(), true);
  assert.deepEqual(pushed, []);

  const pointer = (type, pointerId) =>
    canvas.dispatchEvent(Object.assign(new Event(type), { pointerId, clientX: 10, clientY: 10 }));
  pointer("pointerdown", 1);
  capture = null;
  pointer("pointercancel", 1);
  pointer("pointerup", 1);
  assert.equal(inspectorRenders, 0);
  assert.deepEqual(releases, []);
  pointer("pointerdown", 2);
  pointer("pointerup", 2);
  assert.equal(inspectorRenders, 1);
  assert.deepEqual(releases, [2]);

  // Closing from /graph?from=home normalizes to /?from=home
  graph.close();
  assert.equal(graph.isOpen(), false);
  assert.deepEqual(replaced, ["/?from=home"]);

  // Popstate back to /graph reopens, popstate to / closes
  globalThis.location.pathname = "/graph";
  globalThis.window.dispatchEvent(new Event("popstate"));
  assert.equal(graph.isOpen(), true);
  globalThis.location.pathname = "/";
  globalThis.window.dispatchEvent(new Event("popstate"));
  assert.equal(graph.isOpen(), false);
});
