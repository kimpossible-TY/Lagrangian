## Purpose

Provide fast, Typst-syntax-free full-text search across Homepage documents and an interactive Math-Block & Mention Constellation Graph View visualizing project territories, labeled mathematical blocks, and internal/cross-project citations.

## ADDED Requirements

### Requirement: Fast title and prose-only body search
The Homepage SHALL provide a unified command palette and `GET /api/home/search` endpoint that indexes document titles and rendered prose without leaking Typst syntax or function identifiers, answering warm queries in under 5 milliseconds from an in-memory normalized index.

#### Scenario: Exclude Typst syntax and functions from body search
- **WHEN** a document contains Typst code such as `#let`, `#set`, `#show`, `#import`, `#theorem`, or graphics function identifiers
- **THEN** `HomeSearchIndex` indexes Tier 1 `AcceptedSnapshot.bundle.passages` (rendered prose paragraphs, headings, section breadcrumbs, and paragraph keys) for compiled documents
- **AND** uses a Tier 2 `markup_ranges` prose-only extractor (skipping comments, keywords, `#func(...)` identifiers, and graphic frames) only until the first `AcceptedSnapshot` is available
- **AND** a background task refreshes saved fallback prose while a project has no accepted revision
- **AND** searching for Typst syntax/function tokens does not return false-positive code matches

#### Scenario: Query in-memory normalized index with low latency
- **WHEN** the user opens search via the top-right Search icon, `/`, `⌘K`, or `⌘F` and enters a query
- **THEN** project titles filter immediately on the client (0ms) and debounced (`80ms`, `AbortController`-managed) requests to `GET /api/home/search` query an in-memory Unicode NFC + casefold normalized index without per-query disk I/O
- **AND** results are grouped by project with `[전체]`, `[제목 일치]`, and `[본문 일치]` filter chips, section breadcrumbs, and warm gold match highlights (`--highlight`)

#### Scenario: Deep-link jump to matched passage
- **WHEN** the user activates a body search result in the command palette
- **THEN** the Reader navigates directly to the matched document's section/paragraph anchor rather than the top of the document
- **AND** fallback results use the nearest labeled section when exact compiled paragraph anchors are unavailable

### Requirement: Math-Block and Mention Constellation Graph View
The Homepage SHALL provide an interactive Math-Block & Mention Constellation Graph View (`/graph` on Web and graph mode in macOS Native Home) backed by `GET /api/home/graph` (`HomeGraphIndex`), representing projects as soft hull Areas, labeled math blocks/equations as `inDegree`-sized Nodes, and `@label` / `#project-ref` citations as Edges.

#### Scenario: Build 3-layer graph index without internal annotation noise
- **WHEN** `GET /api/home/graph` is requested
- **THEN** `HomeGraphIndex` returns project `areas`, labeled math-block/equation `nodes` (filtering out internal `mannot` tags such as `flow-native-annotation-*` and `mannot-scope-*`, enriched with `cross_project_refs` display names and uncompiled `<label>` fallback), and directed `edges` distinguishing internal `@label` citations from cross-area `#project-ref` citations
- **AND** each node carries its `inDegree` (internal + cross-project incoming mentions) and safe navigation target without exposing filesystem paths
- **AND** projects with a published revision use its accepted labels and references. Source fallback is for projects without an accepted revision
- **AND** the native home reads the same graph from a configured shared Reader and resolves the published block anchor and any published PDF page. When no shared Reader is configured, native home can scan local sources

#### Scenario: Retain cross-project citations from prose
- **WHEN** prose cites another project through `project-ref`, including the `pref` alias
- **THEN** the graph response includes a directed `projectEdges` record with the source and target project IDs, the citation count, and the target node ID when the cited block is part of the graph
- **AND** citations with the same project and block endpoints share a record. Every incoming prose citation contributes to a visible target block's `inDegree`
- **AND** both clients fade in the curve at the citing project's boundary without a source node marker and draw an arrow to the cited block or, when there is no target block node, the target project boundary
- **AND** a target block cited only from prose remains visible when hiding isolated blocks, and its detail panel identifies the citing project

#### Scenario: Navigate, filter, and inspect the Constellation Graph
- **WHEN** the user opens the Constellation Graph from the header icon beside the Orbital Dial
- **THEN** the view renders project areas as padded translucent hulls, math blocks as `inDegree`-scaled nodes, internal `@label` edges as hairlines, and cross-area `#project-ref` edges as prominent violet curves on a 60fps `<canvas>` (Web) or CoreGraphics/CALayer surface (macOS) with Quadtree hit-testing
- **AND** the user can toggle `[전체 블록]`, `[고립 블록 숨김]` (hiding isolated nodes), and `[프로젝트 간 인용 강조]` (highlighting cross-project bridges), zoom/pan with semantic label detail, inspect a node's preview and incoming citations in the detail inspector, deep-link directly to that block, and return via `← 문서 목록` or the header graph icon

#### Scenario: Zoom into a citation neighborhood
- **WHEN** the user zooms into the graph
- **THEN** the focal point stays under the pointer or gesture, nearby nodes spread apart, and fit restores the overview
- **AND** the viewer places citation labels along visible edges where they fit clear of other labels and nodes
- **AND** the graph header aligns its brand and actions with the outer toolbar margins
