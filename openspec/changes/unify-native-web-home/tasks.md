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
