## Architecture overview and glossary

This design covers the registered Paged Reader, which reuses Web Viewer chrome
and offers Flow only when independent input proofs match. The linked
[reader architecture source map](../../../docs/tinymist/dev/reader-architecture.typ)
owns the surrounding file map; the terms below define this design's actors,
artifacts and evidence.

**Reader surfaces and transport**

- **Reader host** — the `flow_reader` Python server
  (`tools/flow-reader/flow_reader/server/`) that owns accepted document state,
  the registered proxy, HTTP/WebSocket delivery and reader-scoped assets.
- **Open and closed ReaderState** — one `ReaderState`
  (`tools/flow-reader/flow_reader/server/state.py`) is open from construction
  until its `close()` method sets `closed = True` under the state lock; the
  owning runtime or server shutdown calls `close()`, and no other path sets it.
  "The state is open" in a proof or publication check means `state.closed` is
  false.
- **Web Viewer** — the HTML reader served at `/d/<reader-id>/`; it adapts
  accepted HTML to Reader Common policy.
- **HTML selection and editor actions** — the Web Viewer's `SelectionActions`
  (`tools/flow-reader/flow_reader/services/selection.py`): selection-to-source
  lookup (`locate`), source highlight (`highlight`) and focus save/restore
  (`save_focus`, `read_focus`); and `SavedSourceNavigation`
  (`tools/flow-reader/flow_reader/services/navigation.py`): source reveal
  (`source`, `source_text`) and cursor placement (`cursor`). Highlight, focus
  save, focus read and saved-source navigation guard the accepted snapshot with
  `AcceptedSnapshot.current`; `locate` reads the accepted bundle under the
  publication revision guard. "HTML selection" in this design means these
  actions, not Paged Flow or the browser's native text selection.
- **Reader Common** — the renderer-independent policy and assets in
  `tools/reader-common/`, shared by the Web Viewer and the paged adapter.
- **Paged adapter** — the registered document adapter that supplies SVG page
  geometry, the existing scroller, page fills, and the frame-bound WebSocket and
  HTTP clients (`tools/typst-preview-frontend/src/features/chrome/`). Bare "the
  adapter" below means this paged adapter; the Web Viewer adapter is always
  named in full.
- **Reader profile** — a managed document configuration binding one workspace
  root, entry file, compiler settings and Reader/preview routes.
- **Preview ID and preview origin** — the preview ID is a registered Reader
  profile's opaque identifier; the preview origin is its `/p/<preview-id>/`
  route on the Reader host.
- **Registered proxy** — the Reader host route that forwards one preview shell
  and its WebSocket upgrade to an engine data plane on loopback.
- **Registered document** — the paged preview identified by one preview ID and
  served through the registered proxy.
- **Preview bridge** — `tools/flow-reader/web/preview-proxy.js`, injected by
  the registered proxy, which scopes the engine's root/theme WebSocket URLs to
  the preview origin.
- **Direct preview shell** — the engine-served shell reached at its own
  loopback origin, outside the Reader host's chrome and Flow routes.
- **Standalone, slide and editor-embedded previews** — the other engine entry
  points; they keep their existing shells and controls.
- **Engine data plane** — the browser-facing preview WebSocket that carries
  vector frames, `paged-chrome` metadata, compile status, Flow queries and
  replies, and the relayed `jump` and `viewport` navigation frames.
- **Engine control plane** — the editor-facing channel used for source-location
  and outline synchronization. The registered proxy forwards only the data-plane
  WebSocket; the engine multiplexes editor navigation from the control plane onto
  that socket as `jump` and `viewport` frames.
- **Change navigator** — the existing paged navigation controller
  (`tools/typst-preview-frontend/src/features/navigation/change-navigation.ts`)
  that resolves editor and source-change jumps. A reference jump follows an
  editor reference; a deferred change jump waits behind the explicit change
  button while the reader is interacting.
- **Active page fill** — the fill color of the page under the toolbar edge
  (`visibleTop()`), which the paged adapter samples and maps to the chrome
  color tokens.
- **Accepted paged frame** — the paged document produced by the last vector
  frame that both merged into the retained client model and rendered
  successfully; only that frame may publish chrome, bookmarks, fills and Flow
  identities. A `diff-v1` delta merges into the retained model and never stands
  alone as a new document.
- **Browser chrome tokens** — the reader palette custom properties
  (`--glass-solid`, `--glass-fill`, `--glass-edge`, `--glass-blur` and the
  `--color-*` roles) consumed by the toolbar, outline drawer and Flow panel.
  The canonical values live in
  [`tools/flow-reader/web/theme.css`](../../../tools/flow-reader/web/theme.css);
  the paged shell mirrors them in
  [`layout.css`](../../../tools/typst-preview-frontend/src/styles/layout.css)
  (marked "keep values in sync"). The paged adapter derives
  `--paged-accepted-*` from the active page fill and
  [`paged-chrome.css`](../../../tools/typst-preview-frontend/src/features/chrome/paged-chrome.css)
  maps them into these roles; when no supported fill exists the derived
  properties are removed and the palette values are the fallback.
- **Flow section menu** — the shared drawer's collapsible list of files and
  sections (`#reader-flow-section-menu`), toggled by
  `#reader-flow-section-toggle`; selecting a section closes the menu and
  returns focus to the toggle.

**Flow**

- **Flow** — source-to-page navigation from the optional project-local
  extractor to exact positions in the accepted paged document.
- **FLOW-01 backend** — the Reader host's chapter Flow store and HTML Flow
  service: `ChapterFlowStore` in
  `tools/flow-reader/flow_reader/services/chapter_flow.py`, served as
  `GET /api/flow` by `server/state.py` and `server/http.py`.
- **Paged Flow proof and projection** — the registered paged adapter's Flow
  service (`tools/flow-reader/flow_reader/services/paged_flow.py`) that
  validates the project proof and projects extractor records onto the accepted
  graph. `server/routing.py` selects the unique mounted peer and delegates
  `/p/<preview-id>/*` to `PreviewProxy.serve`; `server/preview_proxy.py` owns the
  `/__reader_paged_flow__` route, its proof query validation and its HTTP
  guards.
- **FlowFrame and FlowIdentity** — a `FlowFrame` is the engine's frame-bound
  prepared Flow record pairing one accepted `CompileView` (the engine's compiled
  snapshot handle) with its proof and resolver; `FlowIdentity {frame, proof}`
  names that frame. The browser receives it in the `paged-chrome` packet and
  echoes it in Flow requests.
- **FLOW-02 model** — Reader Common's shared drawer model, markup, styles and
  controller in `tools/reader-common/flow/`; the Web Viewer and the paged
  adapter both mount it. The drawer is docked when it occupies the side panel
  beside the paged preview and modal when it overlays the preview with a
  focus trap.
- **Flow proof group and Flow proof step** — the FLOW-02 drawer's collapsible
  group of consecutive `proof_step` nodes and one such step. These UI terms are
  unrelated to the hash proofs below; unqualified "proof" in this design means
  a hash proof.
- **Accepted HTML, world and graph** — see
  [Accepted HTML world and graph](#accepted-html-world-and-graph).
- **Semantic anchors** — DOM positions keyed by accepted block/section
  identity instead of page coordinates.
- **Outline row identity and focus recovery** — a bookmark row keeps its
  authored label `identity` across redraws only while that label is unique in
  the new bookmark list. Anonymous rows have no identity and are rebuilt on each
  redraw, so focus cannot follow them. Focus recovery returns focus to a retained
  row; when the focused row becomes anonymous or disappears, focus moves to the
  drawer's close control.
- **Revision guards** — checks of a request's document revision and Flow token
  against current state before acting, so stale replies have no effect.
- **Extractor, older extractor and projected files** — the extractor is the
  optional `.lagrangian/chapter-flow.json` producer. Each record names an
  `entry` file plus files, sections, labels and line ranges. An older extractor
  lacks per-file source hashes and may supply labels only. Projected files are
  its records narrowed to paths in the accepted graph, each with a resolved or
  withheld target.
- **Carrier and start tags** — a carrier is a compiled frame item that traces to
  authored bytes; start tags are opening transformed-frame items, and glyphs,
  shapes and images are other eligible carriers. An unlabeled heading or section
  target resolves when its `sourceProof` matches retained raw bytes; the resolver
  scans frame carriers at the exact first non-whitespace authored byte, maps
  their page position, and collapses duplicate carriers sharing that page and
  coordinates. Labeled targets instead resolve through a unique introspected
  label.
- **flowToken** — see [flowToken](#flowtoken).
- **sourceProof** — the host-supplied `v1:` SipHash-1-3-128 digest of one
  file's raw bytes that lets the engine check an unlabeled target against its
  retained bytes. Its exact construction is in
  [Follow a Flow proof step and read back](#follow-a-flow-proof-step-and-read-back).
- **Publication-before-Flow lock order** — freshness scans run outside both
  locks; the host then checks publication identity and the current Flow token
  under the publication lock before the Flow lock.

**Compiler evidence**

- **Resident engine** — a `flow-engine` process (the packaged/installed runtime
  binary name of the compiled `tinymist` executable) that serves the resident
  `reader-compile-v1` protocol and the one-shot HTML audit route, as opposed to
  a per-request CLI compiler.
- **`compile-and-audit`** — one request that compiles HTML and audits the
  result. The optional `compile-and-audit-input-evidence` capability may add
  `inputEvidence` to that response.
- **Input evidence** — the `{files, fonts, observedPaths}` record of the VFS
  bytes and configured fonts a compile read. `compile_project` consumes
  `observedPaths` to validate and remap canonical dependency paths, then strips
  `observedPaths` before calling `evidence_fingerprint` on `{files, fonts}`.
- **Temporary shadows** — overlay files mapped into the resident VFS for one
  compile and removed when it finishes.
- **Dynamic access model and watcher** — the dynamic access model is the VFS
  access layer that serves reads from cache and overlays, and the watcher is the
  file-change subscription that swaps changed entries into the VFS. Both pass
  `Bytes` clones through unchanged, so `ObservedBytes` provenance survives them.
- **Canonical ownership and unavailable ownership** — canonical ownership is
  the `ObservedFile {requested, path, bytes, source}` that
  `Vfs::observed_file` returns for a cached VFS entry, binding the canonical
  path to the exact bytes the compile read. Unavailable ownership is
  `observed_file` returning `None`: no cached entry, missing requested or
  content evidence, a requested path that no longer matches the observed path, a
  build without the `system` feature or a non-Unix platform. Frame preparation
  requires canonical ownership for every dependency and withholds Flow when
  ownership is unavailable.
- **Generated resident entry wrapper** — the synthetic entry file the resident
  compiler generates for a request; it is excluded from input evidence.
- **Resolver face and indexed face** — a resolver face is a font face already
  loaded by the font resolver; the indexed face is the corresponding record in
  the indexed font set. Evidence uses a resolver face only when their metadata
  agrees.
- **Prepared packages and published paths** — prepared packages are the package
  overlays staged for compilation; published paths are the canonical paths
  exposed in the accepted graph and evidence.
- **Content gate** — see [Content gate](#content-gate).
- **Ordinary fused HTML compilation** — the resident `reader-compile-v1`
  `compile-and-audit` operation without the optional `inputEvidence` payload.
  The separate one-shot `flow-engine reader-html` audit is the non-resident HTML
  route, not this operation.
- **CLI and staged highlight publications** — non-resident HTML publications
  from the CLI compiler or a staged source-highlight compile; they may lack
  authoritative input evidence.
- **Compiler and directory signature** — the accepted compiler identity plus
  the directory metadata that the freshness scan rechecks: `source_signature()`
  records executables by 5-tuple `(st_dev, st_ino, st_ctime_ns, st_mtime_ns, st_size)`,
  directories by SHA-256 of sorted entry names excluding `.DS_Store`, and
  non-executable files by `(st_mtime_ns, st_size)`, while `MetadataBudget.recheck()`
  validates opened directories by `(st_dev, st_ino)` and remembered entries by the
  full 5-tuple including `st_size`.
- **Synthetic snapshot** — a snapshot not backed by observed file reads, such
  as an in-memory test input; it cannot prove Flow inputs.
- **Managed workspace, managed registry and mounted HTML peer** — the managed
  workspace is the canonical project root and entry a Reader profile compiles.
  The managed registry maps preview IDs to the mounted profiles and ports. A
  mounted HTML peer is the registered HTML document paired with one paged
  preview for proof comparison.

**Delivery and governance**

- **Native binding and manifest history** — a native binding is the
  [native delivery](../../../docs/tinymist/dev/native-reader-delivery.typ)
  manifest record tying source, engine, reader runtime and test/spec blobs to a
  revision. Manifest history retains earlier bindings and their hashes.
- **Managed runner, verify-push gate and EGM audit** — the managed runner is
  the orchestrated verification environment that records opaque run IDs
  (`run-…`) and terminal statuses such as `DONE`; it does not replace
  independent review. The verify-push gate is the managed runner check that
  requires independent review, isolated testing, documentation audit and
  external GUI acceptance for the exact candidate before PR integration. An
  EGM audit is an external evidence-gate review of a fixed revision's evidence
  attribution, scope and documentation; its findings are review inputs, not
  test results.

The dual-hash trust chain links two digests. `pagedInputFingerprint` is the
`v2:` HTML input fingerprint: SHA-256 over the canonical file and configured
font size/digest records, including the four wrapper packages, stored in
snapshot metadata only after publication establishes the proof. It proves that
the workspace input files and configured fonts match what the HTML compiler read
to produce the accepted HTML. It does not hash the accepted HTML bytes; the
content gate binds those bytes. The `v1:` common project proof is
SipHash-1-3-128 over the managed workspace and entry plus the shared authored
inputs, ordered by ascending UTF-8 path. The `v1:` digest covers the input
subset that both compilers share. On the Reader host, the HTML peer's `v1:`
proof is computed by `accepted_paged_inputs` in
`tools/flow-reader/flow_reader/services/paged_flow.py`, which
`tools/flow-reader/flow_reader/server/state.py` invokes after content
acceptance: it hashes the accepted workspace and input file bytes it re-read and
verified against the `v2:` HTML input fingerprint, never a separate disk read
and never the HTML compiler's own projection. Flow is exposed only when that
proof matches the accepted HTML peer selected by preview ID in the managed
registry and validated against its `v2:` snapshot. Labeled targets may resolve
without a per-file digest, including from an older extractor; unlabeled targets
additionally require the extractor's per-file digest. The response's
`flowToken` binds the loaded Flow file, and the drawer rechecks that it is still
current before activating a jump.

Four HTML wrapper directories are excluded from the common proof because they
are compiler-injected presentation packages the paged engine does not consume:
`packages/local/flow-reader/0.1.0`, `packages/local/flow-inputs/0.1.0` and
`packages/preview/mannot/0.4.0` under the Reader runtime, plus
`preview/tiptoe/0.4.0` under the Typst package cache. `paged_flow.py` holds
that exclusion list: it drops a record only when the path is outside the
project root and inside one of those four directories, so every other accepted
input file enters the stream. They remain bound by the `v2:` fingerprint, so
the exclusion narrows the shared proof without weakening HTML freshness.
Project-local paths and other HTML dependencies still participate.

The `v2:` fingerprint has one exact form, owned by
`tools/flow-reader/flow_reader/compiler/inputs.py`
(`HTML_INPUT_FINGERPRINT_PREFIX = "v2:"`):

```text
'v2:' + sha256(json.dumps({'files': ..., 'fonts': ...}, sort_keys=True, separators=(',', ':')))
```

`files` and `fonts` map a canonical absolute path string to the record
`[byteLength, sha256Hex]`; `compile_project`
(`tools/flow-reader/flow_reader/compiler/build.py`) first consumes
`observedPaths` from the resident `inputEvidence` response to validate and
remap file keys through compiler-observed canonical dependency paths, then
strips `observedPaths` before passing `{files, fonts}` to
`evidence_fingerprint`, so the persisted graph and the freshness scan hash the
same names. `evidence_fingerprint` returns `None`, withholding the fingerprint
and therefore Flow, under any of these conditions:

- the top-level keys passed to `evidence_fingerprint` are not exactly
  `{files, fonts}`;
- either record map is not a dict, or the two maps exceed the shared
  1,024-entry and 32 MiB budget;
- an entry has a name that is not a `str`, a name that is not an absolute path,
  a name longer than 4,096 UTF-8 bytes, a value that is not a two-element list
  or tuple, a size that is not a non-negative `int` within the remaining 32 MiB
  aggregate budget, or a digest that is not `[a-f0-9]{64}`;
- a file key set disagrees with the observed dependency map; or
- two records disagree for one canonical name.

The Python compiler records an observed dependency only when evidence capture
is on, the resident Rust compiler reported that exact path as observed, and
`not compiler_path.is_relative_to(root) or str(compiler_path) == canonical`
(`tools/flow-reader/flow_reader/compiler/build.py`). A compiler path inside the
workspace root that differs from `canonical` is withheld: it is a workspace
alias, and because the persisted graph holds canonical paths only, a later scan
cannot attest to the alias.

### Accepted HTML world and graph

Accepted HTML is the content-gated artifact that `load_result`
(`tools/flow-reader/flow_reader/server/state.py`) publishes from an accepted
compile. The accepted world is the paged preview engine's compiled Typst world
backing the rendered paged artifact; its `v1:` proof and resolver are matched
against the accepted HTML peer. The accepted graph is the canonical relative
file set projected from the accepted HTML and its evidence. `accepted_paged_inputs`
(`tools/flow-reader/flow_reader/services/paged_flow.py`) builds that stream from
the `v2:`-verified records, drops the four HTML wrapper packages and keeps every
other file under the project root, package roots or package cache root.
`PagedInputs.sources` is the Flow-addressable subset: workspace-relative POSIX
keys for `.typ` files under the project root, each with the extractor digest and
`v1:` source proof. External package files still enter the shared `v1:` stream
but are not addressable Flow records. `paged_payload` resolves a record only
through `inputs.sources.get(file)`, so a live filesystem alias, an absolute
path, a wrapper package or any other path outside that subset has no target.

### Content gate

The content gate is the HTML acceptance policy owned by
`tools/flow-reader/flow_reader/compiler/audit.py`. `audit_compiled_html`
implements it for the Python path, and `_audit_artifact` uses the Rust kernel
when available. It applies the single normalization (`normalize_content`) and
structural audit (`audit_content`) to the compiled bytes, records unhandled
compiler loss warnings, and clears `contentGatePassed` when either the audit or
a loss warning fails. `load_result` accepts a publication only when
`exitCode == 0` and (`contentGatePassed` or the explicit `allow_incomplete`
development mode), and it stores the accepted document plus the `v2:` input
fingerprint when Paged Flow is enabled and `accepted_paged_inputs` verifies that
fingerprint. The gate therefore binds the published HTML bytes; it does not
hash the compiler inputs. `paged_flow_payload` requires `contentGatePassed` at
the initial proof check and again at the final currency check, so an incomplete
publication can restore HTML but cannot expose Paged Flow.

### Paged Flow enablement

Paged Flow has one enablement owner, `ReaderState.paged_flow_enabled` in
`tools/flow-reader/flow_reader/server/state.py`, and it defaults to `False` for
every constructed state. `ReaderRuntime.start()` in
`tools/flow-reader/flow_reader/server/cli.py` sets it to `True` only on each
managed document state it creates for a registered profile; the legacy
`run_document` path in the same module constructs a state without enabling it,
and engine-served direct, slide and editor-embedded previews are outside
`ReaderState` entirely. Enablement gates the whole proof path rather than only
the HTTP route:

- `ReaderState.compile()` passes `capture_input_evidence=True` to
  `compile_project` only when it is enabled; otherwise the compile returns no
  `inputEvidence` and therefore no `v2:` fingerprint.
- `ReaderState.load_result()` calls `accepted_paged_inputs` only when it is
  enabled and the report's `contentGatePassed` is true, and publishes
  `state.paged_inputs` only from a successful result; a disabled state leaves
  `paged_inputs` as `None`.
- `ReaderState.paged_flow_payload(proof)` first requires that published
  `paged_inputs` object to be present and its proof to match, so a disabled or
  unpublished state cannot reach projection.

Enablement alone is not sufficient. `ReaderState.__init__` constructs
`ChapterFlowStore(project.root)`, whose exact path is
`<project-root>/.lagrangian/chapter-flow.json`. The file is optional: absence,
an open failure, a non-regular file or symlink (`O_NOFOLLOW` plus a regular-file
check), a size above 16 MiB, a change during the read, invalid JSON, or a map
that fails `_valid_map` (exactly `schema_version == 1`, well-formed file,
section and node records, and at least one section) leaves `token` and `data`
as `None`. `refresh()` resets both values whenever the five-field file version
changes (see [flowToken](#flowtoken)), so deleting or replacing the file
invalidates the previous token. Under the Flow lock
`paged_flow_payload` calls `refresh()` and returns `None` before projection when
the token is `None`. Paged Flow therefore requires both a managed
document with `paged_flow_enabled = True` and a currently valid
`chapter-flow.json` token; satisfying only one of them withholds the payload and
the proxy replies 404.

### flowToken

`flowToken` is the accepted Flow token: the first 16 lowercase hex digits of
the loaded Flow file's SHA-256, assigned by `ChapterFlowStore.refresh()`
(`tools/flow-reader/flow_reader/services/chapter_flow.py`) when it reads a valid
project-local Flow map. A response carries it beside `available`, `proof` and
`files`. The connection identity is the accepted paged frame's
`FlowIdentity {frame, proof}` from `flowIdentity` in
`tools/typst-preview-frontend/src/features/chrome/paged-flow.ts`: `frame` is the
producer's frame ID and `proof` is the accepted paged world's `v1:` input proof.
The HTTP payload carries only `proof` and must echo
`connection.identity.proof`; each WebSocket batch also echoes `frame`. The
browser accepts a payload only when `available` is truthy, `proof` echoes the
connection identity's proof, `files` is an array and `flowToken` matches
`^[a-f0-9]{16}$`, and then rechecks the token in a second fetch before an
activation commits (see
[PagedFlow browser operational bounds](#pagedflow-browser-operational-bounds)).
On the host, `ChapterFlowStore.current(token)` requires a non-`None` token equal
to the current token and the Flow file version to equal the refresh stamp, so a
replaced or deleted file invalidates it. The Flow file version is
`_file_version()`, the `(st_dev, st_ino, st_mtime_ns, st_size, st_ctime_ns)`
tuple of the `fstat` on the no-follow-opened regular file, or `None` when the
file cannot be opened that way. The refresh stamp is the private `_stamp` that
`refresh()` records for the token and parsed data it currently holds: it is set
to the observed version when the file is opened, compared with the post-read
`fstat` and reset to `None` when they differ, and replaced with the newly
observed version when a later refresh sees a different file. `current()`
compares the full five-field tuple, including device, inode and change time, not
a content digest; `stamp()` is a separate public accessor that returns only the
first four fields and is not the token-currency check. Position-indexed drawer focus is the recovery of the
focused Flow row by its previous tree key, branch key or section-menu child
index in `FlowDrawer.present()` (`tools/reader-common/flow/drawer.js`); it is
distinct from outline row identity, which keys authored labels. A replacement
token sets `treeChanged`, discards all three position keys and, when the drawer
held focus, moves focus to its close control. `paged_flow_payload` uses
`current()` in its final currency check.

## Browser and engine ownership

The Reader host serves the Web Viewer at `/d/<reader-id>/`. Its registered
document link resolves to `/p/<preview-id>/` and the registered proxy forwards
that shell and its WebSocket upgrade to one engine data plane on loopback. The
proxy injects the preview bridge into the shell. Its scoped Flow metadata route
calls the matching Web Viewer state in the Reader host. The engine compiles
one paged document for each preview theme. The vector frames, bookmarks,
page fills and Flow positions come from the same theme-specific document.

Reader Common owns toolbar presentation, outline rows and drawer interaction,
plus the FLOW-02 model, Flow proof group expansion and the responsive drawer.
The Web Viewer adapter supplies accepted HTML sections, semantic anchors,
revision guards and HTTP transport; the paged adapter supplies the paged
operations defined above. The shared session request helper (see [Shared
reader request lifetime](#shared-reader-request-lifetime)) covers caller abort,
timeout through body decoding, unread error-body cancellation and cleanup for
Flow and the Web Viewer transport. Registered document mode gets the toolbar,
outline, page navigator and, when verified, Flow.

## Browser chrome appearance and reduced transparency

Shared chrome styling is owned by
[`tools/reader-common/chrome/chrome.css`](../../../tools/reader-common/chrome/chrome.css)
for `.reader-toolbar` and `.reader-drawer-panel`, and by
[`tools/reader-common/flow/flow.css`](../../../tools/reader-common/flow/flow.css)
for the Flow panel. The registered Paged Reader marks the document with
`data-paged-reader-chrome` and scopes the accepted-fill remapping to that
marker. The engine's `#typst-top-toolbar` in
[`tools/typst-preview-frontend/src/styles/layout.css`](../../../tools/typst-preview-frontend/src/styles/layout.css)
remains the slide-mode overlay; document mode hides that element, and the
registered toolbar is the shared `.reader-toolbar`.

The reduced-transparency trigger is the media query
`@media (prefers-reduced-transparency: reduce), (prefers-contrast: more)`.
Under it [`chrome.css`](../../../tools/reader-common/chrome/chrome.css) sets
the toolbar and outline drawer to the opaque `var(--glass-solid)` background
with the `--color-border` token and `backdrop-filter: none`;
[`reader.css`](../../../tools/flow-reader/web/reader.css) gives the appearance
panel the same opaque fallback, and `forced-colors: active` substitutes
`Canvas`/`CanvasText` and removes the shadow. The expected state is an opaque,
legible surface. In the paged scope
[`paged-chrome.css`](../../../tools/typst-preview-frontend/src/features/chrome/paged-chrome.css)
binds `--glass-solid` to the accepted opaque fill (`--color-surface`), so the
reduced-transparency rule cannot fall back to the translucent `--glass-fill`,
and it maps focus outlines through `var(--color-action)` to the accepted ink.
The palette fallback is explicit: `--paged-chrome-fill`, `--paged-chrome-ink`
and `--paged-chrome-tint` read
`var(--paged-accepted-*, <palette token>)`; `paged-chrome.ts` removes the
`--paged-accepted-*` properties when the accepted page has no supported solid
fill, leaving the mirrored palette values in force.

The contrast regression
[`test_reader_chrome_contrast.mjs`](../../../tools/flow-reader/tests/test_reader_chrome_contrast.mjs)
asserts `var(--glass-solid)` under the trigger for the toolbar, drawer and
appearance panel and checks at least 4.5:1 text contrast in the light,
explicit-dark and system-dark palettes. It reads the Web Viewer `theme.css`,
`reader.css` and the shared `chrome.css`; it does not load the paged
`layout.css`, so the paged palette values rest on the mirror comment in
`layout.css` rather than a direct paged-shell assertion. The same opaque
fallback applies to the generic `#typst-top-toolbar` rule for the slide-mode
overlay ([`layout.css`](../../../tools/typst-preview-frontend/src/styles/layout.css)).

`pagedChromeColors(fill)` in
[`paged-chrome.ts`](../../../tools/typst-preview-frontend/src/features/chrome/paged-chrome.ts)
derives the accepted-fill tokens from one `#rrggbb` fill. Each byte becomes
`channel = byte / 255` and is linearized as
`channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4`;
the relative luminance is `L = 0.2126 * r + 0.7152 * g + 0.0722 * b`. A fill is
light when `L >= Math.sqrt(0.0525) - 0.05` (about 0.1791, the point where black
or white ink still reaches at least 4.58:1). A light fill yields `ink` `#000000`
and `tint` `#ffffff`; a dark fill yields the opposite pair. `opacity` is
`"100%"` while `Math.max((L + 0.05) / 0.05, 1.05 / (L + 0.05)) < 5` and `"98%"`
otherwise, so the mid-tones where neither black nor white reaches 5:1 stay
opaque and only the high-contrast ends use the 98% lift.

Acceptance cases: `#ffffff` yields black ink, white tint and `"98%"` (21:1);
`#000000` yields white ink, black tint and `"98%"` (21:1); `#757575` (`L` about
0.1779) is dark while `#767676` (`L` about 0.1812) is light across the
threshold; and the mid-tone `#797979` (`L` about 0.1912) yields black ink with
`"100%"` because both contrasts stay below 5:1.

### Accepted theme replacement and reading position

A theme request reconnects the paged shell to the engine's theme-specific
WebSocket (`_theme/<theme>`) and produces a new accepted paged frame; chrome
adopts that frame only when it renders. This path exists only when the shell
reports the native theme capability (`nativeTheme`), which installs the theme
selector. Without `nativeTheme`, the lowercase `t` shortcut calls `toggleTheme`
in [`ws.ts`](../../../tools/typst-preview-frontend/src/ws.ts), which toggles the
`invert-colors` class on `#typst-app`: the rendered colors invert without a
recompile or a `_theme/<theme>` WebSocket request. In
[`paged-chrome.ts`](../../../tools/typst-preview-frontend/src/features/chrome/paged-chrome.ts),
`accept()` resets `sampledPage` and `afterViewport()` re-samples the page under
`visibleTop()` and calls `applyFill(frame.pageFills[index] ?? undefined)`. The
new fill is therefore taken from the accepted frame, not from the previous
theme, and a redraw that crosses a page-fill boundary re-applies it without a
new frame.

Reading position uses the existing `ThemeReadingState` path in
[`document-theme.ts`](../../../tools/typst-preview-frontend/src/features/appearance/document-theme.ts)
and [`main.js`](../../../tools/typst-preview-frontend/src/main.js). Its exact
invariant is: `capture()` adopts `{top, left, scale, page}` only
from a document context that already completed a render (`didRender`); before
the first completed render it returns the last displayed snapshot (initially
none) instead of the uninitialized replacement, and it may repeat that snapshot
across consecutive unfinished theme replacements. After the replacement
document's first completed render, [`ws.ts`](../../../tools/typst-preview-frontend/src/ws.ts)
applies the snapshot's offsets once with
`scrollTo({top, left, behavior: "instant"})` and requests a viewport change, so
the fill and page indicator settle against the restored position; the
snapshot's `scale` and `page` are applied when the replacement document is
created, before that render. A full `new` frame outside theme replacement uses
[`ReadingRecovery`](../../../tools/typst-preview-frontend/src/features/session/reading-recovery.ts)
instead. Its identity is the pair `(document, revision)`; both must be present,
but only `document` and the visible page fingerprint are compared on restore.

- `document` is the `focus-document` wire value: the engine's
  `preview_document_id()`, a 32-character lowercase hex
  `"{:032x}"` of `hash128((workspace_root, entry))`
  (`crates/tinymist/src/tool/preview/compile.rs`). It identifies the managed
  workspace and entry and stays stable across engine restarts and upgrades. The
  browser accepts only `^[a-f0-9]{32}$` and otherwise leaves the identity
  undefined.
- `revision` is the `focus-revision` value, `view.revision()` for the compile
  snapshot that produced the frame. It is process-local and can repeat after a
  restart, so a matching number alone never proves that old page coordinates
  still apply; conversely an edit elsewhere can change it while the visible page
  is unchanged. `afterRender` records it as part of the identity but does not
  require it to equal the captured revision.

The captured reading position is a `ReferenceOrigin` from
[`reference-navigation.ts`](../../../tools/typst-preview-frontend/src/features/navigation/reference-navigation.ts):
`{page, x, y, viewportY?}`. `captureReferenceOrigin(scroller, root)` runs with
its default `viewportY = 0`, so the reference point is the top-left corner of
the scrollport. For each rendered `.typst-page-inner` with a positive rect it
records the raw zero-based `data-page-number` as `page`, with `pageRect` as that
element's bounding rect and `scrollportRect` as the scroller's:
`x = (scrollportRect.left - pageRect.left) / pageRect.width`,
`y = (scrollportRect.top - pageRect.top) / pageRect.height`, and `viewportY = 0`.
It picks the page with the smallest vertical distance between the scrollport top
and that page's rect (`0` when the top is inside the page), keeping the first
match in DOM order on a tie; at a shared page boundary the earlier page
therefore wins.
Because `previewPages` keys fingerprints by one-based page number, the matching
fingerprint is read at `origin.page + 1`.

`beforeReset()` runs when a replacement is about to reset the retained model.
After a completed render the caller invokes `afterRender(document, revision)`
with those frame-bound values. `beforeReset()` captures that reference origin
and `previewPages(root).get(origin.page + 1)?.fingerprint` only when a rendered
identity exists; a missing origin, page or fingerprint leaves no pending
snapshot. `afterRender` clears the pending snapshot on every call, records the
new `(document, revision)` identity only when both values are truthy, and sets
the recorded identity to `undefined` when either of them is missing or falsy so
that no later `beforeReset()` captures against a stale identity. It restores
only when the pending document equals the new document and the new page's
fingerprint equals the captured one.

Restoration calls `restoreReferenceOrigin(origin, scroller, root)`. It finds
`.typst-page-inner[data-page-number="${origin.page}"]` (the same zero-based
number) and requires a positive rect; a missing or zero-size page returns
`false` and restores nothing. `viewportY` is `origin.viewportY` when finite and
`0` otherwise. Otherwise it applies, in one instant scroll,
`top = scrollTop + pageRect.top - scrollportRect.top + origin.y * pageRect.height - viewportY`
and
`left = scrollLeft + pageRect.left - scrollportRect.left + origin.x * pageRect.width`.
With `viewportY = 0` this puts the captured scrollport-top point back at the
scrollport top-left. `afterRender` returns that result, and `ws.ts` requests a
viewport change only when it is true. `pointerdown`, `touchmove` and `wheel`
cancellation listeners are attached to the scroller, while only `keydown` is
attached on the owner document; any of them clears the pending snapshot, and
`dispose()` clears the identity and removes those listeners.

The page fingerprint is a 32-bit FNV-1a hash (offset basis 2166136261, prime
16777619, `Math.imul`, `>>> 0`, unpadded `toString(16)`) of
`JSON.stringify([width, height, ...lines.map(...)])`
(`tools/typst-preview-frontend/src/features/selection/text-selection.ts`).
`width` and `height` are the page's `data-page-width` and `data-page-height`;
each `.tsel` line contributes `[textContent, x, y, width, height]`, where
`pageFragment` first converts each CSS bound into document page units — the CSS
offset or size times the page's `data-page-width` (or `data-page-height`) over
the page rect's width (or height), so the result is in Typst points and is
independent of display zoom and renderer scale — and only then rounds it to half
a Typst point, not half a CSS pixel. Only pages with text lines and nonzero page
dimensions and rect receive a fingerprint. The hash therefore covers both
visible page text and its layout, so moving a preceding figure invalidates old
coordinates even when the page's words are unchanged.

[`document-theme.test.ts`](../../../tools/typst-preview-frontend/src/features/appearance/document-theme.test.ts)
covers capture without moving the document, the no-completed-render case and
the retained snapshot across three unfinished replacements;
[`reading-recovery.test.ts`](../../../tools/typst-preview-frontend/src/features/session/reading-recovery.test.ts)
covers a restart that repeats a revision, a changed document identity, changed
page text or layout and navigation that cancels restoration;
[`paged-flow-browser.mjs`](../../../tests/preview/paged-flow-browser.mjs)
covers stale Flow replies over a theme change.

## Shared reader request lifetime

`tools/reader-common/session/activity.js`, with its declaration in
`tools/reader-common/session/activity.d.ts`, owns the single bounded request
helper used by Flow and the Web Viewer transport:
`requestReaderBody(request, { signal, timeout, format = "json", controller = new AbortController(), onHttpError })`.
`request(signal)` performs the transport call with the helper's controller
signal and returns a `Response`. A caller `signal` aborts that controller: an
already-aborted signal aborts before the request starts, and a later abort is
observed once and removed in `finally`. `timeout` is required and arms a timer
that aborts the same controller, so the bound covers the transport call and body
decoding rather than only the response headers. `format` selects `json` or
`text`, and the helper returns the decoded value or the `onHttpError(status)`
result. On a non-OK response, or an abort already observed when the response
arrives, it releases any unread body with
`void response.body?.cancel().catch(() => {})` and never decodes it, then throws
`new DOMException("Request aborted", "AbortError")` when the controller aborted.
The abort check repeats after decoding, so a timeout during body decoding
surfaces as the same `AbortError`. `finally` clears the timer and removes the
abort listener; the caller keeps controller ownership of pending work, as
`ReaderTransport` does for `dispose()`.

The former private helper in `tools/reader-common/flow/drawer.js` is removed.
The drawer keeps presentation, observation and activation policy, and every
adapter that needs a bounded body request imports the shared helper. Each
adapter retains its own URL, cache, redirect and HTTP status policy:

| Adapter | Request and policy | Timeout | HTTP error |
| --- | --- | --- | --- |
| `PagedFlow` (`tools/typst-preview-frontend/src/features/chrome/paged-flow.ts`) | scoped `__reader_paged_flow__?proof=…` GET with `cache: "no-store"` and `redirect: "error"` | 5000ms | `onHttpError: () => undefined`; the payload is absent and the drawer is cleared |
| `FlowController` (`tools/flow-reader/web/features/flow/controller.js`) | `api/flow?revision=…` with `cache: "no-cache"` | 10000ms | 404 returns `{available: false}` and clears the drawer; any other status throws `Error("Reader HTTP <status>")`, which `FlowController` treats as transient and retries at the next state poll |
| `ReaderTransport` GET (`tools/flow-reader/web/features/session/transport.js`) | `cache: "no-store"` GET, decoded as the requested `format` | 10000ms `get` default | any status throws `Error("Reader HTTP <status>")` after the error body is released; RTT is sampled only from completed requests |
| `ReaderTransport` POST (`tools/flow-reader/web/features/session/transport.js`) | `post(path, body, timeout)` sends JSON with `Content-Type: application/json`, decodes as `json`, and does not set `cache: "no-store"` | caller-supplied | same `Error("Reader HTTP <status>")` path and RTT sampling as GET |

## Implementation sequence and exit gates

[Phase file inventories](scope.md) give the exact historical paths and current
write scope. Each phase leaves a buildable candidate by integrating the named
producer, consumer and delivery changes before its exit checks.

| Phase | Integrate before testing | Exit criteria |
| --- | --- | --- |
| 1. Registered chrome | Shared toolbar and outline assets with the Web Viewer and Paged Reader adapters. Ship the compiler bookmark/fill producer and the frame-bound browser consumer together. | Build the embedded preview and verify both registered themes, nested bookmarks, modal focus, the direct preview shell and shared asset delivery. |
| 2. Verified Flow | Land the engine’s accepted-world proof and resolver with the unique managed peer route and the browser Flow adapter. Deliver the shared drawer assets with both adapters. | Run the isolated matched fixture across two sections and both themes. Verify exact jumps, reverse tracking, mismatched/absent metadata and unregistered routes. |
| 3. Integrated review corrections | Update the extractor-to-target projection, exact authored carrier resolver and response token checks together. Update outline identity recovery with its browser fixture. | Exercise labeled and unlabeled targets, duplicate and missing positions, stale requests and live metadata replacement, and outline focus recovery for labeled and anonymous rows. |
| 4. Jump clearance | Apply the toolbar measurement at the existing navigation geometry boundary and check rendered glyphs in the browser. | Verify heading and context clearance in both themes and at zoom, start and end clamps, with focus and reading position checks. Historical outcomes are in [Evidence by revision](#evidence-by-revision). |
| 5. Page navigator | Mount the existing controls and connect page selection and redraw to the document scroller. Keep the toolbar and scrollport sized together. | Exercise the invalid and pristine Enter paths, draft retention and Escape, the existing previous and next page controls, redraw, viewport and no-scroll cases, with Flow docked and absent. Keep modal, slide and standalone coverage. |
| 6. Compiler-evidence audit | Land the resident evidence producer, capability-negotiated client, bounded publication and freshness checks, and page navigator Escape priority together. | Run the isolated Rust resident test, Python publication/freshness regressions, frontend tests, registered browser fixtures, strict OpenSpec and native binding. Bind all product, test and spec blobs before independent review, isolated testing and external GUI acceptance. |
| 7. Frame proof review corrections | Prepare the resolver with the frame's raw-byte proof, recheck bounded HTML input identities, and recover the registered stream after failed rendering or engine rollback. | Exercise canonical mapping, BOM and binary inputs, multi-input replacement, nested paths and links, failed merged-frame render and old-peer reconnect. Bind the tested source and OpenSpec in the native source commit. Phase 8 supersedes this candidate. |
| 8. Committed review follow-up | Capture canonical ownership while reading the compiler bytes, order proof keys as UTF-8 strings with edition-2021 nested `if let` matching, batch Flow requests and connect pending jumps to the current reading action. Share HTTP request cleanup and preserve historical delivery hashes. | Exercise same-byte alias retargeting before frame preparation, watcher-supplied bytes, unavailable ownership, sibling-prefix UTF-8 proof ordering against a shared golden vector, a UTF-8 envelope over the WebSocket limit, and delayed replies after newer document movement. Phase 8 is the current candidate. The fixture records `a51c78404` and `eb89ea66b`, and the documentation records `c598cc963` and `76d5bc9f`, are already registered in native delivery by `3e9a4544`; do not append them again. Native delivery re-binding is conditional on later unregistered non-delivery changes ([Native delivery re-binding](#native-delivery-re-binding)). The remaining open gates are a fresh integrated review and EGM audit, isolated acceptance testing and final GUI acceptance; this gate list is not evidence that any of those checks ran. |

Run these focused verification commands from the repository root. The Rust
commands run on the Seoul builder (where `<worktree>` is the local Git worktree
path; see [remote Rust builds](../../../docs/dev-guide.md#remote-rust-builds)
and [Fixture setup and acceptance](#fixture-setup-and-acceptance) for
`lagrangian-builder sync`, `yarn install --frozen-lockfile`, and
`node scripts/stage-tinymist-assets.mjs`); the Python, Node, TypeScript, OpenSpec
and documentation commands run locally. The OpenSpec CLI must be on `PATH`.
`lagrangian-builder cargo` already exports `RUSTFLAGS=-Dwarnings`.

```sh
# Python Reader
PYTHONPATH=tools/flow-reader python3 -B -m unittest tools/flow-reader/tests/test_paged_flow.py -v
PYTHONPATH=tools/flow-reader python3 -B -m unittest tools/flow-reader/tests/test_resident_compiler.py -v

# Node, TypeScript and Vitest (`tools/reader-common/tests/*.mjs` includes `architecture.mjs`)
node --test tools/reader-common/tests/*.mjs tools/flow-reader/tests/test_*.mjs
yarn vitest run --root tools/typst-preview-frontend
yarn vitest run --root tools/typst-dom
yarn tsc --noEmit -p tools/typst-preview-frontend/tsconfig.json
yarn tsc --noEmit -p tools/typst-dom/tsconfig.json
npm run lint:readers

# Rust resident evidence on the remote Linux builder
lagrangian-builder cargo <worktree> -- test --locked -p tinymist --lib --no-default-features --features system,preview,no-content-hint preview::flow::tests
lagrangian-builder cargo <worktree> -- test --locked -p tinymist-cli --bin tinymist reader_compile
lagrangian-builder cargo <worktree> -- test --locked -p tinymist-preview --lib
lagrangian-builder cargo <worktree> -- test --locked -p tinymist-vfs --lib
lagrangian-builder cargo <worktree> -- test --locked -p tinymist-vfs --lib --features system

# Browser WASM compiler target (`tinymist-web-compiler`, checks non-system/WASM VFS paths)
lagrangian-builder wasm-build <worktree>

# Warning-free Rust policy
lagrangian-builder cargo <worktree> -- fmt --check --all
lagrangian-builder cargo <worktree> -- clippy --locked -p tinymist -p tinymist-cli -p tinymist-preview -p tinymist-vfs -- -D warnings

# OpenSpec and generated documentation
openspec validate reuse-paged-reader-chrome --strict
node scripts/link-docs.mjs --check
git diff --check

# Native delivery binding; the fixture and documentation records are
# registered history, so bind only the unregistered changes described below
python3 -B -m unittest tests/flow-app/test_native_source_binding.py -v
```

### Native delivery re-binding

`tests/flow-app/test_native_source_binding.py` invokes `integrated_sources()` in
`scripts/stage-native-reader-delivery.py`, which requires a clean checkout, reads
`tools/flow-reader/native/runtime/backend-delivery.json`, and enforces these
exact rules on every `sourceProvenance.ownerCorrections` record
`{revision, baseRevision, files}`:

- **Full 40-character commit SHAs.** Both `revision` and `baseRevision` must be
  full 40-character lowercase hex commit SHAs (`[0-9a-f]{40}`); short prefixes
  and symbolic refs such as `HEAD` are rejected.
- **Uniqueness and ancestry chain.** `revision` must be unique across
  `ownerCorrections` and differ from `baseRevision`. Each record must satisfy
  `baselineRevision` -> `baseRevision` -> `revision` -> `HEAD` ancestry and
  chain from the preceding record via `ancestor(previous, baseRevision)` (with
  `previous` starting at `baselineRevision` before `FIXED_APPLICATION_SOURCES`
  and at `FIXED_APPLICATION_SOURCES['revision']` after it). `baselineRevision`
  is the `sourceProvenance.baselineRevision` field in
  `tools/flow-reader/native/runtime/backend-delivery.json`: the reviewed
  revision that every record chain must start from and that the validator
  compares against its own baseline. `FIXED_APPLICATION_SOURCES` is the frozen
  source-path list in `scripts/stage-native-reader-delivery.py` (its
  `baseRevision`, `revision` and `files` records) that pins the reviewed
  application bytes. `split_delivery=True` is the same script's mode for
  post-`FIXED_APPLICATION_SOURCES` records, where delivery-owned paths are
  committed separately from product/OpenSpec commits.
- **Exact `files` inventory excluding `DELIVERY_SOURCE_PATHS`.** For
  post-`FIXED_APPLICATION_SOURCES` records (`split_delivery=True`), `files` must
  be non-empty and its set of `path` entries must equal
  `git diff --no-renames --name-only <baseRevision> <revision>` minus the 27
  explicit delivery-owned paths in `DELIVERY_SOURCE_PATHS`
  (`scripts/stage-native-reader-delivery.py`, which lists `backend-delivery.json`,
  `tests/flow-app/test_native_source_binding.py`, `.github/workflows/flow-engine.yml`,
  `AGENTS.md`, `apps/macos/sources.json`, the delivery docs and OpenSpec files,
  and the delivery scripts and tests). A delivery-owned path is never listed in
  `ownerCorrections[*].files`; it is bound directly against `HEAD`.
- **Per-file digest schema.** Each `files` item must have exact keys
  `{path, baseSHA256, sha256}` with unique `path`, where `baseSHA256` is the
  blob SHA-256 at `baseRevision` (or `null` when added) and `sha256` is the blob
  SHA-256 at `revision` (or `null` when deleted), and `baseSHA256 != sha256`.

The manifest already contains the completed historical registrations. The
fixture records `a51c7840442d7164e0edf25e808bc1c178d5fe54` (preview UTF-8
envelope fixture) and `eb89ea66bc2fa4eecff6f53e1acbcd86a76994e6`
(reader-compile input-evidence fixture) are present, and the documentation
records `c598cc9630f947192ffb766fd55764adbea1bf42` and
`76d5bc9f0cfa27b752c4efbe074dd15a85a3d427` are also present:
`3e9a4544850086016585649555d25a732c69ff5e` already bound both documentation
revisions. `c598cc963` derives its `baseRevision`
`37a0dcf366f00853d9dccc3db604ab0db853cca2` from Git, and `76d5bc9f` derives
its `baseRevision` `c598cc963` from Git; `37a0dcf36` changes only
`backend-delivery.json`, so it is delivery-owned, bound directly against
`HEAD`, and needs no owner correction. `3e9a4544` changes only delivery-owned
manifest and binding-test paths, so it likewise needs no separate owner
correction. Do not append any of these revisions again; duplicate records fail
the uniqueness check and would not reflect new evidence.

For each actual unregistered change, identify the preceding registered revision
from the last `sourceProvenance.ownerCorrections` entry in the manifest rather
than from this document, and derive candidate commits and parents from Git
objects. Set `baseRevision` to the direct parent of `revision`
(`git rev-parse <revision>^`), so the record's `files` inventory is exactly that
revision's diff. The record must satisfy
`baselineRevision` -> `baseRevision` -> `revision` -> `HEAD` ancestry, and
`ancestor(previous, baseRevision)` must chain it from the preceding registered
record (`previous` starts at `baselineRevision` before
`FIXED_APPLICATION_SOURCES` and at `FIXED_APPLICATION_SOURCES['revision']`
after it). Confirm the chain against the manifest and Git objects (for example,
`git merge-base --is-ancestor`) before appending.

A documented range may be collapsed into one record only when every commit in
the range changes paths solely under
`openspec/changes/reuse-paged-reader-chrome/` after excluding
`DELIVERY_SOURCE_PATHS`; the collapsed base is then the direct parent of the
first documentation commit and the revision is the last one. Any commit that
also changes a deliverable source needs its own record so exact per-revision
evidence stays reproducible. Do not collapse across the registered fixture or
documentation records, and do not re-register `a51c78404`, `eb89ea66b`,
`c598cc963`, or `76d5bc9f`. If no unregistered revision remains, there is
nothing to append; run the binding test against the existing manifest.

Re-bind only the revisions that are actually absent from the manifest. This
design correction is one such candidate: it edits
`openspec/changes/reuse-paged-reader-chrome/design.md`, a non-delivery path, so
the follow-up delivering binding must register its committed revision. Derive
that revision with `git rev-parse` after committing it; do not freeze its SHA in
this document, and do not assume this is the last correction.

The binding sequence is conditional and derives every identifier from Git and
the manifest:

1. Commit the remaining `openspec/changes/reuse-paged-reader-chrome/` edits.
   Resolve the resulting revision with `git rev-parse` as the new documentation
   revision (`<documentation_revision>`), and resolve its direct parent with
   `git rev-parse <documentation_revision>^`.
2. If the manifest already contains `<documentation_revision>`, stop; do not
   append a duplicate. Otherwise edit
   `tools/flow-reader/native/runtime/backend-delivery.json` manually, leaving
   all fields outside `sourceProvenance.ownerCorrections` and every existing
   record untouched, and append records only for the unregistered revisions in
   commit order. For each such record, list exactly the non-delivery paths
   changed by its Git diff and use the blob SHA-256 values at `baseRevision` and
   `revision`. A single documented range may be collapsed only under the
   eligibility rule above; otherwise every revision gets its own record.
   `DELIVERY_SOURCE_PATHS` are excluded from `ownerCorrections[*].files`: any
   delivery-owned path the range changes is bound directly against `HEAD`
   instead of appearing in a record. In the same binding commit, update
   `tests/flow-app/test_native_source_binding.py`:
   add full 40-character lowercase hex constants for the new revision or
   revisions; append those constants to the expected revision list in
   `test_fixed_owner_and_historical_bytes_are_distinct` after the currently
   registered latest revision, preserving the existing historical order
   `a51c78404` -> `eb89ea66b` -> `c598cc963` -> `76d5bc9f`; and update the
   assertions in `test_explicit_delivery_edit_keeps_fixed_owner_bytes` that pin
   the expected tail of the revision list and the latest registered revision.
   Keep all existing records and their full-history
   constants unchanged; do not re-register the fixture or documentation
   revisions, and do not substitute a historical revision for the latest one.
   Commit both delivery-owned files (`backend-delivery.json` and
   `tests/flow-app/test_native_source_binding.py`) and run
   `python3 -B -m unittest tests/flow-app/test_native_source_binding.py -v`.

This subsection states what a future candidate must do; it does not record that
those commands ran for any revision.

## Paged stream and request lifetime

The ordered data plane sends binary `paged-chrome,<JSON>` immediately before
the corresponding vector frame: `new` is a full frame and `diff-v1` is an
incremental delta. Its `bookmarks` array is a
flat preorder of `{title, level, position, identity?}`, with one-based levels.
Omit an unpositioned bookmark and retain its descendants' original levels.
Only a unique authored compiler label supplies an identity across frames.
`pageFills` has one hex color or `null` per page in document order. Unsupported
paint uses the Reader palette. `flow` is `null` or `{frame, proof}`. Positions
are `{page_no, x, y}`, with one-based pages and Typst points measured from the
page origin. The browser converts them through the live rendered page box.

A `diff-v1` packet is a differential patch, not a replacement document. In
[`tools/typst-dom/src/typst-doc.mts`](../../../tools/typst-dom/src/typst-doc.mts),
`processQueue()` resets the retained model for `new` and then applies both
`new` and `diff-v1` through `manipulateData({action: "merge", data})`; a merge
increments `documentGeneration` and reports the exact merged event through
`onDidMergeDocument` before rendering. The delta therefore merges against the
client's retained paged model, which is the last successfully merged frame.
[`ws.ts`](../../../tools/typst-preview-frontend/src/ws.ts) drops a `diff-v1`
while `awaitingFullFrame` because a newly connected renderer has no common
baseline, and it records `mergedChrome` only when that merged event is the same
event the chrome packet was paired with. A successful render publishes that
chrome; a newer queued frame or a render failure discards it. The "accepted
frame" for chrome, bookmarks, fills and Flow is the result of that one
merge-render sequence, never a delta applied on its own or a frame that only
arrived. [`touch-selection.test.mts`](../../../tools/typst-dom/src/touch-selection.test.mts)
checks the reset-then-merge and delta generation counters, and
[`paged-chrome-browser.mjs`](../../../tests/preview/paged-chrome-browser.mjs)
drives a failing `diff-v1` merge, observes the single full-frame recovery
request, and verifies that a viewport redraw does not restore the controls.

Every connection initially sends the base `current` command, which requests a
full current vector frame and leaves frame-bound Flow identities disabled. The
engine answers every `current` and `current paged-flow-v1` with the existing
`keepalive,true` frame: the binary ping-support flag the browser already handles
by enabling its heartbeat. On a Flow-capable engine, the `current` reply
additionally sends `paged-flow-capability,v1`. The registered browser then sends
`current paged-flow-v1` on that socket, which requests the same full frame and
enables the `flow` identity on subsequent frames. Older peers that only
understand `current` can still render the paged preview and use the page
navigator on the rendered document. The Flow request is a text frame
`paged-flow {"request":42,"frame":"7","proof":"v1:…","targets":[…]}`.
`request` is an unsigned 32-bit correlation ID. The producer assigns `frame`
from a monotonically increasing counter, so a valid producer frame ID is a
nonempty decimal string of at most 20 digits, and the producer emits `proof` as
`v1:` followed by 32 lowercase hex digits (35 bytes). The receiver does not
parse `frame` as a number: it accepts any string whose UTF-8 length is at most
20 bytes and compares it by exact string equality, so an empty or nondecimal
value passes parsing and fails identity instead. The receiver requires `proof`
to be exactly 35 bytes and likewise compares it exactly. The engine accepts at
most 256 targets and 256 KiB of request JSON. A target carries a
project-relative slash-delimited `file` of at most 512 UTF-8 bytes, an inclusive
one-based `lines` pair as `[first, last]` up to 10,000,000, and either a `label`
up to 256 UTF-8 bytes or a `sourceProof` (with no target-kind discriminator on
the wire; `paged_payload` in `tools/flow-reader/flow_reader/services/paged_flow.py`
collapses section targets to `[first, first]` during projection so the engine
resolves every target uniformly from its received `lines` range). Empty, dot
and parent components are rejected.

The engine replies with binary `paged-flow,<JSON>` containing the same
`request`, `frame` and `proof`, and `results` in request order.
`results: null` means the frame or compile is no longer current. An item is
`{"status":"mapped","position":{…}}`, `{"status":"unmapped"}` or
`{"status":"ambiguous"}`. Nonfinite or out-of-page coordinates are unmapped.
A request is malformed and ignored without a reply when it is not valid JSON,
exceeds 256 KiB, has a `frame` longer than 20 UTF-8 bytes, a `proof` that is not
35 bytes, more than 256 targets, any invalid target, or a `request` outside the
unsigned 32-bit range. On a Flow-capable connection, a parsed request that fails
the identity check is not malformed: the engine still replies, echoing
`request`, `frame` and `proof`, with `results: null`. The engine checks the
connection's current `FlowFrame` identity (`frame` and `proof`), the latest
accepted compile view and compile status both before and after resolving. The
latest accepted compile view is the engine's
`CompileSnapshot`
(`Arc<parking_lot::RwLock<Option<Arc<dyn CompileView>>>>`,
`crates/typst-preview/src/paged_flow.rs`) for the newest accepted compile, not a
frame ID or revision string;
`WebviewActor::resolve_flow` requires the request frame's `Arc<dyn CompileView>`
to be pointer-equal (`Arc::ptr_eq`) to that snapshot.

The browser pairs each chrome packet with the next vector frame. Only a
successful render of the latest merged frame may publish its chrome, with one
fill entry per rendered page. Frame replacement pauses navigation immediately.
Render failure discards queued and merged chrome, disables page and bookmark
navigation and suspends Flow. The browser requests one full frame during that
failure episode, using the current socket's negotiated command. A viewport
redraw cannot recover navigation. Reconnect clears pending packets and
capability and requires a full frame. The browser sends target batches
sequentially within the 256-target and 256 KiB limits, measuring the serialized
UTF-8 JSON after the command prefix, and ignores replies from older frame,
proof, request or connection state. See
[PagedFlow browser operational bounds](#pagedflow-browser-operational-bounds)
for `flowToken` verification, compile-status suspension, batch reply
timeouts, empty resolution, and jump cancellation.

## PagedFlow browser operational bounds

`tools/typst-preview-frontend/src/features/chrome/paged-chrome.ts` scopes one
`PagedFlow` to the registered bridge origin and the live scroller. Its browser
bounds are exact contract values, not tuning hints: a delayed reply, an
unresolved target set and a stale compile all disable navigation rather than
move the viewport.

- **Batch reply timeout.** A text `paged-flow` request batch must be answered
  within 4000ms. The timer, the connection or jump abort, a `send` failure,
  malformed JSON and a matching reply whose `results` is not an array or holds
  the wrong entry count all finish the batch unresolved and publish nothing. A
  reply whose `request`, `frame` or `proof` does not echo the batch is ignored
  and leaves the batch pending until that timer or an abort fires. The combined
  result is used only when every batch returns one entry per target; an entry is
  a mapped position or `undefined` for an unmapped, ambiguous or invalid one.
- **Refresh poll.** A refresh attempt fetches the scoped Flow payload, resolves
  every projected target over the socket, then refetches the payload and
  compares `flowToken` before presenting the drawer. When the fetched token
  already equals the active token the attempt returns without presenting again.
  A successful presentation does not stop polling; each completed attempt
  schedules the next one 2000ms later while the connection is not aborted.
  `suspend()` clears the pending poll along with the connection, targets and
  token.
- **Token form.** A payload is usable only when `available` is truthy, its
  `proof` echoes the connection identity's proof (see [flowToken](#flowtoken)),
  `files` is an array and `flowToken` matches `^[a-f0-9]{16}$`. The token is
  rechecked in a second fetch before an activation commits.
- **Empty resolution.** The adapter keeps only targets whose batch reply mapped
  to an in-page position. When none remain it clears the drawer instead of
  presenting an empty tree; the drawer's `clear()` also suspends it, empties the
  section and node lists and hides the opener.
- **Compile suspension.** The socket calls `suspendFlow()` for every
  `compile-status` other than `success`, including `compiling`. Suspension
  aborts the connection, cancels a pending jump, clears the poll, targets and
  token, and hides the drawer.

Pending jumps are cancelled by the current reading action, not only by a later
reply or a timeout:

- `tools/typst-preview-frontend/src/features/chrome/paged-flow.ts` owns the jump
  controller. `cancelNavigation()` aborts it, and `activate()` captures
  `scrollTop` and `scrollLeft` when the jump starts. Between its two
  `verifyToken()` fetches it performs one single-target `resolve()` and requires
  the returned position to equal `compare(position, target.position) === 0`.
  After each awaited step, and immediately before `navigate(position)` commits
  the scroll, it rechecks the captured offsets plus connection and token
  identity.
- `tools/typst-preview-frontend/src/features/chrome/paged-chrome.ts` calls
  `cancelNavigation()` from the passive `wheel`, `touchmove` and `pointerdown`
  listeners on the scroller, from the `scroll` listener before its paint frame
  is scheduled, from an explicit page selection and from an outline/bookmark
  click.
- `tools/typst-preview-frontend/src/ws.ts` passes
  `chrome.cancelFlowNavigation` as `onNavigate` into the change navigator, calls
  it before the `j`/`k`/`h`/`l` scroll hotkeys and before a relayed `jump` or
  `viewport` frame calls `handleTypstLocation`, and calls
  `chrome.suspendFlow()` on a non-`success` compile status. The engine relays
  those frames from the editor's control-plane navigation onto the data-plane
  socket, so registered mode can receive them.
- `tools/typst-preview-frontend/src/features/navigation/change-navigation.ts`
  calls `onNavigate()` for reference jumps and from `jumpToChange`, so a
  reference or deferred change jump cancels the Flow activation. Its
  `pointerdown`, `touchmove`, `wheel` and `keydown` handlers mark the user
  gesture that keeps an automatic change jump deferred behind the explicit
  button instead of moving the viewport.

## Flow section menu and Escape

The shared markup in
[`tools/reader-common/flow/view.js`](../../../tools/reader-common/flow/view.js)
pairs the `#reader-flow-section-toggle` button (`aria-controls` the menu,
`aria-expanded` its state) with a hidden `#reader-flow-section-menu`.
[`tools/reader-common/flow/drawer.js`](../../../tools/reader-common/flow/drawer.js)
owns the behavior:

- `renderSections()` writes one file-title paragraph and one button per
  section in index order. A section button calls `selectSection()`, closes the
  menu and returns focus to the toggle.
- `setMenu()` flips `hidden` and `aria-expanded`. Opening or closing the
  drawer and clearing the payload close the menu. A replacement Flow token also
  discards position-indexed focus (see [flowToken](#flowtoken)), so when the
  drawer still holds focus it moves to the close control instead of another
  node.
- `keydown()` handles Escape only while the drawer is visible. Docked Flow
  yields when the event was already handled or another overlay (including the
  open page navigator) is open; modal Flow always handles it and traps Tab
  among visible panel controls. With the section menu open, Escape closes only
  the menu and focuses the toggle; a later Escape closes the drawer and
  restores focus to the opener when it is available. Docked dismissal leaves
  document focus where it was, and an unavailable opener leaves focus on the
  close control.
- The page navigator's Escape and the global shortcut dismiss the navigator
  first because docked Flow yields while that navigator is open; once it is
  closed, Escape resumes at the drawer's section menu and then the drawer.

[`test_flow_drawer.mjs`](../../../tools/flow-reader/tests/test_flow_drawer.mjs)
asserts the two-step Escape (menu first, then drawer), focus return to the
toggle and opener, docked yield to handled events and overlays, token-change
focus recovery and the duplicate-section menu switch.
[`paged-flow-browser.mjs`](../../../tests/preview/paged-flow-browser.mjs)
exercises the section menu and the modal `O`/Escape ordering in the registered
paged shell.

## HTML evidence and cross-language proof

The accepted HTML compilation owns the evidence. A resident engine that
advertises `compile-and-audit-input-evidence` accepts the same request as
`compile-and-audit` and may add
`inputEvidence: {files: {path: [byteLength, sha256]}, fonts: {path: [byteLength, sha256]}, observedPaths: {requestedPath: canonicalPath}}`
to the audited response. The producer reads the VFS byte entries used by
parsed sources and binary reads while temporary shadows are still mapped.
Resident cached bytes therefore remain visible in the evidence even when a
package on disk changed with the same size and mtime. The generated resident
entry wrapper is excluded. Font evidence never triggers a lazy post-compile font
read (`slot.get_uninitialized()`), because loading an unused face after
compilation would only attest to post-compile disk bytes. Embedded fonts and
system fonts outside `font_roots` (the configured external font directories and
files) are skipped without being loaded. For every indexed filesystem face under
`font_roots`, the collector requires its resolver slot to already have been
loaded during compilation and its loaded `font.info()` metadata to match the
indexed face metadata. The evidence collector fails closed: when `font_roots` is
non-empty and either `resolver.len() > 1024`, any indexed face under `font_roots`
still has an uninitialized slot (or failed to load), or its loaded metadata
disagrees with the indexed face, `collect_input_evidence` returns `None` and
withholds the entire `inputEvidence` payload
(`crates/tinymist-cli/src/cmd/reader_compile.rs`). Source and font evidence
share a 1,024-file and 32 MiB budget. Paths are limited to 4,096 UTF-8 bytes
each and 1 MiB total on this optional wire response.

The Python compiler checks each reported dependency against the canonical path
observed during the read before mapping prepared packages to their published
paths. It withholds evidence for workspace aliases whose bindings are absent
from the persisted canonical graph. It requires evidence for the entire graph
and entry, then folds sorted, typed file and font digest records into the
versioned HTML input fingerprint. Bounded publication and endpoint freshness
scans derive that fingerprint through the same owner. The content gate binds
the accepted HTML artifact, and publication stores the verified `v2:`
`pagedInputFingerprint` in snapshot metadata only after that proof succeeds.
The Reader host then derives the HTML peer's `v1:` common proof from those same
accepted input bytes through `accepted_paged_inputs`
(`tools/flow-reader/flow_reader/services/paged_flow.py`), so the shared proof is
anchored to the `v2:`-verified bytes rather than to a second read of the
workspace.
A legacy snapshot without this fingerprint, or with the earlier disk-only form,
can still restore HTML, but a fresh evidence-bearing compile is required to
regain Flow. The earlier disk-only form stored the bare 64-hex
`input_fingerprint` of the saved paths and file contents under
`pagedInputFingerprint`: it had no `v2:` prefix, no configured-font records and
no `[byteLength, sha256Hex]` fields, so `accepted_paged_inputs` rejects it.
Older engines use ordinary fused HTML compilation. CLI and staged
highlight publications can likewise publish HTML with Flow withheld when they
lack authoritative evidence.

The freshness scan includes every reported HTML file and configured font file
and verifies the accepted compiler and directory signature. It uses a shared
budget of 1,024 metadata probes for configured font root resolution and
classification, directory iteration and entry probes, executable discovery,
and opening and statting files. Path lookup uses directory descriptors with
single-component, no-follow operations. The scan charges every lookup and
symlink read, with at most 40 symlinks per resolution. Compiler dependency
resolution additionally rejects symlinks ending in `/` or `/.`. Symlinked font
entries are unsupported; when evidence is collected, dot-prefixed font
subdirectories are rejected rather than indexed and are skipped otherwise.
Enumerated font directories keep only case-insensitive
`{.ttf, .otf, .ttc, .otc}` entries, while an explicitly configured font file
keeps any extension. Regular file reads are
capped at 1,024 inputs and 32 MiB in aggregate. After verification and before
publication or
response, the same budget covers a metadata recheck of all read files, scanned
directories and traversed links. The recheck compares file device, inode,
change time, modification time and size, and verifies that opened directory
bindings still point to the same directories. A same-size, same-mtime edit can
therefore invalidate Flow by its bytes or file identity. Missing, disagreeing,
inaccessible or over-budget evidence withholds Paged Flow while the ordinary
HTML publication path proceeds.

The common project proof compares the managed workspace and entry and the
authored input graph of both compilers. Start the byte stream with the
NUL-terminated ASCII prefix `paged-flow-v1`. Append canonical absolute
workspace and entry paths, followed by canonical absolute file paths in
ascending UTF-8 order, each followed by its input bytes. Prefix every path
and byte value with its little-endian unsigned 64-bit byte length. The full
stream is limited to 8 MiB and 512 files. Hash with zero-key SipHash-1-3-128 and
render as `v1:` followed by 32 lowercase hex digits, high half first: the first
16 digits are the second finalization lane (the most significant half of the
`u128`), the last 16 are the first lane, each zero-padded to 16 digits with no
byte swap. The two implementations share this byte stream, ordering and
rendering, but not the byte source: the paged preview engine
(`crates/tinymist/src/tool/preview/flow.rs`) hashes cached raw VFS bytes,
including BOMs, line endings and binary reads of `.typ` or other inputs, while
the Reader host (`tools/flow-reader/flow_reader/services/paged_flow.py`) hashes
the accepted input bytes it re-read and verified against the `v2:` HTML input
fingerprint. The shared sibling-prefix vector uses
workspace `/workspace`, entry `/workspace/main.typ` with UTF-8 bytes
`#include "ch1/fig.typ"\n#include "ch1.typ"\n`, `/workspace/ch1/fig.typ` with
`= Figure\n`, and `/workspace/ch1.typ` with `= Chapter 1\n`: ascending UTF-8
keys give `v1:bcb3f253c93cfb84b1560d58fd56a6f9`, while `PathBuf` component order
(which compares `ch1` before `ch1.typ`) gives
`v1:67dcc35f454b5da4c7a73aad90fae8a7`.

`SystemAccessModel` (`crates/tinymist-vfs/src/system.rs`,
`#[cfg(feature = "system")]`) opens and reads files on all platforms.
Allocation-backed provenance is additional and Unix-only
(`#[cfg(unix)]`): `crates/tinymist-vfs/src/system.rs` registers `READ_PATHS`, a
process-wide map from a read buffer's data pointer to
`{requested, canonical}`. On Unix, `SystemAccessModel::content` opens the
requested path, canonicalizes it, requires the open file's device and inode to
equal the resolved path's, calls `buf.reserve(1)` so even a zero-length read
owns a unique backing allocation, and returns `Bytes::new(ObservedBytes(buf))`.
`ObservedBytes` wraps that `Vec<u8>`, and its `Drop` removes the `READ_PATHS`
entry, so provenance lives exactly as long as the bytes and survives the clones
the dynamic access model and watcher make. Because canonical identity is bound
to the read buffer at read time rather than re-resolved on disk later, this
defeats the same-byte alias retargeting race before frame preparation (where a
symlink such as `chapter.typ -> first.typ` is retargeted to a same-byte
`second.typ` after compilation reads it, yet frame preparation still binds the
compiled frame to `first.typ` and leaves `second.typ` unmapped).
`SystemAccessModel::observed_path` returns the canonical path only when the
recorded `requested` path equals the current request, and returns `None` outside
`#[cfg(unix)]`; the `system` feature gates the module itself.
`Vfs::observed_file` (`crates/tinymist-vfs/src/lib.rs`) reads that evidence out
of the cached VFS entry without another filesystem lookup and returns
`ObservedFile { requested, path, bytes, source }`, the canonical ownership
record defined in the glossary. Its `#[cfg(not(feature = "system"))]` branch
returns `None`; a missing cached entry or a non-Unix platform also yields
`None`, which is unavailable ownership.

Frame preparation (`crates/tinymist/src/tool/preview/flow.rs`) requires
`observed_file` for every depended file (both workspace files and external
Typst package files, so external packages still participate in the `v1:` common
proof), uses only this evidence and the configured workspace root, and keys the
`BTreeMap` by `observed.path.to_str()` UTF-8 strings rather than `PathBuf`
component order. It distinguishes workspace files from external package files
via `WorkspaceResolver` (`crates/tinymist-vfs/src/path_mapper.rs`): workspace
files carry the `"ws"` virtual-root namespace
(`WorkspaceResolver::is_workspace_file(id)`), whereas external package files
carry another package namespace (`WorkspaceResolution::Package`). Frame
preparation withholds Flow when a workspace file's observed path does not start
with the configured workspace root, and when two observed files produce the
same canonical UTF-8 key: an insert that replaces an existing entry returns
`None` instead of silently aliasing one file's evidence. Only parsed sources
resolving to `WorkspaceResolution::Workspace(_)` are retained in the
workspace-relative resolver map for line and span lookups. The proof-key
ordering and its shared golden vector are cross-language contracts tested in
`crates/tinymist/src/tool/preview/flow.rs` and
`tools/flow-reader/tests/test_paged_flow.py`. `crates/tinymist` targets Rust
edition 2021, which has no let-chains, so the proof-key loop writes its
source-mapping branch as nested `if let` statements. Unproven inputs, including
synthetic snapshots and aliased roots that do not contain the observed paths,
withhold Paged Flow while compilation and other navigation continue.

The proof route is
`GET /p/<preview-id>/__reader_paged_flow__?proof=v1:<32 lowercase hex>`.
`PreviewProxy.serve` (`tools/flow-reader/flow_reader/server/preview_proxy.py`)
owns it. After validating the preview ID and path (404) and rejecting forbidden
internal prefixes (`/_editor`, `/api/home`, `/auth/`, 403), `PreviewProxy.serve`
enforces, in order: method other than `GET` or `HEAD` (405); repeated or foreign
`Origin`, or a WebSocket upgrade without `Origin` (403); any `Transfer-Encoding`
or non-zero `Content-Length` body (400); and an exhausted concurrency slot or
closed proxy (503). Only then does the `/__reader_paged_flow__` branch run,
rejecting a missing or ambiguous `flow_peer`, a WebSocket upgrade, an invalid
`proof=v1:[a-f0-9]{32}` query, or an unavailable/foreign proof with 404. That
proof string is the one `accepted_paged_inputs`
(`tools/flow-reader/flow_reader/services/paged_flow.py`) derived on the Reader
host from the `v2:`-verified accepted input bytes with the four HTML wrapper
directories excluded; the proxy never recomputes it from a fresh disk read.
`server/routing.py` resolves the preview route, computes the unique or ambiguous
mounted peer, and delegates `/p/<preview-id>/*` to the proxy. The managed
registry must associate that preview ID with exactly one mounted HTML peer. A
matching response is JSON (`Content-Type: application/json; charset=utf-8`) with
`Vary: Accept-Encoding` and `Cache-Control: no-store`, gzip-compressed
conditionally when `Accept-Encoding` accepts gzip
(`PreviewProxy.reply(..., compress=True)`). Matching requests look up canonical
relative extractor paths directly in the accepted graph, then check HTML
freshness outside the publication
and Flow locks. Before returning, the host checks publication identity and
the current Flow file token in lock order. The response includes `available`,
`proof`, `flowToken` and projected `files`, with at most 512 file records,
256 targets, node depth 24, and 1 MiB serialized JSON.

### Accepted snapshot validator

`load_result` computes `paged_inputs` only when the report passed the content
gate and Paged Flow is enabled: it calls
`accepted_paged_inputs(project, active_deps, source_stamp, paged_fingerprint)`,
stores the returned `v2:` fingerprint as `snapshot["pagedInputFingerprint"]`,
and publishes the returned `PagedInputs` object together with `revision`,
`source_stamp`, `accepted_dependencies` and `accepted_inputs` under the
publication lock. `PagedInputs` carries the accepted relative entry, the `v1:`
proof, the `v2:` fingerprint and the per-file `(extractor digest, source proof)`
map. The shared validator is `AcceptedSnapshot`
(`tools/flow-reader/flow_reader/services/accepted_snapshot.py`), whose captured
fields are `revision`, the accepted `SectionBundle`, the frozen
`dependencies`, `source_stamp` and `inputs`. `SectionBundle`
(`tools/flow-reader/flow_reader/document/sections.py`) is the split form of one
accepted HTML publication, produced by `split_document`: its `manifest` carries
`revision`, `language`, `sections`, `anchors`, `blocks`, `canvasIdentities` and
`outline`;
`documents` maps each served section ID to its complete HTML bytes; `assets`
holds detached image bytes; `passages` holds accepted passage ranges;
`navigation_ranges` holds compiler source spans; and `flow_labels` maps served
labels to their section/target identity. It is the accepted HTML artifact and
its navigation metadata, not a second compile or a paged-world object.
`capture(state, revision)` must run
under the publication lock and returns `None` when no bundle is published, the
revision does not match, or a compile is in progress. `matches_publication`
checks only the revision and compiling flag, `current` additionally recomputes
`source_signature` and `input_fingerprint`, and `paged_current` first applies
`matches_publication` and then compares a supplied `v2:` fingerprint with
`disk_evidence_fingerprint(paged_input_records(...))`.

For `GET /p/<preview-id>/__reader_paged_flow__`, `routing.py` resolves the
unique `flow_peers[preview-id]`, storing `None` for an ambiguous management
registration, and `PreviewProxy.serve` rejects a missing peer, a WebSocket
upgrade or a query outside `proof=v1:[a-f0-9]{32}` before it calls
`paged_flow_payload(proof)`. That method owns the following chain:

1. Under the publication lock it reads the published `paged_inputs` object and
   requires that the object is not `None`, that `proof` equals
   `paged_inputs.proof` exactly, that `state.closed` is false and that
   `contentGatePassed` is true. A foreign or unavailable proof therefore
   returns `None` before any compiler source byte is read. It then captures an
   `AcceptedSnapshot` for the current revision.
2. Under the Flow lock it refreshes `ChapterFlowStore` and copies the token and
   parsed data. A `None` token withholds the payload.
3. `paged_payload` projects the Flow records onto `paged_inputs.sources`. A
   record is addressable only when its `file` is a canonical relative key in
   that accepted graph; otherwise its `file` becomes `None` and every target is
   withheld. An explicit extractor `entry` that disagrees with the accepted
   entry rejects the payload, and a per-file `source_hash` supplies the wire
   `sourceProof` only when it matches the accepted digest, so a stale hash
   withholds unlabeled targets while an eligible label may remain. The
   projection is all-or-nothing and rejects the entire payload on any overflow;
   see [Paged payload rejection bounds](#paged-payload-rejection-bounds).
4. Outside both locks it opens one `MetadataBudget` of 1,024 probes and calls
   `snapshot.paged_current(state, paged_inputs.fingerprint, budget)`. That scan
   bounds source metadata reads, directory and configured-font enumeration, and
   compiler input reads; every path-component lookup, symlink read, directory
   and font classification, file open and stat is charged to the same budget.
   `paged_input_records` first requires
   `source_signature(project, dependencies) == snapshot.source_stamp`, then
   reads each accepted workspace and package file and each configured font file
   once under 1,024 inputs and 32 MiB in aggregate, with each path capped at
   4,096 UTF-8 bytes. The resulting `v2:` fingerprint must equal the published
   one. `budget.recheck()` then re-stats every read file, enumerated directory
   and traversed symlink, so a replacement that arrives after an earlier input
   was read, including one with the same size and mtime, still withholds the
   payload. `OSError`, `ValueError`, `RuntimeError` and
   `NotImplementedError` also withhold it.
5. The final currency boundary runs after that scan under the publication lock
   and then the Flow lock, in that order. It returns the payload only when
   `state.closed` is still false, `state.paged_inputs` is the same captured
   object, `snapshot.matches_publication(state)` still holds, `contentGatePassed` is
   still true and `state.flow.current(token)` still holds. Every other outcome
   returns `None`, and the proxy replies 404.

#### Paged payload rejection bounds

`paged_payload` (`tools/flow-reader/flow_reader/services/paged_flow.py`) is
fail-closed at four exact bounds. Crossing any one of them rejects the whole
payload: the function returns `None`, `paged_flow_payload` returns `None`, and
`PreviewProxy` replies 404. There is no truncation, no dropping of the
offending record, no partial `files` list and no fallback payload.

- **512 file records.** `len(flow["files"]) > MAX_INPUTS` (`MAX_INPUTS = 512`)
  returns `None` before any section is projected. This counts the extractor's
  file records; `accepted_paged_inputs` separately requires the `v1:` proof
  stream to hold no more than 512 accepted input files.
- **256 targets.** `target()` increments a single counter for every section
  target and every node target in projection order, including a target that will
  be withheld, and raises on the 257th. The projection is not a request batch
  like the browser's, which splits at 256 targets and 256 KiB per WebSocket
  message; this is the whole-payload ceiling.
- **Node depth 24.** Each section's top-level nodes start at `depth = 0`, and
  `node()` raises when `depth > 24`. Depths 0 through 24 are accepted, so a
  section may contain a 25-level node chain; the 26th level rejects the payload.
- **1 MiB of serialized JSON.** After projection, the payload is
  `json.dumps({"available": ..., "proof": ..., "flowToken": ..., "files": ...},
  ensure_ascii=True).encode()`, and a byte length above `1024 * 1024` returns
  `None`. `MAX_BYTES = 8 MiB` is the separate `v1:` proof-stream bound in
  `accepted_paged_inputs`, not this response bound.

Per-record validity is deliberately different from overflow. A record whose
`file` is not in `inputs.sources`, or a target with a `file` longer than 512
UTF-8 bytes, a last line above 10,000,000, or a label longer than 256 UTF-8
bytes yields `target: null` for that record, and a missing label with no
`sourceProof` likewise has no target. Those are selective withholdings in an
otherwise returned payload. A stale `source_hash`, an extractor entry that
disagrees with the accepted entry, or a file outside the accepted graph follows
the same selective path or rejects the whole payload only where the steps above
say so. Exceptions during projection (`OSError`, `ValueError`, `RuntimeError`,
`UnicodeError`) are caught and returned as `None`, never as a shortened payload.

#### Fingerprint identity and snapshot currency

Three fingerprint operations share the versioned `v2:` evidence serialization,
or deliberately do not:

- `evidence_fingerprint(evidence, dependency_paths=None)` in
  `tools/flow-reader/flow_reader/compiler/inputs.py` validates an exact
  `{files, fonts}` record, optionally remaps file keys through the compiler's
  `observedPaths` map, and returns
  `'v2:' + sha256(json.dumps({"files": ..., "fonts": ...}, sort_keys=True, separators=(',', ':')))`.
  Each value is `[byteLength, sha256Hex]`; the same 1,024-entry and 32 MiB
  budget applies.
- `disk_evidence_fingerprint(records)` converts the `paged_input_records`
  tuples `(raw, digest)` to `(len(raw), digest)` and calls
  `evidence_fingerprint`, so the paged freshness scan and the compiler evidence
  produce the same `v2:` value over the same canonical names, including
  configured fonts.
- `input_fingerprint(project, dependencies, overrides=None)` is a different,
  unversioned operation: a bare 64-hex SHA-256 over sorted input path strings and
  their saved file contents, with no `v2:` prefix, no font records, no canonical
  `observedPaths` remap and no byte-length field. It answers whether the saved
  sources changed for HTML selection actions and editor actions; it is not
  compiler evidence.

`AcceptedSnapshot.current(state)` therefore differs from
`AcceptedSnapshot.paged_current(state, fingerprint, budget)`.
`current` checks `matches_publication` (revision and not compiling), then
`source_stamp == source_signature(...)` and `inputs == input_fingerprint(...)`.
It is the HTML saved-source content and metadata check, and it never reads font
bytes. `paged_current` checks only `matches_publication`, then compares the
supplied `v2:` fingerprint with `disk_evidence_fingerprint(paged_input_records(...))`,
which re-reads accepted workspace and package files and configured fonts under
the request budget. Paged Flow needs that stronger parity with the compiler's
evidence, so the paged route uses `paged_current` and the final
`state.paged_inputs is inputs` object identity check; reusing `current` would
accept a payload whose fonts or `v2:` serialization no longer match. HTML
selection actions (defined above) and editor actions keep using
`AcceptedSnapshot.current` through their own callers. No step in this chain falls back to a fresh alias lookup, a partial
payload or a legacy HTML snapshot that lacks `pagedInputFingerprint`.

## Follow a Flow proof step and read back

The reader opens Flow, selects its section and expands the Flow proof group. A
step with a compiler-resolved position can jump to its exact location. The
adapter moves the existing scroller to the compiler anchor, using the live
toolbar bottom relative to the scroller top and adding 24 CSS pixels of reading
clearance. The scroll range clamps the requested offset. The same reading
offset (`readingY()`) feeds reverse tracking. When the reader scrolls back
across the previous Flow proof step, the drawer selects that section and marks
the last verified step at that offset as current. Page fills continue to sample
the toolbar edge.

`PagedFlow.observe()` (the paged Flow driver's observe callback) in
[`paged-flow.ts`](../../../tools/typst-preview-frontend/src/features/chrome/paged-flow.ts)
resolves the reverse-tracked section and node. A missing reading point returns
`{ id: null }` without a `sectionId`. `passed(position)` holds when
`position.page_no < point.page_no` or
`position.page_no === point.page_no && position.y <= point.y + 0.5`, where
0.5 is the Typst-point vertical tolerance. The selected section is the latest
passed section by `compare(page_no, y, x)` (`page_no`, then `y`, then `x`).
Node candidates are passed nodes whose target is not strictly before that
section when one was selected (`compare(node.position, section.position) >= 0`);
among them the greatest `compare(page_no, y, x)` wins, a later position replaces
the current result, an equal position with a strictly smaller source line span
`lines[1] - lines[0]` also replaces it, and otherwise the first encountered node
is retained. When no node qualifies the result is
`{ id: null, sectionId: section?.id }`, so a passed section still selects its
menu entry.

Acceptance cases: a missing reading point returns `{ id: null }` alone; a node
at `y = point.y + 0.5` passes while `y = point.y + 0.5001` does not; a node on
a later page does not pass; a node strictly before the selected section is
skipped, so without a node at or after the section the result is the passed
`sectionId` rather than the earlier node; among equal-coordinate nodes the
narrower line span wins, and an exact span tie keeps the first encountered
node.

For a labeled query, the engine requires a unique introspected occurrence
with a source span in the specified accepted file, starting within the declared
line range. The occurrence source is the accepted paged world's Typst
introspector: the resolver in
[`crates/tinymist/src/tool/preview/flow.rs`](../../../crates/tinymist/src/tool/preview/flow.rs)
calls `doc.introspector().query_labelled()` and indexes elements by
`label.resolve()`. Uniqueness is decided by
`introspector.label_count(label) > 1`, which returns `Ambiguous` even though
the index itself keeps one entry per label; otherwise the element's span must
belong to the target file and start inside the declared inclusive line range
(`range.start >= start` and `<` the byte where the line after `last` begins).
The fixture's two `<duplicate-proof>` headings and the registered browser
test's disabled "Ambiguous proof step" exercise that rejection
([`paged-flow.typ`](../../../tests/preview/fixtures/paged-flow.typ),
[`paged-flow-browser.mjs`](../../../tests/preview/paged-flow-browser.mjs)).
Bookmark identity uses the same `label_count(...) == 1` rule in
[`crates/typst-preview/src/outline.rs`](../../../crates/typst-preview/src/outline.rs).
A label takes precedence when a target carries both `label` and
`sourceProof`; an empty label is invalid, and a target with neither resolves as
unmapped. An older extractor can supply eligible labels without a file hash.
An explicit wrong extractor entry rejects the projection. For an unlabeled
query, the extractor's `entry` and per-file `source_hash` (SHA-256 of raw saved
bytes) must match the accepted bytes. The host supplies `sourceProof` as
`'v1:' + sip128(raw)` over that file's raw bytes alone: zero-key
SipHash-1-3-128 with no `paged-flow-v1` stream header, and the `v1:` prefix is
added only to the rendered output string (`_sip128` and the `"v1:"` emission in
`tools/flow-reader/flow_reader/services/paged_flow.py`). The service also
withholds the projection when a file lies outside the project root, package
roots and package cache root (`paged_flow.py`). The engine hashes the
retained raw bytes the same way (`input_proof` in
`crates/tinymist/src/tool/preview/flow.rs`) and accepts an unlabeled target only
when the two values are equal; the request's `v1:`-prefixed 32-hex-digit form
is what `FlowTarget::valid` enforces
(`crates/typst-preview/src/paged_flow.rs`). It then scans parsed locations for a
carrier at the exact first non-whitespace authored byte of the inclusive range
received in `lines` (for section targets, `paged_payload` in `paged_flow.py`
collapses `lines` to `[first, first]` before sending the request). Eligible
transformed frame items
include start tags, glyphs with their source offsets, shapes and images.
Transformed-frame groups compose their translations and transforms. The
resolver shares two million item/glyph visits across a request and caps group
depth at 64.

Two carriers at the same page and coordinates collapse to one mapped position.
Two distinct coordinates for the same source carrier are ambiguous, including
two coordinates on one page. A scan that finds one carrier and then exhausts
its budget before ruling out a conflict is unmapped. Edits to accepted bytes,
stale extractor hashes, replacement Flow tokens, render or theme changes and
disconnects can all revoke an in-flight jump.

## Page navigator and focus

Activate the current/total indicator or press lowercase g to expand the
navigator, with g focusing the existing input (Shift+G is not handled). The
toolbar's previous and next page controls remain the paging controls; the
navigator itself has no arrow keys. A pristine field follows the current page even
while focused. An edit survives scrolling, focus changes and redraw while the
navigator remains open. Enter with a valid in-range integer selects the page
and returns focus to the indicator. Invalid Enter leaves the draft and
viewport in place. Pristine Enter dismisses the navigator without moving the
viewport. Escape cancels the navigator's edit and returns focus to the
indicator before docked Flow can handle Escape, including when focus moved from
the field into the paged preview. Modal Flow and the outline retain their existing
keyboard scopes.

When a clamp or a non-scrollable viewport prevents alignment with the toolbar
edge (`visibleTop()`), an explicitly selected page remains current while that
page's nonzero-height box overlaps the unobscured scrollport vertically and the
scroll offset holds. Page-navigator clamping therefore aligns to the toolbar
edge; `readingY() = visibleTop() + 24` stays reserved for Flow and outline jumps
and the reverse tracking they feed. Manual movement, a verified outline or Flow
jump, and a redraw that hides or removes that page return the indicator to the
live reading position. A redraw leaves an edited open navigator draft available
for correction. A pristine field displays the updated page. Opening the controls
overlays the scrollport. The scroller fills the viewport below the measured
toolbar and the last page is reachable without scrolling the outer document.

## Fixture setup and acceptance

Use the [Seoul builder guide](../../../docs/dev-guide.md#remote-rust-builds)
and the [Linux workflow](../../../.github/workflows/linux-rust-check.yml).
The fixture is two-host: the Seoul Linux builder runs the engine, the Python
Reader fixture and the seeded Typst package cache, while the Mac runs
Chromium/Playwright (and, for the chrome fixture, a local `python3` proxy
subprocess) and reaches the builder through loopback SSH port forwarding.
`lagrangian-builder ssh` opens a shell on the builder.
`lagrangian-builder sync <worktree>` prints the per-worktree remote workspace
`/opt/lagrangian-workspaces/<first-12-hex-of-sha256>`, which is not a Git
checkout. The sync excludes `.git/`, `node_modules/`, `dist/`, build output and
staged assets, so run `yarn install --frozen-lockfile` and then
`node scripts/stage-tinymist-assets.mjs` in that remote workspace before
building: `stage-tinymist-assets.mjs` runs `node scripts/build.mjs build:preview`
(`npx tsc` and `npx vite build` inside `tools/typst-preview-frontend/`) to stage
`crates/tinymist-assets/src/typst-preview.html` and copies
`locales/tinymist-rt.toml` to `crates/tinymist-assets/src/tinymist-rt.toml`, so
no separate frontend or WASM pre-build is needed (`lagrangian-builder wasm-build`
builds the separate `tinymist-web-compiler` WASM target). Build the Linux engine
with `lagrangian-builder cargo <worktree> -- build --locked --bin tinymist`
invoked from the local macOS worktree: the CLI syncs and runs Cargo on the
builder, so it cannot be run inside the remote workspace.

`$engine` is the Linux x86-64 `tinymist` binary produced by that builder build
(`/opt/lagrangian-target/debug/tinymist` or a copied isolated snapshot on the
builder), never a local macOS build. Reuse a cached engine only when the Linux
input digest matches. Compute it locally with
`python3 scripts/engine-input-hash.py --os Linux --arch x86_64`, and on the
Linux builder with `python3 scripts/engine-input-hash.py`, whose native target
is already Linux x86-64; the two digests must agree.

Record local source identity with `git rev-parse HEAD` in the local Git
worktree, and confirm the local and builder Linux input digests match (which
already include tracked `locales/tinymist-rt.toml`). That digest proves engine
input parity only. `scripts/engine-input-hash.py` does not hash the Python
Reader and runtime under `tools/flow-reader/` or the browser fixture drivers,
fixtures and helper scripts under `tests/preview/`, so matching input digests
alone cannot attribute fixture results to the local revision. Before accepting
a fixture result, record an independent, revision-bound inventory for those
separate sources with this exact procedure, run in the local Git worktree at the
same `HEAD` that names the fixture run:

1. Enumerate the tracked tree with `git ls-tree -r -z HEAD -- tools/flow-reader tests/preview`.
   Each NUL-terminated record is `<git-mode> SP blob SP <object> TAB <path>`;
   the path is the raw POSIX relative path with no quoting. Fail the inventory
   if any record is not a `blob` (a submodule has no file SHA-256 in this
   scheme).
2. For every record, hash the blob bytes with SHA-256 (`git cat-file blob <object>`),
   not the working-tree file and not the object ID. A mode `120000` record
   hashes the symlink target bytes stored as the blob, never the target's
   contents.
3. Serialize one line per record as `<git-mode> SP <lowercase-sha256> SP <path>`
   followed by `\n`, sorted by the raw path bytes (`LC_ALL=C` order), and
   record the SHA-256 of that complete manifest. Fail the inventory if a path
   contains a newline, which this line serialization cannot represent. The
   manifest line count is the inventory size at that `HEAD`; the procedure, not
   a hard-coded count, is the contract.
4. Copy the manifest to the Seoul workspace as
   `$REMOTE_WS/paged-reader-inventory.txt`, where `$REMOTE_WS` is the
   per-worktree remote workspace path printed by `lagrangian-builder sync`, and
   verify every line there against that workspace: mode `120000` must be a
   symlink whose link-target bytes hash to the value, mode `100755` must be a
   regular file with an executable bit, mode `100644` must be a regular file
   without one, and regular-file bytes must hash to the value.
   `lagrangian-builder sync` uses `rsync -a`, which preserves modes and
   symlinks. `$REMOTE_WS/paged-reader-inventory.txt` is the only authoritative
   copy the Seoul verifier reads; a local temporary path is never a substitute.

The canonical commands for local generation and the manifest digest are:

```sh
set -euo pipefail
git ls-tree -r -z HEAD -- tools/flow-reader tests/preview |
python3 -c '
import hashlib, subprocess, sys

records = [record for record in sys.stdin.buffer.read().split(b"\0") if record]
rows = []
for record in records:
    meta, path = record.split(b"\t", 1)
    mode, kind, oid = meta.split(b" ")
    assert kind == b"blob", record
    assert b"\n" not in path, path
    blob = subprocess.run(
        ["git", "cat-file", "blob", oid.decode("ascii")],
        check=True, stdout=subprocess.PIPE).stdout
    digest = hashlib.sha256(blob).hexdigest().encode("ascii")
    rows.append((path, mode, digest))
rows.sort(key=lambda row: row[0])
sys.stdout.buffer.write(b"".join(
    b"%s %s %s\n" % (mode, digest, path) for path, mode, digest in rows))
' | tee /tmp/paged-reader-inventory.txt
shasum -a 256 /tmp/paged-reader-inventory.txt
wc -l < /tmp/paged-reader-inventory.txt
```

Set `REMOTE_WS` to the remote workspace printed by `lagrangian-builder sync`,
transfer that manifest to the authoritative destination, and confirm the
transferred manifest digest matches the local value:

```sh
REMOTE_WS='<remote-workspace>'
lagrangian-builder ssh "cat > '$REMOTE_WS/paged-reader-inventory.txt'" \
  < /tmp/paged-reader-inventory.txt
lagrangian-builder ssh "sha256sum '$REMOTE_WS/paged-reader-inventory.txt'"
```

The Seoul-side verification of that transferred manifest, using the synced
workspace as both the working directory and the verification root, is:

```sh
REMOTE_WS='<remote-workspace>'
lagrangian-builder ssh "cd '$REMOTE_WS' && python3 - '$REMOTE_WS/paged-reader-inventory.txt' '$REMOTE_WS'" <<'PY'
import hashlib, os, stat, sys

manifest, root = sys.argv[1].encode(), os.fsencode(sys.argv[2])
lines = [line for line in open(manifest, "rb").read().split(b"\n") if line]
for line in lines:
    mode, digest, path = line.split(b" ", 2)
    target = os.path.join(root, path)
    info = os.lstat(target)
    if mode == b"120000":
        assert stat.S_ISLNK(info.st_mode), path
        raw = os.readlink(target)
    else:
        assert mode in (b"100644", b"100755"), (mode, path)
        assert stat.S_ISREG(info.st_mode), path
        assert bool(info.st_mode & 0o111) == (mode == b"100755"), path
        with open(target, "rb") as source:
            raw = source.read()
    assert hashlib.sha256(raw).hexdigest().encode() == digest, path
print("inventory verified:", len(lines))
PY
```

Record the manifest SHA-256, its line count and `git rev-parse HEAD` with the
fixture result. Any historical 427-entry Git/Seoul comparison is evidence only
for the 427 entries it actually names and compares at the revision it recorded.
It is not this manifest: its count, serialization and scope do not transfer to
another `HEAD`, it must not be extended to runtime or driver paths outside those
427 entries, and it cannot substitute for the revision-bound inventory above.
Because `engine-input-hash.py` excludes the
gitignored staged outputs under `crates/tinymist-assets/src/`, builder-only
artifact verification checks that `crates/tinymist-assets/src/tinymist-rt.toml`
matches `locales/tinymist-rt.toml`, checks `$engine` and both staged files with
`test -s`, and records `sha256sum` for `$engine`,
`crates/tinymist-assets/src/typst-preview.html` and
`crates/tinymist-assets/src/tinymist-rt.toml` alongside the source revision,
the separate source inventory and fixture results.

The fixture also needs the offline Typst package `preview/tiptoe/0.4.0`.
`TYPST_PACKAGE_CACHE_PATH` is the package cache root and defaults to
`~/.cache/typst/packages` on Linux. Set it to a fresh isolated root on the
engine host, never the user's live package cache. Seed that root by copying the
`preview/tiptoe/0.4.0` directory from a previous isolated fixture package
cache, or provision the exact version once online by running a compile that
imports `@preview/tiptoe:0.4.0` with `TYPST_PACKAGE_CACHE_PATH` pointing at the
fresh root. Verify the seed with
`test -f "$TYPST_PACKAGE_CACHE_PATH/preview/tiptoe/0.4.0/typst.toml"` before
running offline.

Run the Flow backend on the engine host, from the remote workspace, with
`TYPST_PACKAGE_CACHE_PATH="$TYPST_PACKAGE_CACHE_PATH" PYTHONPATH=tools/flow-reader python3 -B tests/preview/paged-flow-fixture.py "$engine"`.
It creates independent temporary projects and prints JSON
`{"port": <reader>, "enginePort": <engine>}` on its first output line. Forward
the Reader host port `<reader>` to loopback on the Mac, for example
`ssh -N -L <reader>:127.0.0.1:<reader> builder@<builder>` (`paged-flow-browser.mjs`
connects solely to the proxied Reader origin and does not use `enginePort`,
which is printed only for optional direct-engine inspection on the builder),
then run
`PAGED_FLOW_ORIGIN=http://127.0.0.1:<reader> node tests/preview/paged-flow-browser.mjs`
on the Mac. This fixture covers docked and modal Flow: two-section jumps and
reverse tracking, page-navigator interaction (including Escape with Flow docked
and narrow/non-scrollable viewports), stale replies over theme change and
disconnect, full Flow withholding (HTTP 404 on `/__reader_paged_flow__` with
`#reader-flow-open` hidden) for `/p/mismatch/`, `/p/absent/`, `/p/stale/` and
`/p/unregistered/`, and selective unlabeled-target withholding on
`/p/recompiled/` (HTTP 200 with `#reader-flow-open` openable, retaining the
uniquely labeled `first-section` target while disabling stale unlabeled targets
such as `"Old unlabeled target"` with `target: null`).

For chrome, run this in the synced remote workspace on the engine host. It sets
the fixture directory and copies the source file to the destination the engine
previews before starting the engine:

```sh
fixture_dir=$(mktemp -d)
cp tests/preview/fixtures/paged-chrome.typ "$fixture_dir/paged-chrome.typ"
cd "$fixture_dir"
"$engine" preview paged-chrome.typ --root "$fixture_dir" --no-open \
  --follow-system-theme --data-plane-host=127.0.0.1:0 \
  --control-plane-host=127.0.0.1:0
```

Forward the printed data plane port to a loopback port on the Mac and set
`PAGED_CHROME_ENGINE_ORIGIN` to that forwarded loopback origin
(`http://127.0.0.1:<port>`).
`tests/preview/paged-chrome-browser.mjs` spawns a local `python3 -B -c ...`
child subprocess (requiring local `python3` on the Mac) that starts
`PreviewProxy` with `handler_for_reader({}, None, None, capability="fixture", previews=proxy)`
from `flow_reader.server` (empty document states `{}` and no mounted HTML peer,
so `flow_peer` is `None`), registers the forwarded engine port as preview
`fixture`, drives `/p/fixture/` for registered chrome (toolbar, outline, focus
recovery, fill redraws, frame invalidation and legacy-peer reconnect) while
explicitly asserting `#reader-flow-open` remains hidden, and also navigates
directly to `PAGED_CHROME_ENGINE_ORIGIN` to verify the direct preview shell
retains its standalone controls without `.reader-toolbar`. Expose the writable
fixture copy `$fixture_dir/paged-chrome.typ` at a local path, for example with an
SSHFS mount of `$fixture_dir`, and set `PAGED_CHROME_FIXTURE_PATH` to that local
path (which must differ from `tests/preview/fixtures/paged-chrome.typ`) so the
locally running driver can edit the watched file and verify outline focus
recovery. Then run `node tests/preview/paged-chrome-browser.mjs` on the Mac.

On the Mac, Playwright must be installed either as a resolvable `playwright`
Node package or via optional `PLAYWRIGHT_MODULE` (an importable module path or
package specifier); optional `CHROME_BIN` sets an explicit absolute path to a
local Chromium/Chrome executable (when unset, Playwright launches its own
bundled Chromium). Optional `PAGED_FLOW_SCREENSHOTS` and
`PAGED_CHROME_SCREENSHOTS` each take a directory path (created if absent) for
saving theme and state PNG screenshots. `paged-chrome-browser.mjs` also accepts
optional `PAGED_CHROME_READER_ROOT`, a directory path defaulting to
`tools/flow-reader` that supplies `cwd` and `PYTHONPATH` for its local
`python3` proxy subprocess.

External GUI acceptance is a manual reviewer checklist or an external harness
run against the bound revision; it is not part of the automated fixture. The
reviewer opens and dismisses the outline with keyboard focus, jumps to a
bookmark and inspects heading and context clearance, then repeats after theme
or viewport changes. With Flow docked, the reviewer leaves an invalid page
draft, focuses the paged preview and presses Escape. The navigator closes, the
navigator's draft clears, focus returns to the indicator and Flow stays open.
On a narrow non-scrollable paged document, the reviewer chooses a visible page and verifies
that the current/total label records the selection without scrolling. The
reviewer resizes or replaces the frame and checks page visibility, draft and
indicator reconciliation. The reviewer also exercises stale and absent Flow and
the standalone and slide entry points. These results and the isolated tests form
the manual half of the verify-push gate for the exact candidate.

## Evidence by revision

This section is a commit and run-status ledger rather than a raw execution log:
Phase 8 entries record commits, verification scope, and opaque terminal runner
status (`DONE`), and do not capture per-command test execution output,
individual command outcomes, or skip counts. The `/tmp/...` paths in this
section were ephemeral run directories and may no longer exist.

- The historical toolbar-clearance replay used engine source
  `ebb0923f7820c927d725188d180d8f67b66dcb45` and the fixture sources recorded
  in `/tmp/paged-jump-closeout.PpAWXm/browser-sources.sha256`. The older
  800 CSS-pixel viewport recorded an 855.19 CSS-pixel scrollport bottom. That
  trace predates the current screen-bound assertion, which checks the jumped
  target against the visible screen bounds. Its logs and screenshots remained
  historical geometry evidence.
- Historical chrome recovery compared the 8-character commit prefixes
  `49f9810c` and `f43f51f8` against the existing isolated engine; that entry did
  not record the historical isolated engine revision. The latter waited for
  nonzero rendered width after viewport redraw and still asserted exact equality
  for blocked keys, the hotkeys that must leave the viewport unchanged. Two
  unmodified reruns passed in `/tmp/paged-reader-chrome-followup.2E0crw` and
  `/tmp/paged-reader-chrome-repeat.uZrYSB`.
- The historical `0db255e86075d064a4c38322d0ec004942ed0ef5` Linux fixture
  packet was in `/tmp/lg-paged-0db255e8.4okpT1ng`. Engine input SHA-256
  `361b6a0011e5a0eab8b390b073092c6874bf8551f169a26df6f405b5d5351016`,
  binary SHA-256
  `d4f267a49fdbcf7e93642e1b9be800b1c2f991f282402df2a95769efe8c15ce0` and
  embedded HTML SHA-256
  `dad3f59e8119e5a0bd53099b19666147e826a0a831f420f2b8c7cc1674e98eab`
  identified that run. Both registered Chromium fixtures exited zero. Their
  geometry records showed scrollport bottoms of 800, 900 and 760 CSS pixels in
  the corresponding viewports. The native binding for that packet was recorded
  in the manifest history.
- The historical Phase 6 pre-fix builder and Chromium checkpoint ran in
  `run-20261205-pgr-proof-0db255e8` at the pre-commit Phase 6 revision. That
  checkout matched the tracked inputs committed in
  `6547485dd656d4be637ae712e13a92128e90d191` and
  `6a47bddb59e1be84e8d66981f6c99d3f3bacc447` and bound at
  `b229d6e6840506f01bee3daf5c7a4bd06b49e3be`, before the descriptor-close
  commit. The 2,102 tracked engine inputs matched that revision by Git blob
  and mode. The Linux x86-64 input digest was
  `569eb4a42755f203bbf6aede646be4f1b98b2f62562891590bc5e6974194fe2d`
  on both checkouts. The 754 additional tracked Reader runtime and fixture
  files matched at that revision. Ten paged Flow Python tests passed. The
  compiler and embedded frontend inputs matched the builder only for this
  Phase 6 pre-fix revision. The engine SHA-256 was
  `657b30689688ef1b751d5ea426a9324af1251a34b2488ab981e60b79bdbc5038`
  and the embedded HTML SHA-256 was
  `c2bb1e6425f41cba4817e7c6fc1b774b859db9a8cf4d4c6c3b6a5ba4faad28d1`.
  Three resident Rust tests passed, including the cached package and shadow
  bytes regression. Both registered Chromium fixtures passed, including
  Escape from paged preview focus with Flow docked. Preview and DOM Vitest
  passed 109 and 37 tests respectively. Both TypeScript type checks
  (`yarn tsc --noEmit -p tools/typst-preview-frontend/tsconfig.json` and
  `yarn tsc --noEmit -p tools/typst-dom/tsconfig.json`), `npm run lint:readers`
  and `node tools/reader-common/tests/architecture.mjs` passed. The local Python
  run passed 48 of 78 tests with 30 optional skips, including a skipped live
  resident parity test.
- The subsequent descriptor-close commit
  `141653c32c693af727a7189d24a7c85ec0870b19` changed `read_bounded_input` in
  `tools/flow-reader/flow_reader/compiler/inputs.py` and added the
  directory-input regression to
  `tools/flow-reader/tests/test_paged_flow.py`. All 11 paged Flow Python tests
  passed after that commit. Builder-input parity was established for the Phase 6
  pre-fix revision only and was not re-established for the descriptor-close
  commit.
- The EGM audit of `0db255e86075d064a4c38322d0ec004942ed0ef5` reported two
  blockers on evidence attribution and file scope, eight major findings and
  three nits. Phase 6 edits targeted those findings with revision-specific evidence,
  the scope inventory, and the protocol, implementation and fixture details
  above; a fresh EGM audit remains open.
- Two pre-Phase-7 checkpoint reviews (external review artifacts outside the
  repository) independently checked `885ca13b7d620b517f8b80d0cf7c681f6251c424`.
  Their findings covered path
  attribution, raw byte proof, scan races and metadata bounds, failed render
  recovery, old peers and Flow request cleanup. Implementation and regression
  sources for those corrections were fixed at
  `b92565706b39a22780bbe70af3613aa3b8aa0829`.
- The Phase 8 revision ledger recorded:
  - `666a69dd6f14b186284980fc638dc8521ed9ffa3`, which documented the paged Flow
    review follow-up in OpenSpec.
  - `85518064c707ce8943ab09fa357210642799d37c`, which bound that review
    follow-up in native delivery.
  - `564ae57643b4b0bbbd09c4e187589e398d19c096`, which ordered the paged Flow
    proof keys as UTF-8 strings under edition-2021 matching and added the shared
    golden-vector regression.
  - `a853534f85d83c332e0a57fc3cce10fbb35173b7`, which updated
    `docs/tinymist/dev/reader-architecture.typ` and regenerated
    `docs/tinymist/dev/reader-architecture.md`. The ledger records the
    documentation gate `node scripts/link-docs.mjs --check` but not its output.
  - `db6626cdeb71c7c4b609de341f74b80b27d6dd40`, which recorded the UTF-8 proof
    ordering and edition-2021 fix in OpenSpec.
  - `3a77fa4ae82021dffb5d0998f65dbd3a769a0266`, which bound the UTF-8 proof fix,
    architecture docs and OpenSpec in native delivery. At that entry's time it
    predated later OpenSpec-only commits, so native delivery re-binding was
    required before it could be the terminal binding (see
    [Native delivery re-binding](#native-delivery-re-binding)). Those later
    documentation revisions are now registered below.
  - The earlier fixture registrations
    `a51c7840442d7164e0edf25e808bc1c178d5fe54` and
    `eb89ea66bc2fa4eecff6f53e1acbcd86a76994e6` are present in
    `ownerCorrections` from the fixture-correction work. They are completed
    historical registrations, not pending re-binding work. Do not append
    duplicate records for either revision.
  - `c598cc9630f947192ffb766fd55764adbea1bf42` recorded paged chrome
    appearance and Flow provenance in OpenSpec, and
    `76d5bc9f0cfa27b752c4efbe074dd15a85a3d427` refreshed the delivery
    re-binding steps. `3e9a4544850086016585649555d25a732c69ff5e` already
    bound both documentation revisions in the manifest, with `c598cc963`
    deriving its base from `37a0dcf366f00853d9dccc3db604ab0db853cca2` and
    `76d5bc9f` deriving its base from `c598cc963`, both read from Git. These
    are completed historical registrations; do not append them again.
  - `3e9a4544850086016585649555d25a732c69ff5e` changed only delivery-owned
    manifest and binding-test paths, so it needs no separate owner correction.
    It did not add whole-branch verification, independent review, or GUI
    evidence for the corrected documentation; those gates remain unclaimed.
  - `run-20261207-pgr-flow-utf8-fix-v4` recorded terminal status `DONE` on
    `564ae57643b4b0bbbd09c4e187589e398d19c096`. The run was dispatched for the
    Phase 8 candidate; the commands under [Implementation sequence and exit
    gates](#implementation-sequence-and-exit-gates) define the expected
    verification scope, but the record exposed only terminal status, not
    per-command output or skip counts. It did not cover the later `a853534f8`
    documentation commit, the `db6626cdeb71c7c4b609de341f74b80b27d6dd40`
    OpenSpec commit, the `3a77fa4ae` delivery commit, or subsequent
    post-`3a77fa4ae` OpenSpec edits (including the now-registered `c598cc963`
    and `76d5bc9f` documentation revisions), and it was not independent review
    or external GUI evidence.
- The earlier Linux and Chromium runs above were invalidated for the current
  candidate by Phase 7 and Phase 8 edits; they remained historical evidence
  only for the commits and inputs they named.
- The Phase 8 open gates listed in
  [Implementation sequence and exit gates](#implementation-sequence-and-exit-gates)
  remain open for the current candidate: the follow-up native delivery binding
  for any non-delivery revisions not yet in the manifest (including the
  revision carrying this design correction once committed), a fresh integrated
  review and EGM audit, isolated acceptance testing and final GUI acceptance.
  The fixture records `a51c78404` and `eb89ea66b` and the documentation records
  `c598cc963` and `76d5bc9f` are already registered by `3e9a4544` and are not
  pending re-binding items. Listing a command or test here is not evidence that
  it ran, and this ledger does not claim whole-branch verification or GUI
  completion.
