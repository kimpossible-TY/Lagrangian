import assert from "node:assert/strict";
import test from "node:test";
import { createReadingPosition } from "../web/features/navigation/reading-position.js";

test("an explicit return survives late layout and releases on reading input", (t) => {
  const document = Object.assign(new EventTarget(), {
    documentElement: { clientWidth: 390 },
    fonts: new EventTarget(),
  });
  let y = 0;
  let shift = 0;
  const window = Object.assign(new EventTarget(), {
    scrollBy: (_x, delta) => {
      y += delta;
      globalThis.scrollY = y;
    },
  });
  const section = {
    dataset: { readerSection: "section-0" },
    getBoundingClientRect: () => ({ top: shift - y, bottom: shift - y + 1000, height: 1000 }),
  };
  const previousGlobals = new Map();
  for (const [name, value] of Object.entries({
    document,
    window,
    scrollY: 0,
    location: { href: "https://reader/" },
    CSS: { escape: (value) => value },
  })) {
    previousGlobals.set(name, globalThis[name]);
    globalThis[name] = value;
  }
  const position = createReadingPosition(
    {
      querySelectorAll: () => [section],
      querySelector: () => section,
    },
    { readBlocks: () => [], readSection: () => "section-0" },
  );
  t.after(() => {
    position.dispose();
    for (const [name, value] of previousGlobals) globalThis[name] = value;
  });
  const origin = { section: "section-0", fraction: 0.2, url: "https://reader/" };
  assert.equal(position.hold(origin), true);
  for (const delta of [116, -190, 6]) {
    shift += delta;
    position.remember();
    assert.equal(position.capture(), origin);
    position.restore(position.capture());
    assert.equal(section.getBoundingClientRect().top + 200, 90);
  }
  shift += 30;
  document.dispatchEvent(new Event("wheel"));
  assert.notEqual(position.capture(), origin);
  assert.equal(position.capture().fraction, 0.17, "direct reading retains its current geometry");
  assert.equal(position.hold(origin), true);
  position.release();
  assert.notEqual(position.capture(), origin, "another navigation releases the return hold");
});

test("a stable block key cannot restore an anchor after its text changes", (t) => {
  const document = Object.assign(new EventTarget(), {
    documentElement: { clientWidth: 390 },
    fonts: new EventTarget(),
  });
  let y = 0;
  const window = Object.assign(new EventTarget(), {
    scrollBy: (_x, delta) => {
      y += delta;
      globalThis.scrollY = y;
    },
  });
  const block = (key, text) => ({
    nodeType: 1,
    childNodes: [{ nodeType: 3, data: text }],
    dataset: { readerKey: key },
    matches: () => false,
    hasAttribute: () => false,
    closest: () => null,
    getBoundingClientRect: () => ({ top: 150 }),
  });
  let blocks = [block("stable:1", "Changed paragraph")];
  const previousGlobals = new Map();
  for (const [name, value] of Object.entries({
    document,
    window,
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    scrollY: 0,
  })) {
    previousGlobals.set(name, globalThis[name]);
    globalThis[name] = value;
  }
  const position = createReadingPosition(
    { querySelectorAll: () => [] },
    { readBlocks: () => blocks, readSection: () => "section-0" },
  );
  t.after(() => {
    position.dispose();
    for (const [name, value] of previousGlobals) globalThis[name] = value;
  });

  const anchor = { key: "stable:1", text: "Original paragraph", offset: 0 };
  assert.equal(position.restore(anchor), false);
  assert.equal(y, 0, "changed text cannot inherit the old reading position");

  blocks = [blocks[0], block("new-key:1", "Original paragraph")];
  assert.equal(position.restore(anchor), true, "a unique text match remains a valid fallback");
  assert.equal(y, 60);
});

test("reference anchors retain their viewport-relative vertical position", (t) => {
  const document = Object.assign(new EventTarget(), {
    documentElement: { clientWidth: 390 },
    fonts: new EventTarget(),
  });
  let y = 0;
  let blockTop = 160;
  const window = Object.assign(new EventTarget(), {
    scrollBy: (_x, delta) => {
      y += delta;
      globalThis.scrollY = y;
    },
  });
  const block = {
    nodeType: 1,
    childNodes: [{ nodeType: 3, data: "Referenced passage" }],
    dataset: { readerKey: "passage:1" },
    matches: () => false,
    hasAttribute: () => false,
    closest: () => null,
    getBoundingClientRect: () => ({
      top: blockTop - y,
      bottom: blockTop - y + 400,
      height: 400,
    }),
  };
  const previousGlobals = new Map();
  for (const [name, value] of Object.entries({
    document,
    window,
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    scrollY: 0,
    location: { href: "https://reader/" },
  })) {
    previousGlobals.set(name, globalThis[name]);
    globalThis[name] = value;
  }
  const position = createReadingPosition(
    { querySelectorAll: () => [] },
    { readBlocks: () => [block], readSection: () => "section-0" },
  );
  t.after(() => {
    position.dispose();
    for (const [name, value] of previousGlobals) globalThis[name] = value;
  });

  const origin = position.capture(240);
  assert.equal(origin.viewportY, 240);
  assert.equal(origin.offset, -80);
  blockTop = 230;
  assert.equal(position.restore(origin), true);
  assert.equal(block.getBoundingClientRect().top, 160);
  assert.equal(block.getBoundingClientRect().top, origin.viewportY + origin.offset);
});

function sectionPositionFixture(t) {
  const previous = new Map();
  let y = 0;
  const document = Object.assign(new EventTarget(), {
    documentElement: { clientWidth: 800 },
    fonts: new EventTarget(),
  });
  const window = Object.assign(new EventTarget(), {
    scrollBy(_x, delta) {
      y += delta;
      globalThis.scrollY = y;
    },
  });
  for (const [name, value] of Object.entries({
    document,
    window,
    scrollY: 0,
    location: { href: "https://reader/book/" },
    CSS: { escape: (value) => value },
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
  })) {
    previous.set(name, globalThis[name]);
    globalThis[name] = value;
  }
  const sections = [],
    blocks = [];
  const position = createReadingPosition(
    {
      querySelectorAll(selector) {
        return selector === "[data-reader-section]" ? sections : [];
      },
      querySelector(selector) {
        return sections.find((node) => selector.includes(`"${node.dataset.readerSection}"`));
      },
    },
    { readBlocks: () => blocks, readSection: () => "bibliography" },
  );
  t.after(() => {
    position.dispose();
    for (const [name, value] of previous) globalThis[name] = value;
  });
  function section(id, top, height) {
    const node = {
      dataset: { readerSection: id },
      getBoundingClientRect: () => ({ top: top - y, bottom: top + height - y, height }),
    };
    sections.push(node);
    return node;
  }
  return { position, sections, blocks, section, y: () => y };
}

test("list and bottom views capture the containing or nearest positive-height section", (t) => {
  const h = sectionPositionFixture(t);
  h.section("hidden", 0, 0);
  h.section("chapter-3", -1200, 1000);
  h.section("bibliography", -100, 1000);
  h.blocks.push({ getBoundingClientRect: () => ({ top: -40, bottom: 80 }) });
  assert.deepEqual(h.position.capture(), {
    section: "bibliography",
    fraction: 0.19,
    viewportY: 90,
    url: "https://reader/book/",
  });
  assert.equal(
    h.position.capture(1300).fraction,
    1,
    "past the last block clamps to the section end",
  );
  h.blocks.length = 0;
  assert.equal(
    h.position.capture(-1500).fraction,
    0,
    "before the first section clamps to its start",
  );
  const anchor = h.position.capture();
  assert.equal(h.position.restore(anchor), true);
  assert.equal(h.y(), 0, "an unchanged fallback retains its viewport position");
  h.section("appendix", 900, 300);
  assert.equal(h.position.capture(900).section, "appendix", "a shared boundary belongs to the following section");
});

test("block anchors record a section fraction without relaxing text-match restoration", (t) => {
  const h = sectionPositionFixture(t);
  const section = h.section("bibliography", -200, 1000);
  let text = "Original list item";
  h.blocks.push({
    nodeType: 1,
    dataset: { readerKey: "item:1" },
    id: "loc-653",
    get childNodes() {
      return [{ nodeType: 3, data: text }];
    },
    matches: () => false,
    hasAttribute: () => false,
    closest: (selector) => (selector === "[data-reader-section]" ? section : null),
    getBoundingClientRect: () => ({ top: 40, bottom: 140, height: 100 }),
  });
  const anchor = h.position.capture();
  assert.equal(anchor.sectionFraction, 0.29);
  assert.equal(anchor.section, "bibliography");
  assert.equal(anchor.offset, -50);
  text = "Edited list item";
  assert.equal(
    h.position.restore(anchor),
    false,
    "only the reader update adapter may opt into fraction fallback",
  );
  assert.equal(h.y(), 0);
});
