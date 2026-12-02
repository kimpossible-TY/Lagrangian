# Proposal

## Why

The current Lagrangian Homepage (Web Viewer Home and macOS Native Home) has accumulated structural and UX friction across nine areas:

1. Legacy `Typst always preview · ` prefixes still leak into displayed project titles from migrated profiles.
2. Only manually registered entries in `reader/config.json` receive both Web (`/d/<id>/`) and PDF (`/p/<id>/`) viewers, leaving all other projects in `profiles.json` without HTML/PDF dual-viewer access.
3. Project actions lack a cohesive editorial settings popover for inline renaming, direct `PDF` launch, and per-project default viewer selection across both local loopback and Tailscale HTTPS ingress, and visible UI still leaks "Paged Viewer" / "Paged Reader" phrasing.
4. Card menus rely on generic `⋯` triggers and lack a unified bespoke icon language aligned with the header Orbital Dial.
5. Cross-document and intra-document mathematical structure (`@label` and `#project-ref` citations across equations, theorems, lemmas, definitions, and propositions) has no visual exploration view.
6. The `내 문서` heading and persistent inline search input crowd the library canvas instead of letting documents start cleanly below the header.
7. Search is limited to client-side document titles and cannot search mathematical prose without leaking raw Typst syntax (`#let`, `#set`, `#show`, `#import`, function identifiers).
8. Verbose per-card status text lines inflate card height, and documents wait for on-demand compilation instead of being prewarmed by the always-on Mac server.
9. A bottom `상태 새로고침` text button adds chrome clutter instead of a native top pull-to-refresh gesture with keyboard continuity.

## What Changes

- **Legacy prefix stripping**: Automatically strip `^typst[- ]always[- ]preview\s*[·:\-–]\s*` (case-insensitive) in profile normalization (`Profiles.swift`) and Homepage presentation (`homepage.py`) without mutating profile IDs, ports, or LaunchAgent labels.
- **Single-source-of-truth Web + PDF auto-provisioning**: Derive Web (`/d/<id>/`) and PDF (`/p/<id>/` & original PDF) routes automatically for every profile in `profiles.json` inside `ReaderManager`; treat `reader/config.json` `services` entries as optional per-project overrides (`semanticCanvases`, `extraFonts`, `defaultViewer`, etc.).
- **Editorial Project Settings popover & dual-ingress mutation guard**: Replace legacy card menus with a borderless 3-zone editorial floating card (seamless inline rename, full-width `[∫≡] PDF ↗` launch row, `기본 뷰어 [Web | PDF]` sliding capsule). Allow `POST /api/home/projects/<id>` on both local loopback (`admin`) and Tailscale HTTPS (`proxy`) ingress under exact `Host` + exact `Origin` + `application/json` + `X-Reader-CSRF` session token validation, strictly separated from local-only OAuth/account management authority. Eliminate "Paged Viewer" / "Paged Reader" from all visible UI in favor of the `∫≡` Folio icon + `PDF`.
- **Bespoke 24×24 (`1.5px` stroke) icon system**: Introduce shared Web SVG and macOS `CGContext` icons matching the Orbital Dial aesthetic: Calibrated Vernier / Phase Slider (replacing `⋯`), Editorial Mathematical Folio (`∫≡` + `PDF`), and Constellation Graph beside the Orbital Dial.
- **Math-Block & Mention Constellation Graph View (`/graph` & native mode)**: Add `GET /api/home/graph` (`HomeGraphIndex`) and a high-FPS `<canvas>` / CoreGraphics interactive graph where `Area` = project hull, `Node` = labeled math block/equation sized by `inDegree`, and `Edge` = internal `@label` + cross-area `#project-ref` citations, with `[전체 블록]` / `[고립 블록 숨김]` / `[프로젝트 간 인용 강조]` filters, semantic zoom, and a detail inspector with deep links.
- **Minimal header & top-right icon trio**: Remove the `내 문서` heading and persistent inline search input; align `[검색]`, `[그래프 뷰]`, and `[앱 설정]` in the top-right nav bar on the same vertical axis as card Vernier triggers, with `/`, `⌘K`, and `⌘F` search shortcuts.
- **Fast title + prose-only body search (`GET /api/home/search`)**: Add `HomeSearchIndex` backed primarily by `AcceptedSnapshot.bundle.passages` (100% Typst-function-free) with a `markup_ranges` prose-only fallback for uncompiled documents, served from an in-memory NFC+casefold normalized index (`< 5ms`) into a grouped command palette with section breadcrumbs, gold highlights, and deep-link navigation.
- **Compact dynamic card status icons & bounded prewarm pool**: Replace verbose card status copy with left-of-title dynamic icons (preparing orbital ring with `prefers-reduced-motion` fallback, ready sage dot, error/stale amber diamond + tooltip) and add a server-side bounded background prewarm pool (2–3 concurrent workers, recency priority, `watch` attachment, `output/` disk snapshot reuse).
- **Top pull-to-refresh dynamic orbital icon**: Remove the bottom `상태 새로고침` button on Web and macOS Native Home; introduce a top pull-to-refresh controller supporting touch drag, trackpad two-finger overscroll, and `⌘R`, driving a 1:1 `stroke-dashoffset` orbital draw-in (`0px → 64px`), threshold pulse, and orbiting beam refresh animation.

## Capabilities

### New Capabilities

- `homepage-search-graph`: Prose-only full-text search index (`GET /api/home/search`, grouped command palette, deep-link jump) and Math-Block & Mention Constellation Graph View (`/graph`, `GET /api/home/graph`, and native Home graph mode).

### Modified Capabilities

- `reader-architecture`: Legacy title prefix normalization, automatic Web + PDF provisioning from `profiles.json` with optional `config.json` overrides, dual-ingress CSRF-guarded project settings mutation (`POST /api/home/projects/<id>`), bespoke 24×24 icon language and `PDF` naming, minimal Web Home header/card chrome, bounded background prewarm pool with disk snapshot reuse, and pull-to-refresh orbital gesture.
- `flow-macos-app`: Legacy title prefix normalization in `Profiles.swift`, native Home chrome simplification (`내 문서`, inline search, and bottom `상태 새로고침` removal), bespoke `CGContext` icon parity, compact dynamic card status indicators, unified search overlay, native graph mode, and pull-to-refresh / `⌘R` refresh continuity.

## Impact

- **Backend (`tools/flow-reader/flow_reader/`)**: `services/manager.py`, `services/homepage.py`, `server/home.py`, `server/routing.py`, `server/cli.py`, `server/state.py`, `server/native_pages.py`, plus new `HomeSearchIndex` and `HomeGraphIndex` modules.
- **Web Home (`tools/flow-reader/web/home/`)**: `index.html`, `home.css`, `home.js`, new graph view assets and `web/home-assets.json` manifest entries.
- **macOS Native App (`apps/macos/`)**: `Profiles.swift`, `NativeBrandMark.swift`, `NativeHomeView.swift`, `ProjectService.swift`, and supporting search/graph views.
- **Tests & Docs**: Contract tests in `tools/flow-reader/tests/` and isolated Swift/AppKit tests; canonical Typst documentation in `docs/tinymist/` and `docs/tinymist/dev/` (with generated Markdown updated via `node scripts/link-docs.mjs`, never edited directly).

## Non-goals

- Mutating stable profile `id`, `port`, or LaunchAgent `label` values during legacy prefix cleanup.
- Relaxing local-only OAuth/account management authority (`eligible` / `X-Reader-Host-Capability`) for `/api/home/account` or OAuth sessions on Tailscale proxy ingress.
- Compiling or deploying the Rust engine locally, installing or restarting the user's live `Lagrangian.app` or LaunchAgents, or modifying release metadata.
