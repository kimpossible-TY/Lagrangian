## ADDED Requirements

### Requirement: Legacy preview prefix normalization
The Homepage inventory and profile presentation SHALL strip legacy `Typst always preview` prefixes from displayed document names without mutating stable profile identifiers, ports, or LaunchAgent labels.

#### Scenario: Strip legacy prefix on display
- **WHEN** a profile name starts with a case-insensitive match of `^typst[- ]always[- ]preview\s*[·:\-–]\s*`
- **THEN** the Homepage inventory projects the stripped display name (for example, `Partial Differential Equations` or `Ewald Summation`)
- **AND** the profile's `id`, `port`, `legacyPort`, and LaunchAgent `label` remain unchanged

### Requirement: Automatic Web and PDF provisioning from profiles.json
`ReaderManager` SHALL auto-provision both Web (`/d/<id>/`) and PDF (`/p/<id>/` and original PDF) viewers for every valid profile in `profiles.json`, treating `reader/config.json` `services` entries as optional per-project overrides rather than a manual allow-list.

#### Scenario: Provision a profile absent from reader/config.json
- **WHEN** a valid project profile exists in `profiles.json` and has no entry in `reader/config.json` `services`
- **THEN** `ReaderManager` automatically provisions both its Web route (`/d/<id>/`) and its PDF route (`/p/<id>/` and original PDF)
- **AND** `HomeInventory` exposes both variants to the Homepage

#### Scenario: Apply optional overrides from reader/config.json
- **WHEN** `reader/config.json` provides an override entry for a profile (such as `semanticCanvases`, `extraFonts`, or `defaultViewer`)
- **THEN** `ReaderManager` merges those overrides onto the auto-provisioned profile without suppressing other profiles from `profiles.json`

### Requirement: Project Settings editorial popover and local mutation API
Web Viewer Home SHALL present per-project settings in a borderless 3-zone editorial floating card (inline rename, full-width `PDF` launch row, and `기본 뷰어 [Web | PDF]` sliding capsule) backed by `POST /api/home/projects/<id>` on direct, unforwarded local loopback under exact `Host`, `Origin`, and CSRF protection, separate from OAuth management authority. Visible UI SHALL use the bespoke `∫≡` Folio icon and `PDF` label and SHALL NOT display `"Paged Viewer"` or `"Paged Reader"`.

#### Scenario: Rename or change default viewer on the Mac
- **WHEN** a Homepage project settings session on direct `admin` loopback sends `POST /api/home/projects/<id>` with exact matching `Host`, exact matching `Origin`, `Content-Type: application/json`, bounded `Content-Length`, and a valid `X-Reader-CSRF` token
- **THEN** the server persists the updated display name (with legacy prefix stripped) and/or `defaultViewer` (`"html"` or `"pdf"`) without restarting Reader services
- **AND** `HomeInventory` and search results immediately reflect the updated name and primary viewer destination
- **AND** native selection preserves metadata saved from the Web and subsequent inventory observations pick up changes from macOS without rebinding mounted services
- **AND** the project settings session grants project metadata authority and the current account-level checks govern OAuth operations

#### Scenario: Access projects over Tailscale
- **WHEN** a visitor opens the Homepage over the read-only HTTPS proxy
- **THEN** project names, default viewer choices and PDF actions remain available to view, and the name and viewer controls are disabled
- **AND** the server denies project settings sessions and updates with 403
- **AND** both Web and PDF destinations remain available when a project has both variants

#### Scenario: Reject untrusted or cross-site project mutations
- **WHEN** `POST /api/home/projects/<id>` has a mismatched `Host`, missing or mismatched `Origin`, non-JSON `Content-Type`, missing/invalid `X-Reader-CSRF`, or unknown profile ID
- **THEN** the server rejects the request (`421`, `403`, `415`, `400`, or `404` accordingly) and leaves persisted profiles unchanged

#### Scenario: Present editorial popover and PDF terminology
- **WHEN** the user opens a card's Project Settings popover via the Vernier/Phase Slider trigger
- **THEN** the borderless 3-zone card displays (1) seamless borderless inline rename with edit hint and violet focus underline, (2) a full-width `[∫≡] PDF ↗` launch row, and (3) a `기본 뷰어` row with a `Web | PDF` sliding capsule
- **AND** no visible Homepage label, tooltip, or ARIA name contains `"Paged Viewer"` or `"Paged Reader"`

### Requirement: Bespoke 24×24 Homepage icon language and minimal header chrome
Web Viewer Home SHALL remove the `내 문서` heading and fixed inline search box, align a top-right navigation icon trio (`[검색]`, `[그래프 뷰]`, `[앱 설정]`) with card Vernier triggers, and use bespoke 24×24 (`1.5px` round stroke) SVG icons matching the Orbital Dial.

#### Scenario: Render minimal header and bespoke icons
- **WHEN** Web Viewer Home loads
- **THEN** no `내 문서` heading or persistent inline search input is rendered in the document list header
- **AND** the top-right header renders `[검색]`, `[그래프 뷰]` (Constellation Graph), and `[앱 설정]` (Orbital Dial) aligned vertically with each card's Vernier/Phase Slider trigger
- **AND** each decorative SVG uses a 24×24 viewBox, `1.5px` stroke grammar, `aria-hidden="true"`, and meets WCAG AA contrast in Light and Dark themes

### Requirement: Compact dynamic card status icons and bounded background prewarm pool
Web Viewer Home SHALL replace multi-line card status text with a compact left-of-title dynamic status icon, while `ReaderRuntime` SHALL prewarm all auto-provisioned projects through a bounded background worker pool with disk snapshot reuse.

#### Scenario: Prewarm projects with bounded concurrency and snapshot reuse
- **WHEN** `ReaderRuntime` starts with multiple profiles in `profiles.json`
- **THEN** projects with unchanged cached snapshot bundles in `output/` mount immediately as `ready` without waiting for recompile
- **AND** remaining projects compile in a bounded background worker pool (2–3 concurrent workers, prioritized by recent access) with file watchers attached

#### Scenario: Display compact dynamic status icon on each card
- **WHEN** a project card renders in `compiling`, `ready`, or `error`/`stale` state
- **THEN** no second-line verbose status text (`"웹 뷰어 준비됨"`, `"문서 준비 중"`, `"상태 미확인"`) is rendered
- **AND** a compact icon appears to the left of the title: an orbiting violet ring for `compiling` (static dashed ring under `prefers-reduced-motion`), a calm sage dot for `ready`, and an amber diamond with an accessible tooltip/label for `error`/`stale`

### Requirement: Top pull-to-refresh dynamic orbital gesture
Web Viewer Home SHALL remove the bottom `상태 새로고침` button and provide a top pull-to-refresh gesture with an orbital draw-in icon supporting touch drag, trackpad overscroll, and `⌘R`.

#### Scenario: Trigger pull-to-refresh from top of scroll
- **WHEN** the user pulls down at `scrollTop === 0` via touch drag or trackpad overscroll across `0px → 64px` (or presses `⌘R`)
- **THEN** no bottom `상태 새로고침` button exists in the DOM
- **AND** the orbital icon draws in 1:1 via `stroke-dashoffset` up to the 64px threshold, pulses upon reaching threshold, animates an orbiting beam while refreshing inventory (respecting `prefers-reduced-motion`), and smoothly collapses to `0px` on completion
- **AND** a cancelled gesture resets the indicator without refreshing inventory
