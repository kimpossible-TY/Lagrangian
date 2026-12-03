# Design

## Overview and Responsibility Boundary

Lagrangian HTML Reader retains Python/Rust server-owned content auditing, section publication, source correspondence, and verified source-highlight rules. `add-resident-reader-compiler` replaces repeated cold `typst compile --jobs 1` subprocesses (`local_compile`) and separate `typst watch` polling processes (`DynamicCompiler`) with one shared resident native worker (`flow-engine reader-compile`, protocol `reader-compile-v1`), while keeping `local_compile` strictly as the reference fallback when no `reader-compile-v1`-capable engine is configured.

## Rust Resident Compiler (`flow-engine reader-compile`)

### CLI Entrypoint and Protocol (`reader-compile-v1`)

`crates/tinymist-cli/src/cmd/reader_compile.rs` exposes:

1. **`flow-engine reader-compile --help`**: Includes literal token `reader-compile-v1`.
2. **`flow-engine reader-compile capability`**: Dispatches before l10n, logger, Rayon, and Tokio startup and prints:
   ```json
   {
     "protocol": "reader-compile-v1",
     "operations": ["compile", "compile-and-audit", "ping", "evict"]
   }
   ```
3. **`flow-engine reader-compile serve [--jobs <N>] [--max-universes <M>] [--max-rss-mb <R>]`**:
   - Configures one bounded Rayon global pool (`jobs = clamp(N, 1..=8)`, defaulting to `min(4, available_parallelism)`) without starting Tokio or LSP services.
   - Reads newline-delimited JSON (`#[serde(deny_unknown_fields)]`, bounded to 16 MiB per line) from `stdin` and writes single-line JSON responses to `stdout` (flushed per transaction).
   - Writes compiled HTML/PDF and optional normalized HTML directly to caller-specified file paths (`outputPath`, `normalizedOutputPath`) to avoid multi-megabyte JSON/base64 pipe encoding.

### Resident State, Incremental Caching, and Isolation

`ResidentCompilerServer` encapsulates:

- **`FontCache`**: Maps `(canonical_font_paths, ignore_system_fonts)` to `Arc<FontResolverImpl>` (`SystemUniverseBuilder::resolve_fonts`), scanning system and explicit fonts at most once per configuration.
- **`UniverseLru` (default capacity 4)**: Maps `(canonical_root, canonical_package_path, font_key)` to a warm `TypstSystemUniverse` (`crates/tinymist-world/src/system.rs`).
- **Per-request execution and RAII shadow cleanup**:
  1. Tracks `(modified, len, content_hash)` across accessed workspace dependencies and notifies `w.vfs().notify_fs_changes(changeset)` inside `universe.increment_revision(...)` so saved `.typ` edits on disk (including sub-millisecond same-size edits) invalidate only touched files while untouched files hit `comemo` caches.
  2. Applies request-scoped `entry` (either a workspace path or synthetic wrapper source mapped via `ShadowApi::map_shadow`), optional `shadowFiles` (`[{path, contentPath}]` or inline UTF-8), `inputs` (`Dict`), and `creationTimestamp`.
  3. An unconditional `ShadowCleanupGuard` (`Drop`) unmaps every shadow path mapped for that request before returning, guaranteeing temporary wrappers, highlight candidates, and dynamic geometry inputs never leak into subsequent compiles.
  4. Executes `CompilationTask::<TypstHtmlDocument>::execute(&world)` (`target == "html"`) or `CompilationTask::<TypstPagedDocument>::execute(&world)` (`target == "pdf"`), formatting warnings and errors in the exact `warning: ...` / `error: ...` / `  hint: ...` format expected by `audit_compiled_html`.
  5. When `op == "compile-and-audit"` and compilation succeeds on HTML, immediately runs `tinymist_reader_html::normalize_and_audit(&raw_html, &diagnostics, validate_only)` in memory before writing normalized HTML to `normalizedOutputPath` (and raw HTML to `outputPath` only when requested), returning `revision` and `AuditReport` directly in the response JSON.
  6. Calls `comemo::evict(2)` after every request and inspects resident memory; if current RSS exceeds `max_rss_mb` (default `2560` MiB), sets `restartRecommended: true` in the response.

## Python Client and Service Integration

### `flow_reader/services/compile_daemon.py`

- **Discovery and capability probing**: Mirrors `html_kernel.py` resolution order (`Project.engine` → `FLOW_TEST_ENGINE` → `FLOW_ENGINE_PATH` / `resolve_engine(None)` when `allow_default=True`) and caches `(resolved_path, mtime_ns, size) -> bool` for `reader-compile --help` containing `reader-compile-v1`.
- **Lifecycle and concurrency**:
  - `ResidentCompileDaemon` owns one `subprocess.Popen` (`start_new_session=True`, pipes for `stdin`/`stdout`/`stderr`) serialized under an internal request lock, plus an idle reaper timer (default `300.0` s) that gracefully closes `stdin` and reaps the child when idle so unused Reader services hold zero compiler RAM.
  - In `--managed` mode (`server/cli.py`), one `ResidentCompileDaemon` per engine executable is shared across configured `ReaderState` instances (`max_universes=4`), bounding total host compiler threads and memory.
  - **Cancellation and timeouts**: A `selectors` read loop monitors `CompileCancellation` and the request deadline every 50 ms while awaiting the NDJSON response line. On cancellation or timeout, the daemon's process group is immediately terminated (`SIGTERM` → `SIGKILL`), the daemon handle is cleared so the next request spawns a clean worker, and `CompileCancelled` or `subprocess.TimeoutExpired` is raised.
  - **Strict fail-closed invariant**: Once a `reader-compile-v1`-capable engine is selected, daemon crashes, protocol errors, or non-zero results never fall back to `local_compile()`.
- **Fused `build.py`, zero-copy `source_highlight.py`, and `DynamicRenderer` integration**:
  - `compiler/build.py` reuses deterministic prepared packages (`ensure_prepared_packages`) and uses `compile_and_audit` when a resident daemon is active, skipping intermediate `raw-document.html` disk writes and extra `reader-html normalize-audit` subprocess spawns, and records `report["timings"]["compileExecutor"] = "resident"`.
  - `services/source_highlight.py` passes candidate highlights via in-memory `overlays` directly against the warm `project` universe when resident compilation is active instead of copying the workspace into a temporary `shadow_project`.
  - `rendering/service.py` (`DynamicRenderer`) uses `compile_project` (backed by the warm resident daemon) directly whenever a resident daemon is active instead of spawning a separate `DynamicCompiler` (`typst watch`) process per document.

## Browser WASM (`High`) Freeze, Lazy Shared Assets, and Service Worker Fix

1. **Managed resident-first policy and lazy shared assets**:
   - In `--managed` mode (`server/cli.py`), when a `reader-compile-v1`-capable engine is active and `--enable-browser-compiler` is not explicitly passed, `CompilerAssets` validates the configured manifest once without enabling `BrowserCompilePool` on documents (`/api/compiler/config` reports `{"enabled": false}` so `BrowserCompilerClient` transitions immediately to `"unavailable"` without downloading WASM).
   - `server/compiler_assets.py` verifies file SHA-256 digests via bounded streaming reads on initialization and lazily caches raw and gzip buffers at module level (`@lru_cache`), eliminating 8× multi-megabyte buffer duplication and startup gzip CPU across documents.
   - `web/compiler/client.js` appends `?engine=<engine>` to `wasmURL` so `CompilerAssets.response()` serves `compiler_bg.wasm` with `Cache-Control: public, max-age=31536000, immutable` while keeping `compiler.js` route matching intact.
2. **Service Worker timeout exemption**:
   - `web/features/session/offline-worker.js` exempts `compiler-assets/`, `api/assets/`, and `api/sections/` from the 5-second `AbortController` timeout so large binary/section transfers over Tailscale never abort into synthetic `503` responses.
