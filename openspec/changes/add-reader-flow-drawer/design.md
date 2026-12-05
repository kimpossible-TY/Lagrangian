# Design

## Context

See `proposal.md` for motivation and `specs/reader-flow-drawer/spec.md` for contracts. FLOW-01 and FLOW-02 are implemented on this branch. Accepted HTML can outlive changed saved sources or an in-flight replacement compile, so revision alone cannot authorize source-offset interpretation or cache reuse. Interactive GUI visual inspection remains pending before archiving this change.

## Goals / Non-Goals

Goals: retain readable accepted output, preserve compiler character offsets, prevent stale cache reuse/admission, and deliver the frontend's responsive right-side Flow drawer with fractal proof expansion and bidirectional scroll sync.

Non-goals: run the flow extractor, mutate sources, change selection/highlight permissions, install/restart services, or add flow to offline snapshots.

## Decisions

### Store and contract ownership

`services/chapter_flow.py` owns `ChapterFlowStore` and projection. The store opens the fixed `.lagrangian` directory and file with no-follow descriptors, checks containment and regular-file type, limits bytes, validates recursive schema-version-1 input, and checks descriptor stamps before/after reading. Its `(device, inode, mtime_ns, size)` stamp avoids reparsing unchanged data. Invalid replacement clears prior data. The token is the raw input SHA-256 prefix. A general filesystem endpoint would broaden authority unnecessarily.

The extractor family name `flow-v3` does not change JSON `schema_version: 1`. Optional `extractor_version`, `lang` and `generated_at` become response `extractorVersion`, `lang` and `generatedAt`; node/section field spellings remain unchanged. Accepted anchors and `SectionBundle.flow_labels` (collected from served `data-flow-label` elements) resolve labels without recompiling or changing public anchor ownership.

### Freshness and target resolution

Read matched accepted sources with `path.read_bytes()`, hash the raw bytes and decode with `raw.decode('utf-8')`, as `compiler/source_map.py` does. Text-mode reading normalizes CRLF and corrupts the character-offset coordinate system. Validate `source_hash` before interpreting every matching passage/navigation span; missing or mismatching hashes exclude that span and mark the resolution noncacheable. Unreadable matched sources also make it noncacheable.

Return the payload together with a freshness/cacheability boolean to the state owner. If accepted source discovery raises `OSError`, discard even partially enumerated paths and project only accepted label/outline fallback without caching. This applies while compiling and after a successful initial snapshot check. Preserve source-overlap priority, deduplicated passage keys, accepted label aliases and outline fallback. Never apply old offsets to changed disk text merely because the output revision is unchanged.

### Publication and cache ownership

`server/state.py` retains the publication-lock then flow-lock ordering. It captures `AcceptedSnapshot` directly so accepted flow can be read while compiling; `snapshot.current(state)` governs cache reuse and admission, not readability. Clear obsolete cached data when inputs are stale. Re-resolve with per-span validation and return fallback without storing it. Recheck snapshot freshness after resolution before admitting `(revision, sourceMapStatus, flowToken)` data, so an edit during projection cannot poison that key. If either freshness check raises `OSError`, treat the inputs as unverifiable, exclude all source ranges and return uncached accepted label/outline fallback. An admission-time read failure requires projecting that fallback again before serialization. Span freshness also prevents admission when late source-map metadata disagrees with otherwise-current accepted inputs.

Including disk timestamps in the key would hide stale interpretation and accumulate fallback entries. Keeping the accepted key with explicit freshness checks retains one cache owner and allows correct recovery after source restoration/republication.

### HTTP and offline boundary

`server/http.py` owns direct/mounted routing, status codes, gzip and conditional delivery. Normalize leading `W/` on both validators in the shared `etag_matches` helper. State serializes JSON with Unicode escapes so accepted escaped lone surrogates remain representable without UTF-8 encoding failures. It generates a weak quoted SHA-256 tag from those JSON bytes (`W/"<digest>"`); identity and deterministic gzip share this semantic validator despite different transmitted bytes. Unversioned flow uses `no-store`, while revision-bound requests revalidate with `no-cache`. `server/offline.py` continues excluding flow resources and clearing offline `flowToken`.

### FLOW-02 composition

`web/features/flow/model.js` (pure, DOM-free) owns indexing, proof-over-beat key precedence, fractal proof expansion state, lightweight TeX sub/superscript tokenization, and footer formatting. `web/features/flow/controller.js` owns the right-side floating `#reader-flow` surface, `GET api/flow` fetching/cancellation, and concrete DOM scroll geometry. Desktop widths >=1024px dock the drawer (`data-mode="docked"`); narrower widths use an accessible modal (`data-mode="modal"`) with scrim, focus restoration, and `overlayOpen()`/`textSelectionActive()` participation. Beat/gist summaries render via safe DOM construction (zero `innerHTML`) and expand proof-step children recursively on demand while keeping manual expand/collapse independent. Node activation uses accepted section/target IDs; document scroll selects/reveals a matching node with suppression of programmatic feedback loops. Both Flow modules are explicitly registered in `web/assets.json`.

## Risks / Trade-offs

- Freshness checks read accepted inputs on cache access → reuse the existing fingerprint owner and keep flow parsing cached independently.
- Disk edits can race reads → hash exactly the bytes used for offsets and recheck accepted freshness before cache admission; no source-write authority follows from flow metadata.
- Fallback can be less precise than source mapping → preserve accepted labels/outline and empty keys for unresolved source ranges, with no stale fallback caching.
- Stat-preserving changes to extractor input can evade its stamp → retain the existing stamp reload contract; source spans still require byte hashes.
- Automated Node/Chromium tests cover responsive/keyboard/scroll contracts, but interactive human visual inspection of live dark/light/mobile rendering remains pending before archival.

## Migration Plan

No persistent data migration is required. Valid existing schema-version-1 flow files continue working. Run focused reader HTTP/section/routing tests, reader-bundle packaging tests and strict OpenSpec validation before committing. Delivery uses the normal branch review and main pipeline; no manual service changes occur. Reverting the backend commit restores the previous behavior without modifying project flow files.
