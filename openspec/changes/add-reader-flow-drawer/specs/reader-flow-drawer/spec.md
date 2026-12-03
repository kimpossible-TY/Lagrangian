# Reader Flow drawer

## Purpose

Expose an extracted chapter's reasoning structure alongside the accepted reader document, with reliable source correspondence and responsive proof navigation.

## ADDED Requirements

### Requirement: Flow-v3 chapter input

The reader SHALL accept the flow-v3 extractor's `.lagrangian/chapter-flow.json` with integer `schema_version: 1` and at least one section across `files`. File records SHALL contain `file`, `title` and `sections`; sections SHALL contain `section_id`, `subsection_id`, `title`, inclusive one-based `lines`, `summary` and `nodes`.

#### Scenario: Nested reasoning nodes
- **WHEN** a valid chapter-flow file contains recursive nodes
- **THEN** each node supplies string `id`, `title`, `gist`, string-array `refs`, `children`, nullable string `label`, and inclusive positive ordered `lines`
- **AND** `kind` is `beat` or `proof_step` and `role` is `motivation`, `gap`, `setup`, `tool`, `move`, `result` or `example`
- **AND** optional extractor version, language and generation metadata are projected as strings with language defaulting to `en`

### Requirement: Secure reload and graceful absence

The reader SHALL read only the fixed project-local flow file, reject symlink directories/files and nonregular inputs, bound reads to 16 MiB, and detect replacement, edits and deletion. Missing, malformed, oversized or unsafe input SHALL clear flow availability without interrupting accepted-document reading or retaining previous flow data.

#### Scenario: File replacement or removal
- **WHEN** the flow file's device, inode, nanosecond mtime or size changes
- **THEN** the reader reloads and validates the bounded bytes and exposes the first 16 hex characters of their SHA-256 as `flowToken` for valid data
- **AND** invalid or deleted input clears both data and token without compiling or writing sources

### Requirement: Accepted target projection

Flow resolution SHALL match accepted project source paths before unique basename fallback, resolve line overlaps through verified source ranges and navigation containers, and expose accepted section/target IDs and deduplicated passage keys. Unresolved nodes SHALL fall back to accepted labels and enclosing section/outline targets without exposing absolute source paths.

#### Scenario: Proof and label fallback
- **WHEN** a node has no usable source overlap
- **THEN** a matching accepted anchor wins over a flow-label alias, otherwise the enclosing section supplies its location with empty passage keys
- **AND** sections fall back to normalized outline titles
- **AND** nested proof steps inherit the enclosing beat's location when no explicit mapping exists

### Requirement: Source freshness and cache admission

Source offsets SHALL apply only to UTF-8 decoded original bytes, preserving CRLF and Unicode character offsets, when each span's `source_hash` equals those bytes' SHA-256. Accepted-input freshness SHALL be checked before cache reuse and admission. Stale or unverifiable spans SHALL be excluded; fallback results SHALL remain readable and SHALL NOT enter the flow payload cache.

#### Scenario: Saved edit without recompilation
- **WHEN** sources drift after accepted publication while revision, source-map status and flow token remain unchanged
- **THEN** a previously cached source-mapped payload is not returned
- **AND** stale passage and navigation spans are ignored while accepted label/outline fallback remains available
- **AND** the fallback is not cached under that unchanged key, including when a stale span is observed despite current accepted-input metadata

#### Scenario: Untouched CRLF source
- **WHEN** accepted spans refer to an unchanged UTF-8 source containing CRLF line endings
- **THEN** passage and navigation targets resolve using original character offsets and exclusive range ends without newline normalization

#### Scenario: Source read failure during freshness validation
- **WHEN** either the cache-reuse or cache-admission freshness check fails with an operating-system read error
- **THEN** flow remains readable through accepted label/outline fallback with source spans excluded
- **AND** the response is not cached and no previously cached source mapping is returned

#### Scenario: Source discovery failure
- **WHEN** accepted dependency enumeration raises an operating-system error while compiling or after a successful freshness check
- **THEN** all source ranges are excluded, including ranges for paths enumerated before the error
- **AND** accepted label/outline fallback remains readable without caching, and successful later discovery restores source mapping

### Requirement: Flow HTTP delivery

`GET /api/flow` SHALL serve JSON with `available`, `flowToken`, `revision`, `sourceMapStatus`, `schemaVersion: 1`, extractor metadata and resolved `files`. It SHALL support gzip with a weak quoted SHA-256 ETag (`W/"<digest>"`) and weak comparison of conditional validators, including wildcard matching. Revision-bound responses SHALL use `no-cache`; unversioned responses SHALL use `no-store` and SHALL NOT return 304.

#### Scenario: Conditional revision-bound GET
- **WHEN** the accepted revision matches a single `revision` query and `If-None-Match` contains the same opaque quoted tag in strong or weak form, or `*`
- **THEN** the response is 304 with no body and the current ETag
- **AND** identity and gzip delivery use the same weak flow payload validator despite different transmitted bytes

#### Scenario: Unavailable or changed document
- **WHEN** flow is requested through the direct route or a mounted `/d/<id>/api/flow` route
- **THEN** no accepted document returns 503, unavailable flow returns 404 with `{"available": false}`, a mismatched or empty revision returns 409, and repeated revision parameters return 400

#### Scenario: Escaped surrogate in flow text
- **WHEN** otherwise valid flow input contains an escaped lone surrogate in a string
- **THEN** the JSON response preserves the value with Unicode escaping and does not fail UTF-8 encoding
- **AND** gzip and conditional delivery remain available for that payload

### Requirement: Offline flow exclusion

Offline snapshots SHALL omit flow resources and set their state's `flowToken` to null. Flow absence SHALL preserve offline document reading and SHALL NOT authorize source operations.

#### Scenario: Save an accepted snapshot offline
- **WHEN** a document with available online flow is saved offline
- **THEN** its section and asset inventory excludes `/api/flow` and no live flow token is retained in offline state

### Requirement: Responsive floating Flow drawer

The upcoming FLOW-02 UI SHALL expose a right-side floating Flow drawer, docked beside the document at viewport widths at least 1024 CSS pixels and modal below 1024 pixels. It SHALL preserve reading position, provide a named toggle and accessible controls, and hide flow navigation when flow is absent or offline.

#### Scenario: Desktop and mobile presentation
- **WHEN** the drawer opens or the viewport crosses the 1024 pixel breakpoint
- **THEN** desktop reading remains operable beside the docked drawer and mobile uses a modal scrim with focus containment
- **AND** Escape or dismissal restores focus to the opener without moving the document

### Requirement: Fractal proof expansion and bidirectional synchronization

The upcoming FLOW-02 UI SHALL initially present chapter beats and allow recursive, independent proof-step expansion. Activating a resolved node SHALL navigate to its accepted target; document scrolling SHALL select and reveal the corresponding flow node without a feedback scroll loop. Async results SHALL remain bound to document, revision and flow token.

#### Scenario: Expand and navigate proof steps
- **WHEN** a reader expands nested proof steps and activates a mapped step
- **THEN** only the requested branch expands, the document scrolls to its accepted target, and subsequent manual document scrolling updates the active flow node
- **AND** programmatic synchronization does not recursively trigger navigation and obsolete responses cannot update the current drawer
