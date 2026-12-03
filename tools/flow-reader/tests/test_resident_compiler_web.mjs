import assert from "node:assert/strict";
import test from "node:test";
import { runOfflineWorker } from "../web/features/session/offline-worker.js";
import { BrowserCompilerClient } from "../web/compiler/client.js";

test("offline worker does not abort compiler-assets or section fetches without explicit abort signal", async () => {
  const listeners = new Map();
  const observedSignals = [];
  const scope = {
    registration: { scope: "https://reader.example/d/pde/" },
    caches: {
      async open() {
        return {
          async match() {
            return undefined;
          },
          async put() {},
          async add() {},
        };
      },
      async keys() {
        return [];
      },
      async delete() {},
    },
    clients: {
      async claim() {},
    },
    async fetch(request, init) {
      observedSignals.push({ url: request.url, hasSignal: Boolean(init?.signal) });
      return new Response("ok", { status: 200 });
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };

  runOfflineWorker(scope, { version: "v1", files: ["index.html", "reader.js"] });
  const onFetch = listeners.get("fetch");
  assert.equal(typeof onFetch, "function");

  const runRequest = async (path) => {
    let promised;
    onFetch({
      request: new Request(`https://reader.example/d/pde/${path}`),
      respondWith(p) {
        promised = p;
      },
    });
    const res = await promised;
    assert.equal(res.status, 200);
  };

  await runRequest("compiler-assets/compiler_bg.wasm?engine=abc123");
  await runRequest("api/sections/sec-1?revision=rev1");
  await runRequest("api/assets/deadbeef.svg");
  await runRequest("api/state");

  const byPath = new Map(
    observedSignals.map((entry) => [
      entry.url.replace("https://reader.example/d/pde/", ""),
      entry.hasSignal,
    ]),
  );
  assert.equal(byPath.get("compiler-assets/compiler_bg.wasm?engine=abc123"), false);
  assert.equal(byPath.get("api/sections/sec-1?revision=rev1"), false);
  assert.equal(byPath.get("api/assets/deadbeef.svg"), false);
  assert.equal(byPath.get("api/state"), true);
});

test("BrowserCompilerClient pins engine query parameter on wasmURL for immutable caching", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevFetch = globalThis.fetch;
  const prevWorker = globalThis.Worker;

  let capturedInit = null;
  globalThis.document = {
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { onLine: true, userAgent: "Macintosh", platform: "MacIntel", maxTouchPoints: 0 },
  });
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.endsWith("/api/compiler/config")) {
      return Response.json({
        enabled: true,
        engine: "eng-hash-99",
        moduleURL: "compiler-assets/compiler.js",
        wasmURL: "compiler_bg.wasm",
      });
    }
    if (href.endsWith("/api/compiler/register")) {
      return Response.json({
        worker: "tok-1",
        device: { id: "1234abcd", name: "Mac" },
        heartbeatSeconds: 10,
      });
    }
    if (href.endsWith("/api/compiler/poll")) {
      await new Promise((r) => setTimeout(r, 30));
      return Response.json({ task: null });
    }
    return Response.json({ ok: true });
  };
  globalThis.Worker = class MockWorker {
    postMessage(msg) {
      if (msg.type === "init") {
        capturedInit = msg;
        queueMicrotask(() =>
          this.onmessage?.({ data: { id: msg.id, ready: true, knownDigests: [] } }),
        );
      }
    }
    terminate() {}
  };

  const client = new BrowserCompilerClient();
  try {
    client.setEnabled(true);
    for (let i = 0; i < 20 && !capturedInit; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(capturedInit, "Worker init message should be dispatched");
    assert.ok(capturedInit.moduleURL.endsWith("/compiler-assets/compiler.js"));
    assert.ok(
      capturedInit.wasmURL.endsWith("/compiler-assets/compiler_bg.wasm?engine=eng-hash-99"),
      `Expected engine-pinned wasmURL, got ${capturedInit.wasmURL}`,
    );
  } finally {
    client.dispose();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
    globalThis.fetch = prevFetch;
    globalThis.Worker = prevWorker;
  }
});
