import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { ResponsiveMath } from "../web/rendering/math/renderer.js";
import {
  shortAnnotation,
  sideAnnotations,
  popoverPosition,
  labelPosition,
  TextAnnotations,
} from "../web/rendering/annotations.js";
import { pathHits, routeConnection } from "../web/rendering/graphics/connector-routing.js";

test("adaptive layouts hide transported endnotes without removing the no-JS fallback", () => {
  const css = readFileSync(new URL("../web/reader.css", import.meta.url), "utf8");
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const hidden = rules.filter(([, , body]) => /display:\s*none\s*;/.test(body));
  const endnotes = hidden.filter(([, selector]) => selector.includes('[role="doc-endnotes"]'));
  assert.equal(endnotes.length, 1);
  assert.equal(
    endnotes[0][1].trim(),
    '#reader-document[data-annotation-layout] [role="doc-endnotes"]',
  );
});

test("math preparation retains transported endnotes and prepares projected footnote math", (t) => {
  const previous = { document: globalThis.document, NodeFilter: globalThis.NodeFilter };
  t.after(() => Object.assign(globalThis, previous));
  const element = (parentElement = null) => ({
    parentElement,
    dataset: {},
    className: "",
    closest(selector) {
      for (let node = this; node; node = node.parentElement) {
        if (
          selector
            .split(",")
            .some(
              (part) =>
                (part === '[role="doc-endnotes"]' && node.role === "doc-endnotes") ||
                (part.startsWith(".") && node.className.split(" ").includes(part.slice(1))),
            )
        )
          return node;
      }
      return null;
    },
    getAttribute: () => null,
    getAttributeNS: () => null,
    hasAttribute: () => false,
    removeAttribute() {},
    removeAttributeNS() {},
    setAttributeNS() {},
    querySelectorAll: () => [],
    cloneNode: () => ({}),
    replaceWith(view) {
      this.replacement = view;
    },
    append(node) {
      node.parentElement = this;
    },
  });
  globalThis.NodeFilter = { SHOW_TEXT: 4 };
  globalThis.document = {
    createElement: () => element(),
    createTreeWalker: () => ({ nextNode: () => null }),
  };
  const endnotes = element();
  endnotes.role = "doc-endnotes";
  const transported = element(endnotes);
  const projection = element();
  projection.className = "flow-note";
  const projected = element(projection);
  const renderer = Object.assign(Object.create(ResponsiveMath.prototype), { records: new Set() });
  renderer.prepare({ querySelectorAll: () => [transported, projected] });
  assert.equal(
    transported.replacement,
    undefined,
    "endnote math stays untouched in the transport DOM",
  );
  assert.equal(renderer.records.size, 1);
  const [record] = renderer.records;
  assert.equal(record.model.source, projected);
  assert.equal(projected.replacement.className, "flow-math-view");
  assert.equal(
    record.view.dataset.mathState,
    "native",
    "projected math enters the normal composition pipeline",
  );
  renderer.prepare({ querySelectorAll: () => [transported, projected] });
  assert.equal(renderer.records.size, 1, "repeat preparation leaves both note bodies intact");
});

test("footnote registration groups direct callout references and preserves nested hosts", () => {
  const previousDocument = globalThis.document;
  const makeNode = (tag, classes = []) => ({
    tag,
    classes,
    dataset: {},
    children: [],
    parent: null,
    append(node) {
      node.parent = this;
      this.children.push(node);
    },
    after(node) {
      this.inserted = node;
    },
    closest(selector) {
      for (let node = this; node; node = node.parent) {
        if (
          selector
            .split(",")
            .some((part) =>
              part.startsWith(".") ? node.classes.includes(part.slice(1)) : node.tag === part,
            )
        )
          return node;
      }
      return null;
    },
  });
  try {
    globalThis.document = { createElement: (tag) => makeNode(tag) };
    const callout = makeNode("div", ["flow-callout", "flow-proposition"]);
    const paragraph = makeNode("p");
    callout.append(paragraph);
    const references = [];
    for (const [host, target] of [
      [callout, "one"],
      [callout, "two"],
      [callout, "three"],
      [paragraph, "four"],
      [paragraph, "four"],
    ]) {
      const ref = makeNode("sup");
      ref.querySelector = () => ({ hash: `#${target}`, textContent: target });
      host.append(ref);
      references.push(ref);
    }
    const records = [];
    const adapter = {
      register(nodes, note, options) {
        const record = { nodes, note, ...options };
        records.push(record);
        return record;
      },
      loadFootnote() {},
    };
    TextAnnotations.prototype.prepareFootnotes.call(
      adapter,
      { querySelectorAll: () => references },
      "test",
    );
    assert.equal(records.length, 4);
    assert.deepEqual(
      callout.inserted.children.map((node) => node.dataset.footnoteTarget),
      ["one", "two", "three"],
    );
    assert.deepEqual(
      paragraph.inserted.children.map((node) => node.dataset.footnoteTarget),
      ["four"],
    );
    assert.equal(references[3].dataset.readerNote, references[4].dataset.readerNote);
    assert.equal(new Set(references.slice(0, 3).map((node) => node.dataset.readerNote)).size, 3);
  } finally {
    globalThis.document = previousDocument;
  }
});

test("short labels find free space above preceding mathematical lines", () => {
  const target = { left: 100, right: 300, top: 140 };
  const size = { width: 50, height: 20 };
  const bounds = { left: 16, right: 374, top: 30 };
  const ink = [{ left: 16, right: 374, top: 100, bottom: 130 }];
  const box = labelPosition(target, size, bounds, ink);
  assert.deepEqual(box, { left: 175, right: 225, top: 74, bottom: 94 });
  const occupied = [...ink, { left: 160, right: 240, top: 70, bottom: 95 }];
  const next = labelPosition(target, size, bounds, occupied);
  assert.ok(next.right <= 157 || next.left >= 243 || next.bottom <= 67);
  assert.ok(next.top >= bounds.top);
});

test("short labels search horizontal gaps and reject insufficient physical space", () => {
  const target = { left: 90, right: 290, top: 100 };
  const size = { width: 50, height: 20 };
  const bounds = { left: 16, right: 374, top: 60 };
  const ink = [
    { left: 16, right: 110, top: 65, bottom: 95 },
    { left: 175, right: 374, top: 65, bottom: 95 },
  ];
  const box = labelPosition(target, size, bounds, ink);
  assert.ok(box.left >= 113 && box.right <= 172);
  assert.equal(labelPosition(target, { width: 400, height: 20 }, bounds, []), null);
  assert.equal(
    labelPosition(target, size, bounds, [{ left: 16, right: 374, top: 60, bottom: 100 }]),
    null,
  );
});

test("short names count graphemes and words, while rich and explanatory notes open", () => {
  for (const name of ["kernel", "heat kernel", "경계 조건", "e\u0301".repeat(24)])
    assert.equal(shortAnnotation(name), true, name);
  for (const name of ["", "a b c d", "k".repeat(25), "An explanation of the sign."])
    assert.equal(shortAnnotation(name), false, name);
  assert.equal(shortAnnotation("kernel", true), false);
});

test("side notes need both landscape proportions and sufficient outside margin at the reading font", () => {
  const wide = { width: 1800, height: 900, margin: 288, fontSize: 18 };
  assert.equal(sideAnnotations(wide), true);
  assert.equal(sideAnnotations({ ...wide, height: 1800 }), false);
  assert.equal(sideAnnotations({ ...wide, width: 900 }), false);
  assert.equal(sideAnnotations({ ...wide, margin: 271 }), false);
  assert.equal(sideAnnotations({ width: 1280, height: 800, margin: 28, fontSize: 13 }), false);
  assert.equal(sideAnnotations({ ...wide, fontSize: 30 }), false);
  assert.equal(
    sideAnnotations({ width: 1280, height: 800, margin: 170, fontSize: 13, leftNotes: true }),
    true,
  );
  assert.equal(
    sideAnnotations({ width: 1280, height: 800, margin: 169, fontSize: 13, leftNotes: true }),
    false,
  );
});

test("popovers stay within viewport edges and use the space above or below a term", () => {
  const viewport = { top: 80, bottom: 800, left: 12, right: 378 };
  const size = { width: 300, height: 160 };
  const above = popoverPosition({ top: 400, bottom: 430, left: 20, right: 70 }, size, viewport);
  assert.equal(above.left, 12);
  assert.equal(above.top, 230);
  assert.equal(above.side, "above");
  const below = popoverPosition({ top: 85, bottom: 110, left: 330, right: 370 }, size, viewport);
  assert.equal(below.left, 78);
  assert.equal(below.top, 120);
  assert.equal(below.side, "below");
  const tall = popoverPosition(
    { top: 400, bottom: 430, left: 120, right: 200 },
    { width: 300, height: 1000 },
    viewport,
  );
  assert.ok(tall.top >= viewport.top);
  assert.ok(tall.top + tall.maxHeight <= viewport.bottom);
});

test("one outer rail uses only outside viewport margin, never narrows the body, and falls back to popovers", () => {
  const previous = [
    globalThis.document,
    globalThis.window,
    globalThis.innerHeight,
    globalThis.getComputedStyle,
    globalThis.NodeFilter,
  ];
  const style = () => {
    const values = new Map();
    return {
      getPropertyValue: (key) => values.get(key) ?? "",
      setProperty: (key, value) => values.set(key, value),
      removeProperty: (key) => values.delete(key),
    };
  };
  const classes = (...names) => {
    const values = new Set(names);
    return {
      contains: (name) => values.has(name),
      add: (name) => values.add(name),
      remove: (name) => values.delete(name),
    };
  };
  try {
    let measurements = 0;
    globalThis.NodeFilter = { SHOW_TEXT: 4 };
    globalThis.document = {
      documentElement: { clientWidth: 1800 },
      createTreeWalker: () => {
        measurements++;
        return { nextNode: () => null };
      },
    };
    globalThis.window = { getSelection: () => ({ isCollapsed: true }) };
    globalThis.innerHeight = 900;
    for (const leftNotes of [false, true]) {
      for (const { viewportWidth, outerSpace, expectedMode } of [
        { viewportWidth: 1800, outerSpace: 300, expectedMode: "side" },
        { viewportWidth: 1280, outerSpace: 40, expectedMode: "popover" },
        { viewportWidth: 1280, outerSpace: 100, expectedMode: "popover" },
      ]) {
        globalThis.document.documentElement.clientWidth = viewportWidth;
        const left = leftNotes ? outerSpace : viewportWidth - 1200 - outerSpace;
        const width = 1200;
        const article = {
          style: style(),
          classList: classes(...(leftNotes ? ["reader-paragraph-chat"] : [])),
          dataset: {},
          querySelectorAll: () => [],
          getBoundingClientRect: () => ({
            left,
            right: left + width,
            width,
            top: 50,
            bottom:
              350 +
              (parseFloat(article.style.getPropertyValue("--flow-side-bottom-clearance")) || 0),
          }),
        };
        globalThis.getComputedStyle = () => ({
          fontSize: "13px",
          paddingLeft: "36px",
          paddingRight: "36px",
        });
        const records = [220, 100, 70].map((height, index) => {
          const host = {
            style: style(),
            classList: classes(index === 1 ? "flow-callout" : "paragraph"),
            querySelector: () => null,
          };
          const source = {
            closest: () => host,
            compareDocumentPosition: (other) => (other.index < index ? 2 : 4),
            index,
          };
          const note = {
            style: style(),
            classList: classes(),
            dataset: {},
            top: 0,
            left: 0,
            getBoundingClientRect: () => ({
              top: note.top,
              bottom: note.top + height,
              height,
              left: note.left,
            }),
          };
          return {
            source,
            host,
            note,
            nodes: [source],
            reference: { textContent: "" },
            kind: "footnote",
            number: `${index + 1}`,
            anchorTop: [100, 160, 180][index],
          };
        });
        const connectedInk = [];
        const annotations = Object.assign(Object.create(TextAnnotations.prototype), {
          article,
          records: new Map(
            [records[2], records[0], records[1]].map((record) => [record.number, record]),
          ),
          sides: new Map(),
          reserved: new Map(),
          preserve: (change) => change(),
          changed() {},
          schedule() {},
          fragments: (record) => [record.source],
          rectangles: (record) => [{ top: record.anchorTop }],
          place: (note, left, top) => Object.assign(note, { left, top }),
          mode: (record, mode) => {
            record.note.dataset.noteMode = mode;
          },
          footnoteLinks: () => [],
          connect(host, group, labels, ink) {
            connectedInk.push(ink);
          },
        });
        measurements = 0;
        annotations.layout();
        assert.equal(
          article.style.getPropertyValue("--flow-article-side-inset"),
          "",
          "Side footnotes must never narrow or indent the article body",
        );
        if (expectedMode === "popover") {
          assert.equal(article.dataset.annotationLayout, "compact");
          assert.equal(measurements, 0);
          assert.equal(connectedInk.length, 0);
          assert.equal(article.style.getPropertyValue("--flow-side-bottom-clearance"), "0px");
          assert.ok(records.every((record) => record.note.dataset.noteMode === "popover"));
          continue;
        }
        assert.equal(article.dataset.annotationLayout, "side");
        assert.equal(measurements, 1);
        assert.equal(connectedInk.length, 3);
        assert.ok(connectedInk.every((ink) => ink === connectedInk[0]));
        assert.deepEqual(
          records.map((record) => record.note.top),
          [100, 336, 452],
        );
        assert.equal(article.style.getPropertyValue("--flow-side-bottom-clearance"), "172px");
        const railWidth = leftNotes ? 150 : 220;
        assert.equal(records[0].note.left, leftNotes ? left - 20 - railWidth : left + width + 20);
        assert.ok(records.every((record) => record.note.left === records[0].note.left));
        assert.ok(records[0].note.left >= 12);
        assert.ok(records[0].note.left + railWidth <= viewportWidth - 12);
        for (const { host } of records) {
          assert.equal(host.style.getPropertyValue("--flow-side-height"), "");
          assert.equal(host.style.getPropertyValue("--flow-side-width"), "");
        }
        annotations.layout();
        assert.equal(
          article.style.getPropertyValue("--flow-side-bottom-clearance"),
          "172px",
          "Clearance must not accumulate on repeated layout",
        );
        globalThis.innerHeight = 1600;
        annotations.layout();
        assert.equal(article.dataset.annotationLayout, "compact");
        assert.equal(article.style.getPropertyValue("--flow-article-side-inset"), "");
        assert.equal(article.style.getPropertyValue("--flow-side-bottom-clearance"), "0px");
        assert.ok(records.every((record) => record.note.dataset.noteMode === "popover"));
        globalThis.innerHeight = 900;
      }
    }
  } finally {
    [
      globalThis.document,
      globalThis.window,
      globalThis.innerHeight,
      globalThis.getComputedStyle,
      globalThis.NodeFilter,
    ] = previous;
  }
});

test("dense side connector still paints its path and reference dot", () => {
  const previous = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ fontSize: "13px" });
  try {
    const lines = { style: {}, innerHTML: "" };
    const host = { getBoundingClientRect: () => ({ left: 0, right: 700, top: 0, bottom: 1000 }) };
    const record = {
      note: { id: "dense", getBoundingClientRect: () => ({ top: 900, bottom: 950 }) },
      body: { getBoundingClientRect: () => ({ left: 700, right: 900, top: 900, bottom: 950 }) },
    };
    const group = { records: [record], left: 700, width: 200, leftNotes: false, lines };
    const annotations = Object.assign(Object.create(TextAnnotations.prototype), {
      sides: new Map([[host, group]]),
      place() {},
      rectangles: () => [{ left: 40, right: 60, top: 100, bottom: 110 }],
    });
    const ink = Array.from({ length: 300 }, (_, i) => ({
      left: 100 + i * 1.5,
      right: 100.5 + i * 1.5,
      top: 90 + i * 0.08,
      bottom: 90.03 + i * 0.08,
    }));
    ink.push({ left: 640, right: 642, top: 80, bottom: 140 });
    const point = { x: 62, y: 104 };
    const end = { x: 700, y: 904 };
    const points = [point, { x: 692, y: 104 }, { x: 692, y: 904 }, end];
    const localInk = ink.map((rect) => ({ ...rect, top: rect.top + 8, bottom: rect.bottom + 8 }));
    assert.equal(
      routeConnection(
        { kind: "line", points, start: { anchor: "north" }, end: { anchor: "west" } },
        localInk.concat([
          { left: 0, right: 900, top: -1000, bottom: 0 },
          { left: 0, right: 900, top: 1016, bottom: 2016 },
        ]),
        900,
        1016,
        13,
      ),
      null,
    );
    annotations.connect(host, group, [], ink);
    assert.match(lines.innerHTML, /class="flow-side-connector"/);
    assert.match(lines.innerHTML, /class="flow-side-dot"/);
    const dMatch = lines.innerHTML.match(/class="flow-side-connector"[^>]*d="([^"]+)"/);
    assert.ok(dMatch, "Connector SVG path string should be emitted");
    const routed = dMatch[1]
      .trim()
      .split(/\s+/u)
      .map((token) => {
        const [x, y] = token.slice(1).split(",").map(Number);
        return { x, y };
      });
    assert.deepEqual(routed[0], point);
    assert.deepEqual(routed.at(-1), end);
    assert.equal(
      pathHits(routed, localInk),
      false,
      "Dense side connector must avoid all local article ink instead of falling back through it",
    );
  } finally {
    globalThis.getComputedStyle = previous;
  }
});

test("side connector routes around intervening ink below host to reach displaced side note", () => {
  const previous = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ fontSize: "13px" });
  try {
    const lines = { style: {}, innerHTML: "" };
    const host = { getBoundingClientRect: () => ({ left: 0, right: 700, top: 0, bottom: 1000 }) };
    const record = {
      note: { id: "displaced", getBoundingClientRect: () => ({ top: 600, bottom: 650 }) },
      body: { getBoundingClientRect: () => ({ left: 700, right: 900, top: 600, bottom: 650 }) },
    };
    const group = { records: [record], left: 700, width: 200, leftNotes: false, lines };
    const annotations = Object.assign(Object.create(TextAnnotations.prototype), {
      sides: new Map([[host, group]]),
      place() {},
      rectangles: () => [{ left: 40, right: 60, top: 100, bottom: 110 }],
    });
    const ink = [{ left: 200, right: 560, top: 240, bottom: 320 }];
    const localInk = ink.map((rect) => ({ ...rect, top: rect.top + 8, bottom: rect.bottom + 8 }));
    annotations.connect(host, group, [], ink);
    const dMatch = lines.innerHTML.match(/class="flow-side-connector"[^>]*d="([^"]+)"/);
    assert.ok(dMatch, "Connector should route around intervening ink");
    const routed = dMatch[1]
      .trim()
      .split(/\s+/u)
      .map((token) => {
        const [x, y] = token.slice(1).split(",").map(Number);
        return { x, y };
      });
    assert.equal(pathHits(routed, localInk), false);
  } finally {
    globalThis.getComputedStyle = previous;
  }
});

test("side connector omits colliding path when no obstacle-free route exists", () => {
  const previous = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ fontSize: "13px" });
  try {
    const lines = { style: {}, innerHTML: "" };
    const host = { getBoundingClientRect: () => ({ left: 0, right: 700, top: 0, bottom: 1000 }) };
    const record = {
      note: { id: "blocked", getBoundingClientRect: () => ({ top: 500, bottom: 550 }) },
      body: { getBoundingClientRect: () => ({ left: 700, right: 900, top: 500, bottom: 550 }) },
    };
    const group = { records: [record], left: 700, width: 200, leftNotes: false, lines };
    const annotations = Object.assign(Object.create(TextAnnotations.prototype), {
      sides: new Map([[host, group]]),
      place() {},
      rectangles: () => [{ left: 40, right: 60, top: 100, bottom: 110 }],
    });
    const wall = [{ left: 200, right: 240, top: -200, bottom: 1200 }];
    annotations.connect(host, group, [], wall);
    assert.doesNotMatch(lines.innerHTML, /class="flow-side-connector"/);
    assert.match(lines.innerHTML, /class="flow-side-dot"/);
  } finally {
    globalThis.getComputedStyle = previous;
  }
});

test("table-cell and unclassed-container footnotes project onto valid hosts", () => {
  const previousDocument = globalThis.document;
  const makeNode = (tag, classes = []) => ({
    tag,
    classes,
    dataset: {},
    children: [],
    parentElement: null,
    append(node) {
      node.parentElement = this;
      this.children.push(node);
    },
    after(node) {
      this.inserted = node;
    },
    closest(selector) {
      for (let node = this; node; node = node.parentElement) {
        if (
          selector
            .split(",")
            .some((part) =>
              part.startsWith(".") ? node.classes.includes(part.slice(1)) : node.tag === part,
            )
        )
          return node;
      }
      return null;
    },
  });
  try {
    globalThis.document = { createElement: (tag) => makeNode(tag) };
    const body = makeNode("body");
    const table = makeNode("table");
    const tbody = makeNode("tbody");
    const tr = makeNode("tr");
    const td = makeNode("td");
    const custom = makeNode("div", ["custom-wrapper"]);
    body.append(table);
    table.append(tbody);
    tbody.append(tr);
    tr.append(td);
    body.append(custom);

    const tableRef = makeNode("sup");
    tableRef.querySelector = () => ({ hash: "#loc-table", textContent: "1" });
    td.append(tableRef);

    const customRef = makeNode("sup");
    customRef.querySelector = () => ({ hash: "#loc-custom", textContent: "2" });
    custom.append(customRef);

    const directRef = makeNode("sup");
    directRef.querySelector = () => ({ hash: "#loc-direct", textContent: "3" });
    body.append(directRef);

    const records = [];
    const adapter = {
      register(nodes, note, options) {
        const record = { nodes, note, ...options };
        records.push(record);
        return record;
      },
      loadFootnote() {},
    };
    TextAnnotations.prototype.prepareFootnotes.call(
      adapter,
      Object.assign(body, { querySelectorAll: () => [tableRef, customRef, directRef] }),
      "table-test",
    );
    assert.equal(records.length, 3);
    assert.equal(td.inserted, undefined, "Notes must not be inserted as siblings inside <tr>");
    assert.deepEqual(
      table.inserted?.children.map((node) => node.dataset.footnoteTarget),
      ["loc-table"],
    );
    assert.deepEqual(
      custom.inserted?.children.map((node) => node.dataset.footnoteTarget),
      ["loc-custom"],
    );
    assert.ok(
      body.children.some(
        (child) =>
          child.className === "flow-notes" &&
          child.children.some((node) => node.dataset.footnoteTarget === "loc-direct"),
      ),
    );
  } finally {
    globalThis.document = previousDocument;
  }
});
