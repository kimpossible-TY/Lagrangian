## 1. Contract and presentation

- [x] 1.1 Define native library/Settings delta and validate strict OpenSpec.
- [x] 1.2 Register NativeHomeView and additive shape/typography helpers; preserve palette contracts.
- [x] 1.3 Implement resizable safe-header Home, full-width scrolling, keyed cards, live search/count and distinct banners.

## 2. Interaction and settings

- [x] 2.1 Bind card/context menus, failed-project logs, copy announcement and serialized project effects to explicit profiles.
- [x] 2.2 Implement keyboard focus, asynchronous all-project refresh and Reduced Motion behavior.
- [x] 2.3 Implement bounded scrollable Settings, nil-active support, immediate isolated appearance/login and save/discard project fields.

## 3. Headless acceptance

- [x] 3.1 Update layout/status/settings and identity tests; cover H1–H5/S1–S2/R1–R3 from design.
- [x] 3.2 Run requested suites and arm64 macOS 13 warnings-as-errors builds; record actual exits.
- [x] 3.3 Review allowed-path diff and artifact cleanliness; create a Conventional Commit.

### Baseline verification at b0691b83 (2026-11-28)

The previous implementation recorded four sequential commands against its Swift sources (historical evidence; the review fixes below require fresh verification):

- Strict OpenSpec validation: exit 0.
- ReadingUI and NativeShell: exit 0; 27 tests, 0 failures, 0 errors.
- ReadingSessions: exit 0; 29 tests, 0 failures, 0 errors.
- Offline Home profile isolation and all five IdentityHomeFeedbackTests: exit 0; 6 tests, 0 failures, 0 errors. The actual saved-document menu entry enabled and restored the captured profile's snapshot; the other namespace remained empty, active selection stayed unchanged, activation remained prohibited and visible windows remained zero.

Integration used the shared Swift build lock, prebuilt offline compiler/runtime inputs and a self-cleaning DevSSD temporary directory. No interactive desktop checks, installed app changes or live service operations were performed. The baseline commit contained only its twelve authorized paths and recorded no remaining temporary files or error.log.

## 4. Independent review fixes on b0691b83

- [x] 4.1 Dispatch Reader Cmd+F through the responder chain with a showFindInterface-tagged sender; cover live and offline key windows offscreen.
- [x] 4.2 Clear cancelled preparation cards; invalidate old inventory generations on lifecycle/storage changes and coalesce refresh requests into one follow-up scan.
- [x] 4.3 Capture B for inactive-card selection-save failures, retaining A as the persisted selection; preserve A's banner/log target across a subsequent successful switch to B (full H4).
- [x] 4.4 Apply app appearance via Reader theme methods; synchronize selectedThemeIndex and retain explicit Aa choices until the next app Settings appearance action.
- [x] 4.5 Add six ReadingUI regression scenarios, using injected failures and gated inventory observations rather than desktop automation.
- [x] 4.6 Resolve the EGM audit's alternatives, ownership/precedence, ordering, state mapping, preserved controls, acceptance definitions and reproducibility findings in design.md.
- [x] 4.7 Run the three specified verification commands sequentially; record actual exits/counts, check allowed paths and artifact cleanliness, then create one Conventional Commit.

### Review-fix verification (2026-11-28)

The three commands in design.md ran sequentially against the review-fix Swift sources:

- `openspec validate unify-native-web-home --strict`: exit 0.
- `/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_flow_ui.py -k ReadingUI -k NativeShell -v`: exit 0; 33 tests, 0 failures, 0 errors, including all six new regression tests.
- `/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_reading_session.py -v`: exit 0; 29 tests, 0 failures, 0 errors.

Swift compilation treated warnings as errors. The final diff is limited to the five authorized review-fix paths and passes `git diff --check`; no untracked temporary fixtures, generated binaries or `error.log` remain. Verification used injected operations and offscreen AppKit only, with no desktop automation, installed app changes, live launchd operations or Rust build. Historical optional integration evidence above was not rerun for these fixes.

### Harness reproduction and troubleshooting

Use the prerequisites and exact three commands in [design.md](design.md#verification-and-acceptance-mapping). Repeated unittest filters `-k ReadingUI -k NativeShell` are OR selections. The module's `load_tests` also expands legacy single-expression `ReadingUI or NativeShell` filters; verify the reported test count so an empty selection cannot count as a pass. These suites compile current registered Swift sources with warnings as errors and use hidden AppKit windows with prohibited activation, injected service operations and self-cleaning temporary directories.

Invisible windows cannot become AppKit's key window through `makeKey()`. The Find fixture's `OffscreenApplication` overrides only the key-window lookup, retaining the actual hidden Reader window, first responder and `NSApp.sendAction` dispatch. The synthetic layout state sequence expects a captured failure banner/log action to survive passive state changes. The lock-protected `Services` fixture declares its Sendable contract so gated inventory work compiles without concurrency warnings.

Optional recovery/identity integration uses existing read-only compiler/runtime inputs and a self-cleaning temporary root on DevSSD. Recovery rejects symlink ancestors. Foundation may normalize an existing `/private/var` directory back to the `/var` symlink, so resolving that initial path alone is insufficient; use a non-symlink DevSSD temporary root for those integration fixtures. This troubleshooting is separate from product design and does not authorize changing recovery safety rules or live app data.

Disable Python bytecode writes (`PYTHONDONTWRITEBYTECODE=1`) when verifying checkout cleanliness. Do not retain generated binaries, temporary fixtures or `error.log` in the checkout. No command in this verification installs/restarts the app, resolves live launchd services, builds Rust or drives an interactive desktop.


## 5. Remaining independent findings on 2c93f6c8

- [x] 5.1 Add a Reader-owned app appearance operation covering Original Pages/offline PDF chrome and retained Reflow appearance without changing PDF rendering.
- [x] 5.2 Preserve preparation failure, retry action, error brand and banner/log target through automatic and subsequent passive inventory refresh.
- [x] 5.3 Record inactive B selection-save failures separately from controller-owned A snapshots; retain A PID/service controls through delayed observation.
- [x] 5.4 Add three focused ReadingUI regressions for S3/H6/H7 using hidden AppKit windows and injected operations.
- [x] 5.5 Resolve all remaining EGM findings: expand information architecture, define selected-project accent, consolidate offline/lifecycle sequence, remove private bookkeeping and document cross-mode appearance/acceptance.
- [x] 5.6 Run strict OpenSpec, ReadingUI/NativeShell and ReadingSessions sequentially; record fresh results, confirm allowed-path/artifact cleanliness and create one Conventional Commit.

### Follow-up verification (2026-11-28)

The final verification ran the three commands in design.md sequentially against the follow-up sources, with `PYTHONDONTWRITEBYTECODE=1` for both Python commands:

- `openspec validate unify-native-web-home --strict`: exit 0.
- `/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_flow_ui.py -k ReadingUI -k NativeShell -v`: exit 0; 36 tests, 0 failures, 0 errors (83.420s), including S3/H6/H7.
- `/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_reading_session.py -v`: exit 0; 29 tests, 0 failures, 0 errors (9.017s).

Earlier attempts caught a redundant Swift cast (removed) and an old synthetic layout expectation that cleared the error brand on passive sleep (updated to retain failure and verify clearing on a new preparation). A subsequent run encountered five existing AppKit scenario timeouts during elevated system load; the final run above passed unchanged sources and unchanged time limits. None of those earlier attempts counts as passing verification.

Swift compilation used warnings as errors. The final diff is restricted to the six authorized paths and passes `git diff --check`. Both prohibited files match 2c93f6c8 byte-for-byte; no untracked files, temporary checkout files or `error.log` remain. Tests used hidden windows, prohibited activation and isolated injected operations only. No desktop automation, installed app changes, live launchd operations or Rust compilation occurred.

## 6. Service observation and final EGM findings on 9ccd1e28

- [x] 6.1 Refresh session service observations on every accepted inventory while preserving separate failure display through passive updates.
- [x] 6.2 Cover external stop after PID-present failure and external start after no-PID failure; retain inactive B failure isolation and clear it on a new operation.
- [x] 6.3 Correct layout, popover, copy payload and refresh descriptions; calibrate S3 evidence and mark loaded-PDF rendering unverified offscreen.
- [x] 6.4 Run the requested verification sequentially and inspect the allowed-path diff and checkout cleanliness.

### Final verification (2026-11-28)

The three requested commands ran sequentially against the final Swift and test sources, with `PYTHONDONTWRITEBYTECODE=1` for Python:

- `openspec validate unify-native-web-home --strict`: exit 0.
- `/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_flow_ui.py -k ReadingUI -k NativeShell -v`: exit 0; 38 tests, 0 failures, 0 errors (103.005s).
- `/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_reading_session.py -v`: exit 0; 29 tests, 0 failures, 0 errors (8.629s).

An earlier run under elevated system load had four AppKit subprocess timeouts and one refresh wait failure; the final run passed without changing time limits. The fixtures use injected services and hidden AppKit windows. Loaded-PDF rendering preservation remains unverified within the headless scope.

## 7. Passive probe isolation and EGM findings on 2c318b9d

- [x] 7.1 Preserve H4 while distinguishing passive foreign readiness failures from active operation failures; centralize failure replacement and reconcile the prior failed card to its observed PID state.
- [x] 7.2 Add H9 regression coverage for A running, B selection-save failure, failing passive session/Home probes, retained B detail/banner/logs and both running/stopped prior-card reconciliation.
- [x] 7.3 Add S2 coverage for valid and invalid pending seven-field edits on Settings picker switch, persisted target reload, unchanged prior profile and failed-selection rollback; discard fields immediately on switching.
- [x] 7.4 Resolve four Major and three Nit findings: domain/reading modes, scale/response target and threshold, Settings draft semantics, presentation authority, separated menu actions/targeting, accepted identity/ticket definitions and accurate H4/passive refresh policy.
- [x] 7.5 Run the three requested commands sequentially; record fresh results, inspect the five-path diff and artifact cleanliness, and create one Conventional Commit.

### Passive-probe and EGM verification (2026-11-28)

The requested commands ran sequentially against this revision, with `PYTHONDONTWRITEBYTECODE=1` for both Python commands:

- `openspec validate unify-native-web-home --strict`: exit 0.
- `/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_flow_ui.py -k ReadingUI -k NativeShell -v`: exit 0; 40 tests, 0 failures, 0 errors (75.957s). Includes the existing H4 selection/banner/log contract, H9 passive readiness failure isolation and prior-card reconciliation, and S2 valid/invalid pending-edit discard plus selection-persistence rollback.
- `/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_reading_session.py -v`: exit 0; 29 tests, 0 failures, 0 errors (9.963s).

Swift fixtures compiled with warnings as errors and ran offscreen with prohibited activation and injected operations. The diff is limited to the five authorized paths and passes `git diff --check`. `omb-common verify-files` confirms both prohibited files match 2c318b9d byte-for-byte. No untracked files, temporary checkout files or `error.log` remain. No interactive desktop/screen automation, installed-app changes, live launchd operations or Rust builds occurred. The <16ms scale budget is a design target, not a measured benchmark; loaded-PDF rendering and physical screen/VoiceOver delivery remain outside this headless verification scope.

## 8. Explicit failure origin and operation boundaries on a7ce427c

- [x] 8.1 Tag only passive refresh readiness failures in the session snapshot; retain explicit origin for all operation/reportFailure errors without inferring it from busy transitions.
- [x] 8.2 Clear retained failures at explicit project-operation entry before validation/discovery; preserve Settings selection H4 and reconcile prior cards to observed state.
- [x] 8.3 Cover nonnumeric-port Read via Save and Add-project discovery failures after foreign B failure, with both running/stopped B observations, exact detail/banner/card/log attribution and no service/storage effects; assert passive/explicit origin in H9 and explicit-start readiness.
- [x] 8.4 Resolve the shared Major and three EGM Nits: state the failure-origin/operation-boundary invariant without presentation branching or duplicate scale policy; separate Settings persistence from Reader appearance; define held.
- [x] 8.5 Run all three requested commands sequentially, record fresh results, confirm six-path scope and no temporary files/error.log, then create one Conventional Commit.

### Explicit-origin review verification (2026-11-28)

The three requested commands ran sequentially against the final Swift/test sources, with `PYTHONDONTWRITEBYTECODE=1` for both Python commands:

- `openspec validate unify-native-web-home --strict`: exit 0.
- `/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_flow_ui.py -k ReadingUI -k NativeShell -v`: exit 0; 42 tests, 0 failures, 0 errors (75.835s), including H4/H6/H7/H9, new H10/H11 and S2/S3. H10/H11 each exercise both running and stopped B; H9 also checks explicit reportFailure without a busy transition.
- `/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_reading_session.py -v`: exit 0; 29 tests, 0 failures, 0 errors (7.986s).

Swift fixtures compiled with warnings as errors and used offscreen AppKit, prohibited activation and isolated injected operations. The reviewed diff contains only the six authorized paths and passes `git diff --check`. Both prohibited files match a7ce427c byte-for-byte via `omb-common verify-files`; no untracked files, temporary checkout fixtures, generated binaries or `error.log` remain. No desktop/screen automation, installed-app changes, live launchd operations or Rust builds occurred. The existing loaded-PDF rendering, physical screen/VoiceOver and scale-budget limitations above remain outside this headless verification scope.
