# Design

## Context

Lagrangian shares a warm cream/paper (`#F7F2E8` · `#FFFCF5`) and deep violet (`#514A83` / dark `#C6BEFF`) design system between Web Viewer Home (`tools/flow-reader/web/home/`) and macOS Native Home (`apps/macos/NativeHomeView.swift`), backed by `flow_reader` (`ReaderRuntime`, `ReaderManager`, `HomeInventory`, `handler_for_home`).

Currently:
- `profiles.json` carries migrated names prefixed with `Typst always preview · `.
- `ReaderManager.profiles()` enumerates only manual entries in `reader/config.json`'s `services` list, causing only `typst-pde` to expose both Web (`/d/<id>/`) and PDF (`/p/<id>/`) variants while hiding alternatives on all other profiles.
- `handler_for_home` restricts all `POST` mutations to `/api/home/session` and `/api/home/account` (where account mutations require local loopback `eligible()` / `X-Reader-Host-Capability`), with no project settings mutation endpoint usable from Tailscale HTTPS proxy ingress.
- Home displays `내 문서`, a fixed inline search box, verbose per-card status text, `⋯` overflow buttons, "Paged Viewer" copy, and a bottom `상태 새로고침` button.
- Documents compile lazily on first visit, and neither prose-only full-text search nor a math-block citation graph exists.

## Goals / Non-Goals

**Goals:**
1. Clean legacy `Typst always preview · ` display prefixes while keeping `id`, `port`, and LaunchAgent `label` immutable.
2. Make `profiles.json` the single source of truth so every project automatically receives Web (`/d/<id>/`) and PDF (`/p/<id>/` & original PDF) viewers, turning `reader/config.json` `services` into optional overrides.
3. Provide a borderless 3-zone editorial Project Settings popover (inline rename, full-width `[∫≡] PDF ↗`, `기본 뷰어 [Web | PDF]` capsule) backed by `POST /api/home/projects/<id>` on direct `admin` loopback under exact `Host`/`Origin` + `X-Reader-CSRF` protection, strictly separate from OAuth management authority.
4. Establish a unified 24×24 (`1.5px` round stroke) icon language across Web SVG and macOS `CGContext` (Vernier/Phase Slider, `∫≡` Folio `PDF`, Constellation Graph, Orbital Dial) and remove all visible "Paged Viewer" / "Paged Reader" wording.
5. Deliver a 60fps Math-Block & Mention Constellation Graph View (`/graph` and native mode) driven by `GET /api/home/graph`.
6. Streamline the Home shell by removing `내 문서`, inline search, verbose status text lines, and the bottom `상태 새로고침` button, adding the top-right `[검색] · [그래프 뷰] · [앱 설정]` icon trio and top pull-to-refresh orbital gesture.
7. Deliver `< 5ms` title + prose-only full-text search (`GET /api/home/search`) guaranteed free of Typst syntax/functions.
8. Prewarm all registered projects via a bounded background worker pool with disk snapshot reuse so the always-on Mac server serves documents as `ready` immediately.

**Non-Goals:**
- Changing OAuth/account authentication boundaries or exposing `/api/home/account` mutations over proxy ingress.
- Changing Rust engine compilation semantics or performing local engine/app installs.
- Replacing existing App Settings dialog structure, appearance storage, or reader-internal document routes (`/d/<id>/`, `/p/<id>/`).

## Decisions

### 1. Legacy Prefix Normalization
- Apply a single shared regex `^typst[- ]always[- ]preview\s*[·:\-–]\s*` (case-insensitive) in both `apps/macos/Profiles.swift` (on load/save normalization) and `tools/flow-reader/flow_reader/services/homepage.py` (presentation fallback for unmigrated payloads).
- Never mutate `id`, `port`, `legacyPort`, or LaunchAgent `label`. Existing URLs (`/d/<id>/`, `/p/<id>/`) and launchd services remain 100% intact.

### 2. Single-Source-of-Truth Auto-Provisioning
- `ReaderManager.profiles()` iterates `parent_profiles()` from `profiles.json` as the canonical project roster, synthesizing a managed Web reader service (`/d/<id>/`) and PDF/preview route (`/p/<id>/` & original PDF) for every valid profile.
- `reader/config.json` `services` entries are merged by `parentID` / `id` as **optional overrides** only (`semanticCanvases`, `extraFonts`, `defaultViewer`, custom output overrides, etc.). A newly added profile requires zero manual edits to `reader/config.json` to gain both Web and `PDF` viewers.
- Per-project `defaultViewer` (`"html"` | `"pdf"`, defaulting to `"html"`) determines the primary card click destination; the alternative remains immediately accessible via the Project Settings popover.

### 3. Project Settings Popover and Local CSRF Guard
- **UI**: Borderless 3-zone editorial floating card (`#FFFCF5` light / `#302E29` dark):
  1. Top zone — Seamless inline rename: plain typography + subtle `✎` hint at rest; click activates lavender wash (`#EEE8F5`), violet bottom underline (`#514A83`), and `↵` submit badge; commits via `POST /api/home/projects/<id>` without restarting services.
  2. Middle zone — Full-width `PDF` launch row: lavender badge containing the `∫≡` Folio icon + single label `PDF` + trailing `↗`.
  3. Bottom zone — Quiet `기본 뷰어` row with recessed sliding capsule `Web | PDF`.
- **Terminology**: Visible UI copy (HTML, JS, Swift, tooltips, aria-labels) uses `PDF` (with the `∫≡` Folio icon) and never displays `"Paged Viewer"` or `"Paged Reader"`.
- **Endpoint & Security Boundary (`POST /api/home/projects/<id>`)**:
  - Require `self.eligible()` for project settings sessions and updates. Proxy, forwarded, and non-loopback requests receive 403. Remote visitors can view settings and open PDF.
  - Enforces the exact request guard: single `Host` matching `urlsplit(self.origin()).netloc` (`421` otherwise), single `Origin` matching `self.origin()` (`403` otherwise), `Content-Type: application/json` (`415`), bounded `Content-Length` without `Transfer-Encoding` (`400`), and valid `X-Reader-CSRF` token bound to the current `ReaderHomeAdmin` session handle (`403` on missing/invalid CSRF).
  - Explicitly **decoupled** from OAuth/account management authority: Project sessions require local eligibility and a separate CSRF token. Account operations retain their existing local eligibility and capability checks according to the operation.
  - Validates `id` against registered profile IDs (rejecting path traversal / unknown IDs with `404`/`400`), strips legacy prefixes on rename, persists atomically (updating `profiles.json` display name and per-project `defaultViewer` override), and refreshes `HomeInventory` + `HomeSearchIndex` in place without restarting `ReaderRuntime`.

### 4. Bespoke 24×24 (`1.5px` Stroke) Icon Language
- Shared geometric spec across Web SVG (`tools/flow-reader/web/home/`) and macOS `CGContext` (`apps/macos/NativeBrandMark.swift`) on a `24×24` viewBox with `1.5px` rounded strokes and `--accent` (`#514A83` / `#C6BEFF`) highlights:
  - **Calibrated Vernier / Phase Slider**: Replaces `⋯` on every project card; two parallel calibrated tracks with offset violet/ink nodes; highlights with lavender wash (`#EEE8F5`) when hovered or open.
  - **Editorial Mathematical Folio (`∫≡`)**: Folded-corner page silhouette containing a minimal integral sign (`∫`) and parallel rule lines (`≡`), paired with `PDF`.
  - **Constellation Graph**: Connected nodes/arcs positioned in the header beside the Orbital Dial.
  - All decorative SVGs use `aria-hidden="true"` inside labeled `<button>` controls with WCAG AA contrast (`>= 4.5:1` text, `>= 3:1` control boundaries) in Light and Dark themes.

### 5. Math-Block & Mention Constellation Graph View
- **Backend (`HomeGraphIndex`, `GET /api/home/graph`)**:
  - Builds a 3-layer payload `{ areas, nodes, edges, projectEdges, stats }`:
    - `areas`: Registered projects with normalized display names, stable IDs, and palette tint indices.
    - `nodes`: Labeled mathematical blocks (`Equation`, `Theorem`, `Lemma`, `Definition`, `Proposition`, etc.) harvested from compiled snapshot `data-flow-label` attributes (excluding internal `mannot` / `flow-native-annotation-*` / `mannot-scope-*` tags), enriched with `cross_project_refs.py` catalog metadata (`Definition 5.1.4`, `Equation (2.10.4)`), plus a lightweight Typst `<label>` scanner fallback for uncompiled projects. Computes `inDegree = internalMentions + crossProjectMentions`.
    - `edges`: Directed `sourceBlock -> targetBlock` citations extracted from `@label` references inside block/section scopes (`source_map.py`) and `#project-ref("project", <label>)` / `data-project-ref-*` cross-project references, tagged `kind: "internal" | "cross"`.
    - `projectEdges`: Directed project pairs and citation counts when a Typst `pref` citation has an endpoint outside the math graph. Group by the project pair and any visible block endpoint (`sourceNodeId` or `targetNodeId`). Incoming prose citations count toward their target block's `inDegree`.
  - Incrementally updates per-project when a document revision changes; never leaks filesystem paths.
- **Frontend (`/graph` route & macOS Native Graph mode)**:
  - Renders via HTML5 `<canvas>` (Web) and CoreGraphics/CALayer (macOS) with Quadtree spatial hit-testing to maintain 60fps at ~2,000 nodes and ~1,300 edges.
  - Visual encoding: smooth padded convex/cluster hull with pastel wash and `1px` border per `Area`; node radius $r = r_{\min} + k \ln(1 + \text{inDegree})$; hairline internal edges and prominent violet curved bridges (`#514A83` / `#C6BEFF`) for cross-area `#project-ref` edges.
  - For a citation from prose, fade in the bridge at its source project boundary and draw an arrow to the cited block. A target outside the math graph uses its project boundary. Project-boundary endpoints have no node marker.
  - Two-tier cluster physics: intra-area attraction keeps blocks inside their project territory while cross-area `#project-ref` weight pulls related projects adjacent.
  - Controls: top-left `← 문서 목록` return button, filter chips (`[전체 블록]`, `[고립 블록 숨김]`, `[프로젝트 간 인용 강조]`), semantic zoom label LOD, and a right-hand detail inspector showing equation/block preview, incoming `@label` & `#project-ref` citations, and one-click deep-link jump to the exact block.

### 6. Minimal Header & Library Layout
- Remove `<h1 id="documents-title">내 문서...</h1>` and `<label class="search">` from Web Home (and corresponding heading/`NSSearchField` from `NativeHomeView.swift`).
- Place the top-right nav icon trio **`[검색]` · `[그래프 뷰]` · `[앱 설정]`** aligned vertically with the card Vernier icons below.
- Bind `/`, `⌘K`, and `⌘F` (when not typing in another input) to open the unified search command palette; `Escape` closes it and restores focus.

### 7. Fast Title + Prose-Only Body Search (`HomeSearchIndex`)
- **Two-tier Typst-function-free indexing**:
  - **Tier 1 (Primary)**: Index `AcceptedSnapshot.bundle.passages` (`flow_reader/document/passages.py`), which contains only rendered prose paragraphs, heading titles, section breadcrumbs, and stable paragraph keys — zero Typst syntax or function names can appear.
  - **Tier 2 (Pre-compile Fallback)**: For documents not yet compiled after startup, extract prose spans via `source_map.py`'s `markup_ranges` parser, stripping comments (`//`, `/* */`), code keywords (`let`, `set`, `show`, `import`, `include`, etc.), `#func(...)` identifiers, and graphic frames. Replaced atomically by Tier 1 as soon as the first `AcceptedSnapshot` lands.
- **Performance (`< 5ms` target)**:
  - Maintain a revision-cached normalized Unicode NFC + casefold in-memory passage index per project, updated incrementally only when a document's revision changes (zero disk I/O during query execution).
  - Endpoint `GET /api/home/search?q=<query>&scope=all|title|body&limit=<n>` returns project-grouped hits with section breadcrumbs, match offsets, and deep-link anchor URLs (`/d/<id>/#<anchor>`).
- **Command Palette UI**:
  - Client filters project titles synchronously (`0ms`) and merges `80ms`-debounced `AbortController`-managed `/api/home/search` body results.
  - Offers `[전체]`, `[제목 일치]`, and `[본문 일치]` filter chips, highlights matches with `--highlight` (`#F0DFAA`), and jumps directly to the matched section/paragraph anchor on selection.

### 8. Compact Dynamic Card Status Icons & Bounded Prewarm Pool
- **Server-side Prewarming**:
  - On `ReaderRuntime` startup, enqueue all auto-provisioned profiles into a `Bounded Prewarm Pool` (`max_workers` bounded to 2–3 to avoid Mac CPU/thermal spikes), prioritized by last-opened recency, and attach file watchers (`watch`).
  - Persist/reuse the last successful compiled snapshot bundle in `output/` (and coordinate with `native_pages.py` PDF snapshot readiness) so unchanged projects mount immediately as `ready` across server restarts without waiting for recompile.
- **Card UI**:
  - Remove the second-line status text (`"웹 뷰어 준비됨"`, `"문서 준비 중"`, `"상태 미확인"`) from project cards.
  - Render a compact dynamic status indicator to the left of each project title:
    - `compiling`: orbiting violet ring (`prefers-reduced-motion` falls back to a calm dashed ring).
    - `ready`: calm sage solid dot.
    - `error` / `stale`: amber/terracotta diamond with concise tooltip/accessible status description.

### 9. Pull-to-Refresh Dynamic Orbital Icon
- Remove `<button id="refresh">상태 새로고침</button>` from Web Home and `refreshButton` from `NativeHomeView.swift`.
- Add a top pull-to-refresh controller triggered at `scrollTop === 0` via:
  - Touch drag (iOS/iPadOS/mobile browsers),
  - Two-finger trackpad overscroll (macOS/desktop browsers & native scroll view), and
  - Keyboard shortcut `⌘R` (accessibility & desktop parity).
- Motion choreography:
  - Pull range `0px → 64px` with rubber-band damping reveals a compact slot under the header where the Lagrangian orbital mark draws itself 1:1 via `stroke-dashoffset`.
  - Reaching the 64px threshold emits a subtle scale pulse (and light haptic where supported).
  - Releasing triggers inventory refresh while an orbiting light beam animates along the path (`prefers-reduced-motion` uses a static active state), then smoothly collapses the slot back to `0px` on completion.

## Risks / Trade-offs

- **[Prewarming all projects on startup increases initial CPU/memory]** → Mitigated by bounding concurrent compiles to 2–3 workers, prioritizing recently viewed projects, and reusing unchanged `output/` disk snapshots on startup.
- Project settings require a direct local request and a scoped CSRF token. Proxy ingress remains read-only.
- **[Graph view performance with ~2,000 nodes / ~1,300 edges]** → Mitigated by `<canvas>` / CoreGraphics rendering, Quadtree hit-testing, cooled simulation settling, and semantic zoom label culling.
- **[Fallback prose search before compilation could leak edge-case Typst markup]** → Mitigated by reusing `source_map.py`'s `markup_ranges` tokenizer to skip code/comment/function tokens and swapping to `AcceptedSnapshot.bundle.passages` as soon as compilation finishes.
- **[Legacy DOM selector tests referencing removed `#documents-title`, `#document-search`, or `#refresh`]** → Update `selector-contract.mjs`, Web Home contract tests, and Native Home AppKit tests in lockstep so every new hook (nav icon trio, command palette, Vernier trigger, editorial popover, pull-to-refresh slot, `/graph`) has explicit contract coverage.

### Graph focus and citation labels

Both renderers retain the indexed layout. Zoom anchors the baseline point at the cursor, pinch midpoint or toolbar viewport center. At radial distance r the local lens adds strength × 135 × r / (135 + r) to the displayed distance. The inverse maps picking back to the existing quadtree. The lens strength returns to zero at the fitted overview.

At detail zoom, labels use measured text bounds and candidate positions along the rendered curves. Markers, project titles and visible block titles reserve space before citation labels. A citation with no free position remains available through the graph and its existing inspector.
