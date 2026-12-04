/** Snapshot-only WASM compilation. Python remains the publication authority. */
const MAX_BYTES = 128 * 1024 * 1024;
const DIGEST = /^[0-9a-f]{64}$/;

export class DigestCache {
  constructor(maxBytes = MAX_BYTES, maxEntries = 8192) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
        !Number.isSafeInteger(maxEntries) || maxEntries < 0)
      throw new TypeError("Invalid digest cache limits");
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.bytes = 0;
  }

  get(digest) {
    const bytes = this.peek(digest);
    if (bytes !== undefined) {
      this.entries.delete(digest);
      this.entries.set(digest, bytes);
    }
    return bytes;
  }

  peek(digest) {
    return this.entries.get(digest);
  }

  set(digest, bytes) {
    if (typeof digest !== "string" || !DIGEST.test(digest) || !(bytes instanceof Uint8Array))
      throw new TypeError("Invalid digest cache entry");
    if (bytes.byteLength > this.maxBytes) return this;
    this.delete(digest);
    this.entries.set(digest, bytes);
    this.bytes += bytes.byteLength;
    while (this.bytes > this.maxBytes || this.size > this.maxEntries)
      this.delete(this.entries.keys().next().value);
    return this;
  }

  has(digest) {
    return this.entries.has(digest);
  }

  delete(digest) {
    const bytes = this.entries.get(digest);
    if (bytes === undefined) return false;
    this.bytes -= bytes.byteLength;
    return this.entries.delete(digest);
  }

  clear() {
    this.entries.clear();
    this.bytes = 0;
  }

  digests() {
    return [...this.entries.keys()];
  }

  get size() {
    return this.entries.size;
  }

  get totalBytes() {
    return this.bytes;
  }
}

export class CacheMissError extends Error {
  constructor(missingDigests) {
    super("Compiler input cache miss");
    this.name = "CacheMissError";
    this.code = "cache-miss";
    this.missingDigests = missingDigests;
  }
}

async function verified(bytes, digest) {
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
  return hash === digest;
}

async function decode(file) {
  if (typeof file.data !== "string" || file.data.length > Math.ceil(MAX_BYTES / 3) * 4)
    throw new Error("Invalid compiler input size");
  const bytes = Uint8Array.from(atob(file.data), (character) => character.charCodeAt(0));
  if (!(await verified(bytes, file.sha256))) throw new Error("Compiler input hash mismatch");
  return bytes;
}

export class SnapshotCompiler {
  constructor(module, engine, progress = () => {}, { maxCacheBytes, maxCacheEntries } = {}) {
    Object.assign(this, { module, engine, progress });
    this.files = new Map();
    this.compiler = null;
    this.fonts = null;
    this.runs = 0;
    this.cache = new DigestCache(maxCacheBytes, maxCacheEntries);
  }

  knownDigests() {
    return this.cache.digests();
  }

  clearCache() {
    this.cache.clear();
  }

  async compile(snapshot) {
    if (
      snapshot.schemaVersion !== 1 ||
      snapshot.engine !== this.engine ||
      !["html", "pdf"].includes(snapshot.target) ||
      !Number.isSafeInteger(snapshot.timestamp) ||
      !Array.isArray(snapshot.files) ||
      !Array.isArray(snapshot.fonts) ||
      snapshot.files.length + snapshot.fonts.length > 8192
    )
      throw new Error("Unsupported compiler snapshot");
    const started = performance.now();
    const entries = [...snapshot.fonts, ...snapshot.files];
    const wanted = new Set();
    for (const file of entries) {
      if (typeof file.sha256 !== "string" || !DIGEST.test(file.sha256))
        throw new Error("Invalid compiler input digest");
    }
    for (const file of snapshot.files) {
      if (typeof file.path !== "string" || wanted.has(file.path))
        throw new Error("Duplicate or invalid compiler input path");
      wanted.add(file.path);
    }
    // Verify pinned references without changing LRU order until all inputs pass.
    const resolved = new Map();
    const missing = new Set();
    for (const file of entries) {
      if (file.cached !== true) continue;
      const content = this.cache.peek(file.sha256);
      if (content === undefined || !(await verified(content, file.sha256))) {
        this.cache.delete(file.sha256);
        missing.add(file.sha256);
      } else resolved.set(file, content);
    }
    if (missing.size) throw new CacheMissError([...missing]);
    let bytes = 0;
    for (const file of entries) {
      const content = resolved.get(file) ?? await decode(file);
      resolved.set(file, content);
      bytes += content.byteLength;
      if (bytes > MAX_BYTES) throw new Error("Compiler input byte limit exceeded");
    }
    // Refresh active inputs even if their bytes are already loaded in WASM.
    for (const file of entries) this.cache.set(file.sha256, resolved.get(file));
    this.progress({ phase: "fonts", wasmMemoryBytes: this.module.memory_bytes() });
    const fonts = JSON.stringify(snapshot.fonts.map((file) => [file.path, file.sha256]));
    if (fonts !== this.fonts) {
      this.compiler?.free();
      this.compiler = new this.module.BrowserCompiler();
      this.files.clear();
      this.fonts = null;
      for (const font of snapshot.fonts) this.compiler.add_font(resolved.get(font));
      this.fonts = fonts;
    }
    this.progress({ phase: "files", wasmMemoryBytes: this.module.memory_bytes() });
    for (const file of snapshot.files) {
      if (this.files.get(file.path) === file.sha256) continue;
      this.compiler.set_file(file.path, resolved.get(file));
      this.files.set(file.path, file.sha256);
    }
    for (const path of this.files.keys()) {
      if (!wanted.has(path)) {
        this.compiler.remove_file(path);
        this.files.delete(path);
      }
    }
    const prepared = performance.now();
    this.progress({ phase: "evaluating", wasmMemoryBytes: this.module.memory_bytes() });
    const result = this.compiler.compile(
      snapshot.entry,
      snapshot.target,
      JSON.stringify(snapshot.inputs),
      BigInt(snapshot.timestamp),
    );
    try {
      this.progress({ phase: "output", wasmMemoryBytes: this.module.memory_bytes() });
      return {
        identity: snapshot.identity,
        returncode: result.ok() ? 0 : 1,
        stderr: result.diagnostics(),
        artifact: result.artifact(),
        dependencies: JSON.parse(result.dependencies()),
        metrics: {
          prepareMs: prepared - started,
          compileMs: performance.now() - prepared,
          wasmMemoryBytes: this.module.memory_bytes(),
          run: ++this.runs,
        },
      };
    } finally {
      result.free();
    }
  }

  dispose() {
    this.compiler?.free();
    this.compiler = null;
    this.fonts = null;
    this.files.clear();
    this.cache.clear();
  }
}
