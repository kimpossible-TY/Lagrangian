## Context

The Web Home's library prioritizes opening a document, with search and settings separate from operational details. Native Home must project the same IA through AppKit without duplicating service lifecycle policy. Existing public `settingsWindow`, `isSettingsPresented`, `fields`, `controls`, `brandMark`, `status` and `picker` remain available to Reader and fixture clients.

## Goals / Non-Goals

Provide a 760×620 default resizable Home, 520×440 minimum, searchable document cards and a bounded Settings sheet. Preserve cream, dark and high-contrast palettes, native menu-bar behavior and isolated test operations. Do not change engines, delivery, Web source, profile schema or live installations.

## Decisions

### Alternatives Evaluated

For the library, retain a manual keyed `NSStackView` inside `NativeHomeView`. The current inventory is small and cards need persistent sibling controls, exact keyboard focus and scroll continuity. `NSCollectionView` would add item reuse and focus restoration machinery without a current virtualization requirement. SwiftUI would introduce a second state and responder bridge alongside the existing AppKit Reader and public controls. Reconsider collection virtualization if measured inventory size warrants it; profile IDs remain the identity contract.

For Settings, use a bounded scrollable modal sheet with fixed header/footer. A separate window would allow ambiguous simultaneous project edits and require additional selection coordination. A popover would dismiss too easily during seven-field editing and root browsing. The sheet keeps Save/Close visible at minimum Home size and reuses the existing project validation and recovery owner.

### Library composition and geometry

`NativeHomeView` owns a 56pt header below the window content layout guide, a full-width scroll view and a centered column of at most 880pt with 24pt padding (20pt compact). The hidden-title window has transparent titlebar, no separator and a resizable mask. Inline feedback never changes the window frame. Branding is a 32×30 mark and 17pt semibold label. Header buttons are standard `프로젝트 추가` with plus and `설정`; appearance belongs only in Settings.

The section contains `내 문서` at 22pt semibold, a muted monospaced-digit count, and an NSSearchField of at most 320pt. Search filters titles immediately, announces M / N, has an ordinary clear control, and never takes initial focus. Empty inventory and zero search results have distinct messages and actions.

### Cards, identity and input

Cards are retained by profile ID, separated by 12pt. Each has a 14pt radius, panel fill, rule border, subtle shadow, and a separate 2.5pt active accent. Two sibling buttons implement open and a 40×40 overflow target with 8pt radius. Titles wrap to three lines, carry name/entry tooltips, and show muted folder/entry disambiguation only for exact duplicate names. Focus uses AppKit's independent focus ring. The state cues match the [card specification](specs/flow-macos-app/spec.md#requirement-stable-accessible-document-cards):

| Card state | Symbol | Color token | Meaning |
| --- | --- | --- | --- |
| Running | Filled circle (`circle.fill`) | `accent` | Observed running service |
| Stopped | Hollow square (`square`) | `secondaryInk` | No running service observed |
| Preparing | Hollow circle (`circle`) | `secondaryInk` | Current read/preparation or mutation pending |
| Failed | Filled warning triangle (`exclamationmark.triangle.fill`) | `error` | Captured project operation failed |

Running accent against panel remains at least 4.5:1 in light/dark and high contrast; shape and accessible state text convey status independently of color.

The same card-scoped menu serves overflow and right click. Every menu command captures an explicit Profile value and is revalidated against current inventory. Native/offline open, web open (only running and permitted), per-project start/stop/restart, always-available copy, editor consent/disconnect, project settings and exact project logs cannot target an unrelated active project. Offline open uses the captured profile's recovery namespace directly, preserves active selection and never enters live Read or service resolution. Initialize the offline Reader's chrome, then apply app appearance before yielding to its queued saved-document listing. Menu open highlights overflow and dismissal restores its focus. Actions requiring project selection and continuation use the existing serialized session mutation worker; conflicting clicks are rejected while busy.

Tab order is header, search, visible card primary/overflow pairs and refresh. Up/down moves card focus without opening, left/right switches sibling buttons, Return/Space opens the focused control, Command-O opens the focused card or active project, Command-F focuses Home search, Command-R refreshes, and Escape clears search or returns to the list. When a live/offline Reader is key, Command-F dispatches `performTextFinderAction(_:)` through the responder chain with an `NSMenuItem` tagged `NSTextFinder.Action.showFindInterface.rawValue`. `NativeReaderTextView`/`NativeReaderHostWindow` retain find ownership. Existing Command-0/comma/W/Q and status-bar selectors survive.

### Status and refresh

Banner precedence is error, busy, copy confirmation, empty inventory, search-empty, normal. Controlled Korean messages never expose diagnostic details, URLs or root paths. `FlowApp.failedProfile` retains the captured failed name and log target across selection and passive observations until a new project operation starts. If selecting inactive B fails to persist, `mutate` reports the captured B failure without marking previously active A failed; persisted selection stays A. Global failures retain a safe fallback. Copy uses the existing injectable/isolated pasteboard, a two-second confirmation and VoiceOver announcement. Reduced Motion suppresses the spinner while static ellipsis remains.

`FlowApp` owns inventory observation ordering, separate from session request generations. Every storage mutation (including add, selection and save), start/stop/restart and completed preparation invalidates `inventoryGeneration`; storage completion invalidates it again so an observation made during the write cannot become authoritative afterward. Each scan captures its generation and profile values, then reads PIDs on `inventoryWorker`, a serial utility queue. Its main-thread completion discards results from an earlier generation, including counts, card states and timestamp, and starts a fresh scan. A refresh during an active scan sets `pendingInventoryRefresh`; completion consumes that flag for one coalesced follow-up rather than dropping the request or launching concurrent scans. Only accepted observations update counts/time and refresh the session. Keyed views preserve keyboard focus and scroll offset. On cancellation or profile switch, `render` clears obsolete `.preparing` cards to their last observed running/stopped state; the next accepted inventory reconciles those observations.

### Settings ownership

The sheet has fixed top heading/Close and bottom Save/Close bars around `settings.scrollView`, sized to fit even the minimum Home. App settings contain immediate `화면 모드` (system/light/dark) and login-at-start (disabled isolated). Appearance uses injected UserDefaults key `LagrangianAppearanceMode` and a separate per-home isolated defaults domain. `FlowApp.applyAppearanceMode` updates NSApp and Home/Settings chrome. For Reader/offline windows, `applyReaderAppearanceMode` initializes chrome and calls the Reader's own `hostWindow.selectAutomaticTheme()`, `selectLightTheme()` or `selectDarkTheme()`. `NativeReaderHostWindow` owns `selectedThemeIndex` (automatic 2, light 0, dark 1), resolved text appearance and `syncWindowAppearance`; app settings never write Reader window appearance directly. Newly composed Readers adopt the current app setting. Explicit Reader Aa picks then remain authoritative for that window across state updates and opening another Reader, until the next app Settings appearance action reapplies the app choice to all open Readers. Appearance does not mutate profiles.json and survives Escape.

Project settings preserve the profile picker, all seven fields (`name`, `root`, `entry`, `fonts`, `packages`, `port`, `publicURL`) and the root directory browser (`browseRoot`). `FlowApp.editedProfile` collects values and `ProjectService.updateProfile` validates before stopping any running service, persists only accepted settings and recovers the prior service/settings on failure. Closing/Escape restores unsaved fields through `syncFieldsFromActive`; successful save adopts the returned Settings. See the [validation, recovery and save/discard contract](specs/flow-macos-app/spec.md#scenario-save-or-discard-project-settings), [accepted asynchronous operation contract](../../specs/flow-macos-app/spec.md#requirement-native-status-follows-asynchronous-operations), and scoped [ownership guidance](../../../apps/macos/AGENTS.md). No profiles leaves a Korean explanation and disabled project inputs while app settings remain usable. Collapsible service details expose running/total counts, last check time, reveal-settings and guide actions.

### Offline and lifecycle boundaries

`FlowApp.openOfflineLibrary(for:)` uses the captured card Profile directly. `AppEnvironment.nativeRecoveryRoot(for:)` derives its isolated recovery namespace from profile/root/entry ownership; `NativeReaderRecoveryStore` and `NativeReaderOfflineStorage` list and restore only identity-validated saved snapshots there. Offline opening preserves active selection and never calls `ReadingSessionController.read`, service start or manager resolution. `NativeReaderWindowController.openOfflineLibrary` initializes chrome and queues the saved-document listing; FlowApp applies the app theme before that listing runs. Fixtures use temporary homes, prohibited activation and hidden windows, and cannot mutate live services or the system clipboard.

Live Read instead delegates validation, cancellation, progress and stale-callback rejection to `ReadingSessionController`; `FlowApp.readNative` composes the native window. `NativeReaderManagedResolver` resolves the exact managed root/entry service, while `NativeReaderManagedClient` owns document/assets/action transport and scoped editor leases. `FlowApp.connectEditor` gathers explicit editor consent before composing that client; the Reader retains action validation and lease revocation. `ProjectService` owns profile creation, selection persistence, validation and update recovery. `ReadingSessionController.performMutation` executes its concrete storage/service closures on the same serialized mutation worker as service control, then returns accepted results to FlowApp on the main thread. Home handlers gather captured inputs and never duplicate these policies. See the [architecture source map](../../../docs/tinymist/dev/reader-architecture.typ).

### Preserved acceptance concepts

Dynamic template identity means the icon-only status item uses `NativeBrandMark.statusImage(phase:)`, an `NSImage` with `isTemplate == true` so AppKit supplies the system tint. Its path cues and accessibility label follow the current session/service phase (busy, completed/running, offline, failed or held); Home uses the same dynamic brand phase. The selection/review capsule is the Reader-owned contextual action surface bound to the accepted document identity and current selection ticket; Home must preserve its guarded copy/source/chat/review actions. Local review marks are Reader-local annotations tied to document/selection identity, not source edits or service writes. These concepts retain their existing Reader owners and fixture isolation; the Home change does not redefine their storage or rendering contracts.

## Risks / Trade-offs

AppKit automatic field editors differ from button focus; tests inspect actual first responder and use offscreen events. Manual library layout keeps the scrollbar at the window edge while avoiding view replacement. Generation checks prevent old inventory observations from overwriting newer lifecycle state. Reader appearance remains Reader-owned, with app Settings explicitly invoking that owner at the precedence boundaries above.

## Verification and acceptance mapping

The table maps acceptance cases to their owning fixtures. This review-fix revision executes the three commands below against the current source, using offscreen AppKit; tasks.md distinguishes those fresh results from baseline integration evidence. No interactive desktop evidence is claimed.

| Case | Action and expected outcome | Evidence |
| --- | --- | --- |
| H1 | Resize default/minimum/wide Home; safe header, centered column, no header appearance | FlowAppTests library layout |
| H2 | Type/clear search; total/filtered counts, Korean empty separation | FlowAppTests library search |
| H3 | Open non-active card and invoke its copy/log/settings/service actions; exact profile and consent | FlowAppTests card actions + existing lifecycle/consent suites |
| H4 | Fail A, switch selection to B in Settings, retain A's named banner, invoke banner logs; opens A's exact log while selection remains B | ReadingUI `test_failure_then_selection_change_preserves_banner_log_target` / FlowAppTests `library-failure-selection-logs` |
| H5 | Refresh while focused/scrolled; same controls and offset, no main-thread PID work | FlowAppTests library refresh |
| S1 | Open Settings without profiles, apply appearance, close/reopen; persisted defaults, unchanged profile bytes | FlowAppTests library settings |
| S2 | Scroll minimum-size Settings, edit/save/discard; fixed bars and existing validation | FlowAppTests separated settings |
| R1 | Load/prepare/fail/isolated/copy; truthful status and dynamic template identity | ReadingSessionTests + identity integration |
| R2 | Preserve cream, capsule, review and fixture isolation | Existing targeted unittest suites |
| R3 | Invoke offline from a non-active card; enable and open its actual saved-menu entry, then open another profile's empty namespace; preserve active selection, prohibited activation and zero visible windows | FeatureWiringUI.test_native_home_offline_profile_isolation |

Prerequisites: run from the repository root on macOS with Xcode command-line tools (`/usr/bin/swiftc`, AppKit/Foundation SDK), `/opt/homebrew/bin/python3` and the installed `openspec` CLI. Swift fixtures compile the registered sources for arm64 macOS 13 with warnings as errors; the selected suites inject service/storage operations and need no engine build, installed app or live launchd service. Run these three commands sequentially:

```sh
openspec validate unify-native-web-home --strict
/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_flow_ui.py -k ReadingUI -k NativeShell -v
/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_reading_session.py -v
```

The six review regressions cover Reader Find sender tagging, cancelled preparation, stale/coalesced inventory, B selection-save failure, Reader appearance precedence, and the full H4 sequence. Reproduction and harness troubleshooting are recorded in [tasks.md](tasks.md). No generated artifacts belong in the checkout. Physical screen/VoiceOver delivery is outside the explicitly headless scope; announcement payload and UI bindings are checked offscreen. Historical R2/R3 integration evidence is separate from this revision's three-command verification; it is not claimed as a fresh external GUI or integration run.
