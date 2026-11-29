import assert from "node:assert/strict";
import { createHash, randomBytes, webcrypto } from "node:crypto";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { CacheMissError, DigestCache, SnapshotCompiler } from "../web/compiler/runtime.js";
import { BrowserCompilerClient, compressGzip, MAX_POLL_DIGESTS } from "../web/compiler/client.js";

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
  await import("../web/compiler/worker.js?delta-test");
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

test("compressGzip drains concurrently under backpressure and returns null on absence/failure", async (t) => {
  const bytes = randomBytes(2 * 1024 * 1024);
  const compressed = await compressGzip(bytes);
  assert.ok(compressed instanceof Uint8Array);
  assert.deepEqual(gunzipSync(compressed), bytes);
  replaceGlobals(t, { CompressionStream: undefined });
  assert.equal(await compressGzip(bytes), null);
  globalThis.CompressionStream = class {
    constructor() { throw new Error("unsupported"); }
  };
  assert.equal(await compressGzip(bytes), null);
  globalThis.CompressionStream = class {
    constructor() {
      return new TransformStream({ transform() { throw new Error("compression failed"); } });
    }
  };
  assert.equal(await compressGzip(bytes), null);
});

function browserHarness(t, { results = [], initialized = [], polls = [], resultStatuses = [],
  compression = globalThis.CompressionStream } = {}) {
  const requests = [], storage = new Map(), workers = [], sessions = [];
  const events = { addEventListener() {}, removeEventListener() {} };
  let client;
  t.after(() => client?.dispose());
  replaceGlobals(t, {
    document: { ...events, visibilityState: "visible" }, window: events,
    navigator: { onLine: true, userAgent: "test" }, CompressionStream: compression,
    sessionStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    Worker: class {
      constructor() {
        workers.push(this);
        sessions.push(client.session);
        this.terminated = false;
      }
      postMessage(body) {
        queueMicrotask(() => {
          const response = body.type === "init" ? { ready: true, knownDigests: initialized } : results.shift();
          assert.ok(response, "unexpected compiler request");
          this.onmessage({ data: { id: body.id, ...response } });
        });
      }
      terminate() { this.terminated = true; }
    },
    fetch: async (url, options) => {
      const action = new URL(url).pathname.split("/").at(-1);
      const body = options?.body === undefined ? null : JSON.parse(
        options.headers["Content-Encoding"] === "gzip"
          ? gunzipSync(options.body).toString("utf8") : options.body);
      requests.push({ action, body, options });
      let value = {};
      if (action === "config") value = { enabled: true, engine: "engine", moduleURL: "module.js", wasmURL: "module.wasm" };
      else if (action === "register") value = { worker: "secret-token", device: { id: "1234abcd" }, heartbeatSeconds: 1000 };
      else if (action === "poll") {
        if (polls.length) value = { task: polls.shift() };
        else { client.stop(); value = { task: null }; }
      } else if (action === "result") value = { accepted: body.result.returncode === 0 };
      const status = action === "result" ? (resultStatuses.shift() ?? 200) : 200;
      return { ok: status === 200, status, json: async () => value };
    },
  });
  client = new BrowserCompilerClient();
  // Avoid unrelated timer traffic; compile responses still use the real message handler.
  client.heartbeat = async () => {};
  return { client, requests, storage, workers, sessions };
}

const task = (number) => ({ job: `job-${number}`, lease: `lease-${number}`, timeoutMs: 1000, snapshot: snapshot() });
const success = (knownDigests) => ({ identity: "identity", returncode: 0, stderr: "", artifact: new Uint8Array([1, 2, 3]),
  dependencies: [source.path], metrics: { run: 1 }, knownDigests });
const cacheMiss = { cacheMiss: true, error: "cache is missing", knownDigests: [] };

test("client sends worker digests on poll and gzip results without worker-only fields", async (t) => {
  const { client, requests, storage } = browserHarness(t, { initialized: [font.sha256],
    polls: [task(1)], results: [success([font.sha256, source.sha256])] });
  await client.start();
  const polls = requests.filter((request) => request.action === "poll");
  assert.deepEqual(polls.map((request) => request.body.knownDigests),
    [[font.sha256], [font.sha256, source.sha256]]);
  const result = requests.find((request) => request.action === "result");
  assert.equal(result.options.headers["Content-Encoding"], "gzip");
  assert.equal(result.options.headers["Content-Type"], "application/json");
  assert.ok(result.options.body instanceof Uint8Array);
  assert.equal(result.body.result.artifact, "AQID");
  assert.equal(result.body.result.identity, "identity");
  assert.equal(result.body.result.knownDigests, undefined);
  assert.equal(result.body.result.id, undefined);
  assert.equal(result.body.worker, "secret-token");
  assert.deepEqual(Object.keys(requests.find((request) => request.action === "release").body).sort(),
    ["reason", "worker"]);
  assert.ok([...storage.values()].every((value) => !value.includes("secret-token") && !value.includes("knownDigests")));
});

test("poll caps 8192 worker digests to the most recent 3500 within the HTTP body limit", async (t) => {
  assert.equal(MAX_POLL_DIGESTS, 3500);
  const initialized = Array.from({ length: 8192 }, (_, index) => key(index));
  const updated = [...initialized].reverse();
  const { client, requests, sessions } = browserHarness(t, {
    initialized, polls: [task(1)], results: [success(updated)],
  });
  await client.start();
  const polls = requests.filter((request) => request.action === "poll");
  assert.equal(polls.length, 2);
  for (const [index, known] of [initialized, updated].entries()) {
    assert.deepEqual(polls[index].body.knownDigests, known.slice(-MAX_POLL_DIGESTS));
    const bytes = Buffer.byteLength(polls[index].options.body, "utf8");
    assert.ok(bytes < 240000);
    assert.ok(bytes <= 262144);
    assert.equal(polls[index].options.headers["Content-Encoding"], undefined);
  }
  assert.deepEqual(sessions[0].knownDigests, updated);
});

for (const status of [400, 415]) {
  for (const miss of [false, true]) {
    test(`gzip HTTP ${status} retries ${miss ? "cache-miss failure" : "normal result"} and disables compression for the session`, async (t) => {
      const { client, requests, sessions } = browserHarness(t, {
        initialized: [source.sha256], polls: [task(1), task(2)],
        results: [miss ? cacheMiss : success([source.sha256]), success([source.sha256])],
        resultStatuses: [status, 200, 200],
      });
      await client.start();
      assert.equal(client.lastError, null);
      const results = requests.filter((request) => request.action === "result");
      assert.equal(results.length, 3);
      assert.equal(results[0].options.headers["Content-Encoding"], "gzip");
      assert.ok(results[0].options.body instanceof Uint8Array);
      assert.deepEqual(results[1].body, results[0].body);
      assert.equal(results[1].options.body, gunzipSync(results[0].options.body).toString("utf8"));
      assert.equal(results[0].body.result.returncode, miss ? 1 : 0);
      assert.equal(results[0].body.result.stderr, miss ? "cache is missing" : "");
      for (const request of results.slice(1)) {
        assert.equal(request.options.headers["Content-Encoding"], undefined);
        assert.equal(request.options.headers["Content-Type"], "application/json");
        assert.equal(typeof request.options.body, "string");
      }
      assert.equal(results[2].body.job, "job-2");
      assert.equal(results[2].body.result.returncode, 0);
      assert.equal(sessions[0].gzipSupported, false);
      assert.equal(sessions.length, 1);
      const polls = requests.filter((request) => request.action === "poll");
      assert.deepEqual(polls[1].body.knownDigests, miss ? [] : [source.sha256]);
      assert.equal(requests.find((request) => request.action === "release").body.reason, "released");
    });
  }
}

test("client recovers cache miss with immediate failed lease submission and an empty poll", async (t) => {
  const { client, requests, workers } = browserHarness(t, { initialized: [source.sha256],
    polls: [task(1), task(2)], results: [cacheMiss, success([source.sha256])] });
  const failures = [];
  const originalFail = client.fail.bind(client);
  client.fail = (session, error) => { failures.push(error); originalFail(session, error); };
  await client.start();
  assert.equal(failures.length, 0);
  assert.equal(workers.length, 1);
  const polls = requests.filter((request) => request.action === "poll");
  assert.deepEqual(polls.map((request) => request.body.knownDigests), [[source.sha256], [], [source.sha256]]);
  const results = requests.filter((request) => request.action === "result");
  assert.equal(results.length, 2);
  assert.deepEqual(results[0].body, { worker: "secret-token", job: "job-1", lease: "lease-1", result: {
    identity: "identity", returncode: 1, stderr: "cache is missing", artifact: "", dependencies: [],
  } });
  assert.equal(results[1].body.result.returncode, 0);
  assert.ok(requests.indexOf(results[0]) < requests.indexOf(polls[1]));
  assert.equal(requests.filter((request) => request.action === "release").length, 1);
});

test("cache miss after polling an empty digest list submits failure and terminates without spinning", async (t) => {
  const { client, requests, workers } = browserHarness(t, {
    polls: [task(1)], results: [cacheMiss],
  });
  await client.start();
  assert.equal(requests.filter((request) => request.action === "poll").length, 1);
  assert.equal(requests.filter((request) => request.action === "result").length, 1);
  assert.equal(requests.find((request) => request.action === "release").body.reason, "compile-error");
  assert.equal(workers[0].terminated, true);
  assert.equal(client.session, null);
});

test("repeated cache miss gets one reset then terminates", async (t) => {
  const { client, requests } = browserHarness(t, { initialized: [source.sha256],
    polls: [task(1), task(2)], results: [cacheMiss, cacheMiss] });
  await client.start();
  assert.equal(requests.filter((request) => request.action === "poll").length, 2);
  assert.equal(requests.filter((request) => request.action === "result").length, 2);
  assert.equal(requests.find((request) => request.action === "release").body.reason, "compile-error");
});

test("fatal worker response terminates session with compile-error", async (t) => {
  const { client, requests, workers } = browserHarness(t, { polls: [task(1)], results: [{ error: "fatal" }] });
  await client.start();
  assert.equal(requests.find((request) => request.action === "release").body.reason, "compile-error");
  assert.equal(workers[0].terminated, true);
});

for (const [name, compression] of [
  ["absent", undefined],
  ["failing", class { constructor() { throw new Error("compression unavailable"); } }],
]) {
  test(`result upload falls back to plain JSON when CompressionStream is ${name}`, async (t) => {
    const { client, requests } = browserHarness(t, { compression, polls: [task(1)], results: [success([])] });
    // Passing undefined to a defaulted option selects the default; explicitly remove it here.
    if (name === "absent") globalThis.CompressionStream = undefined;
    await client.start();
    const result = requests.find((request) => request.action === "result");
    assert.equal(typeof result.options.body, "string");
    assert.equal(result.options.headers["Content-Encoding"], undefined);
    assert.equal(result.body.result.artifact, "AQID");
    assert.equal(result.body.result.knownDigests, undefined);
  });
}
