## Why

Projects with successful Typst HTML exports can be unavailable when their only compiler warnings concern font fallback or layout instructions that HTML ignores.

## What Changes

- Accept unknown font family warnings and ignored HTML export warnings for `flush` and `scale`.
- Preserve rejection of errors, other unhandled warnings, and structural audit failures.

## Capabilities

### Modified Capabilities

- `reader-html-kernel` — Classify the supported export warnings consistently.

## Impact

The Rust HTML kernel and the Python Reader use the same warning policy for document compilation and incremental updates.
