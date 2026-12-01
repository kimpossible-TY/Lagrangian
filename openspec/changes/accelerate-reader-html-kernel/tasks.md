## 1. OpenSpec and architecture documentation

- [ ] 1.1 Author `openspec/changes/accelerate-reader-html-kernel/` (`.openspec.yaml`, `proposal.md`, `design.md`, `tasks.md`, and `specs/reader-html-kernel/spec.md`) without modifying protected existing specs, and validate strictly with `PATH=/opt/homebrew/bin:$PATH openspec validate accelerate-reader-html-kernel --strict`.
- [ ] 1.2 Update `docs/tinymist/dev/reader-architecture.typ` and `tools/flow-reader/AGENTS.md` to document `crates/tinymist-reader-html/`, `flow-engine reader-html`, `flow_reader/services/html_kernel.py`, the fail-closed capability probe, the optimized Python reference fallback, and `FLOW_TEST_ENGINE` parity verification; confirm `yarn docs:check` passes.

## 2. Rust HTML kernel crate and CLI wiring

- [ ] 2.1 Promote already-locked `memchr = "2.8.2"` and `roxmltree = "0.21.1"` plus `tinymist-reader-html` in root `Cargo.toml`, scaffold `crates/tinymist-reader-html/` inheriting workspace license/edition/MSRV/lints with zero new external crates, and update `Cargo.lock` cleanly via `lagrangian-builder`.
- [ ] 2.2 Implement `crates/tinymist-reader-html/src/` (`lexer.rs`, `svg.rs`, `normalize.rs`, `audit.rs`, `sections.rs`, `passages.rs`, `source_map.rs`, `protocol.rs`, `lib.rs`) matching every Python HTML, SVG XML, `geometry_identity`, section-splitting (`mtime=0` gzip), passage-indexing, source-map, and highlight invariant, with rustdoc comments on all public items and comprehensive Rust unit tests.
- [ ] 2.3 Wire early-dispatched `Commands::ReaderHtml` (`crates/tinymist-cli/src/cmd/reader_html.rs` and `main.rs`) before l10n/logger/Rayon/Tokio init exposing `capability`, `normalize-audit`, `split-document`, `extract-source-map`, `marked-passages`, and `passage-texts` (`reader-html-v1`), preserving `--version`, `preview --help`, and `source-history`.

## 3. Python algorithmic optimizations (reference pipeline)

- [ ] 3.1 Optimize `document/content.py` (single-pass `O(N)` `unwrap_label_wrappers`), `document/passages.py` (`O(1)` `raw_len` and `bisect` `O(R + L)`), and `document/sections.py` (fused single-pass `separate_assets` and `O(S + H)` heading scan).
- [ ] 3.2 Optimize `compiler/build.py` (reuse browser-WASM audit result, add `--engine` CLI option), `compiler/source_map.py` (drop wasted `split_document(annotated)`, drop redundant `MathHtmlEmbedding`, separate assets before `assign_block_ids`/`CarrierPassages`, reuse baseline passages/containers, container-scoped `NavigationContainers` + `O(C)` matching, `O(1)` `raw_len` + `bisect`), and `services/source_highlight.py` (`O(1)` `raw_len` + `bisect` and lean passage checks).

## 4. Python kernel client, capability probing, and fail-closed wiring

- [ ] 4.1 Add `Project.engine` in `compiler/project.py`, wire `args.engine` in `server/cli.py` and `compiler/build.py`, and implement `flow_reader/services/html_kernel.py` with engine discovery, `(path, mtime_ns, size)` capability-probe caching, `CompileCancellation` process-group termination, and strict fail-closed error handling.
- [ ] 4.2 Wire `html_kernel.py` into `compiler/build.py`, `server/state.py` (adopting `--gzip` outputs directly into `SectionBundle` and compressed caches while honoring `mtime=0`), `compiler/source_map.py`, and `services/source_highlight.py`, recording `report["timings"]["htmlKernel"]`.
- [ ] 4.3 Add `tools/flow-reader/tests/test_html_kernel_parity.py` covering optimized Python edge cases, capability-probe caching, strict fail-closed rejection on mocked capable binaries, and live Rust-vs-Python byte/JSON/SHA-256 parity when `FLOW_TEST_ENGINE` is set.

## 5. Cross-language verification, remote Rust checks, and delivery provenance

- [ ] 5.1 Run remote Rust verification via `lagrangian-builder`: `cargo fmt --check --all`, `cargo test --locked -p tinymist-reader-html`, `cargo clippy --locked -p tinymist-reader-html -p tinymist-cli --all-targets -- -D warnings`, and `lagrangian-builder rust-check`; verify Linux Rust-vs-Python parity with `FLOW_TEST_ENGINE` against the built binary.
- [ ] 5.2 Run Python Reader test suites (`yarn test:reader-services` and affected integration tests with `FLOW_READER_PACKAGES`), `tests/flow-app/test_reader_bundle.py`, `yarn test:architecture`, and read-only PDE benchmark validation.
- [ ] 5.3 Register all non-`DELIVERY_SOURCE_PATHS` changed files in `tools/flow-reader/native/runtime/backend-delivery.json`, `tests/flow-app/test_native_source_binding.py`, and `docs/tinymist/dev/native-reader-delivery.typ`, verify `test_native_source_binding.py`, and complete clean `omb-runner review` + `verify-push`.
