import { mapConcurrent } from "./transport.js";

const contentAddressedAsset = /^api\/assets\/[0-9a-f]{64}\.(?:svg|png|jpg|webp|gif)$/;

/** Transactional accepted snapshots. A failed download never changes the pointer. */
export class OfflineSnapshots {
  constructor({ caches, fetch, base, prefix, nonce = () => crypto.randomUUID(), concurrency = 4 }) {
    Object.assign(this, { caches, fetch, base, prefix, nonce, concurrency });
  }

  url(path) {
    const url = new URL(path, this.base);
    if (!url.href.startsWith(this.base) || url.origin !== new URL(this.base).origin)
      throw new Error("Snapshot resource is outside the Reader");
    return url.href;
  }

  async pointer() {
    const meta = await this.caches.open(this.prefix + "meta");
    const response = await meta.match(this.url("__offline_pointer__"));
    return response ? response.json() : {};
  }

  async download(path, signal) {
    const response = await this.fetch(this.url(path), { cache: "no-store", signal });
    if (!response.ok) throw new Error(`Offline download HTTP ${response.status}`);
    return response;
  }

  identity({ state, manifest, resources }) {
    if (
      !state.revision ||
      state.revision !== manifest.revision ||
      state.documentID !== manifest.documentID ||
      // An omitted state token supports older inventories; explicit null means
      // there is no change. Never label stale manifest metadata with a new token.
      (state.changeToken !== undefined &&
        state.changeToken !== (manifest.lastChange?.token ?? null)) ||
      !Array.isArray(resources)
    )
      throw new Error("Invalid offline snapshot");
    return JSON.stringify([
      state.documentID,
      state.revision,
      state.service,
      state.changeToken ?? manifest.lastChange?.token ?? null,
    ]);
  }

  async previousResources(pointer, manifest) {
    if (!pointer.current || !pointer.current.startsWith(this.prefix + "snapshot-")) return null;
    const cache = await this.caches.open(pointer.current);
    const state = await (await cache.match(this.url("api/state")))?.json();
    if (state?.documentID !== manifest.documentID || !state?.revision) return null;
    const oldRevision = encodeURIComponent(state.revision);
    const previous = await (
      await cache.match(this.url(`api/manifest?revision=${oldRevision}`))
    )?.json();
    if (previous?.documentID !== manifest.documentID || previous?.revision !== state.revision)
      return null;

    const oldHashes = new Map(previous.sections?.map(({ id, contentHash }) => [id, contentHash]));
    const sections = new Map();
    const revision = encodeURIComponent(manifest.revision);
    for (const { id, contentHash } of manifest.sections ?? []) {
      if (!/^[0-9a-f]{16}$/.test(contentHash) || oldHashes.get(id) !== contentHash) continue;
      const path = `api/sections/${encodeURIComponent(id)}`;
      sections.set(`${path}?revision=${revision}`, `${path}?revision=${oldRevision}`);
    }
    return { cache, sections };
  }

  async reuse(path, previous) {
    if (!previous) return undefined;
    const cachedPath = contentAddressedAsset.test(path) ? path : previous.sections.get(path);
    const response = cachedPath && (await previous.cache.match(this.url(cachedPath)));
    return response?.ok ? response : undefined;
  }

  async save() {
    const inventory = await (await this.download("api/offline")).json();
    const { state, manifest, resources } = inventory;
    const identity = this.identity(inventory);
    const pointer = await this.pointer();
    if (pointer.identity === identity) return;
    const name = this.prefix + "snapshot-" + this.nonce();
    const cache = await this.caches.open(name);
    try {
      // Validate the entire inventory before starting any resource requests.
      for (const path of resources) {
        if (
          typeof path !== "string" ||
          (!path.startsWith("api/sections/") && !path.startsWith("api/assets/"))
        )
          throw new Error("Invalid offline resource");
        const url = new URL(this.url(path));
        const relative = url.pathname.slice(new URL(this.base).pathname.length);
        if (!relative.startsWith("api/sections/") && !relative.startsWith("api/assets/"))
          throw new Error("Invalid offline resource");
      }
      // Missing or unreadable older metadata just leaves the resources uncached.
      const canReuse =
        manifest.sections?.some(({ contentHash }) => contentHash) ||
        resources.some((path) => contentAddressedAsset.test(path));
      const previous = canReuse
        ? await this.previousResources(pointer, manifest).catch(() => null)
        : null;
      const controller = new AbortController();
      await mapConcurrent(resources, this.concurrency, async (path) => {
        try {
          const response =
            (previous && (await this.reuse(path, previous))) ??
            (await this.download(path, controller.signal));
          if (controller.signal.aborted) throw new DOMException("Download aborted", "AbortError");
          await cache.put(this.url(path), response);
        } catch (error) {
          controller.abort();
          throw error;
        }
      });
      const current = await (await this.download("api/offline")).json();
      if (this.identity(current) !== identity)
        throw new Error("Document changed while saving offline snapshot");
      await cache.put(this.url("api/state"), Response.json(state));
      await cache.put(
        this.url(`api/manifest?revision=${encodeURIComponent(state.revision)}`),
        Response.json(manifest),
      );
      const meta = await this.caches.open(this.prefix + "meta");
      await meta.put(
        this.url("__offline_pointer__"),
        Response.json({
          current: name,
          previous: pointer.current,
          identity,
        }),
      );
    } catch (error) {
      await this.caches.delete(name);
      throw error;
    }
    // Keep the previous revision for a reader already displaying its manifest.
    // Cleanup failure cannot invalidate the committed pointer.
    for (const old of await this.caches.keys()) {
      if (old.startsWith(this.prefix + "snapshot-") && old !== name && old !== pointer.current)
        await this.caches.delete(old).catch(() => {});
    }
  }

  async match(request) {
    const pointer = await this.pointer();
    for (const name of [pointer.current, pointer.previous].filter(Boolean)) {
      const response = await (await this.caches.open(name)).match(request);
      if (response) return response;
    }
    return undefined;
  }
}

export function runOfflineWorker(scope, config) {
  const base = scope.registration.scope;
  const prefix = `flow-offline-v1:${base}:`;
  const shellName = prefix + "shell-" + config.version;
  const snapshots = new OfflineSnapshots({
    caches: scope.caches,
    fetch: scope.fetch.bind(scope),
    base,
    prefix,
  });
  const staticURLs = new Set(config.files.map((path) => new URL(path, base).href));
  let saving = null;
  scope.addEventListener("install", (event) => {
    event.waitUntil(
      (async () => {
        const cache = await scope.caches.open(shellName);
        try {
          // All manifest-listed MathJax chunks/fonts are needed for offline reflow.
          for (const url of staticURLs) await cache.add(new Request(url, { cache: "reload" }));
        } catch (error) {
          await scope.caches.delete(shellName);
          throw error;
        }
      })(),
    );
  });
  scope.addEventListener("activate", (event) => event.waitUntil(scope.clients.claim()));
  scope.addEventListener("message", (event) => {
    if (event.data?.type === "activate-update") {
      event.waitUntil(scope.skipWaiting());
      return;
    }
    if (event.data?.type !== "save-offline") return;
    if (!saving)
      saving = snapshots.save().finally(() => {
        saving = null;
      });
    event.waitUntil(
      saving.then(
        () => event.ports[0]?.postMessage({ saved: true }),
        (error) => event.ports[0]?.postMessage({ saved: false, error: String(error) }),
      ),
    );
  });
  scope.addEventListener("fetch", (event) => {
    const { request } = event;
    if (request.method !== "GET" || !request.url.startsWith(base)) return;
    const url = new URL(request.url);
    const path = url.pathname.slice(new URL(base).pathname.length);
    if (path === "api/events") return;
    const immutable =
      Boolean(url.searchParams.get("revision")) &&
      (path === "api/manifest" ||
        path.startsWith("api/sections/") ||
        path.startsWith("api/assets/"));
    const largeTransfer =
      immutable ||
      path.startsWith("compiler-assets/") ||
      path.startsWith("api/assets/") ||
      path.startsWith("api/sections/");
    url.search = "";
    if (request.mode === "navigate" || staticURLs.has(url.href)) {
      event.respondWith(
        (async () => {
          const shell = await scope.caches.open(shellName);
          return (
            (await shell.match(
              request.mode === "navigate" ? new URL("index.html", base).href : url.href,
            )) ?? scope.fetch(request)
          );
        })(),
      );
    } else {
      event.respondWith(
        (async () => {
          if (immutable && request.headers.get("X-Flow-Cache") !== "bypass") {
            const cached = await snapshots.match(request);
            if (cached) return cached;
          }
          const controller = largeTransfer ? null : new AbortController();
          const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
          try {
            return await scope.fetch(
              request,
              controller ? { signal: controller.signal } : undefined,
            );
          } catch {
            const cached = await snapshots.match(request);
            if (cached) return cached;
            // Optional live services have no offline representation. A bounded
            // HTTP failure lets callers recover without rejecting respondWith.
            return Response.json(
              { error: "Reader service is unavailable offline" },
              {
                status: 503,
                headers: { "Cache-Control": "no-store" },
              },
            );
          } finally {
            if (timer !== null) clearTimeout(timer);
          }
        })(),
      );
    }
  });
}
