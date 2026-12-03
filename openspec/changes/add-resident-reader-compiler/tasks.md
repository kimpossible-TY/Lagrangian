## 1. OpenSpec and architecture documentation

- [x] 1.1 Create `openspec/changes/add-resident-reader-compiler/` (`.openspec.yaml`, `proposal.md`, `design.md`, `tasks.md`, and `specs/resident-reader-compiler/spec.md`) and validate with `openspec validate add-resident-reader-compiler --strict`. <!-- evidence: openspec validate add-resident-reader-compiler --strict exited 0 -->
- [x] 1.2 Update `docs/tinymist/dev/reader-architecture.typ`, `docs/tinymist/dev/web-computation.typ`, and `tools/flow-reader/AGENTS.md` to document `flow-engine reader-compile`, `compile_daemon.py`, managed resident-first browser WASM policy, lazy shared `CompilerAssets`, and verification commands. <!-- evidence: typst compile on reader-architecture.typ and web-computation.typ + node scripts/link-docs.mjs --check exited 0 -->

## 2. Rust resident compiler (`flow-engine reader-compile`)

- [x] 2.1 Implement `crates/tinymist-cli/src/cmd/reader_compile.rs` and wire `Commands::ReaderCompile` in `crates/tinymist-cli/src/main.rs` (`capability` and `serve`) with bounded Rayon pool setup, `FontResolverImpl` caching, `UniverseLru`, content-hash/stat VFS invalidation, RAII shadow cleanup, `comemo::evict(2)`, RSS rotation signaling, and fused `tinymist_reader_html::normalize_and_audit` support. <!-- evidence: lagrangian-builder rust-check and cargo clippy --locked -p tinymist-cli --all-targets -- -D warnings exited 0 -->
- [x] 2.2 Add unit tests in `crates/tinymist-cli/src/cmd/reader_compile.rs` covering capability JSON, incremental file edits, shadow overlay cleanup without workspace contamination, HTML fused audit parity, and PDF compilation, verified via `lagrangian-builder`. <!-- evidence: lagrangian-builder cargo -- test --locked -p tinymist-cli reader_compile (2 passed in 0.07s) -->

## 3. Python resident daemon client and service integration

- [x] 3.1 Implement `tools/flow-reader/flow_reader/services/compile_daemon.py` with `reader-compile-v1` capability probing, serialized NDJSON worker management, idle reaper shutdown, `restartRecommended` rotation, `CompileCancellation` process-group termination, and strict fail-closed error handling. <!-- evidence: tools/flow-reader/tests/test_resident_compiler.py locally and with live FLOW_TEST_ENGINE on lagrangian-builder -->
- [x] 3.2 Integrate `ResidentCompileDaemon` into `compiler/execution.py`, `compiler/packages.py`, `compiler/snapshot.py`, `compiler/build.py` (fused `compile-and-audit`), `services/source_highlight.py` (zero-copy `overlays`), `rendering/service.py` (skipping redundant `DynamicCompiler` `typst watch` processes when resident compilation is active), `server/state.py`, and `server/cli.py` (sharing one daemon per engine across `--managed` documents). <!-- evidence: test_resident_compiler, test_execution, test_dynamic, test_source_edits, test_serving all passed -->

## 4. Browser WASM cleanup, immutable asset pinning, and Service Worker fix

- [x] 4.1 Update `server/cli.py`, `server/state.py`, and `server/compiler_assets.py` so browser WASM worker pools remain disabled in `--managed` mode when `reader-compile-v1` is active unless `--enable-browser-compiler` is passed, and `CompilerAssets` lazily loads and shares raw/gzip buffers across documents. <!-- evidence: test_resident_compiler (CompilerAssetsLazyDeduplicationTests, ManagedRuntimeResidentTests) and test_compiler_pool passed -->
- [x] 4.2 Update `web/compiler/client.js` and `web/features/session/offline-worker.js` to pin `?engine=<hash>` on `compiler_bg.wasm` for immutable HTTP caching and exempt `compiler-assets/`, `api/assets/`, and `api/sections/` from the 5-second Service Worker fetch abort timeout. <!-- evidence: tools/flow-reader/tests/test_resident_compiler_web.mjs and architecture.mjs passed -->

## 5. Verification and delivery provenance

- [x] 5.1 Add `tools/flow-reader/tests/test_resident_compiler.py` and `tools/flow-reader/tests/test_resident_compiler_web.mjs` to verify Rust-vs-CLI bit-exact HTML/PDF parity, incremental edit cache updates, shadow isolation, `CompileCancellation`, lazy shared `CompilerAssets`, `?engine=` immutable headers, disabled WASM client state, and Service Worker large-fetch behavior. <!-- evidence: 25 live-engine parity tests on lagrangian-builder + local Python/Node suites passed -->
- [x] 5.2 Run remote Rust checks via `lagrangian-builder`, `eslint`/`prettier`, `architecture.mjs`, `node --test`, Python Reader service/integration suites, `link-docs.mjs --check`, and register delivery provenance in `backend-delivery.json`, `test_native_source_binding.py`, and `native-reader-delivery.typ`. <!-- evidence: lagrangian-builder rust-check/clippy/test, eslint/prettier/node --test, unittest suites, and test_native_source_binding.py -->
