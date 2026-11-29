import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { ReaderRecovery, sameSnapshot, sameSession } from "../web/features/session/recovery.js";
import {
  ReaderTransport,
  ScrollBurstDebounce,
  LatestRequestCoordinator,
} from "../web/features/session/transport.js";
import { OfflineReader } from "../web/features/session/offline.js";
import {
  ContinuousSections,
  sectionCacheKey,
  sectionCacheLimit,
  cacheSection,
  reusableSectionSlice,
} from "../web/features/session/continuous-sections.js";
import { OfflineSnapshots, runOfflineWorker } from "../web/features/session/offline-worker.js";
import { MathDecorations } from "../web/rendering/math/decorations.js";
import { GraphicalAnnotations } from "../web/rendering/graphics/annotations.js";
import { AdaptiveCanvases } from "../web/rendering/graphics/canvases.js";

function globalValue(t, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  });
}

const flush = async () => {
  for (let i = 0; i < 16; i++) await Promise.resolve();
};
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function recoveryHarness(refresh, events = true) {
  const sources = [];
  class Events {
    constructor(path) {
      this.path = path;
      this.eventListeners = new Map();
      sources.push(this);
    }
    addEventListener(type, handler) {
      const list = this.eventListeners.get(type) ?? [];
      list.push(handler);
      this.eventListeners.set(type, list);
    }
    emit(type, payload = {}) {
      for (const handler of this.eventListeners.get(type) ?? []) handler(payload);
    }
    close() {
      this.closed = true;
    }
    open() {
      this.onopen();
    }
    push(state) {
      this.onmessage({ data: JSON.stringify(state) });
    }
  }
  const view = new EventTarget();
  const page = Object.assign(new EventTarget(), { hidden: false });
  const network = { onLine: true };
  const timers = new Map();
  let next = 0;
  const recovery = new ReaderRecovery({
    refresh,
    disconnected() {},
    window: view,
    document: page,
    navigator: network,
    ...(events ? { eventsPath: "api/events", EventSource: Events } : {}),
    schedule(action, delay) {
      timers.set(++next, { action, delay });
      return next;
    },
    cancel(id) {
      timers.delete(id);
    },
  });
  return {
    recovery,
    view,
    page,
    network,
    timers,
    sources,
    delay: () => [...timers.values()][0]?.delay,
    tick() {
      const [id, timer] = timers.entries().next().value;
      timers.delete(id);
      return timer.action();
    },
  };
}

test("SSE pushes dispatch immediately, reject malformed JSON and coalesce to the latest state", async () => {
  const first = deferred();
  const received = [];
  const h = recoveryHarness(async (_signal, _current, state) => {
    received.push(state);
    if (received.length === 1) await first.promise;
  });
  h.recovery.request();
  const polling = h.tick();
  const source = h.sources[0];
  assert.equal(source.path, "api/events");
  source.open();
  source.onmessage({ data: "{" });
  source.onmessage({ data: "null" });
  source.onmessage({ data: "[]" });
  source.push({ revision: "one" });
  source.push({ revision: "two" });
  first.resolve();
  await polling;
  assert.equal(h.delay(), 0);
  await h.tick();
  assert.deepEqual(received, [undefined, { revision: "two" }]);
  assert.equal(h.timers.size, 0, "Healthy SSE suppresses the poll loop");
  source.push({ revision: "three" });
  assert.deepEqual(received.at(-1), { revision: "three" }, "No polling timer or HTTP round trip");
  await flush();
  assert.equal(h.timers.size, 0);
  h.recovery.dispose();
});

test("SSE lifetime follows visibility, online, pagehide and disposal; stale callbacks stay inert", async () => {
  let calls = 0;
  const h = recoveryHarness(async () => calls++);
  h.recovery.request();
  await h.tick();
  for (const reason of ["hidden", "offline", "pagehide"]) {
    const source = h.sources.at(-1);
    source.open();
    if (reason === "hidden") {
      h.page.hidden = true;
      h.page.dispatchEvent(new Event("visibilitychange"));
    } else if (reason === "offline") {
      h.network.onLine = false;
      h.view.dispatchEvent(new Event("offline"));
    } else h.view.dispatchEvent(new Event("pagehide"));
    assert.equal(source.closed, true);
    const before = calls;
    source.push({ revision: "stale" });
    source.open();
    source.onerror();
    h.recovery.request();
    assert.equal(calls, before);
    assert.equal(h.timers.size, 0);
    if (reason === "hidden") {
      h.page.hidden = false;
      h.page.dispatchEvent(new Event("visibilitychange"));
    } else if (reason === "offline") {
      h.network.onLine = true;
      h.view.dispatchEvent(new Event("online"));
    } else h.view.dispatchEvent(new Event("pageshow"));
    await h.tick();
  }
  const source = h.sources.at(-1);
  h.recovery.dispose();
  assert.equal(source.closed, true);
  h.view.dispatchEvent(new Event("online"));
  source.push({ revision: "disposed" });
  assert.equal(h.timers.size, 0);
});

test("SSE errors immediately fall back to bounded polling; unsupported streams respect cooldown", async (t) => {
  let now = 1000,
    failed = false;
  t.mock.method(Date, "now", () => now);
  const h = recoveryHarness(async () => {
    if (failed) throw Error("offline");
  });
  h.recovery.request();
  await h.tick();
  h.sources[0].open();
  h.sources[0].onerror();
  assert.equal(h.sources[0].closed, true);
  assert.equal(h.delay(), 0);
  failed = true;
  for (const delay of [6000, 12000, 24000, 30000, 30000]) {
    await h.tick();
    assert.equal(h.delay(), delay);
  }
  assert.equal(h.sources.length, 1, "Failed polls do not reconnect SSE");
  failed = false;
  await h.tick();
  assert.equal(h.delay(), 3000);
  assert.equal(h.sources.length, 1);
  now += 6000;
  await h.tick();
  assert.equal(h.sources.length, 2);
  h.sources[1].onerror();
  await h.tick();
  assert.equal(h.sources.length, 2, "404-style errors never reconnect immediately");
  h.view.dispatchEvent(new Event("online"));
  await h.tick();
  assert.equal(h.sources.length, 3, "An explicit wake can reconnect");
  h.recovery.dispose();
  const legacy = recoveryHarness(async () => {}, false);
  legacy.recovery.request();
  await legacy.tick();
  assert.equal(legacy.delay(), 3000);
  legacy.recovery.dispose();
});

test("missing or throwing EventSource retains a single polling timer", async (t) => {
  globalValue(t, "EventSource", undefined);
  const h = recoveryHarness(async () => {}, false);
  h.recovery.eventsPath = "api/events";
  h.recovery.request();
  await h.tick();
  assert.equal(h.delay(), 3000);
  h.recovery.Events = class {
    constructor() {
      throw Error("unsupported");
    }
  };
  await h.tick();
  assert.equal(h.timers.size, 1);
  assert.equal(h.delay(), 3000);
  h.recovery.dispose();
});

test("SSE server rotation reconnects cleanly without failure backoff or polling fallback", async () => {
  const h = recoveryHarness(async () => {});
  h.recovery.request();
  await h.tick();
  for (let cycle = 0; cycle < 10; cycle++) {
    const source = h.sources.at(-1);
    source.open();
    source.emit("rotate");
    assert.equal(source.closed, true);
    assert.equal(h.recovery.eventsFailures, 0);
    assert.equal(h.recovery.eventsRetryAt, 0);
    assert.equal(h.sources.length, cycle + 2);
    assert.equal(h.timers.size, 0);
  }
  const latest = h.sources.at(-1);
  latest.open();
  await flush();
  assert.equal(h.timers.size, 0, "Rotation cycles must never fall back to polling");
  // A transient error followed by a successful reconnect resets SSE failure counters.
  latest.onerror();
  assert.equal(h.recovery.eventsFailures, 1);
  assert.ok(h.recovery.eventsRetryAt > 0);
  const recovered = h.recovery;
  recovered.eventsRetryAt = 0;
  recovered.connectEvents();
  const replacement = h.sources.at(-1);
  replacement.open();
  assert.equal(recovered.eventsFailures, 0);
  assert.equal(recovered.eventsRetryAt, 0);
  h.recovery.dispose();
});

function sectionNode(id, mutations) {
  return {
    dataset: { readerSection: id },
    style: { removeProperty() {} },
    firstElementChild: {},
    replaceChildren() {
      mutations.push(id);
    },
    removeAttribute() {},
  };
}
function continuousHarness(count = 6, concurrency = 4) {
  const mutations = [],
    anchors = [],
    waiting = new Map();
  let active = 0,
    peak = 0;
  const stream = Object.create(ContinuousSections.prototype);
  const sections = Array.from({ length: count + 2 }, (_, i) => ({ id: String(i) }));
  Object.assign(stream, {
    generation: 1,
    first: 1,
    last: count,
    concurrency,
    manifest: { documentID: "book", revision: "r1", sections },
    controller: new AbortController(),
    retry: {},
    entries: new Map(
      Array.from({ length: count }, (_, i) => [
        i + 1,
        {
          index: i + 1,
          ready: false,
          retryAt: 0,
          node: sectionNode(String(i + 1), mutations),
        },
      ]),
    ),
    available: () => true,
    near: () => true,
    prepare: (html) => html,
    anchor() {
      anchors.push("capture");
      return anchors.length;
    },
    changed() {
      anchors.push("changed");
    },
    restore() {
      anchors.push("restore");
    },
    before: {
      after() {
        mutations.push("before");
      },
    },
    after: {
      before() {
        mutations.push("after");
      },
    },
    observer: { observe() {} },
    updateBoundaries() {},
    park() {},
    schedule() {},
    create: (index) => ({ node: { index } }),
    fetchSection(_manifest, id) {
      active++;
      peak = Math.max(active, peak);
      const value = deferred();
      waiting.set(id, value);
      return value.promise.finally(() => active--);
    },
  });
  return { stream, mutations, anchors, waiting, peak: () => peak };
}

test("continuous prefetch downloads with a bound, then restores in order before contiguous edges", async () => {
  const h = continuousHarness();
  const result = h.stream.pump();
  assert.equal(h.waiting.size, 4);
  for (const id of ["4", "3", "2", "1"]) h.waiting.get(id).resolve(id);
  await flush();
  assert.equal(h.waiting.size, 8, "Both edges download alongside remaining restorations");
  for (const id of ["7", "0", "6", "5"]) h.waiting.get(id).resolve(id);
  await result;
  assert.equal(h.peak(), 4);
  assert.deepEqual(h.mutations, ["1", "2", "3", "4", "5", "6", "before", "after"]);
  assert.deepEqual(
    h.anchors,
    Array.from({ length: 8 }, () => ["capture", "changed", "restore"]).flat(),
  );
  assert.equal(h.stream.first, 0);
  assert.equal(h.stream.last, 7);
});

test("generation replacement prevents queued downloads and all old DOM mutations", async () => {
  const h = continuousHarness();
  const result = h.stream.pump();
  h.stream.generation++;
  for (const value of h.waiting.values()) value.resolve("obsolete");
  await result;
  assert.equal(h.waiting.size, 4);
  assert.deepEqual(h.mutations, []);
  assert.equal(h.stream.entries.get(1).ready, false);
});

test("continuous fetch failures retain exact automatic retry text and five-second backoff", async () => {
  const h = continuousHarness(1);
  const result = h.stream.pump();
  for (const value of h.waiting.values()) value.reject(Error("offline"));
  await result;
  const fallback = "내용을 불러오지 못했습니다. 연결 후 자동으로 다시 시도합니다.";
  assert.equal(h.stream.after.textContent, fallback);
  assert.equal(h.stream.entries.get(1).node.firstElementChild.textContent, fallback);
  assert.ok(h.stream.retry.after >= Date.now() + 4900);
  assert.ok(h.stream.entries.get(1).retryAt >= Date.now() + 4900);
  await h.stream.pump();
  assert.equal(h.waiting.size, 3);
});

class MemoryCaches {
  stores = new Map();
  async open(name) {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    const store = this.stores.get(name);
    return {
      put: async (key, value) => store.set(typeof key === "string" ? key : key.url, value.clone()),
      match: async (key) => store.get(typeof key === "string" ? key : key.url)?.clone(),
    };
  }
  async keys() {
    return [...this.stores.keys()];
  }
  async delete(name) {
    return this.stores.delete(name);
  }
}
const base = "https://reader.test/book/";
function offlineHarness(concurrency = 4) {
  const caches = new MemoryCaches(),
    waiting = [];
  let revision = "r1",
    nonce = 0,
    active = 0,
    peak = 0,
    controlled = false;
  let changeToken;
  let resources = Array.from({ length: 9 }, (_, i) => `api/sections/${i}?revision=r2`);
  const snapshots = new OfflineSnapshots({
    base,
    prefix: "test:",
    caches,
    concurrency,
    nonce: () => String(++nonce),
    async fetch(url, { signal } = {}) {
      if (url === base + "api/offline")
        return Response.json({
          state: { documentID: "book", revision, service: { pid: 1 }, changeToken },
          manifest: { documentID: "book", revision, lastChange: { token: changeToken } },
          resources,
        });
      if (!controlled) return new Response(url);
      active++;
      peak = Math.max(peak, active);
      const value = deferred();
      waiting.push({ ...value, signal, url });
      signal.addEventListener(
        "abort",
        () => value.reject(new DOMException("Aborted", "AbortError")),
        { once: true },
      );
      try {
        return await value.promise;
      } finally {
        active--;
      }
    },
  });
  return {
    snapshots,
    caches,
    waiting,
    peak: () => peak,
    active: () => active,
    next() {
      revision = "r2";
      controlled = true;
    },
    revision(value) {
      revision = value;
    },
    changeToken(value) {
      changeToken = value;
    },
    resources(value) {
      resources = value;
    },
  };
}

test("offline save downloads in parallel within its bound and publishes only the complete revision", async () => {
  const h = offlineHarness(3);
  await h.snapshots.save();
  const pointer = await h.snapshots.pointer();
  h.next();
  const result = h.snapshots.save();
  await flush();
  assert.equal(h.waiting.length, 3);
  assert.deepEqual(await h.snapshots.pointer(), pointer);
  for (let start = 0; start < 9; start += 3) {
    for (const item of h.waiting.slice(start, start + 3)) item.resolve(new Response(item.url));
    await flush();
  }
  await result;
  assert.equal(h.peak(), 3);
  assert.equal(h.active(), 0);
  assert.notDeepEqual(await h.snapshots.pointer(), pointer);
  assert.ok(await h.snapshots.match(base + "api/sections/8?revision=r2"));
});

test("failed parallel offline download aborts peers, stops queued work and preserves pointer atomicity", async () => {
  const h = offlineHarness();
  await h.snapshots.save();
  const pointer = await h.snapshots.pointer();
  h.next();
  const result = h.snapshots.save();
  const rejected = assert.rejects(result);
  await flush();
  h.waiting[0].reject(Error("network"));
  await rejected;
  assert.equal(h.waiting.length, 4);
  assert.equal(h.active(), 0);
  assert.ok(h.waiting.every((item) => item.signal.aborted));
  assert.deepEqual(await h.snapshots.pointer(), pointer);
  assert.equal((await h.caches.keys()).filter((name) => name.includes("snapshot-")).length, 1);
});

test("offline save validates all paths first and rejects a revision change after downloads", async () => {
  const h = offlineHarness();
  await h.snapshots.save();
  const pointer = await h.snapshots.pointer();
  h.next();
  h.resources(["api/sections/0", "api/assets/../state"]);
  await assert.rejects(h.snapshots.save(), /Invalid offline resource/);
  assert.equal(h.waiting.length, 0);
  h.resources(["api/assets/figure?revision=r2"]);
  const result = h.snapshots.save();
  const rejected = assert.rejects(result, /changed/);
  await flush();
  h.revision("r3");
  h.waiting[0].resolve(new Response("figure"));
  await rejected;
  assert.deepEqual(await h.snapshots.pointer(), pointer);
});

test("SW serves immutable URLs Cache-First, state/live assets Network-First, and bypasses SSE", async () => {
  const caches = new MemoryCaches(),
    listeners = new Map(),
    requests = [];
  const prefix = `flow-offline-v1:${base}:`;
  const snapshots = new OfflineSnapshots({ caches, base, prefix });
  const meta = await caches.open(prefix + "meta"),
    cache = await caches.open("accepted");
  await meta.put(snapshots.url("__offline_pointer__"), Response.json({ current: "accepted" }));
  const paths = [
    "api/sections/one?revision=r1",
    "api/manifest?revision=r1",
    "api/assets/img?revision=r1",
    "api/state",
    "api/assets/live",
    "api/sections/live?revision=",
  ];
  for (const path of paths) await cache.put(base + path, new Response("cached"));
  let disconnected = false;
  runOfflineWorker(
    {
      registration: { scope: base },
      caches,
      async fetch(request) {
        requests.push(request.url);
        if (disconnected) throw Error("offline");
        return new Response("network");
      },
      addEventListener: (name, action) => listeners.set(name, action),
    },
    { version: "test", files: [] },
  );
  const fetch = (path, options) => {
    let result;
    listeners.get("fetch")({
      request: new Request(base + path, options),
      respondWith: (value) => {
        result = value;
      },
    });
    return result;
  };
  for (const path of paths.slice(0, 3)) assert.equal(await (await fetch(path)).text(), "cached");
  assert.deepEqual(requests, [], "Cache hits never start a network request or timeout");
  const bypass = { headers: { "X-Flow-Cache": "bypass" } };
  for (const path of paths.slice(0, 3))
    assert.equal(await (await fetch(path, bypass)).text(), "network");
  for (const path of paths.slice(3)) assert.equal(await (await fetch(path)).text(), "network");
  assert.equal(await (await fetch("api/sections/miss?revision=r1")).text(), "network");
  const before = requests.length;
  assert.equal(fetch("api/events"), undefined);
  assert.equal(fetch("api/events?client=1"), undefined);
  assert.equal(requests.length, before);
  disconnected = true;
  for (const path of paths.slice(0, 3))
    assert.equal(await (await fetch(path, bypass)).text(), "cached");
  assert.equal(await (await fetch("api/state")).text(), "cached");
  assert.equal((await fetch("api/compiler/config")).status, 503);
});

test("section hash keys survive revisions with adaptive LRU promotion and revision fallback", () => {
  const manifest = {
    documentID: "book",
    revision: "r1",
    sections: [{ id: "one", contentHash: "hash" }, { id: "two" }],
  };
  const next = { ...manifest, revision: "r2" };
  assert.equal(sectionCacheKey(manifest, "one"), "book:one:hash");
  assert.equal(sectionCacheKey(manifest, "one"), sectionCacheKey(next, "one"));
  assert.equal(sectionCacheKey(manifest, "two"), "book:two:r1");
  assert.notEqual(sectionCacheKey(manifest, "two"), sectionCacheKey(next, "two"));
  assert.notEqual(
    sectionCacheKey(manifest, "one"),
    sectionCacheKey({ ...manifest, documentID: "other" }, "one"),
  );
  assert.deepEqual([null, 50, 100, 200, 300, 900].map(sectionCacheLimit), [6, 6, 6, 11, 16, 16]);
  const cache = new Map();
  for (let i = 0; i < 6; i++) cacheSection(cache, String(i), "html", 0);
  cacheSection(cache, "0", "promoted", 0);
  cacheSection(cache, "6", "new", 0);
  assert.equal(cache.has("1"), false);
  assert.equal(cache.get("0"), "promoted");
  for (let i = 7; i < 30; i++) cacheSection(cache, String(i), "html", 300);
  assert.equal(cache.size, 16);
  cacheSection(cache, "29", "html", 0);
  assert.equal(cache.size, 6);
});

test("DOM reuse requires nonempty matching hashes for every ready section and contiguous slice order", () => {
  const previous = {
    documentID: "book",
    revision: "r1",
    sections: ["a", "b", "c"].map((id) => ({ id, contentHash: id })),
  };
  const next = { ...previous, revision: "r2", sections: [{ id: "prefix" }, ...previous.sections] };
  const entries = [
    { index: 0, ready: true },
    { index: 1, ready: false },
    { index: 2, ready: true },
  ];
  assert.equal(reusableSectionSlice(previous, next, entries), true);
  const changed = (index, contentHash) => ({
    ...next,
    sections: next.sections.map((s, i) => (i === index ? { ...s, contentHash } : s)),
  });
  assert.equal(reusableSectionSlice(previous, changed(2, "new parked body"), entries), true);
  assert.equal(reusableSectionSlice(previous, changed(3, "new"), entries), false);
  assert.equal(reusableSectionSlice(previous, changed(1, ""), entries), false);
  assert.equal(reusableSectionSlice(previous, { ...next, documentID: "other" }, entries), false);
  assert.equal(
    reusableSectionSlice(previous, { ...next, sections: [...next.sections].reverse() }, entries),
    false,
  );
  assert.equal(reusableSectionSlice(previous, next, [entries[0], entries[2]]), false);
  assert.equal(reusableSectionSlice(previous, next, []), false);
  assert.equal(reusableSectionSlice(previous, next, [{ index: 1, ready: false }]), false);
});

test("real reader loader adopts unchanged revision metadata without fetching or rebuilding DOM", async () => {
  const source = readFileSync(new URL("../web/reader.js", import.meta.url), "utf8");
  const loader = source.slice(
    source.indexOf("async function loadSection("),
    source.indexOf("function sectionFor("),
  );
  const old = { documentID: "book", revision: "r1", sections: [{ id: "a", contentHash: "same" }] };
  const next = { ...old, revision: "r2", lastChange: { token: "changed elsewhere" } };
  const events = [];
  const sections = Object.assign(Object.create(ContinuousSections.prototype), {
    manifest: old,
    entries: new Map([[0, { index: 0, ready: true }]]),
    generation: 1,
    controller: new AbortController(),
    updateBoundaries() {
      events.push("boundaries");
    },
    schedule() {
      events.push("schedule");
    },
  });
  const factory = new Function(
    "ops",
    `
    let loadSequence = 0, manifest = ops.old, revision = manifest.revision, pending = ops.next, shellRevision = null;
    const currentSection = "a", serverState = ops.next, disposed = false;
    const { sections, activity, article, selectionActions, outlineNavigation, changes, reusableSectionSlice } = ops;
    const annotations = {};
    const sameSnapshot = () => true, sameSession = () => true, selectionActive = () => false;
    const readingAnchor = () => ({}), sectionFor = () => "a";
    const fetchSection = ops.fetchSection, renderDocument = ops.renderDocument;
    const decorations = { schedule() {} }, graphics = decorations, canvases = decorations;
    ${loader}
    return { load: loadSection, state: () => ({ manifest, revision, pending, shellRevision }) };
  `,
  );
  const h = factory({
    old,
    next,
    sections,
    reusableSectionSlice,
    article: { setAttribute() {} },
    activity: {
      state: Object.fromEntries(
        ["begin", "mounting", "rendered", "cancel"].map((name) => [name, () => events.push(name)]),
      ),
      refresh() {},
    },
    selectionActions: {
      onDocument(m, section) {
        assert.equal(m, next);
        assert.equal(section, "a");
        events.push("selection");
      },
    },
    outlineNavigation: {
      index(m) {
        assert.equal(m, next);
        events.push("outline");
      },
    },
    changes: {
      afterRender() {
        events.push("afterRender");
      },
    },
    fetchSection: () => assert.fail("Unchanged section downloaded"),
    renderDocument: () => assert.fail("Unchanged section rebuilt"),
  });
  await h.load(next, "a", { update: true });
  assert.deepEqual(h.state(), {
    manifest: next,
    revision: "r2",
    pending: null,
    shellRevision: "book:r2",
  });
  assert.equal(sections.manifest, next);
  assert.equal(sections.generation, 2);
  assert.deepEqual(events, [
    "begin",
    "mounting",
    "boundaries",
    "outline",
    "selection",
    "rendered",
    "afterRender",
    "schedule",
  ]);
});

test("transport RTT samples use the performance clock and exact EMA; aborted work cannot sample", async (t) => {
  let now = 100;
  t.mock.method(globalThis.performance, "now", () => now);
  const transport = new ReaderTransport(async () => {
    now += 100;
    return { ok: true, json: async () => ({}) };
  });
  assert.equal(transport.rttMs, null);
  await transport.get("api/state");
  assert.equal(transport.rttMs, 100);
  transport.request = async () => {
    now += 300;
    return { ok: true, json: async () => ({}) };
  };
  await transport.get("api/state");
  assert.equal(transport.rttMs, 170);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(transport.get("api/state", { signal: controller.signal }), {
    name: "AbortError",
  });
  assert.equal(transport.rttMs, 170);
  transport.dispose();
});

test("continuous margin and park retention adapt to RTT while retaining the low/unknown defaults", (t) => {
  globalValue(t, "window", { innerHeight: 800 });
  globalValue(t, "innerHeight", 800);
  globalValue(t, "document", { createElement: () => ({}) });
  const stream = Object.create(ContinuousSections.prototype);
  let rtt = null;
  Object.assign(stream, {
    getRttMs: () => rtt,
    protected: () => false,
    mutate: (action) => action(),
  });
  const node = { hidden: false, getBoundingClientRect: () => ({ top: 2700, bottom: 2800 }) };
  assert.equal(stream.prefetchMargin(), 1200);
  assert.equal(stream.retentionLimit(), 6);
  assert.equal(stream.near(node), false);
  rtt = 300;
  assert.equal(stream.prefetchMargin(), 2400);
  assert.equal(stream.retentionLimit(), 12);
  assert.equal(stream.near(node), true);
  const entries = Array.from({ length: 15 }, (_, index) => ({
    index,
    ready: true,
    node: {
      dataset: {},
      style: {},
      getBoundingClientRect: () => ({
        top: 10000 + index * 100,
        bottom: 10100 + index * 100,
        height: 100,
      }),
      replaceChildren() {},
      setAttribute() {},
    },
  }));
  stream.entries = new Map(entries.map((entry) => [entry.index, entry]));
  stream.park();
  assert.equal(entries.filter((entry) => entry.ready).length, 12);
  rtt = 50;
  stream.park();
  assert.equal(entries.filter((entry) => entry.ready).length, 6);
});

test("continuous section parking keeps an off-screen section mounted while its stacked side note is visible", (t) => {
  globalValue(t, "window", { innerHeight: 800, getSelection: () => null });
  globalValue(t, "innerHeight", 800);
  globalValue(t, "document", {
    querySelector: () => null,
    activeElement: null,
    createElement: () => ({ className: "", textContent: "" }),
  });
  const stream = Object.create(ContinuousSections.prototype);
  Object.assign(stream, {
    getRttMs: () => null,
    mutate: (action) => action(),
  });
  const makeEntry = (index, top, notes = []) => ({
    index,
    ready: true,
    node: {
      hidden: false,
      dataset: {},
      style: {},
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: (selector) =>
        selector === '.flow-note[data-note-mode="side"]' ? notes : [],
      getBoundingClientRect: () => ({ top, bottom: top + 100, height: 100 }),
      replaceChildren() {},
      setAttribute() {},
    },
  });
  const ownedSideNote = {
    hidden: false,
    getBoundingClientRect: () => ({ top: 200, bottom: 320 }),
  };
  const farHiddenSideNote = {
    hidden: false,
    getBoundingClientRect: () => ({ top: -4900, bottom: -4800 }),
  };
  const entries = [
    makeEntry(0, -25000, [ownedSideNote]),
    makeEntry(1, -20000, [farHiddenSideNote]),
    ...Array.from({ length: 7 }, (_, i) => makeEntry(i + 2, 10000 + i * 200)),
  ];
  stream.entries = new Map(entries.map((entry) => [entry.index, entry]));
  stream.park();
  assert.equal(entries[0].ready, true, "Section owning a visible stacked side note stays unparked");
  assert.equal(entries[1].ready, false, "Off-screen section with distant side note is parked");
});

function rendererHarness(Renderer) {
  const renderer = Object.create(Renderer.prototype);
  let revision = "r1",
    key = "old",
    width = 300;
  const record = {
    id: "item",
    nodes: [{ dataset: {}, closest: () => null }],
    svgs: [],
    scene: { visible: true, node: { isConnected: true } },
    note: { dataset: {} },
    node: { isConnected: true, dataset: {}, getBoundingClientRect: () => ({ width }) },
    message: {},
    visible: true,
  };
  const article = new EventTarget(),
    view = new EventTarget();
  article.ownerDocument = { defaultView: view };
  const applied = [];
  Object.assign(renderer, {
    article,
    sequence: 1,
    records: Renderer === AdaptiveCanvases ? [record] : new Map([[record.id, record]]),
    cache: new Map(),
    getRevision: () => revision,
    selectionActive: () => false,
    preserve: (change) => change(),
    changed() {},
    status() {},
    measure: () => ({ key, signature: key, request: {}, geometry: {} }),
    apply(record, _drawing, measurement) {
      record.key = typeof measurement === "string" ? measurement : measurement.key;
      applied.push(record.key);
    },
  });
  return {
    renderer,
    record,
    article,
    view,
    applied,
    key(value) {
      key = value;
      width++;
    },
    revision(value) {
      revision = value;
    },
  };
}

for (const Renderer of [MathDecorations, GraphicalAnnotations]) {
  test(`${Renderer.name} scroll bursts retire obsolete paint immediately, apply cache now and defer POST until idle`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
    let requests = 0;
    t.mock.method(globalThis, "fetch", async () => {
      requests++;
      return {
        ok: true,
        json: async () => ({ revision: "r1", decorations: { item: [] }, graphics: { item: {} } }),
      };
    });
    const h = rendererHarness(Renderer),
      r = h.renderer;
    r.bindScroll();
    const paint = {
      isConnected: true,
      remove() {
        this.removed = true;
      },
    };
    if (Renderer === MathDecorations) h.record.svgs = [paint];
    else h.record.svg = paint;
    h.record.key = "obsolete";
    r.cache.set("old", []);
    h.article.dispatchEvent(new Event("scroll"));
    assert.equal(paint.removed, true);
    assert.deepEqual(h.applied, ["old"]);
    h.key("server-only");
    h.view.dispatchEvent(new Event("scroll"));
    assert.equal(requests, 0);
    t.mock.timers.tick(200);
    h.article.dispatchEvent(new Event("scroll"));
    t.mock.timers.tick(249);
    assert.equal(requests, 0);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(requests, 1);
    r.getRttMs = () => 300;
    h.key("high-rtt");
    h.view.dispatchEvent(new Event("scroll"));
    t.mock.timers.tick(250);
    assert.equal(requests, 1);
    t.mock.timers.tick(100);
    await flush();
    assert.equal(requests, 2);
    // Clear removes both passive listeners and pending debounce work.
    r.resize = r.intersection = { disconnect() {}, unobserve() {} };
    r.notices = new Map();
    r.scenes = new Set();
    r.clear();
    assert.equal(r.scrollBurst.listener, null);
    assert.equal(r.inFlight, null);
    h.article.dispatchEvent(new Event("scroll"));
    h.view.dispatchEvent(new Event("scroll"));
    assert.equal(r.scrollBurst.lastScrollAt, null);
  });
}

for (const Renderer of [MathDecorations, GraphicalAnnotations, AdaptiveCanvases]) {
  for (const trigger of ["schedule", "render"]) {
    test(`${Renderer.name} ${trigger} aborts stale measurements immediately and old finally cannot clear fresh work`, async (t) => {
      globalValue(t, "getComputedStyle", () => ({ fontSize: "18px" }));
      const waiting = [];
      t.mock.method(globalThis, "fetch", (_path, options) => {
        const value = deferred();
        waiting.push({ ...value, options });
        return value.promise;
      });
      const h = rendererHarness(Renderer),
        r = h.renderer;
      const old = r.render();
      assert.equal(waiting.length, 1);
      h.key("new");
      const fresh = trigger === "render" ? r.render() : r.schedule();
      assert.equal(waiting[0].options.signal.aborted, true);
      assert.equal(waiting.length, 2, "Fresh POST dispatches before the old response settles");
      const controller = r.controller,
        inFlight = r.inFlight;
      // Simulate a fetch implementation that delivers a late response despite abort.
      waiting[0].resolve({
        ok: true,
        json: async () => ({
          revision: "r1",
          decorations: { item: [] },
          graphics: { item: {} },
          canvases: { item: {} },
        }),
      });
      await old;
      assert.equal(r.controller, controller);
      assert.equal(r.inFlight, inFlight);
      assert.equal(r.busy, true);
      assert.equal(h.applied.length, 0);
      assert.equal(r.cache.size, 0);
      waiting[1].resolve({
        ok: true,
        json: async () => ({
          revision: "r1",
          decorations: { item: [] },
          graphics: { item: {} },
          canvases: { item: {} },
        }),
      });
      await fresh;
      await flush();
      assert.equal(h.applied.length, 1);
      assert.equal(r.busy, false);
      assert.equal(r.controller, null);
      assert.equal(r.inFlight, null);
      clearTimeout(r.timer);
      // A revision-only change also cancels even if measured geometry is unchanged.
      h.key("third");
      const third = r.render();
      h.revision("r2");
      const fourth = r.render();
      assert.equal(waiting[2].options.signal.aborted, true);
      waiting[2].reject(new DOMException("Aborted", "AbortError"));
      await third;
      assert.equal(r.busy, true);
      waiting[3].resolve({
        ok: true,
        json: async () => ({
          revision: "r2",
          decorations: { item: [] },
          graphics: { item: {} },
          canvases: { item: {} },
        }),
      });
      await fourth;
      clearTimeout(r.timer);
    });
  }
}

for (const Renderer of [MathDecorations, GraphicalAnnotations]) {
  test(`${Renderer.name} stops subsequent POST batches when scrolling starts during a response`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
    const waiting = [];
    t.mock.method(globalThis, "fetch", (_path, options) => {
      const value = deferred();
      waiting.push({ ...value, body: JSON.parse(options.body) });
      return value.promise;
    });
    const h = rendererHarness(Renderer),
      r = h.renderer;
    const records = Array.from({ length: 33 }, (_, i) => ({
      ...h.record,
      id: String(i),
      key: undefined,
    }));
    r.records = new Map(records.map((record) => [record.id, record]));
    r.measure = (record) => ({ key: record.id, signature: record.id, request: {}, geometry: {} });
    r.bindScroll();
    const pending = r.render();
    assert.equal(waiting.length, 1);
    h.article.dispatchEvent(new Event("scroll"));
    const drawings = Object.fromEntries(records.map((record) => [record.id, []]));
    waiting[0].resolve({
      ok: true,
      json: async () => ({ revision: "r1", decorations: drawings, graphics: drawings }),
    });
    await pending;
    assert.equal(waiting.length, 1, "The remaining batch waits for scroll idle");
    assert.equal(r.busy, false);
    t.mock.timers.tick(249);
    assert.equal(waiting.length, 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(waiting.length, 2);
    waiting[1].resolve({
      ok: true,
      json: async () => ({ revision: "r1", decorations: drawings, graphics: drawings }),
    });
    await flush();
    assert.equal(r.busy, false);
    clearTimeout(r.timer);
  });
}

test("transport RTT uses Date.now when the performance clock is unavailable", async (t) => {
  globalValue(t, "performance", undefined);
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const transport = new ReaderTransport(async () => {
    now += 40;
    return { ok: true, text: async () => "body" };
  });
  assert.equal(await transport.get("api/sections/a", { format: "text" }), "body");
  assert.equal(transport.rttMs, 40);
  transport.dispose();
});

test("manifest adoption remaps the contiguous window and aborts all old restoration work", () => {
  const h = continuousHarness(2);
  const controller = h.stream.controller;
  const nodes = [...h.stream.entries.values()].map((entry) => entry.node);
  const next = {
    ...h.stream.manifest,
    revision: "r2",
    sections: [{ id: "prefix" }, ...h.stream.manifest.sections],
  };
  h.stream.adoptManifest(next);
  assert.equal(controller.signal.aborted, true);
  assert.equal(h.stream.controller.signal.aborted, false);
  assert.equal(h.stream.first, 2);
  assert.equal(h.stream.last, 3);
  assert.deepEqual([...h.stream.entries.keys()], [2, 3]);
  assert.deepEqual(
    [...h.stream.entries.values()].map((entry) => entry.node),
    nodes,
  );
  assert.equal(h.stream.manifest, next);
});

test("parallel section preparation failures preserve the existing retry contract", async () => {
  const h = continuousHarness(1);
  h.stream.prepare = () => {
    throw Error("invalid HTML");
  };
  h.stream.create = () => {
    throw Error("invalid HTML");
  };
  const pending = h.stream.pump();
  for (const value of h.waiting.values()) value.resolve("body");
  await pending;
  assert.equal(h.stream.entries.get(1).ready, false);
  assert.ok(h.stream.entries.get(1).retryAt > Date.now());
  assert.ok(h.stream.retry.before > Date.now());
  assert.ok(h.stream.retry.after > Date.now());
  assert.equal(
    h.stream.after.textContent,
    "내용을 불러오지 못했습니다. 연결 후 자동으로 다시 시도합니다.",
  );
});

// Run the delivered publication functions with concrete transport and snapshot
// storage. UI operations are inert; selection holds publication until publish().
function readerRefreshHarness(transport, offline, initialManifest = null) {
  const source = readFileSync(new URL("../web/reader.js", import.meta.url), "utf8");
  const refresh = source.slice(
    source.indexOf("async function fetchManifest("),
    source.indexOf("const recovery ="),
  );
  return new Function(
    "transport",
    "offline",
    "sameSnapshot",
    "sameSession",
    "initialManifest",
    `
    let manifest = initialManifest, pending = null, serverState = null;
    let revision = manifest?.revision, loadSequence = 0, awaitingEntryChange = false;
    const noop = () => {};
    const activity = { state: { cancel: noop, update: noop }, refresh: noop };
    const crossProjects = { update: noop }, terminalEditor = { update: noop };
    const selectionActions = { updateActions: noop, connectionChanged: noop };
    const sectionCache = new Map(), footnoteSections = new Map();
    const changes = { queue: noop, afterRender: noop };
    const document = { querySelector: () => ({}) }, status = { dataset: {} };
    const selectionActive = () => true;
    ${refresh}
    return {
      refresh: (signal, current = () => true, state) => refresh(signal, current, state),
      fetchManifest,
      state: () => ({ manifest, pending }),
      publish() { manifest = pending; revision = manifest.revision; pending = null; },
      save: saveOfflineSnapshot,
      settled: () => savingOffline,
    };
  `,
  )(transport, offline, sameSnapshot, sameSession, initialManifest);
}

test("open SSE retries failed section publication and respects selection holds", async () => {
  const source = readFileSync(new URL("../web/reader.js", import.meta.url), "utf8");
  const load = source.slice(
    source.indexOf("async function loadSection("),
    source.indexOf("function sectionFor("),
  );
  const refresh = source.slice(
    source.indexOf("async function fetchManifest("),
    source.indexOf("const recovery ="),
  );
  const state = { documentID: "book", revision: "r1", service: { pid: 1, startedAt: 1 } };
  const candidate = { ...state, sections: [{ id: "one" }], anchors: {}, blocks: {} };
  let attempts = 0,
    held = false,
    errors = 0;
  const gate = deferred();
  const reader = new Function(
    "sameSnapshot",
    "sameSession",
    "candidate",
    "fetchSection",
    "isHeld",
    "onError",
    `
    let manifest = null, pending = null, serverState = null, revision, loadSequence = 0;
    let awaitingEntryChange = false, currentSection, disposed = false, shellRevision;
    const noop = () => {};
    const activity = { state: { cancel: noop, update: noop, begin: noop, error: onError }, refresh: noop };
    const article = { setAttribute: noop }, sections = { entries: new Map() }, annotations = {};
    const changes = { queue: noop }, crossProjects = { update: noop, pendingReturn: () => null };
    const terminalEditor = { update: noop }, selectionActions = { updateActions: noop, connectionChanged: noop };
    const sectionCache = new Map(), footnoteSections = new Map(), status = { dataset: {} };
    const document = { querySelector: () => ({}) }, offline = { save: async () => {} };
    const transport = { get: async path => path === "api/state" ? candidate : candidate };
    const selectionActive = isHeld, reusableSectionSlice = () => false;
    const history = { state: null }, location = { href: "https://example.test/" };
    const performance = { getEntriesByType: () => [] }, preferences = { read: () => null };
    const DocumentStorage = class { read() { return null; } };
    const fragment = () => null, sectionFor = () => "one", readingAnchor = () => null;
    const renderDocument = (_html, next) => { manifest = next; revision = next.revision; pending = null; };
    ${load}
    ${refresh}
    return { refresh, state: () => ({ manifest, pending }) };
  `,
  )(
    sameSnapshot,
    sameSession,
    candidate,
    async () => {
      attempts++;
      if (attempts === 1) {
        await gate.promise;
        throw Error("transient");
      }
      return "body";
    },
    () => held,
    () => errors++,
  );
  const h = recoveryHarness(reader.refresh);
  h.recovery.request();
  const first = h.tick();
  h.sources[0].open();
  gate.resolve();
  await first;
  assert.equal(errors, 1);
  assert.equal(h.delay(), 6000);
  h.sources[0].open();
  assert.equal(h.delay(), 6000, "opening SSE must preserve the retry");
  await h.tick();
  assert.equal(attempts, 2);
  assert.equal(reader.state().manifest.revision, "r1");
  assert.equal(h.timers.size, 0);
  assert.equal(h.recovery.failures, 0);
  h.recovery.dispose();

  held = true;
  const heldReader = new Function(
    "sameSnapshot",
    "sameSession",
    "candidate",
    "isHeld",
    `
    let manifest = null, pending = null, serverState = null, revision, loadSequence = 0, awaitingEntryChange = false;
    const noop = () => {};
    const activity = { state: { cancel: noop, update: noop }, refresh: noop };
    const crossProjects = { update: noop }, terminalEditor = { update: noop };
    const selectionActions = { updateActions: noop, connectionChanged: noop };
    const sectionCache = new Map(), footnoteSections = new Map(), status = { dataset: {} };
    const document = { querySelector: () => ({}) }, offline = { save: async () => {} };
    const transport = { get: async () => candidate }, selectionActive = isHeld;
    ${refresh}
    return { refresh, pending: () => pending };
  `,
  )(sameSnapshot, sameSession, candidate, () => held);
  const selection = recoveryHarness(heldReader.refresh);
  selection.recovery.request();
  const run = selection.tick();
  selection.sources[0].open();
  await run;
  assert.ok(heldReader.pending());
  assert.equal(selection.timers.size, 0);
  selection.recovery.dispose();
});

async function cachedManifestHarness() {
  const caches = new MemoryCaches(),
    listeners = new Map(),
    requests = [];
  let state = {
    documentID: "book",
    revision: "r1",
    service: { pid: 1, startedAt: 10 },
    changeToken: null,
  };
  let manifest = { ...state, sections: [{ id: "body", contentHash: "body" }], lastChange: null };
  let nonce = 0,
    manifestAvailable = true;
  const network = async (input, options = {}) => {
    const request = input instanceof Request ? input : new Request(input, options);
    const path = request.url.slice(base.length);
    requests.push({ path, bypass: request.headers.get("X-Flow-Cache") });
    if (path === "api/offline")
      return Response.json({ state, manifest, resources: ["api/sections/body?revision=r1"] });
    if (path === "api/state") return Response.json(state);
    if (path.startsWith("api/manifest?")) {
      if (!manifestAvailable) throw Error("Manifest temporarily unavailable");
      return Response.json(manifest);
    }
    return new Response("body");
  };
  const snapshots = new OfflineSnapshots({
    caches,
    base,
    prefix: `flow-offline-v1:${base}:`,
    fetch: network,
    nonce: () => String(++nonce),
  });
  await snapshots.save();
  runOfflineWorker(
    {
      registration: { scope: base },
      caches,
      fetch: network,
      addEventListener: (name, listener) => listeners.set(name, listener),
    },
    { version: "test", files: [] },
  );
  const transport = new ReaderTransport((path, options) => {
    let result;
    listeners.get("fetch")({
      request: new Request(base + path, options),
      respondWith: (promise) => {
        result = promise;
      },
    });
    return result;
  });
  const offline = Object.assign(Object.create(OfflineReader.prototype), {
    ready: Promise.resolve({
      active: {
        postMessage(_message, [port]) {
          snapshots.save().then(
            () => {
              port.postMessage({ saved: true });
              port.close();
            },
            () => {
              port.postMessage({ saved: false });
              port.close();
            },
          );
        },
      },
    }),
    changed() {},
  });
  requests.length = 0;
  return {
    requests,
    snapshots,
    transport,
    offline,
    manifest: () => structuredClone(manifest),
    manifestAvailable(value) {
      manifestAvailable = value;
    },
    update(update) {
      state = { ...state, ...update };
      manifest = {
        ...manifest,
        ...state,
        lastChange: state.changeToken ? { token: state.changeToken } : null,
      };
    },
  };
}

test("cached manifest recovers a same-revision service restart once and subsequent refreshes stay healthy", async () => {
  const h = await cachedManifestHarness();
  h.update({ service: { pid: 2, startedAt: 20 } });
  const reader = readerRefreshHarness(h.transport, h.offline);
  await reader.refresh();
  assert.deepEqual(
    h.requests.filter((r) => r.path.startsWith("api/manifest")),
    [{ path: "api/manifest?revision=r1", bypass: "bypass" }],
    "The first Cache-First response is local; exactly one network retry refreshes service metadata",
  );
  assert.equal(reader.state().pending.service.pid, 2);
  reader.publish();
  await reader.refresh();
  await reader.settled();
  const count = h.requests.filter((r) => r.path.startsWith("api/manifest")).length;
  await reader.refresh();
  await reader.settled();
  assert.equal(h.requests.filter((r) => r.path.startsWith("api/manifest")).length, count);
  const cached = await h.transport.get("api/manifest?revision=r1");
  assert.equal(
    cached.service.pid,
    2,
    "The new offline snapshot repairs subsequent Cache-First loads",
  );
  h.transport.dispose();
});

test("matching service/token keeps initial manifest loads on the zero-network Cache-First path", async () => {
  const h = await cachedManifestHarness();
  const reader = readerRefreshHarness(h.transport, h.offline);
  await reader.refresh();
  assert.equal(reader.state().pending.revision, "r1");
  assert.deepEqual(h.requests, [{ path: "api/state", bypass: null }]);
  h.transport.dispose();
});

test("a late change token refreshes mounted manifest and offline snapshot on the same revision", async () => {
  const h = await cachedManifestHarness();
  const reader = readerRefreshHarness(h.transport, h.offline, h.manifest());
  await reader.refresh();
  await reader.settled();
  const pointer = await h.snapshots.pointer();
  h.update({ changeToken: "late-edit" });
  await reader.refresh();
  await reader.settled();
  assert.equal(reader.state().manifest.lastChange.token, "late-edit");
  assert.deepEqual(
    h.requests.filter((r) => r.path.startsWith("api/manifest")),
    [{ path: "api/manifest?revision=r1", bypass: "bypass" }],
  );
  const updated = await h.snapshots.pointer();
  assert.notEqual(updated.current, pointer.current);
  assert.equal(JSON.parse(updated.identity).at(-1), "late-edit");
  const cached = await (await h.snapshots.match(base + "api/manifest?revision=r1")).json();
  assert.equal(cached.lastChange.token, "late-edit");
  await reader.refresh();
  await reader.settled();
  assert.deepEqual(
    await h.snapshots.pointer(),
    updated,
    "Unchanged metadata still deduplicates saves",
  );
  h.transport.dispose();
});

for (const mounted of [false, true]) {
  test(`stale bypass fallback during ${mounted ? "mounted metadata refresh" : "initial manifest load"} resumes polling and recovers without another SSE event`, async (t) => {
    const h = await cachedManifestHarness();
    t.after(() => h.transport.dispose());
    const reader = readerRefreshHarness(h.transport, h.offline, mounted ? h.manifest() : null);
    const recovery = recoveryHarness(reader.refresh);
    t.after(() => recovery.recovery.dispose());
    recovery.recovery.request();
    await recovery.tick();
    await reader.settled();
    const source = recovery.sources[0];
    source.open();
    assert.equal(recovery.timers.size, 0);
    const pointer = await h.snapshots.pointer();

    h.update({ changeToken: "late-edit" });
    h.manifestAvailable(false);
    // The online state/SSE succeeds while only the bypass manifest fetch fails.
    // The real worker still returns its old cached manifest on that failure.
    const pushed = await h.transport.get("api/state");
    source.push(pushed);
    while (recovery.recovery.controller) await new Promise((resolve) => setImmediate(resolve));
    await reader.settled();
    assert.equal(source.closed, true, "A stale fallback is a recoverable refresh failure");
    assert.equal(recovery.timers.size, 1, "Recovery must not wait for another SSE event");
    assert.equal(recovery.recovery.failures, 1);
    const retained = mounted ? reader.state().manifest : reader.state().pending;
    assert.equal(retained.lastChange, null, "Never publish the stale response as the new token");
    assert.deepEqual(await h.snapshots.pointer(), pointer);

    await recovery.tick();
    assert.equal(recovery.recovery.failures, 2);
    assert.equal(recovery.delay(), 12000, "Continued failure retains exponential backoff");
    assert.deepEqual(await h.snapshots.pointer(), pointer);
    // Offline callers can still explicitly use the same cached representation.
    const cached = await reader.fetchManifest({ ...pushed, offline: true });
    assert.equal(cached.lastChange, null);

    h.manifestAvailable(true);
    await recovery.tick();
    assert.equal(recovery.recovery.failures, 0);
    if (!mounted) {
      assert.equal(reader.state().pending.lastChange.token, "late-edit");
      reader.publish();
      await reader.refresh();
    }
    await reader.settled();
    assert.equal(reader.state().manifest.lastChange.token, "late-edit");
    const updated = await h.snapshots.pointer();
    assert.notEqual(updated.current, pointer.current);
    assert.equal(JSON.parse(updated.identity).at(-1), "late-edit");
    const saved = await (await h.snapshots.match(base + "api/manifest?revision=r1")).json();
    assert.equal(saved.lastChange.token, "late-edit");
  });
}

test("stale initial token retries once, while a still-stale network session retains the original error", async () => {
  const h = await cachedManifestHarness();
  h.update({ changeToken: "late-initial" });
  const reader = readerRefreshHarness(h.transport, h.offline);
  await reader.refresh();
  assert.equal(reader.state().pending.lastChange.token, "late-initial");
  assert.equal(h.requests.filter((r) => r.bypass === "bypass").length, 1);
  const state = { ...h.manifest(), service: { pid: 99, startedAt: 99 } };
  await assert.rejects(reader.fetchManifest(state), /Reader session changed/);
  assert.equal(
    h.requests.filter((r) => r.bypass === "bypass").length,
    2,
    "No unbounded retry loop",
  );
  // Offline loads retain the cached session without a network retry.
  const count = h.requests.length;
  await reader.fetchManifest({ ...state, service: { pid: 1, startedAt: 10 }, offline: true });
  assert.equal(h.requests.length, count);
  h.transport.dispose();
});

test("offline snapshot identity uses manifest token when state omits changeToken", async () => {
  const h = await cachedManifestHarness();
  const previous = await h.snapshots.pointer();
  h.update({ changeToken: "manifest-only" });
  // Exercise the inventory fallback independently of api/state's optional field.
  const fetch = h.snapshots.fetch;
  h.snapshots.fetch = async (...args) => {
    const response = await fetch(...args);
    if (args[0] !== base + "api/offline") return response;
    const inventory = await response.json();
    delete inventory.state.changeToken;
    return Response.json(inventory);
  };
  await h.snapshots.save();
  const pointer = await h.snapshots.pointer();
  assert.notEqual(pointer.current, previous.current);
  assert.equal(JSON.parse(pointer.identity).at(-1), "manifest-only");
  h.transport.dispose();
});

for (const phase of ["initial", "verification", "deduplication"]) {
  for (const staleField of ["manifest", "state"]) {
    test(`offline save rejects inconsistent ${staleField} tokens during ${phase} and recovers on retry`, async (t) => {
      const h = await cachedManifestHarness();
      t.after(() => h.transport.dispose());
      h.update({ changeToken: "late" });
      if (phase === "deduplication") await h.snapshots.save();
      const pointer = await h.snapshots.pointer();
      const cacheNames = await h.snapshots.caches.keys();
      const fetch = h.snapshots.fetch;
      let inventories = 0;
      h.snapshots.fetch = async (...args) => {
        const response = await fetch(...args);
        if (args[0] !== base + "api/offline") return response;
        const inventory = await response.json();
        if (++inventories === (phase === "verification" ? 2 : 1)) {
          // Model snapshot_inventory copying the manifest before state.public()
          // publishes late metadata, and the inverse explicit-null mismatch.
          if (staleField === "manifest") inventory.manifest.lastChange = null;
          else inventory.state.changeToken = null;
        }
        return Response.json(inventory);
      };

      await assert.rejects(h.snapshots.save(), /Invalid offline snapshot/);
      assert.equal(inventories, phase === "verification" ? 2 : 1);
      assert.deepEqual(await h.snapshots.pointer(), pointer);
      assert.deepEqual(await h.snapshots.caches.keys(), cacheNames, "Discard incomplete staging");
      const cachedManifest = await (
        await h.snapshots.match(base + "api/manifest?revision=r1")
      ).json();
      assert.equal(
        cachedManifest.lastChange?.token ?? null,
        phase === "deduplication" ? "late" : null,
      );

      h.snapshots.fetch = fetch;
      await h.snapshots.save();
      const recovered = await h.snapshots.pointer();
      if (phase === "deduplication") assert.deepEqual(recovered, pointer);
      else assert.notEqual(recovered.current, pointer.current);
      assert.equal(JSON.parse(recovered.identity).at(-1), "late");
      const savedState = await (await h.snapshots.match(base + "api/state")).json();
      const savedManifest = await (
        await h.snapshots.match(base + "api/manifest?revision=r1")
      ).json();
      assert.equal(savedState.changeToken, "late");
      assert.equal(savedManifest.lastChange.token, savedState.changeToken);
      await h.snapshots.save();
      assert.deepEqual(
        await h.snapshots.pointer(),
        recovered,
        "Consistent saves still deduplicate",
      );
    });
  }
}

test("a change-token race during parallel offline downloads preserves the committed pointer", async () => {
  const h = offlineHarness();
  await h.snapshots.save();
  const pointer = await h.snapshots.pointer();
  h.next();
  h.resources(["api/sections/body?revision=r2"]);
  const saving = h.snapshots.save();
  const rejected = assert.rejects(saving, /Document changed/);
  await flush();
  h.changeToken("arrived during download");
  h.waiting[0].resolve(new Response("body"));
  await rejected;
  assert.deepEqual(await h.snapshots.pointer(), pointer);
});

test("reader queues late metadata saves behind an in-progress session save", async () => {
  const source = readFileSync(new URL("../web/reader.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /offline\.(?:saved|saving)\b/);
  const h = await cachedManifestHarness();
  const reader = readerRefreshHarness(h.transport, h.offline, h.manifest());
  const first = deferred(),
    saved = deferred();
  const save = h.offline.save.bind(h.offline);
  let calls = 0;
  h.offline.save = async (manifest) => {
    const value = await save(manifest);
    if (++calls === 1) {
      saved.resolve();
      await first.promise;
    }
    return value;
  };
  const initial = reader.save(h.manifest());
  await saved.promise;
  const pointer = await h.snapshots.pointer();
  h.update({ changeToken: "queued-edit" });
  const late = reader.save(h.manifest());
  reader.save(h.manifest());
  first.resolve();
  await Promise.all([initial, late]);
  assert.equal(calls, 2);
  assert.notEqual((await h.snapshots.pointer()).current, pointer.current);
  assert.equal(JSON.parse((await h.snapshots.pointer()).identity).at(-1), "queued-edit");
  const updated = await h.snapshots.pointer();
  await reader.save(h.manifest());
  assert.deepEqual(await h.snapshots.pointer(), updated);
  h.transport.dispose();
});

// Load an actual external footnote through the delivered callback, then feed its
// dependency set into the real loader rather than simulating a cached note.
test("loaded external endnotes participate in DOM reuse even when their section is unmounted", async () => {
  const source = readFileSync(new URL("../web/reader.js", import.meta.url), "utf8");
  const callback = source.slice(
    source.indexOf("  async loadFootnote(target)"),
    source.indexOf("  prepareNote(note)"),
  );
  const loader = source.slice(
    source.indexOf("async function loadSection("),
    source.indexOf("function sectionFor("),
  );
  const previous = {
    documentID: "book",
    revision: "r1",
    anchors: { note: "endnotes" },
    sections: [
      { id: "body", contentHash: "body" },
      { id: "endnotes", contentHash: "old-note" },
    ],
  };
  for (const loaded of [false, true]) {
    const annotations = new Function(
      "manifest",
      `
      const footnoteSections = new Map();
      const note = { closest: () => true, cloneNode: () => ({}) };
      const fetchSection = async () => "endnotes";
      const parseDocument = () => ({ getElementById: () => note });
      const setLanguage = () => {}, languageOf = () => "en";
      const annotations = { ${callback} };
      return annotations;
    `,
    )(previous);
    if (loaded) {
      assert.ok(await annotations.loadFootnote("note"));
      assert.deepEqual([...annotations.loadedFootnoteSections], ["endnotes"]);
    }
    const next = {
      ...previous,
      revision: "r2",
      sections: [previous.sections[0], { id: "endnotes", contentHash: "changed-note" }],
    };
    const events = [];
    const load = new Function(
      "previous",
      "next",
      "annotations",
      "events",
      "reusableSectionSlice",
      `
      let loadSequence = 0, manifest = previous, revision = "r1", pending = next, shellRevision;
      const currentSection = "body", serverState = next, disposed = false;
      const noop = () => {};
      const article = { setAttribute: noop };
      const activity = { state: { begin: noop, mounting: noop, rendered: noop, cancel: noop, error(error) { throw error; } }, refresh: noop };
      const sections = { entries: new Map([[0, { index: 0, ready: true }]]), adoptManifest() { events.push("reuse"); }, schedule: noop };
      const sameSnapshot = () => true, sameSession = () => true, selectionActive = () => false;
      const decorations = { schedule: noop }, graphics = decorations, canvases = decorations;
      const changes = { afterRender: noop }, outlineNavigation = { index: noop }, selectionActions = null;
      const readingAnchor = () => ({}), sectionFor = () => "body";
      const fetchSection = async () => { events.push("fetch"); return "body"; };
      const renderDocument = () => events.push("render");
      ${loader}
      return loadSection;
    `,
    )(previous, next, annotations, events, reusableSectionSlice);
    await load(next, "body", { update: true });
    assert.deepEqual(events, loaded ? ["fetch", "render"] : ["reuse"]);
    const entries = [{ index: 0, ready: true }];
    const dependencies = new Set(["endnotes"]);
    assert.equal(
      reusableSectionSlice(previous, { ...previous, revision: "r2" }, entries, dependencies),
      true,
    );
    assert.equal(
      reusableSectionSlice(
        previous,
        { ...next, sections: [next.sections[0]] },
        entries,
        dependencies,
      ),
      false,
    );
    assert.equal(
      reusableSectionSlice(
        previous,
        { ...next, sections: [next.sections[0], { id: "endnotes" }] },
        entries,
        dependencies,
      ),
      false,
    );
    // The real full-render reset drops dependencies from the replaced DOM.
    const reset = source.slice(
      source.indexOf("  annotations.clear();"),
      source.indexOf("  mathematics.clear();"),
    );
    annotations.clear = () => {};
    new Function("annotations", reset)(annotations);
    assert.equal(annotations.loadedFootnoteSections?.size ?? 0, 0);
  }
});

test("shared scroll debounce owns attachment, adaptive idle time, disposal and reattachment", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const article = new EventTarget(),
    view = new EventTarget();
  article.ownerDocument = { defaultView: view };
  let changes = 0,
    rtt = null;
  const debounce = new ScrollBurstDebounce(
    article,
    () => changes++,
    () => rtt,
  );
  assert.equal(debounce.delay(), 0);
  debounce.attach();
  debounce.attach();
  article.dispatchEvent(new Event("scroll"));
  assert.equal(changes, 1, "Attachment is idempotent");
  assert.equal(debounce.delay(), 250);
  t.mock.timers.tick(100);
  view.dispatchEvent(new Event("scroll"));
  assert.equal(debounce.delay(), 250);
  rtt = 300;
  assert.equal(debounce.delay(), 350);
  t.mock.timers.tick(350);
  assert.equal(debounce.delay(), 0);
  debounce.dispose();
  article.dispatchEvent(new Event("scroll"));
  view.dispatchEvent(new Event("scroll"));
  assert.equal(changes, 2);
  assert.equal(debounce.lastScrollAt, null);
  debounce.attach();
  view.dispatchEvent(new Event("scroll"));
  assert.equal(changes, 3);
  debounce.dispose();
});

test("shared latest-request coordinator preserves legacy fields and isolates old completion from fresh work", async () => {
  const unstarted = {};
  LatestRequestCoordinator.for(unstarted);
  assert.equal(unstarted.busy, undefined);
  assert.equal(unstarted.controller, undefined);
  const legacy = { busy: true, again: false, controller: null, inFlight: null };
  const coordinator = LatestRequestCoordinator.for(legacy);
  assert.equal(LatestRequestCoordinator.for(legacy), coordinator);
  assert.equal(coordinator.busy, true);
  assert.equal(coordinator.deferIfBusy(), true);
  assert.equal(legacy.again, true);
  legacy.busy = false;
  legacy.again = false;
  const old = deferred(),
    fresh = deferred();
  let rescheduled = 0;
  const reschedule = () => rescheduled++;
  const first = coordinator.run({ key: "old" }, () => old.promise, reschedule);
  const oldController = legacy.controller;
  assert.equal(
    coordinator.abortIfStale(({ key }) => key !== "old"),
    false,
  );
  assert.equal(
    coordinator.abortIfStale(({ key }) => key === "old"),
    true,
  );
  assert.equal(oldController.signal.aborted, true);
  const second = coordinator.run({ key: "fresh" }, () => fresh.promise, reschedule);
  const controller = legacy.controller;
  old.resolve();
  await first;
  assert.equal(legacy.controller, controller);
  assert.deepEqual(legacy.inFlight, { key: "fresh" });
  assert.equal(legacy.busy, true);
  assert.equal(rescheduled, 0);
  legacy.again = true;
  fresh.resolve();
  await second;
  assert.equal(legacy.busy, false);
  assert.equal(legacy.controller, null);
  assert.equal(legacy.inFlight, null);
  assert.equal(legacy.again, false);
  assert.equal(rescheduled, 1);
  await assert.rejects(
    coordinator.run(
      {},
      async () => {
        throw Error("failed");
      },
      reschedule,
    ),
    /failed/,
  );
  assert.equal(coordinator.busy, false, "Failure releases its owned request");
  await coordinator.run(
    {},
    async () => {},
    reschedule,
    () => true,
  );
  assert.equal(rescheduled, 2, "Renderer invalidation requests one follow-up");
});
