# Design

## Overview and Responsibility Boundary

Lagrangian HTML Reader retains server-owned normalization, content acceptance, section publication, source correspondence, and verified source-highlight checks. Previously all HTML tokenization and transformation passes ran in Python (`html.parser.HTMLParser` and `xml.etree.ElementTree`), costing ~29 s foreground (~94 s live daemon) across 36+ full-document passes on the 9.56 MB PDE corpus.

This change introduces one shared semantic HTML processing contract executed by two substitutable backends under strict rules:

1. **Rust HTML kernel (`crates/tinymist-reader-html/` + `flow-engine reader-html`, protocol `reader-html-v1`)**: The fast production accelerator invoked via `flow_reader/services/html_kernel.py` whenever a `reader-html-v1`-capable `flow-engine` executable is resolved.
2. **Optimized Python reference implementation (`flow_reader/document/`, `compiler/`, `services/source_highlight.py`)**: Retains linear-time implementations of the identical contract strictly for environments where no capable engine is available (isolated unit tests without `FLOW_TEST_ENGINE`, standalone `build.py` without `--engine`, fake-script installer tests such as `test_reader_bundle.py`, and pre-CI macOS installations prior to the next `main` engine release).

No silent runtime degradation is allowed: once a capable Rust engine is selected, any execution failure, timeout, cancellation, protocol error, or content-gate rejection fails closed immediately.

## Rust Crate and CLI Architecture

### Crate placement: `crates/tinymist-reader-html/`

`crates/tinymist-reader-html/` is a new standalone workspace crate (auto-included by root `Cargo.toml` `members = ["crates/*"]`) wired into `crates/tinymist-cli/` via a thin `src/cmd/reader_html.rs` adapter.

- **Zero coupling to compiler/LSP crates**: Depends on no `typst*`, `comemo`, `tokio`, `hyper`, or LSP crates, keeping `cargo test/clippy --locked -p tinymist-reader-html` fast on `lagrangian-builder` and avoiding impact on `tinymist-std --no-default-features` or `tinymist-web-compiler` (`wasm32-unknown-unknown`).
- **Zero new external crates (`--locked` clean)**: Uses only dependencies already present in `Cargo.lock` — workspace deps (`anyhow`, `base64`, `flate2` [`zlib-rs`], `hex`, `html-escape`, `percent-encoding`, `regex`, `rustc-hash`, `serde`, `serde_json`, `sha2`) plus `memchr = "2.8.2"` and `roxmltree = "0.21.1"` promoted to `[workspace.dependencies]`.
- **Workspace metadata and lints**: Inherits `license.workspace = true` (`Apache-2.0`), `authors.workspace = true`, `edition.workspace = true` (`2024`), `rust-version.workspace = true` (`1.92`), `homepage.workspace = true`, `repository.workspace = true`, and `[lints] workspace = true`. Every `pub` item carries rustdoc comments (`missing_docs`), uses inlined format args (`clippy::uninlined_format_args`), and avoids `unsafe`.
- **Upstream identifier preservation**: Keeps `[[bin]] name = "tinymist"` in `crates/tinymist-cli/Cargo.toml` (built by `scripts/flow-app.py` and packaged as `flow-engine`), along with all existing CLI flags (`--version`, `preview --help` `--follow-system-theme`, `source-history`) and environment variables (`TINYMIST_PREVIEW_FOCUS_FILE`, `TINYMIST_PREVIEW_CHANGE_FILE`, `TINYMIST_ALLOWED_ORIGINS`).

### Internal module layout

```text
crates/tinymist-reader-html/src/
├── lib.rs         # Public API and stage orchestration
├── lexer.rs       # Zero-copy memchr HTML5-lexical scanner with exact byte offsets
├── svg.rs         # roxmltree SVG ID namespacing, bit-exact geometry_identity SHA-256, asset link checks
├── normalize.rs   # Fused SVG namespacing, MathHtmlEmbedding/CarrierMathHtml, O(N) label unwrapping, canvas stamping
├── audit.rs       # ContentAudit and ALLOWED_WARNINGS compiler diagnostic filter
├── sections.rs    # Single-pass asset/data-URI separation, assign_block_ids, fused BodyIndex+PassageIndex, Unicode-char sectioning, deterministic mtime=0 gzip
├── passages.rs    # PassageIndex (.flow-equation-number guards + normalized_offsets), CarrierPassages, MarkedPassages
├── source_map.rs  # Container-scoped NavigationContainers, O(C) navigation_mapping, single-call extract_source_map
└── protocol.rs    # Versioned serde JSON request/response types (#[serde(deny_unknown_fields)])
```

### Parser design

- **HTML lexical scanning (`lexer.rs`)**: Uses a compact zero-copy `memchr`-backed streaming HTML lexical scanner with exact source byte offsets plus `html-escape` entity decoding. Lexical scanning matches Python's `html.parser.HTMLParser` directly (no HTML5 tree foster-parenting), splices exact byte ranges while preserving untouched markup verbatim, and handles HTML5 void elements, boolean attributes, `<!DOCTYPE html>`, and raw-text `<script>`/`<style>` blocks.
- **SVG XML inspection (`svg.rs`)**: Uses `roxmltree 0.21.1` for strict XML parsing, namespace resolution, attribute value/range inspection, Clark-notation `{uri}local` canonicalization for `geometry_identity`, and SVG `<a>` / external `#anchor` link checks.

### Early-return CLI dispatch and file-backed IPC

In `crates/tinymist-cli/src/main.rs`, `Commands::ReaderHtml` dispatches right beside `Commands::Probe` and `Commands::SourceHistory` **before** l10n loading, logger initialization, Rayon pool creation, and Tokio runtime initialization. On Apple Silicon, warm spawn overhead for the 66 MB `flow-engine` binary is ~5.9 ms (~18 ms across a 3-call compile+publish+source-map cycle). Stateless per-invocation subcommands avoid persistent-worker zombie/state bugs, allow lock-free parallel builds in `--managed` mode, and compose directly with `CompileCancellation` process-group termination.

Because JSON-encoding a 9+ MB HTML string in Python adds ~150–250 ms and ~3× memory amplification, HTML and binary artifacts transfer via file paths already on disk (APFS page cache) while stdout and small sidecar files carry only compact JSON metadata.

## `flow-engine reader-html` (`reader-html-v1`) Protocol

1. **`flow-engine reader-html --help`**: Help text MUST include the literal token `reader-html-v1` for capability detection.
2. **`flow-engine reader-html capability`**: Prints JSON to stdout:
   ```json
   {
     "protocol": "reader-html-v1",
     "subcommands": [
       "capability",
       "normalize-audit",
       "split-document",
       "extract-source-map",
       "marked-passages",
       "passage-texts"
     ]
   }
   ```
3. **`flow-engine reader-html normalize-audit --input <raw.html> --output <norm.html> [--diagnostic-file <log>] [--validate-only]`**:
   - Executes `namespace_svg_ids` → `MathHtmlEmbedding` → single-pass `O(N)` `unwrap_label_wrappers` → `stamp_canvas_identities` → `ContentAudit` + `ALLOWED_WARNINGS` loss filter.
   - In normal mode (without `--validate-only`), exits `0` even when `contentGatePassed` is `false` so `compile_project` can record complete audit diagnostics; exits non-zero only on hard errors (malformed SVG XML, non-phrasing HTML in MathML, missing/multiple native figure geometry roots, I/O error).
   - Under `--validate-only`, enforces `validate_content` semantics (`diagnostic_warnings` + `error: ` regex + `contentGatePassed`) and exits non-zero on rejection.
   - Writes normalized UTF-8 HTML to `--output` and prints compact stdout JSON `{"revision": "<sha256-hex>", "report": {...}}`.
4. **`flow-engine reader-html split-document --input <doc.html> --revision <rev> --out-dir <dir> [--max-chars 180000] [--max-blocks 140] [--gzip] [--source-map <sm.json>]`**:
   - Executes fused single-pass `separate_assets` (SVG ≥ 30,000 Unicode chars + HTML `<img>` base64 data URIs) → `assign_block_ids` → fused `BodyIndex` + `PassageIndex` → Unicode-scalar-count section slicing → optional `attach_source_map` (from `--source-map` JSON `{"sourceMap": {...}|null, "sourceNavigationMap": [...]|null}`).
   - Writes `sections/<id>.html`, `assets/<id>`, `manifest.json`, and `bundle-meta.json` (`{"manifest": ..., "passages": [{"key", "id", "text", "section", "equation_number_ranges", "source_ranges"?}], "navigationRanges": ..., "sectionIds": [...], "assetIds": [...]}`) inside `--out-dir`, omitting `"source_ranges"` on passages without an attached match.
   - When `--gzip` is passed, also writes deterministic `mtime=0` gzip payloads (`flate2::GzBuilder::new().mtime(0)`, level 6) for `document.html.gz`, `sections/<id>.html.gz`, `assets/<id>.gz` (for `.svg` assets only), and `manifest.json.gz`, honoring the same deterministic compression rule enforced by `check-reader-contracts.py`.
   - Prints stdout JSON `{"ok": true, "metaPath": "<out-dir>/bundle-meta.json"}`.
5. **`flow-engine reader-html extract-source-map --baseline <base.html> --annotated <ann.html> --carriers <carriers.json> --output <out.json> [--annotated-normalized]`**:
   - Reads carrier metadata JSON (`attribute`, `navigationAttribute`, `ranges` [aliasing `sources`], `navigationSources`, and optional `annotatedNormalized`).
   - Unless `--annotated-normalized` (or `annotatedNormalized: true`) is specified, runs `CarrierMathHtml` + `namespace_svg_ids` + `unwrap_label_wrappers` + `stamp_canvas_identities` once on `--annotated` (without double `MathHtmlEmbedding`), then runs `separate_assets` on baseline and annotated → `assign_block_ids` → container-scoped `NavigationContainers` + `O(C)` `navigation_mapping` → `PassageIndex(baseline)` + `CarrierPassages(annotated)` → exact signature reconciliation and `sourceMapStatus` (`verified` / `partial` / `unmapped`).
   - Writes `{"sourceMapStatus": ..., "complete": ..., "verified": ..., "sourceMap": ..., "sourceNavigationMap": ...}` to `--output` and prints `{"ok": true, "sourceMapStatus": ...}` to stdout.
6. **`flow-engine reader-html marked-passages --input <marked.html> --token <tok>`**:
   - Runs block marking and `MarkedPassages` extraction for `source_highlight.py`, printing compact stdout JSON `{"valid": bool, "startMarkers": int, "endMarkers": int, "marking": bool, "texts": [...], "intervals": [[ordinal, start, end], ...]}` where `ordinal` is 0-based into non-empty `texts` and `[start, end]` are half-open character offsets excluding whitespace.
7. **`flow-engine reader-html passage-texts --input <final.html>`**:
   - Runs block marking and `PassageIndex` extraction, printing `{"texts": [...]}` matching `[p["text"] for p in PassageIndex(assign_block_ids(html))]`.

## Engine Discovery, Capability Probing, and Fail-Closed Policy

- `Project` (`flow_reader/compiler/project.py`) gains `engine: str | None = None`, distinct from `Project.compiler` (official `typst`). `server/cli.py` forwards `args.engine` and `compiler/build.py:main()` accepts `--engine`. `ReaderManager` and bundled native delivery already supply the verified `flow-engine` path.
- `flow_reader/services/html_kernel.py` resolves candidates in deterministic order:
  1. Explicit `engine` argument (e.g. `Project.engine`).
  2. `FLOW_TEST_ENGINE` environment variable when set (test/parity hook).
  3. `edit_location.resolve_engine(None)` (`FLOW_ENGINE_PATH` → `~/Applications/Lagrangian.app/Contents/MacOS/flow-engine` → `tinymist` on PATH; bundled native delivery supplies verified bundled executables without PATH fallback).
- **Cached capability probe**: Runs `[resolved_path, "reader-html", "--help"]` with a bounded timeout and caches whether `reader-html-v1` is present keyed by `(resolved_path, stat.st_mtime_ns, stat.st_size)`. Returns `None` if no executable resolves, execution fails during the probe, or the older binary lacks `reader-html-v1`.
- **Strict fail-closed invariant**: Once a capable kernel is resolved and selected for an operation, any non-zero exit code, timeout, cancellation, malformed JSON, missing expected output file, or content-gate failure MUST raise/reject immediately. Python fallback MUST NEVER catch or mask a failed Rust kernel invocation.
- **Cancellation**: Subprocess calls use isolated process groups and integrate with `CompileCancellation` (matching `compiler/execution.py:local_compile`), ensuring rapid cleanup on superseded compiles or shutdown.
- **Observability**: `report["timings"]["htmlKernel"]` records `"rust"` or `"python"` for live diagnosis in `report.json`.

## Canonical Behavioral Invariants (Bit-Exact Parity Contract)

Both the Rust kernel and Python reference path MUST preserve these exact semantics:

1. **HTML tokenization and entity decoding**:
   - Raw-text `<script>` and `<style>` bodies are never tokenized as tags.
   - Exact 14 void elements: `area, base, br, col, embed, hr, img, input, link, meta, param, source, track, wbr`.
   - Attribute values are entity-decoded for inspection; untouched raw HTML slices stay verbatim.
   - `MathHtmlEmbedding` and `CarrierMathHtml` preserve `&name;`, `&#...;`, `<!--...-->`, and `<!...>` verbatim (`convert_charrefs=False`); all other passes decode HTML5 character references (`convert_charrefs=True`).
   - Whitespace splitting/collapsing follows Python Unicode `str.isspace()` (including `\u00a0` NBSP).
2. **`namespace_svg_ids`**:
   - Tracks nested `<svg>` depth (self-closing `<svg .../>` counted only at depth 0) with 0-based island numbering `number`.
   - Strict XML parse (fail closed on malformed XML); preserves SVG case-sensitive tag/attribute names and namespaces.
   - Scopes every `id` in the island to `{prefix}-{number}-{id}`; rewrites `href` and `{http://www.w3.org/1999/xlink}href` starting with `#` only when target ID exists in the same island (external `#anchor` links stay untouched); rewrites `url(\s*(['"]?)#([^)'"\s]+)\1\s*)` in other attributes only when target ID exists in the island.
3. **`MathHtmlEmbedding` and `CarrierMathHtml`**:
   - Exact `TOKENS`, `MATH`, and `PHRASING` tag sets; `in_math = (parent_ns == "math" and parent_tag not in TOKENS)`.
   - `CarrierMathHtml` rewrites carrier-annotated elements in math (`carriers.attribute` only, never `navigation_attribute`) to `<mrow>...</mrow>` before `MathHtmlEmbedding` checks.
   - Non-phrasing HTML tags inside MathML fail closed with an error (`Non-phrasing <tag> inside MathML requires a reader adapter`).
   - `data-flow-cancel` (`updiagonalstrike`, `downdiagonalstrike`, or both, matching `notation`) promotes `<mrow>` to `<menclose>`; `data-flow-overline="true"` promotes `<mrow>` to `<mover><mrow>...</mrow><mo stretchy="true">¯</mo></mover>` (including self-closing `<mrow .../>`).
   - Closing tags inside SVG namespace retain original opening-tag case; normalization is idempotent.
4. **`unwrap_label_wrappers`**:
   - Unwraps `<div>` iff `data-flow-label` is present, no attributes exist outside `{"data-flow-label", "id"}`, no direct non-whitespace text or comments exist, and exactly 1 direct element child exists.
   - Innermost wrapper wins on nested wrappers without overwriting existing child `data-flow-label` or `id`; copied attributes append in order `("data-flow-label", "id")` escaped with Python `html.escape(..., quote=True)` (`'` → `&#x27;`).
5. **`stamp_canvas_identities` and `geometry_identity`**:
   - Bit-for-bit SHA-256 parity: strict XML parse of each native figure's `<svg>`, pre-order `iter()` index `i` mapping truthy `id` → `"node-{i}"`, attribute normalization (`id`, `#` `href`/`xlink:href`, quote/whitespace-stripped `url(#...)`), canonical UTF-8 JSON `[clark_tag, sorted([clark_attr, norm_val]), trimmed_or_empty_text, [children...]]` with `separators=(",", ":")`, SHA-256 hex digest.
   - Scopes `data-flow-canvas-model` → `flow-canvas-stage` → single top-level `<svg>`; fails closed on missing geometry or multiple geometry roots; idempotently replaces `data-flow-canvas-identity`.
6. **`ContentAudit` and `audit_compiled_html`**:
   - Exact counts for `elements`, `ids`, percent-decoded `#href` `links`, `data-flow-diagnostic`, `data-flow-mark`, ordered `data-flow-canvas`, `data-flow-decoration` (+ JSON layers), `data-flow-targets` (+ `graphics`).
   - `contentGatePassed` requires zero `missingLinkTargets`, zero `duplicateIds`, zero `unresolvedAnnotationTargets`, zero `unsupported`, and zero compiler warnings outside the 3 `ALLOWED_WARNINGS`.
7. **`separate_assets` and `separate_data_images`**:
   - Top-level `<svg>` separated iff Unicode char length ≥ 30,000, outside `.flow-canvas-stage`, no `{http://www.w3.org/2000/svg}a`, and no unresolved `#` `href`/`xlink:href`; hashed as `sha256(utf8).svg` and replaced with `<img ...>` preserving truthy `width, height, style, class` in order plus `src="api/assets/{id}" loading="lazy" decoding="async" alt="{aria-label or '벡터 그림'}"`.
   - Data-URI separation applies only to HTML `<img>` (never SVG `<image href="data:...">`), accepting `data:image/{png,jpeg,webp,gif};base64,` → `png, jpg, webp, gif`, strict base64 decoding, `sha256(bytes).{ext}`, preserving attribute order and bare boolean attributes.
8. **`assign_block_ids`**:
   - Eligible elements inside `body` outside `{math, svg, nav}`: `h1`–`h6` or `role="heading"` with positive integer `aria-level`, `p|figcaption|td|th`, `div.flow-callout`, `<figure>` or `data-flow-canvas`, `div.flow-equation`, `div.flow-canvas-label-body`.
   - Eligible non-`callout` descendants suppress ancestor `td|th` and `div.flow-canvas-label-body` (`flow-callout` does not suppress `td`).
   - Tracks `canvas_scopes` from `data-flow-canvas-identity`; hashes `"label:" + id` (when truthy and not `loc-\d+`) or `"{heading}[\nfigure:{scope}]\n{tag}\n{collapsed_text}"` via SHA-256[:20] with per-digest 1-based counter (`reader-[callout-|figure-]{digest}-{count}`).
9. **`BodyIndex`, `split_document`, and `attach_source_map`**:
   - `language` from last `lang` on `<html>`/`<body>` (`""` valid; `None` if absent); requires non-empty `<body>`.
   - Records non-SVG `anchors`, `blocks`, unique-section `canvasIdentities`, `marks`, and unsplittable annotation ranges (failing closed if target mark is missing).
   - Cuts sections using **Unicode scalar count (chars)**, not UTF-8 bytes, at `max_chars` (180,000), `max_blocks` (140), or `size >= 25,000` on a heading block; titles default to `"처음"` or `"각주"` for `<section role="doc-endnotes"`.
10. **`PassageIndex`, `CarrierPassages`, and `MarkedPassages`**:
    - Excluded subtrees: `{svg, script, style, nav}` or `data-flow-targets`.
    - Shared non-void, non-excluded `.flow-equation-number` depth guard across all three parsers.
    - Preserves exact offset-filter distinction: `equation_number_ranges` and `MarkedPassages.intervals()` exclude whitespace characters (`not text[i].isspace()`), whereas `CarrierPassages` keeps all characters with `start <= offset < end`.
    - `CarrierPassages` rejects nested carriers, ignores text inside `.flow-equation-number`, and reconciles blocks only when non-empty `source_ranges`, `original[key] == text`, and `(complete or counts[(prefix, text)] == 2)`.
11. **`NavigationContainers` and `navigation_mapping`**:
    - Strips both `carriers.attribute` and `carriers.navigation_attribute` marker elements and coalesces adjacent text nodes across stripped markers.
    - Tracks candidate callout/figure containers inside `body` outside `{nav, svg, math}` with truthy `id`; evaluates containment on non-whitespace text, non-marker `{svg, img, hr, canvas}`, and empty container close.
    - `navigation_signature` strips `data-reader-key` and generated `reader-(?:callout-|figure-)?[0-9a-f]{20}-[0-9]+` IDs, normalizes `(?:loc|flow-svg|canvas|graphic|decoration)-\d+` → `"generated"` on paint/reference attributes, and collapses text whitespace. Selects the unique innermost container when `len(preferred) == 1`.

## Python Algorithmic and Structural Optimizations

To eliminate quadratic behavior and redundant passes in the Python reference path as well:

1. `document/content.py`: Rewrite `unwrap_label_wrappers` as a single-pass `O(N)` bottom-up splice (eliminating repeated `source[:s] + repl + source[e:]` copying and multi-pass `while True` re-parsing).
2. `document/passages.py`: Maintain an `O(1)` running `raw_len` in `PassageIndex.handle_data` and use `bisect` (`O(R + L)`) in `handle_endtag`.
3. `document/sections.py`: Fuse `AssetSvgRanges` and `DataImages` into a single pass in `separate_assets`; replace `O(S·H)` heading scans with an `O(S + H)` sweep in `split_document`.
4. `compiler/build.py`: Reuse the `(content, candidate)` returned by the browser-WASM acceptance check instead of auditing the same HTML artifact twice; add `--engine` CLI option.
5. `compiler/source_map.py`: Remove the unused `split_document(annotated, "source-map")` pass; stop re-running `MathHtmlEmbedding` after `CarrierMathHtml`; separate large/data-URI assets before `assign_block_ids`/`CarrierPassages`; allow reusing pre-built baseline passages/containers; scope `NavigationContainers` AST construction to candidate containers with `O(C)` hash-map matching (skipping match search when `complete == True`); optimize `CarrierPassages` with `O(1)` `raw_len`, `bisect`, and single `normalized_offsets`.
6. `services/source_highlight.py`: Optimize `MarkedPassages` with `O(1)` `raw_len`, `bisect`, and single `normalized_offsets`; avoid unnecessary SHA-256 `assign_block_ids` hashing when only passage texts/intervals are verified.

## Verification and Delivery Plan

- **Rust (remote only via `lagrangian-builder`)**: `cargo fmt --check --all`, `cargo test --locked -p tinymist-reader-html`, `cargo clippy --locked -p tinymist-reader-html -p tinymist-cli --all-targets -- -D warnings`, and `lagrangian-builder rust-check`.
- **Python and cross-language parity**: Full affected `tools/flow-reader/tests/` suite (`yarn test:reader-services` + `FLOW_READER_PACKAGES`), `test_html_kernel_parity.py` (Python edge cases, capability probe caching, fail-closed mocks, plus Rust-vs-Python parity when `FLOW_TEST_ENGINE` points to a built binary), `tests/flow-app/test_reader_bundle.py`, and read-only PDE benchmark comparison.
- **Docs and OpenSpec**: `openspec validate accelerate-reader-html-kernel --strict`, `typst compile --root . docs/tinymist/dev/reader-architecture.typ`, and `yarn docs:check`.
- **Delivery provenance**: Register all non-`DELIVERY_SOURCE_PATHS` changes in `tools/flow-reader/native/runtime/backend-delivery.json`, `tests/flow-app/test_native_source_binding.py`, and `docs/tinymist/dev/native-reader-delivery.typ` in the delivery commit before final `omb-runner review` and `verify-push`.
