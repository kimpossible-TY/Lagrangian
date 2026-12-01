# Tasks

## 1. Profile Normalization, Auto-Provisioning & Project Settings API

- [ ] 1.1 Strip legacy `^typst[- ]always[- ]preview\s*[·:\-–]\s*` prefixes (case-insensitive) in `apps/macos/Profiles.swift` normalization and `tools/flow-reader/flow_reader/services/homepage.py` presentation without mutating profile `id`, `port`, or LaunchAgent `label`.
- [ ] 1.2 Refactor `ReaderManager.profiles()` (`tools/flow-reader/flow_reader/services/manager.py`) to auto-provision Web (`/d/<id>/`) and PDF (`/p/<id>/` & original PDF) for every profile in `profiles.json`, treating `reader/config.json` `services` entries as optional per-project overrides (`semanticCanvases`, `extraFonts`, `defaultViewer`).
- [ ] 1.3 Add `POST /api/home/projects/<id>` in `tools/flow-reader/flow_reader/server/home.py` supporting inline rename and `defaultViewer` (`"html"` | `"pdf"`) persistence without service restart, enabled on both `admin` loopback and `proxy` Tailscale HTTPS ingress under exact `Host`, exact `Origin`, `application/json`, and `X-Reader-CSRF` guards while keeping `/api/home/account` and OAuth management authority strictly local-only.
- [ ] 1.4 Add unit and HTTP contract tests covering prefix stripping, auto-provisioning with/without `config.json` overrides, and dual-ingress CSRF + Origin/Host enforcement for `POST /api/home/projects/<id>`.

## 2. Bounded Prewarm Pool & Disk Snapshot Reuse

- [ ] 2.1 Implement a bounded background prewarm worker pool (2–3 concurrent workers, recency-prioritized) in `ReaderRuntime` (`tools/flow-reader/flow_reader/server/cli.py` & `state.py`) that compiles all auto-provisioned projects and attaches file watchers on startup.
- [ ] 2.2 Reuse unchanged persisted snapshot bundles from `output/` (and coordinate PDF readiness with `native_pages.py`) on server restart so unmodified projects mount immediately as `ready`.
- [ ] 2.3 Add tests verifying bounded concurrency, recency ordering, disk snapshot reuse on restart, and status transitions (`compiling` -> `ready` / `error`).

## 3. Prose-Only Search Index & Math-Block Graph Index

- [ ] 3.1 Implement `HomeSearchIndex` and `GET /api/home/search`: index `AcceptedSnapshot.bundle.passages` (Tier 1, 100% Typst-function-free) with `source_map.py` `markup_ranges` prose-only fallback (Tier 2) in an incremental in-memory Unicode NFC + casefold token/trigram index (`< 5ms` query latency) returning project-grouped results with section breadcrumbs and deep-link anchors.
- [ ] 3.2 Implement `HomeGraphIndex` and `GET /api/home/graph`: collect project `areas`, labeled math-block/equation `nodes` (filtering internal `mannot` / `flow-native-annotation-*` / `mannot-scope-*` tags, enriching from `cross_project_refs.py`, with uncompiled `<label>` fallback and `inDegree` counts), and directed `@label` (internal) + `#project-ref` (cross-area) `edges`.
- [ ] 3.3 Add unit and API tests verifying Typst function/keyword exclusion in search, `< 5ms` warm index query performance, and accurate internal/cross-project graph extraction.

## 4. Web Home Chrome, Bespoke Icons, Editorial Popover & Pull-to-Refresh

- [ ] 4.1 Update `tools/flow-reader/web/home/index.html`, `home.css`, and `home.js` to remove `내 문서`, the fixed inline search input, verbose card status text lines, and the bottom `상태 새로고침` button; add the top-right `[검색] · [그래프 뷰] · [앱 설정]` icon trio aligned with card Vernier controls.
- [ ] 4.2 Author bespoke 24×24 (`1.5px` round stroke) SVG icons: Calibrated Vernier / Phase Slider (replacing `⋯`), `∫≡` Folio `PDF` icon, and Constellation Graph icon; remove all visible `"Paged Viewer"` / `"Paged Reader"` copy in favor of `∫≡` + `PDF`.
- [ ] 4.3 Implement the borderless 3-zone editorial Project Settings popover (seamless inline rename, full-width `[∫≡] PDF ↗` row, `기본 뷰어 [Web | PDF]` sliding capsule) wired to `POST /api/home/projects/<id>` with CSRF session handling.
- [ ] 4.4 Implement left-of-title compact dynamic card status icons (`compiling` orbital ring with `prefers-reduced-motion` fallback, `ready` sage dot, `error`/`stale` amber diamond + tooltip) and the top pull-to-refresh controller (touch drag, trackpad overscroll, `⌘R`, 1:1 `stroke-dashoffset` draw-in over `0px → 64px`, threshold pulse, orbiting beam refresh).

## 5. Web Command Palette Search & Constellation Graph View

- [ ] 5.1 Implement the unified search command palette (`/`, `⌘K`, `⌘F`, top-right search button) with 0ms client title matching, `80ms` debounced `AbortController` `/api/home/search` merging, `[전체]` / `[제목 일치]` / `[본문 일치]` filter chips, section breadcrumbs, `--highlight` match spans, and section/paragraph deep-link navigation.
- [ ] 5.2 Implement `/graph` (registered in `web/home-assets.json` and `handler_for_home` / `routing.py`) using HTML5 `<canvas>` + Quadtree hit-testing, two-tier cluster physics, padded project hulls, `inDegree`-scaled math nodes, internal hairline and cross-area violet curved edges, `[전체 블록]` / `[고립 블록 숨김]` / `[프로젝트 간 인용 강조]` filter chips, semantic zoom, `← 문서 목록` navigation, and detail inspector with deep links.

## 6. macOS Native Home Parity

- [ ] 6.1 Add bespoke `CGContext` renderers in `apps/macos/NativeBrandMark.swift` for the Vernier/Phase Slider, `∫≡` Folio `PDF`, and Constellation Graph icons matching the 24×24 `1.5px` stroke spec.
- [ ] 6.2 Update `apps/macos/NativeHomeView.swift` and `ProjectService.swift` to remove `내 문서`, inline search, verbose status lines, and bottom `refreshButton`; add the top-right icon trio, compact dynamic card status icons, editorial Project Settings / `PDF` terminology, unified search overlay, native graph mode, and pull-to-refresh + `⌘R` continuity.
- [ ] 6.3 Update isolated Swift/AppKit offscreen tests for the redesigned Native Home layout, icons, prefix normalization, search, graph mode, and refresh behavior.

## 7. Verification & Documentation

- [ ] 7.1 Update Web contract tests (`selector-contract.mjs`, `test_homepage.py`, `test_home_account.mjs`, `test_home_hover_contrast.mjs`) and run `yarn test:readers`, `yarn lint:readers`, and `yarn flow:test`.
- [ ] 7.2 Update canonical Typst documentation in `docs/tinymist/` and `docs/tinymist/dev/` and regenerate linked Markdown via `node scripts/link-docs.mjs`.
- [ ] 7.3 Run `openspec validate redesign-homepage-ux --strict` and verify all scenarios are covered.
