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

### Final verification (2026-11-28)

The four requested commands ran sequentially against the final Swift sources:

- Strict OpenSpec validation: exit 0.
- ReadingUI and NativeShell: exit 0; 27 tests, 0 failures, 0 errors.
- ReadingSessions: exit 0; 29 tests, 0 failures, 0 errors.
- Offline Home profile isolation and all five IdentityHomeFeedbackTests: exit 0; 6 tests, 0 failures, 0 errors. The actual saved-document menu entry enabled and restored the captured profile's snapshot; the other namespace remained empty, active selection stayed unchanged, activation remained prohibited and visible windows remained zero.

Integration used the shared Swift build lock, prebuilt offline compiler/runtime inputs and a self-cleaning DevSSD temporary directory. No interactive desktop checks, installed app changes or live service operations were performed. The commit contains only the twelve authorized paths; no temporary files or error.log remain in the checkout.
