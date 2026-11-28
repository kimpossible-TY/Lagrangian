## Context

The Web Home's library prioritizes opening a document, with search and settings separate from operational details. Native Home must project the same information architecture through AppKit without duplicating service lifecycle policy. Existing public `settingsWindow`, `isSettingsPresented`, `fields`, `controls`, `brandMark`, `status` and `picker` remain available to Reader and fixture clients.

### Domain model and reading modes

A **Profile** is a persisted entry in `profiles.json` with stable `id`, `name`, project `root` directory, `entry` Typst file, `port` and other preview configuration. **Project** is the user-facing term for a Profile. A **Document Card** is the 1:1 Home view keyed by Profile ID; it represents that profile's entry document, rather than a separate stored entity. **Selecting a project** changes the active `selectedID` context used by Settings and the menu bar. **Opening a document** launches a Reader window for the card's captured Profile; live opening may first select that profile, while offline opening preserves the active selection.

A **Running service** is the per-project managed localhost preview server; an observed PID does not establish document readiness. **Live Read / Native opening** connects the macOS Native Reader to that managed service through `ReadingSessionController`, which owns startup, readiness and cancellation. **Web opening** opens the running localhost URL in an external browser. **Saved snapshots / Offline opening** restores persisted read-only snapshots from the profile's isolated recovery namespace without starting or querying any service.

## Goals / Non-Goals

Unify Native and Web Home settings identity and card grouping. Provide the native library and separate bounded App/Project Settings sheets, and the Web card-grouped Settings dialog. Preserve cream, dark and high-contrast palettes, native menu-bar behavior, Web selectors/account states and isolated test operations. Engines, delivery, profile schema and live installations retain their contracts. The [native delta](specs/flow-macos-app/spec.md) and [Web delta](specs/reader-architecture/spec.md) own observable presentation and behavior; this design owns geometry, composition and state boundaries. This alignment revision edits only OpenSpec Markdown for the already implemented changes identified in [proposal.md](proposal.md).

## Decisions

### Alternatives Evaluated

For the library, retain `NativeHomeColumn`, a keyed manual `NSView` layout inside `NativeHomeView`, sized for personal workspace inventories up to approximately 100 project profiles. Cards need persistent sibling controls, exact keyboard focus and scroll continuity. The response-time target is a <16ms main-thread filter/reconcile budget: O(N) reconciliation uses a retained card dictionary, one Set of inventory IDs and one Set of matched IDs. Set membership drives visibility and removed-card cleanup without per-card linear scans. This is a performance target, not a benchmark result from the functional fixtures. `NSCollectionView` would add item reuse and focus restoration machinery without a current virtualization requirement. SwiftUI would introduce a second state and responder bridge alongside the existing AppKit Reader and public controls. Above approximately 200 profiles or on measured frame drops, replace manual retention with collection virtualization or indexed lookup as the measured bottleneck requires; profile IDs remain the identity contract.

For Native Settings, use separate App and Project modal sheets, with only one presented at a time. Independent modeless windows would require simultaneous draft/selection coordination. A transient `NSPopover` would dismiss on focus loss or root browsing. App Settings applies preferences immediately and has one fixed-header Close action; Project Settings keeps a fixed switcher header and Save/Cancel footer around persistent seven-field editing. Switching projects discards valid or invalid drafts and reloads persisted fields; a failed selection write restores the prior picker/fields. Both reuse existing preference and project-validation owners.

### Shared Orbital Dial geometry

Both header Settings triggers use a non-gear Orbital Dial with accessible name `설정`. Web retains that title and hides the decorative SVG from accessibility; Native retains that tooltip and `home.settings`. Shared artwork uses a top-origin 24×24 coordinate space, rendered at 20×20 by each adapter:

| Element | Geometry | Paint |
| --- | --- | --- |
| Inner dial | Circle center (12, 12), radius 7.5 | No fill, ink stroke 1.6 |
| Orbit | Ellipse center (12, 12), radii (10.2, 4.4), rotated −38° about center | No fill, ink stroke 1.5 |
| Ink node | Circle center (20, 5.7), radius 1.55 | Ink fill |
| Accent node | Circle center (15.4, 14.9), radius 2 | Accent fill, ink stroke 1.25 |

Web maps ink to `currentColor` and accent to `--accent`; Native uses the current `NativeAppDesign` ink/accent palette in a flipped image context. Effective appearance and accessibility display-option changes refresh the native image. Geometry is pinned by `tools/flow-reader/tests/test_homepage.py` and native brand fixtures; the semantic specs preserve identity without prescribing SVG coordinates.

### Library composition and geometry

`NativeHomeView` owns the safe-header layout, full-width scroll view and centered bounded column. Inline feedback stays inside that composition without changing the window frame; appearance controls belong in Settings. Window, header, branding and column dimensions follow the [library presentation contract](specs/flow-macos-app/spec.md#requirement-searchable-native-document-library).

Search filters titles immediately, announces filtered/total counts and preserves the library's initial focus. Header branding/actions align to the centered column; the count follows the heading's intrinsic width. Search fills a separate row at Home widths ≤580pt; the refresh link stays left-aligned. Banners measure wrapped text and actions within a rounded panel with a clipped error stripe; card height follows actual title/detail content. The section typography, clear control and distinct empty-inventory/search-empty copy follow the same presentation contract.

### Cards, identity and input

Cards are retained by profile ID. The selected-project accent is independent of observed service status and AppKit keyboard focus. Open and overflow are sibling controls; exact duplicate names receive folder/entry disambiguation. Geometry, typography, shapes, contrast and accessible labels follow the [card specification](specs/flow-macos-app/spec.md#requirement-stable-accessible-document-cards). Running means an observed service, stopped means no observed service, preparing means current preparation/mutation, and failed means the captured project failure retained by `failedProfile`.

The same card-scoped menu serves overflow and right click. Its actions are native opening, offline snapshots, permitted running web opening, per-project start/stop/restart, preview address copy (also when stopped), editor consent/disconnect, project Settings and exact project logs. Copy uses the injectable/isolated pasteboard.

Every command captures an explicit Profile value and revalidates it against current inventory before acting; it cannot target an unrelated active project. Offline opening follows the captured-profile contract under “Offline and lifecycle boundaries”. Menu dismissal restores overflow focus. Actions requiring project selection and continuation use the existing serialized session mutation worker; conflicting clicks are rejected while busy.

Tab order is header, search, visible card primary/overflow pairs and refresh. Up/down moves card focus without opening, left/right switches sibling buttons, Return/Space opens the focused control, Command-O opens the focused card or active project, Command-F focuses Home search, Command-R refreshes, and Escape clears search or returns to the list. When a live/offline Reader is key, Command-F dispatches `performTextFinderAction(_:)` through the responder chain with an `NSMenuItem` tagged `NSTextFinder.Action.showFindInterface.rawValue`. `NativeReaderTextView`/`NativeReaderHostWindow` retain find ownership. Existing Command-0/comma/W/Q and status-bar selectors survive.

### Status and refresh

Selection and passive observations preserve captured failure attribution (H4). Explicit read/start/stop/restart/add/save entry clears that attribution before validation or discovery, reconciling its card to observed running/stopped state. New operation failures replace attribution; Save-only errors are the Settings-local exception below. Passive readiness errors cannot replace another project's retained failure. These invariants do not depend on an intervening busy publication.

`FlowApp` owns captured failure presentation: name, detail, card and exact log target. Before project creation yields a Profile, Add discovery errors belong to the currently active Profile: its named banner, detail, failed card and `<id>.err.log` replace the prior failure. With no active Profile, the failure is global: retain detail and the safe unnamed banner, mark no card and direct the banner log action to `environment.logRoot`. Never invent a Profile or attribute the error to the selected filesystem path. H11 distinguishes this attribution from successful project creation.

Banner precedence is error, busy, copy confirmation, empty inventory, search-empty, normal; controlled Korean copy follows the [failure scenario](specs/flow-macos-app/spec.md#scenario-report-preparation-or-project-failure). Copy uses the configured preview address even when stopped, the injectable pasteboard and a VoiceOver announcement. Reduced Motion suppresses animation.

`FlowApp` owns inventory observation ordering, separate from session request ordering. Storage and lifecycle changes invalidate older observations, including observations captured during an unfinished write. Inventory reads run off the main thread; obsolete results cannot replace card states, counts or check time. Overlapping refresh requests coalesce into a follow-up observation. Accepted inventories always call `session.refresh()` to update service observations and running/stopped controls. Separate failure-display state preserves the failed card, retry button for the failed active profile, error brand and named banner through passive observations until an explicit retry or new operation. Keyed views preserve keyboard focus and scroll offset. Cancellation or profile switch clears obsolete preparing cards to their last observed running/stopped state.

`ReadingSessionController` remains the sole publisher of `FlowApp.snapshot` and classifies failure origin at publication. Only failed readiness observation during passive refresh with no active operation is passive; read, service control, mutation and `reportFailure` errors are explicit. Nonfailure publications reset the origin marker.

A failed selection-save for inactive B records B's presentation separately, without synthesizing a snapshot or clearing active A's PID. A's running controls follow controller observations, including delayed PID results. If A's passive readiness fails, A follows observed running/stopped state while B retains detail/card/banner/log attribution.

Service/PID observation and serialized storage/service work remain off the main thread. Accepted results return to `FlowApp` on the main thread for presentation; inventory generations and session request ordering retain separate owners.

### Settings ownership

`settingsWindow` is App Settings, opened by the header Orbital Dial or `⌘,` even without a Profile; `projectSettingsWindow` is opened through the captured card's `⋯ → 프로젝트 설정…`. Existing selectors and public controls remain available. App Settings defaults to 440×460pt (minimum 400×360); Project Settings defaults to 540×560pt (minimum 460×440). Both use `settings.scrollView` and `FlippedDocumentView` so their first card is visible at top-origin opening, rather than starting at the bottom of a tall document.

App Settings has a fixed `설정` heading with one `닫기` button and Escape dismissal, no Save footer and no project inputs. `화면 설정` applies system/light/dark immediately; `앱 동작` applies login-at-start through its existing asynchronous operation (disabled isolated). Appearance uses injected UserDefaults key `LagrangianAppearanceMode` and a per-home isolated domain, does not mutate profiles.json and survives dismissal. An initially collapsed `서비스 상태` card uses right/down chevrons and exposes running/total counts, last check, settings-file reveal and guide actions.

Both sheets use `SettingsCardView` with panel fill, rule border and 12pt radius. Each card observes accessibility display-option changes and effective appearance changes; explicit appearance refresh also invalidates card drawing. This keeps increased-contrast surfaces current even when the underlying light/dark appearance is unchanged.

`FlowApp.applyAppearanceMode` updates NSApp and Home/Settings chrome. Reader appearance is delegated to the Reader-owned `NativeReaderHostWindow.applyAppAppearanceMode(_:)` operation. It records the app choice and updates window chrome across all display modes, including Original Pages and offline PDF, without changing PDF document rendering. In Reflow it also applies resolved text appearance; returning from Original Pages resolves the retained choice before Reflow preparation and preserves it on display. Automatic inherits the effective system/app appearance. Newly composed Readers adopt the current app setting. Explicit Reader Aa picks then remain authoritative for that window across passive state updates and opening another Reader, until the next app Settings appearance action reapplies the app choice to all open Readers.

Project Settings has a fixed project-picker header and `취소`/`설정 저장` footer. `기본 정보` groups name/root/entry, with `찾아보기…` inline beside root. `고급 및 로컬 서버` groups fonts/packages and a two-column port/HTTPS URL row. The seven fields retain their existing identifiers and validation owner.

Switching the picker immediately discards valid or invalid edits without saving/validating them. The serialized selection write reloads target persisted fields. Pending fields show the prior persisted values; failed persistence restores the prior picker/fields. Field collection binds to the active Profile, never another project's draft. Selection alone preserves H4. Cancel/Escape restores persisted fields; successful Save adopts returned Settings and closes the sheet. With no profiles, project inputs are disabled with a Korean explanation.

`ProjectService.updateProfile` validates before stopping a service and recovers prior settings/service on failure. Save-only (`saveProfile(readAfterSaving: false)`) clears retained Home failure attribution at operation entry, but reports synchronous collection and asynchronous validation/persistence errors only in `settings.status`. It keeps the sheet open, colors the error, completes layout and scrolls the error into view immediately; it does not publish a new failed session snapshot or create Home failure/card/log attribution. Clearing presentation attribution does not rewrite the controller's existing snapshot. Read (`readAfterSaving: true`) instead reports save/validation failures through the session for the active Profile and never uses that Settings-local exception. H10 has separate Save and Read acceptance cases.

See the [save/discard contract](specs/flow-macos-app/spec.md#scenario-save-or-discard-project-settings), [accepted asynchronous operation contract](../../specs/flow-macos-app/spec.md#requirement-native-status-follows-asynchronous-operations) and scoped [ownership guidance](../../../apps/macos/AGENTS.md).

### Web Settings ownership and accessibility

`tools/flow-reader/web/home/index.html`, `home.css` and `home.js` own the concrete Web dialog. The trigger retains `#settings-open`, accessible label/title `설정`, and existing modal open/close behavior. Separate `화면 설정` and `ChatGPT 연결` cards retain appearance/account/model controls and hidden-state behavior; this presentation does not change account/service policy.

`서비스 상태` is native `<details>` without `open`, with a `<summary>` and state-indicating chevron. Native Tab/Enter/Space and screen-reader disclosure semantics remain intact. Expanded key-value rows show `호스트`, `HTML 문서`, `마지막 확인` through existing hooks. Top-level failure feedback stays outside the collapsed service card: `#inventory-message` in the library and `#account-notice` in the connection card. Users need not disclose service details to discover these failures.

Light, explicit Dark and system Dark preserve WCAG AA contrast: text on opaque hover/active surfaces ≥4.5:1, control and focus boundaries against adjacent surfaces ≥3:1. CSS fallback and color-mix branches obey the same thresholds. Authoritative contracts are [selector-contract.mjs](../../../tools/flow-reader/tests/selector-contract.mjs), [test_home_account.mjs](../../../tools/flow-reader/tests/test_home_account.mjs), [test_homepage.py](../../../tools/flow-reader/tests/test_homepage.py) and [test_home_hover_contrast.mjs](../../../tools/flow-reader/tests/test_home_hover_contrast.mjs); `test_selector_contract.mjs` executes shell checks and the optional rendered fixture.

### Offline and lifecycle boundaries

`FlowApp.openOfflineLibrary(for:)` uses the captured card Profile directly. `AppEnvironment.nativeRecoveryRoot(for:)` derives its isolated recovery namespace from profile/root/entry ownership; `NativeReaderRecoveryStore` and `NativeReaderOfflineStorage` list and restore only identity-validated saved snapshots there. Offline opening preserves active selection and never calls `ReadingSessionController.read`, service start or manager resolution. `NativeReaderWindowController.openOfflineLibrary` initializes chrome and queues the saved-document listing; FlowApp applies the app theme before that listing runs. Fixtures use temporary homes, prohibited activation and hidden windows, and cannot mutate live services or the system clipboard.

Live Read instead delegates validation, cancellation, progress and stale-callback rejection to `ReadingSessionController`; `FlowApp.readNative` composes the native window. `NativeReaderManagedResolver` resolves the exact managed root/entry service, while `NativeReaderManagedClient` owns document/assets/action transport and scoped editor leases. `FlowApp.connectEditor` gathers explicit editor consent before composing that client; the Reader retains action validation and lease revocation. `ProjectService` owns profile creation, selection persistence, validation and update recovery. `ReadingSessionController.performMutation` executes its concrete storage/service closures on the same serialized mutation worker as service control, then returns accepted results to FlowApp on the main thread. Home handlers gather captured inputs and never duplicate these policies. See the [architecture source map](../../../docs/tinymist/dev/reader-architecture.typ).

### Preserved acceptance concepts

Dynamic template identity means the icon-only status item uses `NativeBrandMark.statusImage(phase:)`, an `NSImage` with `isTemplate == true` so AppKit supplies the system tint. Its path cues and accessibility label follow the current session/service phase (busy, completed/running, offline, failed or held); Home uses the same dynamic brand phase. **Held** is the sleep/paused session state (`ReadingSessionPhase.sleeping`): work is suspended until resume, distinct from offline (no current service/connection) and failed (an attributed error). **Accepted document identity** is the profile/root/entry/revision tuple verified by the Reader store before accepting content or actions. A **selection ticket** is the monotonic token guarding contextual actions against stale selections after edits or navigation. The selection/review capsule is the Reader-owned contextual action surface bound to that accepted document identity and current selection ticket; Home must preserve its guarded copy/source/chat/review actions. Local review marks are Reader-local annotations tied to document/selection identity, not source edits or service writes. These concepts retain their existing Reader owners and fixture isolation; the Home change does not redefine their storage or rendering contracts.

## Risks / Trade-offs

AppKit automatic field editors differ from button focus; tests inspect actual first responder and use offscreen events. Manual library layout keeps the scrollbar at the window edge while avoiding view replacement. Generation checks prevent old inventory observations from overwriting newer lifecycle state. Reader appearance remains Reader-owned, with app Settings explicitly invoking that owner at the precedence boundaries above.

## Verification and acceptance mapping

The table maps acceptance cases to owning fixtures. The four-command sequence below validates current OpenSpec, Native and Web sources; [tasks.md](tasks.md) records fresh outcomes separately from historical integration evidence and identifies unexecuted coverage. No interactive desktop evidence is claimed.

| Case | Action and expected outcome | Evidence |
| --- | --- | --- |
| H1 | Resize default/minimum/wide Home; safe header, centered column, no header appearance | FlowAppTests library layout |
| H2 | Type/clear search; total/filtered counts, Korean empty separation | FlowAppTests library search |
| H3 | Open non-active card and invoke its copy/log/settings/service actions; exact profile and consent | FlowAppTests card actions + existing lifecycle/consent suites |
| H4 | Fail A, switch selection to B in Settings, retain A's named banner, invoke banner logs; opens A's exact log while selection remains B | ReadingUI `test_failure_then_selection_change_preserves_banner_log_target` / FlowAppTests `library-failure-selection-logs` |
| H5 | Refresh while focused/scrolled; same controls and offset, no main-thread PID work | FlowAppTests library refresh |
| H6 | Actual A preparation goes busy → failed; wait for automatic inventory and another passive refresh; A stays failed with 다시 읽기, error brand, named banner and A logs until manual retry | ReadingUI `test_preparation_failure_survives_automatic_inventory_until_retry` / FlowAppTests `library-preparation-failure-refresh` |
| H7 | A running; B selection-save fails while A PID observations are delayed; snapshot remains controller-owned for A, A running controls remain usable, B card/banner/logs remain failed after A observations complete | ReadingUI `test_inactive_selection_failure_preserves_running_session_and_delayed_observation` / FlowAppTests `library-selection-failure-session-isolation` |
| H8 | After A fails with a PID, external stop updates service controls; after a no-PID failure, external start updates them; both retain A failure display and logs until retry | ReadingUI `test_failure_observes_external_stop` and `test_failure_observes_external_start` / FlowAppTests corresponding scenarios |
| H9 | A running → inactive B selection-save fails → passive A readiness probes fail through session and Home refresh; B detail/card/banner/logs survive, A card follows observed PID; explicit failures replacing stopped B or running A reconcile the previous failed card | ReadingUI `test_passive_probe_failure_preserves_foreign_failure_and_reconciles_replacements` / FlowAppTests `library-passive-probe-failure-isolation` |
| H10 Read | Non-busy active A with foreign B failure → Project Settings nonnumeric port → Read via `saveProfile(readAfterSaving: true)` fails before mutation; A gets detail/banner/failed card/log target, B returns to observed running/stopped, no service/storage mutation | ReadingUI `test_invalid_port_read_replaces_foreign_failure_before_mutation` / FlowAppTests `library-invalid-port-replaces-foreign-failure` |
| H10 Save | Project Settings Save-only invalid port or asynchronous invalid entry → sheet stays open with error laid out and scrolled visibly; no new failed Home snapshot/card/log attribution. Save entry clears retained presentation attribution, preserving controller snapshot ownership | ReadingUI `test_separated_project_settings_sheet_opens_saves_and_closes` / FlowAppTests `separated-settings-sheet` checks local sync/async errors; prior foreign-failure clearing follows the shared entry owner, not a dedicated Save fixture |
| H11 active | Active A with foreign B failure → Add empty directory fails before a new Profile exists; A gets detail/named banner/failed card/A log, B returns to observed running/stopped; no service/storage mutation | ReadingUI `test_project_add_discovery_failure_replaces_foreign_failure_before_mutation` / FlowAppTests `library-add-discovery-replaces-foreign-failure` |
| H11 global | No active Profile → Add discovery fails before Profile creation; global detail/safe banner, no failed card, log action opens logRoot | `registerProjectSelection` → `session.reportFailure` → `FlowApp.render`/`openFailedLogs` source contract; no dedicated no-active fixture in this sequence |
| S1 | Open Settings without profiles, apply appearance, close/reopen; persisted defaults, unchanged profile bytes | FlowAppTests library settings |
| S2 | Scroll minimum-size Settings, edit/save/discard; switch picker with valid and invalid pending edits in all seven fields, discard them and reload target persisted fields without changing the prior profile; `editedProfile` binds the target and failed selection persistence reverts picker/fields | FlowAppTests `separated-settings-sheet` and `library-settings-switch-discards-edits` / ReadingUI `test_settings_project_switch_discards_valid_and_invalid_unsaved_fields` |
| S3 | Original Pages → App Settings Dark → theme properties and view visibility; Reflow retains theme choice; repeat Light/Automatic with unchanged store generation and simulated offline status | ReadingUI `test_original_pdf_settings_appearance_survives_reflow_round_trip` / FlowAppTests `library-original-reader-appearance` |
| S4 | App Settings starts at top, applies immediately with one Close; Project Settings starts at top with inline browse/two columns, visible save errors; accessibility notifications and explicit refresh invalidate cards in both sheets | FlowAppTests `library-settings` and `separated-settings-sheet` |
| W1 | Web dial geometry/labels, card grouping, existing shell/account hooks and visibility | `selector-contract.mjs`, `test_selector_contract.mjs`, `test_home_account.mjs`, `test_homepage.py` (served geometry suite cited, not part of the four-command run) |
| W2 | Opaque hover/active text ≥4.5:1 and control/focus edges ≥3:1 across Light/Dark fallback/color-mix declarations | `test_home_hover_contrast.mjs`; declaration-level checks, not physical screen evidence |
| W3 | Web's initially collapsed native HTML disclosure exposes three service rows by keyboard/screen reader; failure messages remain outside it | Web HTML structure; physical keyboard/screen-reader operation not exercised by the Node fixture |
| R1 | Load/prepare/fail/isolated/copy; truthful status and dynamic template identity | ReadingSessionTests + identity integration |
| R2 | Preserve cream, capsule, review and fixture isolation | Existing targeted unittest suites |
| R3 | Invoke offline from a non-active card; enable and open its actual saved-menu entry, then open another profile's empty namespace; preserve active selection, prohibited activation and zero visible windows | FeatureWiringUI.test_native_home_offline_profile_isolation |

Prerequisites: run from the repository root on macOS with Xcode command-line tools (`/usr/bin/swiftc`, AppKit/Foundation SDK), `/opt/homebrew/bin/python3`, Node with installed repository dependencies and the installed `openspec` CLI. Swift fixtures compile registered sources for arm64 macOS 13 with warnings as errors, using injected service/storage operations. No engine build, installed app or live launchd service is needed. Run these four commands sequentially, always passing `-B` to Python:

```sh
openspec validate unify-native-web-home --strict
/opt/homebrew/bin/python3 -B -m unittest tests/flow-app/test_flow_ui.py -k ReadingUI -k NativeShell -v
/opt/homebrew/bin/python3 -B -m unittest tests/flow-app/test_reading_session.py -v
node --test tools/flow-reader/tests/test_home_assets.mjs tools/flow-reader/tests/test_home_hover_contrast.mjs tools/flow-reader/tests/test_home_account.mjs tools/flow-reader/tests/test_selector_contract.mjs
```

Historical regressions, harness/checkout guidance, fresh results and verification limits are recorded once in [tasks.md](tasks.md).
