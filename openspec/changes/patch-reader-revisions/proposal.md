## Why

> The [Reader device compiler retirement](../retire-reader-device-compiler/proposal.md)
> supersedes the browser compilation and High setting described by this change.


A single changed paragraph can remount the current section and restart local rendering. Background offline saves also download section and asset bytes already present in the last accepted snapshot.

## What Changes

- Preserve mounted sections and matching blocks in a compatible revised reading slice.
- Reuse matching section responses and content-addressed assets across offline snapshots.
- Include a bounded list of changed section IDs in Reader state events.

## Capabilities

### New Capabilities

- `incremental-reader-revisions` — scoped DOM replacement and offline cache reuse.

## Impact

The Web Viewer, Reader state transport, service worker, and Reader delivery source inventory change.
