import assert from "node:assert/strict";
import test from "node:test";
import { runOfflineWorker } from "../web/features/session/offline-worker.js";

test("offline worker does not abort assets or section fetches without explicit abort signal", async () => {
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

  await runRequest("api/sections/sec-1?revision=rev1");
  await runRequest("api/assets/deadbeef.svg");
  await runRequest("api/state");

  const byPath = new Map(
    observedSignals.map((entry) => [
      entry.url.replace("https://reader.example/d/pde/", ""),
      entry.hasSignal,
    ]),
  );
  assert.equal(byPath.get("api/sections/sec-1?revision=rev1"), false);
  assert.equal(byPath.get("api/assets/deadbeef.svg"), false);
  assert.equal(byPath.get("api/state"), true);
});
