## Context

The Web Home's library prioritizes opening a document, with search and settings separate from operational details. Native Home must project the same IA through AppKit without duplicating service lifecycle policy. Existing public `settingsWindow`, `isSettingsPresented`, `fields`, `controls`, `brandMark`, `status` and `picker` remain available to Reader and fixture clients.

## Goals / Non-Goals

Provide a 760×620 default resizable Home, 520×440 minimum, searchable document cards and a bounded Settings sheet. Preserve cream, dark and high-contrast palettes, native menu-bar behavior and isolated test operations. Do not change engines, delivery, Web source, profile schema or live installations.

## Decisions

### Library composition and geometry

`NativeHomeView` owns a 56pt header below the window content layout guide, a full-width scroll view and a centered column of at most 880pt with 24pt padding (20pt compact). The hidden-title window has transparent titlebar, no separator and a resizable mask. Inline feedback never changes the window frame. Branding is a 32×30 mark and 17pt semibold label. Header buttons are standard `프로젝트 추가` with plus and `설정`; appearance belongs only in Settings.

The section contains `내 문서` at 22pt semibold, a muted monospaced-digit count, and an NSSearchField of at most 320pt. Search filters titles immediately, announces M / N, has an ordinary clear control, and never takes initial focus. Empty inventory and zero search results have distinct messages and actions.

### Cards, identity and input

Cards are retained by profile ID, separated by 12pt. Each has a 14pt radius, panel fill, rule border, subtle shadow, and a separate 2.5pt active accent. Two sibling buttons implement open and a 40×40 overflow target with 8pt radius. Titles wrap to three lines, carry name/entry tooltips, and show muted folder/entry disambiguation only for exact duplicate names. Focus uses AppKit's independent focus ring. Status uses filled circle/accent, hollow square/secondary ink, hollow circle/secondary ink, and filled warning triangle/error. Existing accent/panel contrast must remain at least 4.5:1 in light/dark and high contrast.

The same card-scoped menu serves overflow and right click. Every menu command captures an explicit Profile value and is revalidated against current inventory. Native/offline open, web open (only running and permitted), per-project start/stop/restart, always-available copy, editor consent/disconnect, project settings and exact project logs cannot target an unrelated active project. Offline open uses the captured profile's recovery namespace directly, preserves active selection and never enters live Read or service resolution. Initialize the offline Reader's chrome, then apply app appearance before yielding to its queued saved-document listing. Menu open highlights overflow and dismissal restores its focus. Actions requiring project selection and continuation use the existing serialized session mutation worker; conflicting clicks are rejected while busy.

Tab order is header, search, visible card primary/overflow pairs and refresh. Up/down moves card focus without opening, left/right switches sibling buttons, Return/Space opens the focused control, Command-O opens the focused card or active project, Command-F focuses search, Command-R refreshes, and Escape clears search or returns to the list. Existing Command-0/comma/W/Q and status-bar selectors survive.

### Status and refresh

Banner precedence is error, busy, copy confirmation, empty inventory, search-empty, normal. Controlled Korean messages never expose diagnostic details, URLs or root paths. Project errors include the captured failed name and bind logs to that Profile, even after other selection. Global failures retain a safe fallback. Copy uses the existing injectable/isolated pasteboard, a two-second confirmation and VoiceOver announcement. Reduced Motion suppresses the spinner while static ellipsis remains. Refresh reads all project PIDs on a serial utility queue, updates counts/time and refreshes the session; keyed views preserve keyboard focus and scroll offset.

### Settings ownership

The sheet has fixed top heading/Close and bottom Save/Close bars around `settings.scrollView`, sized to fit even the minimum Home. App settings contain immediate `화면 모드` (system/light/dark) and login-at-start (disabled isolated). Appearance uses injected UserDefaults key `LagrangianAppearanceMode`, a separate per-home isolated defaults domain, and updates NSApp plus current Home/Settings/Reader/offline windows. It does not mutate profiles.json and survives Escape.

Project settings contain the existing picker, seven fields and root browser. Closing/Escape restores unsaved fields; save uses existing validation/recovery. No profiles leaves a Korean explanation and disabled project inputs while app settings remain usable. Collapsible service details expose running/total counts, last check time, reveal-settings and guide actions.

## Risks / Trade-offs

AppKit automatic field editors differ from button focus; tests inspect actual first responder and use offscreen events. Manual library layout keeps the scrollbar at the window edge while avoiding view replacement. Asynchronous inventory observations use explicit profiles and current ID intersection. Existing Reader-specific rendering appearance remains Reader-owned; app appearance updates native window chrome.

## Verification and acceptance mapping

All cases are owned and executed by this CLI session against the final source build, using offscreen AppKit, with no interactive desktop evidence claimed.

| Case | Action and expected outcome | Evidence |
| --- | --- | --- |
| H1 | Resize default/minimum/wide Home; safe header, centered column, no header appearance | FlowAppTests library layout |
| H2 | Type/clear search; total/filtered counts, Korean empty separation | FlowAppTests library search |
| H3 | Open non-active card and invoke its copy/log/settings/service actions; exact profile and consent | FlowAppTests card actions + existing lifecycle/consent suites |
| H4 | Fail project, switch selection, invoke banner logs; original project log | FlowAppTests library failure |
| H5 | Refresh while focused/scrolled; same controls and offset, no main-thread PID work | FlowAppTests library refresh |
| S1 | Open Settings without profiles, apply appearance, close/reopen; persisted defaults, unchanged profile bytes | FlowAppTests library settings |
| S2 | Scroll minimum-size Settings, edit/save/discard; fixed bars and existing validation | FlowAppTests separated settings |
| R1 | Load/prepare/fail/isolated/copy; truthful status and dynamic template identity | ReadingSessionTests + identity integration |
| R2 | Preserve cream, capsule, review and fixture isolation | Existing targeted unittest suites |
| R3 | Invoke offline from a non-active card; enable and open its actual saved-menu entry, then open another profile's empty namespace; preserve active selection, prohibited activation and zero visible windows | FeatureWiringUI.test_native_home_offline_profile_isolation |

Run strict OpenSpec validation and the requested unittest suites, whose Swift fixtures compile for arm64 macOS 13 with warnings as errors. The UI/integration modules expand the requested OR-separated unittest `-k` names so these commands execute the selected tests. Integration fixtures use a temporary directory on DevSSD and existing read-only compiler/runtime inputs. The recovery owner rejects symlink ancestors; Foundation can standardize an existing `/private/var` temporary directory back to the `/var` symlink, so resolving the initial path alone is insufficient. No generated artifacts belong in the checkout. Physical screen/VoiceOver delivery is outside the explicitly headless scope; announcement payload and UI bindings are checked offscreen.
