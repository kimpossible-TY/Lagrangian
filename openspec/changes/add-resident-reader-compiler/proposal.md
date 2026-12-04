## Why

> The [Reader device compiler retirement](../retire-reader-device-compiler/proposal.md)
> supersedes the browser compilation and High setting described by this change.


After `reader-html-v1` moved HTML normalization, auditing, section splitting, and source-map extraction into Rust, 98% of remaining HTML Reader compilation latency comes from `local_compile()` spawning a cold `typst compile --jobs 1` subprocess on every edit, candidate highlight check, and uncached dynamic render:

- Each cold invocation reloads fonts, re-parses all `.typ` workspace and package files, discards Typst's `comemo` incremental memoization cache, and runs single-threaded (`--jobs 1`), taking 11.4–46.0 s on the 9.56 MB PDE corpus.
- Meanwhile, the browser WASM worker (`High` device workload) forces a 40.37 MiB (`16.55 MiB` gzip) download before worker registration, hits a 5-second Service Worker abort timeout on slower links, duplicates ~57 MiB of `CompilerAssets` buffers per document state in `--managed` mode (~456 MiB across 8 documents), and exceeds iOS WebKit memory limits on large books.

Replacing cold CLI invocations with a resident native `flow-engine reader-compile` (`reader-compile-v1`) worker that keeps bounded warm `CompilerUniverse` instances, shares a single bounded Rayon pool, and streams HTML directly into `tinymist-reader-html` in memory reduces incremental recompiles and highlight checks to sub-second latency across every viewing device while reclaiming idle server memory.

## Goals

- Add a resident native compilation subcommand `flow-engine reader-compile` (`reader-compile-v1`) in `crates/tinymist-cli/` backed by `tinymist-world` (`TypstSystemUniverse`) and `tinymist-reader-html`, using zero new external Cargo dependencies (`--locked` clean).
- Maintain bounded memory and CPU usage via shared `FontResolverImpl` caching, a 2-entry `CompilerUniverse` LRU, per-request RAII shadow cleanup (`ShadowApi`), `comemo::evict`, RSS soft-restart signaling, and a single bounded Rayon thread pool.
- Integrate `flow_reader/services/compile_daemon.py` (`ResidentCompileDaemon`) into `compiler/execution.py`, `compiler/packages.py`, `compiler/snapshot.py`, `compiler/build.py`, `services/source_highlight.py`, `rendering/service.py` (retiring separate `typst watch` processes when the resident daemon is active), `server/state.py`, and `server/cli.py` under strict capability-probed fail-closed semantics and `CompileCancellation` process-group termination.
- Stop auto-enabling browser WASM worker pools in `--managed` mode when a `reader-compile-v1` native engine is active (unless `--enable-browser-compiler` is passed), deduplicate and lazy-load `CompilerAssets` buffers across documents, pin immutable `?engine=` WASM URLs in `client.js`, and exempt static/immutable section, asset, and compiler routes from the 5-second Service Worker fetch abort timeout.

## What Changes

- Add `crates/tinymist-cli/src/cmd/reader_compile.rs` and wire `Commands::ReaderCompile` in `crates/tinymist-cli/src/main.rs` (`capability` and `serve`).
- Expose in-memory `normalize_and_audit` fusion in `reader-compile` (`compile` and `compile-and-audit` operations) writing artifacts to caller-supplied paths and returning compact NDJSON metadata over stdout.
- Add `tools/flow-reader/flow_reader/services/compile_daemon.py` providing capability probing (`reader-compile-v1`), serialized NDJSON transport, idle worker shutdown, RSS-triggered clean rotation, `CompileCancellation` process-group termination, and strict fail-closed error propagation.
- Wire `ResidentCompileDaemon` into `compiler/execution.py`, `compiler/packages.py`, `compiler/snapshot.py`, `compiler/build.py`, `services/source_highlight.py`, `rendering/service.py`, `server/state.py`, and `server/cli.py`, preserving `local_compile()` strictly for environments without a `reader-compile-v1`-capable engine.
- Update `server/cli.py`, `server/state.py`, `server/compiler_assets.py`, `web/compiler/client.js`, and `web/features/session/offline-worker.js` to keep browser-WASM worker pools disabled in `--managed` mode when `reader-compile-v1` is active (reporting `enabled: false` so reading settings display the existing unavailable state with zero WASM downloads), lazily share `CompilerAssets` buffers across documents when enabled, pin `?engine=` immutable caching on `compiler_bg.wasm`, and remove the 5-second Service Worker abort on large static/immutable fetches.
- Add Rust, Python, and Web parity, shadow-isolation, cancellation, and UI/transport tests, and update canonical contributor documentation (`docs/tinymist/dev/reader-architecture.typ`, `docs/tinymist/dev/web-computation.typ`, and `tools/flow-reader/AGENTS.md`).

## Non-goals

- Modifying `vendor/typst/` or changing accepted HTML normalization, `data-reader-key`, `geometry_identity`, or content-gate rules.
- Deleting explicit `--browser-compiler` CLI support or `crates/tinymist-web-compiler/`.
- Modifying existing protected OpenSpec files under `openspec/specs/` or `openspec/changes/*/specs/`, or restarting live macOS user services.

## Capabilities

### New Capabilities

- `resident-reader-compiler`: Resident incremental `flow-engine reader-compile` (`reader-compile-v1`) worker, capability-probed fail-closed Python client integration, bounded memory/thread lifecycle, default-disabled browser WASM with shared immutable assets, and Service Worker large-payload timeout exemption.

## Impact

- **Rust workspace:** Adds `crates/tinymist-cli/src/cmd/reader_compile.rs` and wires `Commands::ReaderCompile` in `crates/tinymist-cli/src/main.rs` with zero new external Cargo dependencies. Remote verification uses `lagrangian-builder`.
- **Python & Web Reader (`tools/flow-reader/`):** Adds `flow_reader/services/compile_daemon.py`, `tests/test_resident_compiler.py`, and `tests/test_resident_compiler_web.mjs`; updates `compiler/`, `services/source_highlight.py`, `rendering/service.py`, `server/`, and `web/`.
- **Documentation and delivery:** Updates `docs/tinymist/dev/reader-architecture.typ`, `docs/tinymist/dev/web-computation.typ`, and `tools/flow-reader/AGENTS.md`, followed by delivery provenance registration in `backend-delivery.json`, `test_native_source_binding.py`, and `native-reader-delivery.typ`.
