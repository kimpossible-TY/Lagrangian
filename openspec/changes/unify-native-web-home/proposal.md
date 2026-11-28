## Why

The native Home currently hides documents behind a picker and expands a fixed window for feedback. The Web Viewer already presents a searchable document library. A shared information architecture makes document choice, project actions and app settings discoverable while retaining native service and Reader ownership.

## What Changes

- Replace the compact native Home with a resizable, scrollable library, traffic-light-safe brand header, live title search, document count, keyed cards and explicit project menus.
- Distinguish empty, search-empty, preparing, running, stopped and failed states using controlled Korean copy, shape and color. Bind errors and logs to the failed project; announce copy feedback.
- Support keyboard navigation, active-project accents, stable focus and scroll during asynchronous status refresh, and Reduced Motion.
- Unify Settings in a bounded scrollable sheet that opens without a project. Apply appearance and login preferences immediately; save or discard project edits separately.
- Preserve menu-bar identity, existing selectors and keyboard shortcuts, editor consent, offline isolation, settings schema v1 and asynchronous lifecycle policy. Offline card actions open the captured profile's local namespace without changing the active project or entering live Read.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `flow-macos-app`: native library Home, card-scoped actions, accessible status and unified Settings.

## Impact

Only native AppKit presentation, source registration and isolated offscreen tests change. `NativeHomeView` owns library geometry and focus; `FlowApp` composes existing `ProjectService` and `ReadingSessionController`. Existing cream/dark/high-contrast tokens remain unchanged. Web assets are the IA reference and are read only. This supersedes only the compact Home presentation in the active `implement-native-reader-app` change; Reader, editor, service, transport and delivery contracts remain with their existing owners.

## Non-goals

No engine build, backend or schema changes, desktop automation, installed app replacement, live launchd operations, release metadata or web changes. Verification uses headless CLI, Swift compilation and offscreen AppKit only.
