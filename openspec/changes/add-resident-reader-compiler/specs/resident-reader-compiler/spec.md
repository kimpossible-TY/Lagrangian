## Purpose

Accelerate HTML and candidate PDF compilation in Flow Reader through a resident incremental native `flow-engine reader-compile` (`reader-compile-v1`) worker with bounded memory and thread usage, fused in-memory `tinymist-reader-html` normalization/auditing, strict fail-closed Python dispatch, default-disabled browser WASM loading, shared immutable compiler assets when explicitly enabled, and Service Worker timeout exemptions for large static/immutable payloads.

## ADDED Requirements

### Requirement: Resident native compiler subcommand and protocol

`flow-engine` (`tinymist`) SHALL expose a `reader-compile` subcommand (`reader-compile-v1`) using only dependencies already locked in `Cargo.lock`, preserving the `tinymist` binary name, Apache-2.0 metadata, MSRV 1.92, and all existing CLI flags and environment contracts.

#### Scenario: Capability discovery without runtime initialization

- **WHEN** a caller invokes `flow-engine reader-compile --help` or `flow-engine reader-compile capability`
- **THEN** `--help` SHALL include `reader-compile-v1` and `capability` SHALL print JSON with `protocol: "reader-compile-v1"` and supported `operations` without starting Rayon or Tokio runtimes.

#### Scenario: Incremental compilation, shadow isolation, and fused HTML audit

- **WHEN** `flow-engine reader-compile serve` processes sequential `compile` or `compile-and-audit` NDJSON requests for HTML or PDF targets
- **THEN** it SHALL reuse cached `FontResolverImpl` instances and warm `TypstSystemUniverse` entries (bounded by a configurable LRU limit), refresh filesystem changes between requests, apply request-scoped entry wrappers and shadow files via `ShadowApi`, and unconditionally unmap those shadow files before returning
- **AND** `compile-and-audit` SHALL normalize and audit compiled HTML in memory via `tinymist-reader-html` with bit-for-bit parity against `local_compile` + `reader-html normalize-audit`, evicting stale `comemo` generations after each request.

### Requirement: Capability-probed fail-closed Python daemon client

`flow_reader/services/compile_daemon.py` SHALL probe `reader-compile-v1` per `(path, mtime_ns, size)`, serialize requests to a managed `flow-engine reader-compile serve` child process with idle reaper cleanup, enforce `CompileCancellation` via process-group termination and clean worker replacement, and fail closed without falling back to `local_compile()` once a capable engine is selected.

#### Scenario: Shared managed execution and DynamicCompiler retirement

- **WHEN** `ReaderRuntime` runs in `--managed` mode or `ReaderState` compiles with a `reader-compile-v1`-capable engine
- **THEN** documents SHALL share a bounded `ResidentCompileDaemon` instance, `build.py` SHALL consume fused `compile-and-audit` outputs without redundant normalization subprocesses, and `DynamicRenderer` SHALL execute dynamic geometry requests through the resident daemon without spawning separate `typst watch` processes.

#### Scenario: Cancellation and strict fail-closed error handling

- **WHEN** an active resident compilation is cancelled via `CompileCancellation`, exceeds its request timeout, or encounters a worker crash or protocol error
- **THEN** `ResidentCompileDaemon` SHALL terminate the worker process group immediately, clear the worker handle so subsequent requests start a fresh process, and raise the corresponding error without silently falling back to `local_compile()`.

### Requirement: Managed resident-first policy, lazy shared immutable assets, and Service Worker transfer safety

In `--managed` mode with a `reader-compile-v1`-capable engine, browser WASM worker offloading SHALL remain disabled unless `--enable-browser-compiler` is explicitly passed; `CompilerAssets` SHALL lazily load and share raw/gzip buffers across documents; `BrowserCompilerClient` SHALL pin `?engine=<hash>` on `compiler_bg.wasm` for immutable caching; and the Service Worker SHALL NOT apply its 5-second metadata timeout to compiler, asset, or section downloads.

#### Scenario: Managed resident compiler disables WASM offloading and saves startup memory

- **WHEN** `ReaderRuntime` runs in `--managed` mode with a `reader-compile-v1`-capable engine and without `--enable-browser-compiler`
- **THEN** no WASM buffers SHALL be eagerly loaded or gzip-compressed at startup, `/api/compiler/config` SHALL report `{"enabled": false}`, and `BrowserCompilerClient` SHALL enter `"unavailable"` without downloading `compiler_bg.wasm`.

#### Scenario: Explicit browser compiler uses shared lazy buffers, immutable WASM URLs, and unthrottled Service Worker fetches

- **WHEN** `--browser-compiler` is active and a client fetches `compiler-assets/`, `api/assets/`, or `api/sections/` through the Service Worker
- **THEN** multiple `CompilerAssets` instances SHALL share cached raw/gzip buffers on demand, `BrowserCompilerClient` SHALL request `compiler_bg.wasm?engine=<hash>` yielding `Cache-Control: public, max-age=31536000, immutable`, and the Service Worker SHALL NOT abort those transfers at 5 seconds.
