## ADDED Requirements

### Requirement: Native legacy prefix normalization
`Profiles.swift` SHALL automatically strip legacy `^typst[- ]always[- ]preview\s*[·:\-–]\s*` prefixes (case-insensitive) from profile names on load/save normalization without altering profile `id`, `port`, or LaunchAgent `label`.

#### Scenario: Normalize migrated profiles on load
- **WHEN** `Profiles.swift` loads a `profiles.json` containing `"Typst always preview · Partial Differential Equations"`
- **THEN** the normalized display name becomes `"Partial Differential Equations"`
- **AND** the profile's `id`, `port`, and LaunchAgent `label` remain untouched

### Requirement: Native Home minimal chrome, bespoke icons, and PDF terminology
Native Home (`NativeHomeView.swift` and `NativeBrandMark.swift`) SHALL align with Web Viewer Home by removing the `내 문서` heading, fixed inline `NSSearchField`, verbose card status lines, and bottom `refreshButton`, adopting the bespoke 24×24 (`1.5px` stroke) `CGContext` icon language and `PDF` naming.

#### Scenario: Render Native Home header and card controls
- **WHEN** Native Home opens
- **THEN** the top-right header displays `[검색]`, `[그래프 뷰]` (Constellation Graph), and `[앱 설정]` (Orbital Dial) aligned with each card's Vernier/Phase Slider trigger
- **AND** each card displays a compact left-of-title dynamic status indicator (preparing orbital ring respecting Reduced Motion, ready sage dot, error amber diamond) without verbose status text lines
- **AND** Project Settings and viewer launch UI use the `∫≡` Folio icon + `PDF` label and never display `"Paged Viewer"` or `"Paged Reader"`

### Requirement: Native Home unified search, graph mode, and pull-to-refresh continuity
Native Home SHALL support the unified search overlay (`⌘K` / `⌘F` / header Search icon), in-window Constellation Graph mode (header Graph icon with `← 문서 목록` return), and top pull-to-refresh (trackpad overscroll + `⌘R`) with stable focus and scroll continuity.

#### Scenario: Refresh Native Home without bottom button
- **WHEN** the user overscrolls at the top of the Native Home scroll view or presses `⌘R`
- **THEN** no bottom `상태 새로고침` button is shown
- **AND** the top orbital pull-to-refresh indicator animates during asynchronous refresh while preserving card identity, keyboard focus, and scroll position
