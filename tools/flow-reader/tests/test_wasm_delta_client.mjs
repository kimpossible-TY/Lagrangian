import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import test from "node:test";
import { CacheMissError, DigestCache, SnapshotCompiler } from "./wasm-benchmark/runtime.js";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const key = (number) => number.toString(16).padStart(64, "0");
const input = (path, text) => {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  return { path, sha256: digest(bytes), data: Buffer.from(bytes).toString("base64") };
};
const delta = ({ path, sha256 }) => ({ path, sha256, cached: true });
const source = input("/workspace/main.typ", "source");
const font = input("font-0", "font");
const snapshot = (files = [source], fonts = [font]) => ({
  schemaVersion: 1, identity: "identity", engine: "engine", target: "html",
  entry: source.path, inputs: {}, timestamp: 123, files, fonts,
});

function replaceGlobals(t, values) {
  const saved = Object.fromEntries(Object.keys(values).map((name) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(values))
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  t.after(() => {
    for (const [name, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
}

function wasmHarness() {
  const calls = [];
  const instances = [];
  const module = {
    memory_bytes: () => 65536,
    BrowserCompiler: class {
      constructor() {
        instances.push(this);
        this.files = new Map();
        this.fonts = [];
        calls.push("new");
      }
      add_font(bytes) {
        this.fonts.push(bytes.slice());
        calls.push("font");
      }
      set_file(path, bytes) {
        this.files.set(path, bytes.slice());
        calls.push(["set", path]);
      }
      remove_file(path) {
        this.files.delete(path);
        calls.push(["remove", path]);
      }
      compile(...args) {
        calls.push(["compile", ...args]);
        return {
          ok: () => true, diagnostics: () => "", artifact: () => new Uint8Array([1, 2, 3]),
          dependencies: () => JSON.stringify([source.path]), free: () => calls.push("result-free"),
        };
      }
      free() {
        calls.push("free");
      }
    },
  };
  return { module, calls, instances };
}

test("DigestCache tracks bytes, promotes get, and evicts by byte and entry budgets", () => {
  const cache = new DigestCache(6, 2);
  assert.equal(new DigestCache().maxBytes, 128 * 1024 * 1024);
  assert.equal(new DigestCache().maxEntries, 8192);
  const a = new Uint8Array([1, 2]), b = new Uint8Array([3, 4]);
  assert.equal(cache.set(key(1), a), cache);
  cache.set(key(2), b);
  assert.equal(cache.totalBytes, 4);
  assert.equal(cache.has(key(1)), true);
  assert.deepEqual(cache.digests(), [key(1), key(2)]);
  assert.equal(cache.get(key(1)), a);
  cache.set(key(3), new Uint8Array(3));
  assert.deepEqual(cache.digests(), [key(1), key(3)]);
  assert.equal(cache.get(key(2)), undefined);
  cache.set(key(1), new Uint8Array(4));
  assert.deepEqual(cache.digests(), [key(1)]);
  assert.equal(cache.totalBytes, 4);
  cache.set(key(1), new Uint8Array(7));
  assert.equal(cache.totalBytes, 4);
  assert.equal(cache.delete(key(1)), true);
  assert.equal(cache.delete(key(1)), false);
  cache.set(key(4), new Uint8Array(0));
  cache.clear();
  assert.equal(cache.size, 0);
  assert.equal(cache.totalBytes, 0);
  assert.deepEqual(cache.digests(), []);
  const empty = new DigestCache(0, 0);
  empty.set(key(1), new Uint8Array(0));
  assert.equal(empty.size, 0);
  for (const args of [[-1, 1], [1, -1], [NaN, 1], [1, 1.5]])
    assert.throws(() => new DigestCache(...args), TypeError);
  assert.throws(() => cache.set("bad", a), TypeError);
  assert.throws(() => cache.set(key(1), []), TypeError);
});

test("SnapshotCompiler reuses verified delta files/fonts and preserves result and lifecycle", async (t) => {
  replaceGlobals(t, { crypto: webcrypto });
  const { module, calls, instances } = wasmHarness();
  const progress = [];
  const compiler = new SnapshotCompiler(module, "engine", (event) => progress.push(event));
  const first = await compiler.compile(snapshot());
  assert.deepEqual(Object.keys(first).sort(),
    ["identity", "returncode", "stderr", "artifact", "dependencies", "metrics"].sort());
  assert.deepEqual(first.artifact, new Uint8Array([1, 2, 3]));
  assert.equal(first.metrics.run, 1);
  assert.deepEqual(compiler.knownDigests(), [font.sha256, source.sha256]);
  const second = await compiler.compile(snapshot([delta(source)], [delta(font)]));
  assert.equal(second.metrics.run, 2);
  assert.equal(instances.length, 1);
  assert.equal(calls.filter((call) => Array.isArray(call) && call[0] === "set").length, 1);
  assert.equal(calls.filter((call) => call === "font").length, 1);
  assert.deepEqual(progress.slice(-4).map((event) => event.phase),
    ["fonts", "files", "evaluating", "output"]);
  const moved = { ...delta(source), path: "/workspace/moved.typ" };
  await compiler.compile(snapshot([moved], [delta(font)]));
  assert.equal(instances[0].files.has(source.path), false);
  assert.deepEqual(instances[0].files.get(moved.path), new TextEncoder().encode("source"));
  compiler.clearCache();
  assert.deepEqual(compiler.knownDigests(), []);
  assert.equal(compiler.compiler, instances[0]);
  await compiler.compile(snapshot());
  compiler.dispose();
  assert.equal(compiler.compiler, null);
  assert.equal(compiler.fonts, null);
  assert.equal(compiler.files.size, 0);
  assert.equal(compiler.cache.size, 0);
  assert.equal(calls.filter((call) => call === "free").length, 1);
  assert.equal(calls.filter((call) => call === "result-free").length, 4);
});

test("all active files and fonts refresh LRU recency even when already in WASM", async (t) => {
  replaceGlobals(t, { crypto: webcrypto });
  const { module } = wasmHarness();
  const compiler = new SnapshotCompiler(module, "engine", undefined, { maxCacheEntries: 3 });
  await compiler.compile(snapshot());
  const unrelated = new Uint8Array([99]);
  compiler.cache.set(digest(unrelated), unrelated);
  await compiler.compile(snapshot([delta(source)], [delta(font)]));
  assert.deepEqual(compiler.knownDigests(), [digest(unrelated), font.sha256, source.sha256]);
  const next = new Uint8Array([100]);
  compiler.cache.set(digest(next), next);
  assert.equal(compiler.cache.has(digest(unrelated)), false);
  assert.equal(compiler.cache.has(font.sha256), true);
  assert.equal(compiler.cache.has(source.sha256), true);
});

test("cache misses and corruption are atomic before fonts, files or fresh cache insertions", async (t) => {
  replaceGlobals(t, { crypto: webcrypto });
  const { module, calls } = wasmHarness();
  const compiler = new SnapshotCompiler(module, "engine");
  await compiler.compile(snapshot());
  const original = compiler.compiler;
  const files = [...compiler.files];
  const fonts = compiler.fonts;
  const before = calls.length;
  const fresh = input("/workspace/new.typ", "fresh");
  const absent = input("font-1", "absent");
  compiler.cache.get(source.sha256)[0] ^= 1;
  await assert.rejects(compiler.compile(snapshot([fresh, delta(source)], [delta(absent), delta(font)])),
    (error) => {
      assert.ok(error instanceof CacheMissError);
      assert.equal(error.code, "cache-miss");
      assert.deepEqual(new Set(error.missingDigests), new Set([absent.sha256, source.sha256]));
      return true;
    });
  assert.equal(compiler.compiler, original);
  assert.deepEqual([...compiler.files], files);
  assert.equal(compiler.fonts, fonts);
  assert.equal(calls.length, before);
  assert.equal(compiler.cache.has(source.sha256), false);
  assert.equal(compiler.cache.has(fresh.sha256), false);
  assert.equal(compiler.cache.has(font.sha256), true);
  // Fresh bytes for a missing delta cannot silently repair it within the same snapshot.
  await assert.rejects(compiler.compile(snapshot([source, { ...delta(source), path: "alias" }], [])),
    CacheMissError);
  assert.equal(compiler.cache.has(source.sha256), false);
  await compiler.compile(snapshot());
  assert.equal(compiler.compiler, original);
});

test("failed input preflight preserves cache recency and evicts only corrupt entries", async (t) => {
  replaceGlobals(t, { crypto: webcrypto });
  const { module, calls } = wasmHarness();
  const compiler = new SnapshotCompiler(module, "engine");
  await compiler.compile(snapshot());
  const unrelated = new Uint8Array([99]);
  compiler.cache.set(digest(unrelated), unrelated);
  const known = compiler.knownDigests();
  const bytes = compiler.cache.totalBytes;
  const before = calls.length;
  const absent = delta(input("/workspace/absent.typ", "absent"));
  await assert.rejects(compiler.compile(snapshot([absent], [delta(font)])), CacheMissError);
  assert.deepEqual(compiler.knownDigests(), known);
  assert.equal(compiler.cache.totalBytes, bytes);
  await assert.rejects(compiler.compile(snapshot([{ ...source, data: btoa("wrong") }], [delta(font)])),
    /hash mismatch/);
  assert.deepEqual(compiler.knownDigests(), known);
  assert.equal(compiler.cache.totalBytes, bytes);
  compiler.cache.peek(source.sha256)[0] ^= 1;
  await assert.rejects(compiler.compile(snapshot([delta(source)], [delta(font)])), CacheMissError);
  assert.deepEqual(compiler.knownDigests(), known.filter((sha256) => sha256 !== source.sha256));
  assert.equal(compiler.cache.totalBytes, bytes - Buffer.from(source.data, "base64").length);
  assert.equal(calls.length, before);
});

test("cached fonts and files are pinned before fresh bytes can evict them", async (t) => {
  replaceGlobals(t, { crypto: webcrypto });
  const { module, instances } = wasmHarness();
  const compiler = new SnapshotCompiler(module, "engine", undefined,
    { maxCacheBytes: 16, maxCacheEntries: 2 });
  await compiler.compile(snapshot());
  const fresh = input("/workspace/fresh.typ", "fresh-content");
  const newFont = input("font-1", "new-font");
  await compiler.compile(snapshot([fresh, delta(source)], [newFont, delta(font)]));
  assert.equal(instances.length, 2);
  assert.deepEqual(instances[1].fonts[1], new TextEncoder().encode("font"));
  assert.deepEqual(instances[1].files.get(source.path), new TextEncoder().encode("source"));
  assert.ok(compiler.cache.totalBytes <= 16);
  assert.ok(compiler.cache.size <= 2);
});

test("fresh bytes and every SHA-256 are validated before modifying compiler or cache", async (t) => {
  replaceGlobals(t, { crypto: webcrypto });
  const { module, calls } = wasmHarness();
  const compiler = new SnapshotCompiler(module, "engine");
  await compiler.compile(snapshot());
  const before = calls.length;
  const known = compiler.knownDigests();
  const newFont = input("font-1", "new-font");
  for (const bad of ["A".repeat(64), "g".repeat(64), "a".repeat(63), `${"a".repeat(64)}\n`, null, 12]) {
    await assert.rejects(compiler.compile(snapshot([{ ...source, sha256: bad }], [newFont])),
      /Invalid compiler input digest/);
    await assert.rejects(compiler.compile(snapshot([source], [{ ...font, sha256: bad }])),
      /Invalid compiler input digest/);
  }
  await assert.rejects(compiler.compile(snapshot([{ ...source, data: btoa("wrong") }], [newFont])),
    /hash mismatch/);
  await assert.rejects(compiler.compile(snapshot([source], [{ ...font, data: btoa("wrong") }])),
    /hash mismatch/);
  await assert.rejects(compiler.compile(snapshot([{ ...source, data: undefined }], [newFont])),
    /Invalid compiler input size/);
  await assert.rejects(compiler.compile(snapshot([source, source])), /input path/);
  await assert.rejects(compiler.compile({ ...snapshot(), engine: "other" }), /Unsupported/);
  assert.equal(calls.length, before);
  assert.deepEqual(compiler.knownDigests(), known);
  assert.equal(compiler.cache.has(newFont.sha256), false);
});

test("snapshot byte limit includes both cached and fresh content, including repeated digests", async (t) => {
  replaceGlobals(t, { crypto: webcrypto });
  const { module, calls } = wasmHarness();
  const compiler = new SnapshotCompiler(module, "engine");
  const megabyte = new Uint8Array(1024 * 1024);
  const large = input(source.path, megabyte);
  await compiler.compile(snapshot([large], []));
  const fonts = Array.from({ length: 127 }, (_, index) => ({ ...delta(large), path: `font-${index}` }));
  await compiler.compile(snapshot([large], fonts));
  const before = calls.length;
  const oversized = input(source.path, new Uint8Array(megabyte.length + 1));
  await assert.rejects(compiler.compile(snapshot([oversized], fonts)), /byte limit/);
  assert.equal(calls.length, before);
  assert.equal(compiler.cache.has(oversized.sha256), false);
});

test("worker keeps compiler alive on cache miss, clears cache, and disposes on fatal errors", async (t) => {
  const { module, calls } = wasmHarness();
  const messages = [];
  replaceGlobals(t, {
    crypto: webcrypto, __deltaWasm: module, onmessage: undefined,
    location: { href: import.meta.url, origin: "null" },
    postMessage: (data, transfer) => messages.push({ data, transfer }),
  });
  const moduleURL = `data:text/javascript,${encodeURIComponent(`
    export default async function () {}
    export const BrowserCompiler = globalThis.__deltaWasm.BrowserCompiler;
    export const memory_bytes = globalThis.__deltaWasm.memory_bytes;
  `)}`;
  await import("./wasm-benchmark/worker.js?delta-test");
  const send = async (data) => {
    await globalThis.onmessage({ data });
    return messages.at(-1);
  };
  const ready = await send({ id: 1, type: "init", engine: "engine", moduleURL,
    wasmURL: "data:application/wasm;base64," });
  assert.equal(ready.data.ready, true);
  assert.deepEqual(ready.data.knownDigests, []);
  const success = await send({ id: 2, type: "compile", snapshot: snapshot() });
  assert.deepEqual(success.data.knownDigests, [font.sha256, source.sha256]);
  assert.deepEqual(success.transfer, [success.data.artifact.buffer]);
  const absent = delta(input("/workspace/missing", "missing"));
  const miss = await send({ id: 3, type: "compile", snapshot: snapshot([absent], []) });
  assert.deepEqual(miss.data, { id: 3, cacheMiss: true,
    error: "Compiler input cache miss", knownDigests: [] });
  assert.equal(calls.includes("free"), false);
  const cleared = await send({ id: 4, type: "compile", snapshot: snapshot([delta(source)], []) });
  assert.equal(cleared.data.cacheMiss, true);
  const recovered = await send({ id: 5, type: "compile", snapshot: snapshot() });
  assert.equal(recovered.data.returncode, 0);
  assert.equal(calls.filter((call) => call === "new").length, 1);
  const fatal = await send({ id: 6, type: "compile", snapshot: { ...snapshot(), engine: "wrong" } });
  assert.match(fatal.data.error, /Unsupported compiler snapshot/);
  assert.deepEqual(Object.keys(fatal.data).sort(), ["error", "id"]);
  assert.equal(calls.filter((call) => call === "free").length, 1);
  const disposed = await send({ id: 7, type: "compile", snapshot: snapshot() });
  assert.match(disposed.data.error, /not initialized/);
});
