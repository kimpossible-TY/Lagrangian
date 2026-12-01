## Purpose

Accelerate HTML Reader normalization, content auditing, asset separation, section splitting, passage indexing, source-map extraction, and highlight verification through a Rust kernel in `flow-engine` (`reader-html-v1`) while preserving one canonical semantic contract, strict fail-closed execution, and a linear-time Python reference fallback.

## ADDED Requirements

### Requirement: Rust HTML kernel subcommand and protocol

`flow-engine` (`tinymist`) SHALL expose an early-dispatched `reader-html` subcommand (`reader-html-v1`) backed by workspace crate `crates/tinymist-reader-html/` using only dependencies already locked in `Cargo.lock`. It SHALL preserve the `tinymist` binary name, Apache-2.0 workspace metadata, MSRV 1.92, and all existing CLI flags and environment contracts.

#### Scenario: Capability discovery without compiler initialization

- **WHEN** a caller invokes `flow-engine reader-html --help` or `flow-engine reader-html capability`
- **THEN** the binary SHALL dispatch before l10n, logger, Rayon, and Tokio initialization
- **AND** `--help` SHALL advertise `reader-html-v1` and `capability` SHALL print JSON naming `protocol: "reader-html-v1"` and `subcommands` (`capability`, `normalize-audit`, `split-document`, `extract-source-map`, `marked-passages`, `passage-texts`).

#### Scenario: File-backed kernel subcommands

- **WHEN** a caller invokes `normalize-audit`, `split-document`, `extract-source-map`, `marked-passages`, or `passage-texts` with file path inputs
- **THEN** the kernel SHALL read HTML inputs and write HTML/section/asset/gzip/source-map payloads via files without embedding full HTML documents in stdout JSON
- **AND** stdout JSON SHALL return compact, strictly typed metadata (`#[serde(deny_unknown_fields)]` on JSON inputs)
- **AND** `split-document --gzip` SHALL emit deterministic `mtime=0` gzip streams for the document, sections, `.svg` assets, and manifest
- **AND** `normalize-audit` without `--validate-only` SHALL return exit code `0` with the full audit report even when `contentGatePassed` is `false` (exiting non-zero only on hard parse/geometry/I/O errors or `--validate-only` gate rejection).

#### Scenario: Preserved upstream engine contracts

- **WHEN** `crates/tinymist-reader-html/` and `reader-html` CLI wiring are built into `flow-engine`
- **THEN** `--version`, `preview --help` (`--follow-system-theme`), `source-history` (`--root`, `--entry`, `--change-file`, `--path-only`), and existing preview environment variables SHALL remain unchanged
- **AND** `Cargo.lock` SHALL add no external crates outside the locked workspace dependency set.

### Requirement: Exact cross-language HTML pipeline parity

The Rust HTML kernel and Python reference implementation SHALL produce semantically and cryptographically equivalent outputs across normalization, content auditing, asset separation, block identity assignment, section splitting, passage indexing, source-map extraction, and highlight passage verification.

#### Scenario: Normalization, SVG scoping, and canvas identity parity

- **WHEN** raw Typst HTML containing nested `<svg>` islands, internal `id`/`href`/`xlink:href`/`url(#...)` references, external `#anchor` links, MathML phrasing/cancel/overline elements, nested `data-flow-label` wrappers, and native figure `<svg>` geometry is normalized and audited
- **THEN** both Rust and Python SHALL produce identical `geometry_identity` SHA-256 digests, identical `ContentAudit` fields and `contentGatePassed` verdicts, identical `data-flow-label`/`id` unwrapping precedence and escaping, preserved SVG tag casing, and identical rejection of non-phrasing HTML inside MathML, malformed SVG XML, and missing or multiple geometry roots.

#### Scenario: Asset separation, block keys, section boundaries, and passages

- **WHEN** normalized HTML containing large SVGs (≥ 30,000 Unicode chars, inline `.flow-canvas-stage`, SVG `<a>` or external `#` links), HTML `<img>` base64 data URIs, SVG `<image>` data URIs, headings (h1–h6 and ARIA), callouts, figures, table cells, `.flow-equation-number` elements, and Unicode whitespace including NBSP is split and indexed
- **THEN** both Rust and Python SHALL separate identical asset hashes (leaving SVG `<image>` untouched), assign identical `data-reader-key` and `id` values including leaf `td`/`th`/`flow-canvas-label-body` suppression, cut identical section boundaries by Unicode character count while respecting unsplittable annotation ranges, and emit identical passage text and `.flow-equation-number` ranges.

#### Scenario: Source-map extraction and highlight verification parity

- **WHEN** baseline HTML, carrier-annotated HTML, and carrier metadata are processed by `extract-source-map`, or highlight candidates are processed by `marked-passages` and `passage-texts`
- **THEN** both Rust and Python SHALL coalesce adjacent text across stripped carrier markers, preserve the exact whitespace-filter distinction between `CarrierPassages` and `PassageIndex`/`MarkedPassages`, normalize `navigation_signature` identically, and return identical `sourceMapStatus`, `sourceMap`, `sourceNavigationMap`, marker intervals, and passage texts.

### Requirement: Capability-probed dispatch and fail-closed execution

`flow_reader/services/html_kernel.py` SHALL resolve `flow-engine` separately from `Project.compiler`, cache `reader-html-v1` capability probes per `(path, mtime_ns, size)`, select the Rust kernel whenever a capable engine is available, and fail closed on any execution, protocol, cancellation, or content-gate failure once selected.

#### Scenario: Capable engine selected and observed

- **WHEN** a `reader-html-v1`-capable `flow-engine` is resolved via `Project.engine` (`--engine`), `FLOW_TEST_ENGINE`, `FLOW_ENGINE_PATH`, or the installed/bundled engine
- **THEN** `html_kernel.py` SHALL probe `reader-html --help` once per `(path, mtime_ns, size)` and dispatch normalization/audit, section splitting (with `--gzip`), source-map extraction, and highlight passage checks to the Rust kernel
- **AND** `report["timings"]["htmlKernel"]` SHALL record `"rust"`.

#### Scenario: Strict fail-closed rejection after kernel selection

- **WHEN** a capable Rust kernel has been selected for an operation and exits non-zero, times out, is cancelled via `CompileCancellation`, returns malformed JSON, omits an expected output file, or fails content-gate validation
- **THEN** `html_kernel.py` SHALL terminate the subprocess group on cancellation/timeout and raise or reject immediately
- **AND** it SHALL NOT silently fall back to Python or bypass content acceptance.

#### Scenario: Reference Python fallback without a capable engine

- **WHEN** no engine is configured/resolved or the resolved engine lacks `reader-html-v1` (such as isolated unit tests without `FLOW_TEST_ENGINE`, standalone `build.py` without `--engine`, or an older pre-CI engine)
- **THEN** the Reader SHALL execute the optimized Python reference implementation cleanly and record `report["timings"]["htmlKernel"] = "python"` without breaking existing standalone or unit-test entrypoints.

### Requirement: Linear-time Python reference pipeline

The Python reference implementation under `tools/flow-reader/flow_reader/` SHALL eliminate quadratic string/offset loops and redundant full-document parses while preserving exact observable behavior and public module APIs.

#### Scenario: Eliminated quadratic and wasted passes in Python

- **WHEN** the Python reference pipeline runs normalization, section splitting, source-map extraction, or highlight verification on a large document
- **THEN** `unwrap_label_wrappers` SHALL execute in a single `O(N)` bottom-up pass without repeated full-document string slicing
- **AND** `separate_assets` SHALL fuse SVG and data-URI scanning into one pass and `split_document` SHALL assign section headings in `O(S + H)` time
- **AND** browser-WASM acceptance SHALL reuse its audited `(content, report)` without auditing twice
- **AND** `extract_source_map` SHALL omit the unused `split_document(annotated)` pass, avoid duplicate `MathHtmlEmbedding`, separate assets before `assign_block_ids`/`CarrierPassages`, reuse pre-parsed baseline data where supplied, scope `NavigationContainers` AST construction to candidate containers with `O(C)` matching, and use `O(1)` running chunk lengths with `O(R + L)`/`bisect` offset mapping across `PassageIndex`, `CarrierPassages`, and `MarkedPassages`.

### Requirement: Preserved packaging, bundle, and build boundaries

Adding the Rust HTML kernel SHALL preserve existing CI hashing, reader-bundle packaging, bytecode-free installation, and remote-only Rust build rules.

#### Scenario: Engine hash and reader bundle separation

- **WHEN** `scripts/engine-input-hash.py` and `tests/flow-app/test_reader_bundle.py` run
- **THEN** `crates/tinymist-reader-html/**`, `Cargo.toml`, and `Cargo.lock` SHALL be included in the engine-input hash so `flow-engine.yml` builds an updated Apple Silicon `flow-release` binary
- **AND** `tools/flow-reader/**` SHALL remain excluded from `scripts/engine-input-hash.py` and continue packaging and installing without writing `__pycache__` into staged bundles.

#### Scenario: Automated cross-language parity verification

- **WHEN** `tools/flow-reader/tests/test_html_kernel_parity.py` runs without `FLOW_TEST_ENGINE`
- **THEN** all Python reference edge-case, probe-caching, and mocked fail-closed tests SHALL pass without requiring a local Rust build
- **WHEN** `FLOW_TEST_ENGINE` names a `reader-html-v1`-capable `flow-engine` or `tinymist` binary
- **THEN** the suite SHALL execute all shared parity fixtures through both Python and Rust and assert exact byte, JSON, and SHA-256 equivalence.
