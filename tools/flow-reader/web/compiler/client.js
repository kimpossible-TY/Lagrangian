/** Foreground capacity only. Server leases own tasks and accepted publication. */
export const MAX_POLL_DIGESTS = 3500;

export async function compressGzip(bytes) {
  if (typeof globalThis.CompressionStream !== "function") return null;
  try {
    const stream = new globalThis.CompressionStream("gzip");
    const reader = stream.readable.getReader();
    const writer = stream.writable.getWriter();
    const [chunks] = await Promise.all([
      (async () => {
        const chunks = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) return chunks;
          chunks.push(value);
        }
      })(),
      (async () => {
        await writer.write(bytes);
        await writer.close();
      })(),
    ]);
    const result = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  } catch {
    return null;
  }
}

export class BrowserCompilerClient {
  constructor({ changed = () => {} } = {}) {
    this.state = "idle";
    this.lastError = null;
    this.changed = (state) => {
      this.state = state;
      changed(state);
    };
    this.enabled = false;
    this.disposed = false;
    this.session = null;
    this.retry = null;
    this.journalKey = `flow-reader:${new URL("../", import.meta.url).pathname}:compiler-session`;
    this.recoveryMode = "page-restart";
    try {
      this.previous = JSON.parse(globalThis.sessionStorage?.getItem(this.journalKey) || "null");
      if (!/^[0-9a-f]{8}$/.test(this.previous?.previousDevice)) this.previous = null;
    } catch {
      this.previous = null;
    }
    this.update = () => {
      if (!this.enabled || document.visibilityState !== "visible" || !navigator.onLine)
        this.stop(
          false,
          !this.enabled ? "disabled" : !navigator.onLine ? "offline" : "page-hidden",
        );
      else if (!this.session && !this.disposed) {
        clearTimeout(this.retry);
        void this.start();
      }
    };
    this.hide = () => this.stop(false, "page-exit");
    document.addEventListener("visibilitychange", this.update);
    window.addEventListener("online", this.update);
    window.addEventListener("offline", this.update);
    window.addEventListener("pagehide", this.hide);
    window.addEventListener("pageshow", this.update);
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    if (!enabled) this.lastError = null;
    this.update();
  }

  async post(session, action, body = {}, { compress = false } = {}) {
    const started = performance.now();
    const headers = { "Content-Type": "application/json" };
    const json = JSON.stringify({ worker: session.token, ...body });
    let payload = json;
    if (compress && session.gzipSupported !== false) {
      const compressed = await compressGzip(new TextEncoder().encode(json));
      if (compressed !== null) {
        payload = compressed;
        headers["Content-Encoding"] = "gzip";
      }
    }
    const url = new URL(`../api/compiler/${action}`, import.meta.url);
    const options = {
      method: "POST",
      headers,
      body: payload,
      signal: AbortSignal.any([session.controller.signal, AbortSignal.timeout(15000)]),
      cache: "no-store",
    };
    let response = await fetch(url, options);
    if (headers["Content-Encoding"] === "gzip" && [400, 415].includes(response.status)) {
      session.gzipSupported = false;
      response = await fetch(url, {
        ...options,
        headers: { "Content-Type": "application/json" },
        body: json,
      });
    }
    session.roundTripMs = Math.min(300000, Math.round(performance.now() - started));
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      throw new Error(detail?.error || `Compiler connection ${response.status}`);
    }
    return response.json();
  }

  request(session, body, timeout) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending = null;
        reject(
          Object.assign(new Error("Compiler deadline exceeded"), { termination: "client-timeout" }),
        );
      }, timeout);
      session.pending = {
        resolve(value) {
          clearTimeout(timer);
          resolve(value);
        },
        reject(error) {
          clearTimeout(timer);
          reject(error);
        },
      };
      session.worker.postMessage({ ...body, id: ++session.sequence });
    });
  }

  wait(session, milliseconds) {
    return new Promise((resolve) => {
      const signal = session.controller.signal;
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, milliseconds);
      signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    });
  }

  async heartbeat(session, seconds) {
    try {
      while (this.session === session) {
        const before = performance.now();
        await this.wait(session, seconds * 1000);
        session.timerLagMs = Math.min(
          300000,
          Math.max(0, Math.round(performance.now() - before - seconds * 1000)),
        );
        if (this.session !== session) return;
        await this.post(session, "heartbeat", { progress: this.progress(session) });
      }
    } catch (error) {
      this.fail(session, error);
    }
  }

  async start() {
    const session = {
      controller: new AbortController(),
      sequence: 0,
      pending: null,
      knownDigests: [],
    };
    this.session = session;
    try {
      this.changed("loading");
      const response = await fetch(new URL("../api/compiler/config", import.meta.url), {
        cache: "no-store",
        signal: AbortSignal.any([session.controller.signal, AbortSignal.timeout(8000)]),
      });
      if (!response.ok) throw new Error("Compiler configuration unavailable");
      const config = await response.json();
      if (!config.enabled) {
        this.stop();
        this.changed("unavailable");
        return;
      }
      if (this.session !== session) return;
      session.worker = new Worker(new URL("worker.js", import.meta.url), { type: "module" });
      session.worker.onmessage = ({ data }) => {
        if (data.id !== session.sequence) return;
        if (data.type === "progress") {
          this.setProgress(session, { phase: data.phase, wasmMemoryBytes: data.wasmMemoryBytes });
          if (session.token)
            void this.post(session, "heartbeat", { progress: this.progress(session) }).catch(
              (error) => this.fail(session, error),
            );
          return;
        }
        const pending = session.pending;
        session.pending = null;
        if (Array.isArray(data.knownDigests)) session.knownDigests = data.knownDigests;
        if (pending) {
          if (data.cacheMiss)
            pending.reject(
              Object.assign(new Error(data.error || "Compiler input cache miss"), {
                cacheMiss: true,
                knownDigests: data.knownDigests,
              }),
            );
          else if (data.error)
            pending.reject(Object.assign(new Error(data.error), { termination: "compile-error" }));
          else pending.resolve(data);
        }
      };
      session.worker.onerror = (error) => {
        session.pending?.reject(new Error(error.message));
        session.pending = null;
        this.fail(
          session,
          Object.assign(new Error(error.message), { termination: "worker-error" }),
        );
      };
      const base = new URL("../", import.meta.url);
      const moduleURL = new URL(config.moduleURL, base);
      const wasmURL = new URL(config.wasmURL, moduleURL);
      if (config.engine) wasmURL.searchParams.set("engine", config.engine);
      await this.request(
        session,
        {
          type: "init",
          engine: config.engine,
          moduleURL: moduleURL.href,
          wasmURL: wasmURL.href,
        },
        90000,
      );
      if (this.session !== session) return;
      const name = /iPhone/.test(navigator.userAgent)
        ? "iPhone"
        : /iPad/.test(navigator.userAgent) ||
            (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
          ? "iPad"
          : /Android/.test(navigator.userAgent)
            ? "Android"
            : "컴퓨터 브라우저";
      const registration = await this.post(session, "register", {
        engine: config.engine,
        name,
        diagnosticsVersion: 1,
        ...(this.previous ? { recovery: { ...this.previous, mode: this.recoveryMode } } : {}),
      });
      session.token = registration.worker;
      session.device = registration.device;
      this.lastError = null;
      this.setProgress(session, { phase: "ready" });
      if (this.session !== session) {
        this.release(session);
        return;
      }
      void this.heartbeat(session, registration.heartbeatSeconds);
      while (this.session === session) {
        this.changed("ready");
        const hadKnownDigests = session.knownDigests.length > 0;
        const { task } = await this.post(session, "poll", {
          knownDigests: session.knownDigests.slice(-MAX_POLL_DIGESTS),
        });
        if (this.session !== session) return;
        if (!task) {
          await this.wait(session, 1000);
          continue;
        }
        this.changed("working");
        this.setProgress(session, { phase: "received" });
        let result;
        try {
          result = await this.request(
            session,
            { type: "compile", snapshot: task.snapshot },
            task.timeoutMs,
          );
        } catch (error) {
          if (error.cacheMiss && this.session === session) {
            session.knownDigests = [];
            await this.post(
              session,
              "result",
              {
                job: task.job,
                lease: task.lease,
                result: {
                  identity: task.snapshot.identity,
                  returncode: 1,
                  stderr: error.message,
                  artifact: "",
                  dependencies: [],
                },
              },
              { compress: true },
            );
            this.setProgress(session, { phase: "ready" });
            if (!hadKnownDigests) throw Object.assign(error, { termination: "compile-error" });
            continue;
          }
          if (this.session === session && error.termination) {
            this.fail(session, error);
            throw error;
          }
          if (this.session === session)
            await this.post(session, "result", {
              job: task.job,
              lease: task.lease,
              result: {
                identity: task.snapshot.identity,
                returncode: 1,
                stderr: String(error),
                artifact: "",
                dependencies: [],
              },
            });
          throw error;
        }
        if (this.session !== session) return;
        this.setProgress(session, { ...session.progress, phase: "sending-result" });
        await this.post(session, "heartbeat", { progress: this.progress(session) });
        // Chunk conversion avoids spreading a large artifact onto the JS stack.
        const chunks = [];
        for (let index = 0; index < result.artifact.length; index += 32768)
          chunks.push(String.fromCharCode(...result.artifact.subarray(index, index + 32768)));
        delete result.knownDigests;
        delete result.id;
        await this.post(
          session,
          "result",
          {
            job: task.job,
            lease: task.lease,
            result: { ...result, artifact: btoa(chunks.join("")) },
          },
          { compress: true },
        );
        this.setProgress(session, { ...session.progress, phase: "ready" });
      }
    } catch (error) {
      this.fail(session, error);
    }
  }

  setProgress(session, value) {
    session.progress = { ...value, phaseSequence: (session.progress?.phaseSequence || 0) + 1 };
    this.remember(session);
  }

  progress(session) {
    return {
      phase: "ready",
      ...session.progress,
      ...(session.roundTripMs === undefined ? {} : { roundTripMs: session.roundTripMs }),
      ...(session.timerLagMs === undefined ? {} : { timerLagMs: session.timerLagMs }),
    };
  }

  remember(session, reason = "unreported") {
    if (!session.device) return;
    this.previous = { previousDevice: session.device.id, reason, progress: this.progress(session) };
    this.recoveryMode = "same-page";
    try {
      globalThis.sessionStorage?.setItem(this.journalKey, JSON.stringify(this.previous));
    } catch {
      /* Storage is optional. */
    }
  }

  fail(session, error) {
    if (this.session !== session) return;
    this.lastError = String(error.message || error).slice(0, 240);
    this.stop(true, error.termination || "transport-error");
  }

  release(session, reason = "released") {
    if (!session.token) return;
    void fetch(new URL("../api/compiler/release", import.meta.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ worker: session.token, reason }),
      keepalive: true,
    }).catch(() => {});
    session.token = null;
  }

  get device() {
    return this.session?.device;
  }

  async diagnose(mode) {
    const session = this.session;
    if (!session?.token) throw new Error("device-not-ready");
    return this.post(session, "diagnose", { mode });
  }

  stop(retry = false, reason = "released") {
    clearTimeout(this.retry);
    const session = this.session;
    this.session = null;
    if (session) {
      this.remember(session, reason);
      session.controller.abort();
      session.pending?.reject(new Error("Compiler session ended"));
      session.pending = null;
      session.worker?.terminate();
      this.release(session, reason);
    }
    this.changed(retry ? "retrying" : "idle");
    if (retry && this.enabled && !this.disposed) this.retry = setTimeout(this.update, 5000);
  }

  dispose() {
    this.disposed = true;
    this.stop(false, "disposed");
    document.removeEventListener("visibilitychange", this.update);
    window.removeEventListener("online", this.update);
    window.removeEventListener("offline", this.update);
    window.removeEventListener("pagehide", this.hide);
    window.removeEventListener("pageshow", this.update);
  }
}
