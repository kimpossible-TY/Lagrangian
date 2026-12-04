## Why

The server now handles document compilation and publishes accepted revisions. The
browser worker adds a separate compiler, requires a large download, and relies on a
viewer staying connected. Retire the worker and the related settings for every
Reader deployment.

## What Changes

- Make the Reader host the sole executor of Typst document compilation.
- Remove the viewer's Low and High settings, compiler diagnostics, worker, and
  server configuration and launch options for browser compilation.
- Upgrade managed installations by clearing the old activation setting and staging
  the new release without generated compiler assets.
- Keep the existing device-side layout of accepted output, offline reading, and
  highlight synchronization.

## Capabilities

### New Capabilities

- `reader-server-compilation`: Server execution and upgrade behavior after retiring the browser compiler.

### Modified Capabilities

- None.

## Impact

The HTML Reader frontend, server, installation, and migration paths change. This
supersedes browser worker and settings requirements in the earlier responsive
Reader, resident compiler, and Reader revision changes. The standalone
browser-compiler benchmark stays available under the test harness.
