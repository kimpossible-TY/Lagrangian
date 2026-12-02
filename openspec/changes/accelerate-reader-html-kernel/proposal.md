## Why

HTML Reader postprocessing in Python currently dominates wall-clock latency on large documents. On the real 9.56 MB PDE corpus (`document.html`, 152,335 elements, 75 inline canvas SVGs, 5.03 MB of base64 `<img>` payloads), a compile, publication, and source-map cycle executes 36+ full `html.parser.HTMLParser` passes:

- `audit_compiled_html`: 4.46 s foreground P-core (13.77 s in the live LaunchAgent daemon), including quadratic `O(K·N)` string slicing in `unwrap_label_wrappers`.
- `split_document` and gzip publication (`_build_publication_payload`): 3.03 s foreground (~9.7 s daemon).
- `extract_source_map`: 21.47 s foreground (70.15 s live daemon), including a wasted `split_document(annotated)` pass, redundant `MathHtmlEmbedding` and `baseline` re-parses, `O(C²)` navigation matching, `O(M²)`/`O(R·L)` passage indexing, and repeated parsing of 5 MB un-separated base64 PNGs.
- `source_highlight.py` candidate checks: ~10.9 s of HTML postprocessing per attempt (~35 s daemon).

Profiling shows 92–96% of that time is Python `HTMLParser` tokenization rather than XML/SHA-256/base64 work. Moving the HTML hot path into a zero-new-dependency Rust kernel inside `flow-engine`—while fixing every algorithmic bottleneck in the Python reference path—cuts postprocessing latency dramatically without changing observable Reader semantics, APIs, or persisted identities.

## Goals

- Accelerate HTML normalization, content auditing, asset separation, block/passage indexing, section splitting (with deterministic gzip), source-map extraction, and highlight passage verification through a dedicated Rust workspace crate (`crates/tinymist-reader-html/`) exposed as `flow-engine reader-html` (`reader-html-v1`).
- Keep one canonical semantic contract across Rust and Python via capability probing, strict fail-closed error handling once the Rust kernel is selected, and a shared cross-language parity test suite.
- Fix all algorithmic and structural bottlenecks in the Python reference implementation so bare unit tests, standalone `build.py`, and pre-CI environments without an updated engine also execute linearly without wasted passes.
- Preserve zero new external Cargo dependencies (`--locked` clean), existing `tinymist`/`flow-engine` CLI and environment contracts, and existing `reader-bundle` and `engine-input-hash.py` boundaries.

## What Changes

- Add workspace crate `crates/tinymist-reader-html/` (inheriting workspace Apache-2.0 metadata, Rust 2024 edition, MSRV 1.92, and workspace lints) built solely on crates already locked in `Cargo.lock` (promoting `memchr` and `roxmltree` to `[workspace.dependencies]`).
- Wire an early-dispatched `reader-html` subcommand into `crates/tinymist-cli/` (`capability`, `normalize-audit`, `split-document`, `extract-source-map`, `marked-passages`, `passage-texts`) before l10n, logger, Rayon, and Tokio startup, using file-backed payload IPC and compact JSON metadata.
- Add `Project.engine` (distinct from `Project.compiler`), wire `--engine` in `server/cli.py` and `compiler/build.py`, and introduce `flow_reader/services/html_kernel.py` to resolve the engine, cache `reader-html-v1` capability probes per `(path, mtime_ns, size)`, honor `CompileCancellation` process-group termination, and enforce strict fail-closed invocation.
- Integrate `html_kernel` into `compiler/build.py`, `server/state.py` (adopting Rust-generated deterministic `mtime=0` `.gz` outputs directly), `compiler/source_map.py`, and `services/source_highlight.py`, recording `report["timings"]["htmlKernel"]` (`"rust"` or `"python"`).
- Optimize the Python reference implementation in `document/content.py`, `document/passages.py`, `document/sections.py`, `compiler/build.py`, `compiler/source_map.py`, and `services/source_highlight.py` (single-pass `O(N)` label unwrapping, fused single-pass asset separation, `O(1)` running chunk lengths + `O(R + L)`/`bisect` offset mapping, removal of wasted `split_document(annotated)` and redundant `MathHtmlEmbedding`/browser-audit/baseline passes, container-scoped `NavigationContainers` + `O(C)` matching).
- Add `tools/flow-reader/tests/test_html_kernel_parity.py` covering edge cases, capability-probe caching, fail-closed rejection, and live Rust-vs-Python equivalence when `FLOW_TEST_ENGINE` is configured, alongside Rust unit tests in `crates/tinymist-reader-html/`.
- Update canonical contributor architecture documentation (`docs/tinymist/dev/reader-architecture.typ` and `tools/flow-reader/AGENTS.md`).

## Non-goals

- Replacing Typst's compiler or evaluator, modifying `vendor/typst/`, or altering paged preview compilation.
- Changing HTTP routes, manifest schemas, persisted `data-reader-key` or `geometry_identity` hashes, selection/highlight safety rules, or served HTML semantics.
- Introducing external Cargo dependencies outside `Cargo.lock` or adding `tools/flow-reader/` to `scripts/engine-input-hash.py`.
- Modifying existing protected OpenSpec files under `openspec/specs/` or `openspec/changes/*/specs/`, or installing/restarting live macOS services.

## Capabilities

### New Capabilities

- `reader-html-kernel`: Rust-accelerated HTML Reader postprocessing (`flow-engine reader-html`, protocol `reader-html-v1`), capability-probed fail-closed dispatch, single-contract Rust/Python parity, and linear-time Python reference pipeline.

## Impact

- **Rust workspace:** Adds `crates/tinymist-reader-html/`, updates `Cargo.toml`, `Cargo.lock`, and `crates/tinymist-cli/`. Because `crates/**`, `Cargo.toml`, and `Cargo.lock` are engine inputs in `scripts/engine-input-hash.py`, merging to `main` triggers an expected `flow-engine.yml` macOS arm64 `flow-release` build. Remote Linux verification uses `lagrangian-builder` (never local Cargo compilation).
- **Python Reader (`tools/flow-reader/`):** Adds `flow_reader/services/html_kernel.py` and `tests/test_html_kernel_parity.py`; optimizes `compiler/`, `document/`, `server/state.py`, and `services/source_highlight.py`. `tools/flow-reader/` stays out of `scripts/engine-input-hash.py` and keeps full `reader-bundle` and bytecode-free `install.py` compatibility.
- **Documentation and delivery:** Updates canonical `docs/tinymist/dev/reader-architecture.typ` and `tools/flow-reader/AGENTS.md` (no generated Markdown edits required). Native delivery source-provenance registration (`backend-delivery.json`, `test_native_source_binding.py`, `native-reader-delivery.typ`) follows in the delivery registration commit once implementation commits are finalized.
