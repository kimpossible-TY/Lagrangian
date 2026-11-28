## Why

The native Home currently hides documents behind a picker and expands a fixed window for feedback. The Web Viewer already presents a searchable document library. A shared information architecture makes document choice, project actions and app settings discoverable while retaining native service and Reader ownership.

## What Changes

- Replace the compact native Home with a resizable, scrollable library, traffic-light-safe brand header, live title search, document count, keyed cards and explicit project menus.
- Distinguish empty, search-empty, preparing, running, stopped and failed states using controlled Korean copy, shape and color. Bind errors and logs to the failed project; announce copy feedback.
- Support keyboard navigation, active-project accents, stable focus and scroll during asynchronous status refresh, and Reduced Motion.
- Share a non-gear Orbital Dial Settings identity between Native Home and Web Viewer Home. Refine native header alignment, compact search, content-sized banners/cards and the left-aligned refresh link.
- Split Native App Settings (immediate appearance/login preferences and collapsible service status, usable without a project) from Project Settings (card menu entry, project switcher, seven editable fields, save/cancel and immediately visible inline errors). Both use top-origin scrollable sheets and contrast-reactive cards.
- Group Web Settings into appearance, ChatGPT connection and initially collapsed service-status cards. Preserve selectors, account visibility and failure feedback; retain accessible disclosure operation and measurable Light/Dark contrast.
- Preserve menu-bar identity, existing selectors and keyboard shortcuts, editor consent, offline isolation, settings schema v1 and asynchronous lifecycle policy. Offline card actions open the captured profile's local namespace without changing the active project or entering live Read.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `flow-macos-app`: native library Home, card-scoped actions, accessible status, Orbital Dial, Home visual refinements and separate App/Project Settings sheets.
- `reader-architecture`: Web Viewer Home Orbital Dial and card-grouped Settings dialog, preserving selector/account contracts and accessible service disclosure.

## Impact

The implementation spans native AppKit presentation, source registration and isolated offscreen tests, plus Web Home HTML/CSS/JS and its contract tests. `NativeHomeView` owns library geometry and focus; `FlowApp` composes existing `ProjectService` and `ReadingSessionController`. Web Home retains its concrete presentation adapter and existing cream/dark/high-contrast tokens. This supersedes the compact Home presentation in the active `implement-native-reader-app` change; Reader, editor, service, transport and delivery contracts retain their existing owners. This alignment revision edits only the five OpenSpec Markdown artifacts, documenting Web `976cac58`, Native `e9c96387`/`e95246fa` and SRD02F (`ef506e08`).

## Non-goals

No engine build, backend or schema changes, desktop automation, installed app replacement, live launchd operations or release metadata changes. Verification uses strict OpenSpec validation, isolated Swift/offscreen AppKit suites and Web contract suites; physical screen/VoiceOver delivery is outside that scope.
