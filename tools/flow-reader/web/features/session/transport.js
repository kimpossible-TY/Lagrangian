import { requestReaderBody } from "../../reader-common/session/activity.js";

/** Bounded workers preserve result order and drain before reporting failure. */
export async function mapConcurrent(items, concurrency, action) {
  const results = new Array(items.length);
  let next = 0;
  let failure;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await action(items[index], index);
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    }
  };
  const limit = Math.max(1, Math.floor(Number(concurrency) || 4));
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, worker));
  if (failed) throw failure;
  return results;
}

/** Hold server geometry until a scroll burst settles, including window scrolling. */
export class ScrollBurstDebounce {
  constructor(article, changed, getRttMs = () => null) {
    Object.assign(this, { article, changed, getRttMs });
    this.lastScrollAt = null;
    this.listener = null;
  }

  attach() {
    if (this.listener || !this.article?.addEventListener) return;
    this.view = this.article.ownerDocument?.defaultView ?? globalThis.window;
    this.listener = () => {
      this.lastScrollAt = Date.now();
      this.changed();
    };
    this.article.addEventListener("scroll", this.listener, { passive: true, capture: true });
    this.view?.addEventListener("scroll", this.listener, { passive: true });
  }

  delay() {
    if (this.lastScrollAt === null) return 0;
    const padding = Math.max(0, Math.min(100, ((this.getRttMs() ?? 100) - 100) / 2));
    return Math.max(0, 250 + padding - (Date.now() - this.lastScrollAt));
  }

  dispose() {
    if (this.listener) {
      this.article.removeEventListener("scroll", this.listener, true);
      this.view?.removeEventListener("scroll", this.listener);
    }
    this.listener = null;
    this.lastScrollAt = null;
  }
}

/** One owner for cancellation and completion of replaceable renderer requests. */
export class LatestRequestCoordinator {
  constructor() {
    this.controller = null;
    this.inFlight = null;
    this.busy = false;
    this.again = false;
  }

  // Keep legacy renderer fields writable, including constructor-free test adapters.
  static for(owner) {
    if (!owner.requestCoordinator) {
      const coordinator = (owner.requestCoordinator = new LatestRequestCoordinator());
      for (const key of ["controller", "inFlight", "busy", "again"]) {
        // Unstarted legacy adapters expose undefined until their first request.
        coordinator[key] = owner[key];
        Object.defineProperty(owner, key, {
          configurable: true,
          get: () => coordinator[key],
          set: (value) => {
            coordinator[key] = value;
          },
        });
      }
    }
    return owner.requestCoordinator;
  }

  owns(controller) {
    return this.controller === controller && !controller.signal.aborted;
  }

  abort() {
    this.controller?.abort();
    this.controller = null;
    this.inFlight = null;
    this.busy = false;
    this.again = false;
  }

  abortIfStale(isStale) {
    if (!this.inFlight || !isStale(this.inFlight)) return false;
    this.abort();
    return true;
  }

  deferIfBusy() {
    if (!this.busy) return false;
    this.again = true;
    return true;
  }

  async run(metadata, work, reschedule, invalidated = () => false) {
    if (this.deferIfBusy()) return;
    const controller = (this.controller = new AbortController());
    this.inFlight = metadata;
    this.busy = true;
    try {
      return await work(controller);
    } finally {
      if (this.controller === controller) {
        const again = this.again || invalidated();
        this.controller = null;
        this.inFlight = null;
        this.busy = false;
        this.again = false;
        if (again) reschedule();
      }
    }
  }
}

/** Reader-origin requests preserve the hosted base path and bound pending work. */
export class ReaderTransport {
  constructor(request = globalThis.fetch.bind(globalThis)) {
    this.request = request;
    this.pending = new Set();
    this.rttMs = null;
  }

  async post(path, body, timeout) {
    return this.fetch(
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      timeout,
      "json",
    );
  }

  async get(path, { signal, timeout = 10000, format = "json", headers } = {}) {
    return this.fetch(path, { cache: "no-store", signal, headers }, timeout, format);
  }

  async fetch(path, options, timeout, format) {
    const now = () => globalThis.performance?.now() ?? Date.now();
    const started = now();
    const controller = new AbortController();
    this.pending.add(controller);
    try {
      const result = await requestReaderBody(
        (signal) => this.request(path, { ...options, signal }),
        {
          signal: options.signal, controller, timeout, format,
          onHttpError(status) { throw new Error(`Reader HTTP ${status}`); },
        },
      );
      const sample = Math.max(0, now() - started);
      this.rttMs = this.rttMs === null ? sample : 0.35 * sample + 0.65 * this.rttMs;
      return result;
    } finally {
      this.pending.delete(controller);
    }
  }
  dispose() {
    for (const controller of this.pending) controller.abort();
    this.pending.clear();
  }
}
