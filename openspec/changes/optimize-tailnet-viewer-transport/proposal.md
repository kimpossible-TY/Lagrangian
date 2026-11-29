# Proposal

## Why

Remote reading over Tailnet suffers from high per-request latency when opening documents, scrolling across sections, syncing browser WASM compile inputs, interacting with the terminal reader, and maintaining paged preview connections. Each layer repeated cold connections, full payload transfers, fixed 3s polling, and uncoalesced UI updates.

## What Changes

- **HTTP transport, compression, caching, and SSE (`tools/flow-reader/flow_reader/server/`)**:
  - Enable HTTP/1.1 persistent keep-alive connections and `TCP_NODELAY` across reader, home, and preview proxy sockets.
  - Consolidate shared HTTP framing, gzip negotiation, ETag matching (`304 Not Modified`), and static asset caching policy into single-owner helpers in `http.py` consumed by `home.py` and `http.py`.
  - Add `/api/events` (and `/d/<id>/api/events`) Server-Sent Events push streams with named `event: rotate` frames upon normal stream lifetime expiry (`EVENT_LIFETIME_SECONDS`), eliminating failure backoff and permanent polling downgrade.
  - Reject disabled browser compiler POST routes (`503` with `Connection: close`) before reading request headers/bodies up to `MAX_COMPILER_RESULT`, and unify `knownDigests` validation to `pool.checked_known_digests`.
- **Web reader sync and delta compilation (`tools/flow-reader/web/`)**:
  - Consume SSE state pushes with graceful `rotate` reconnection, parallel section prefetching, RTT EMA adaptation, `contentHash`-aware section reuse, Cache-First immutable service-worker routes, and `AbortController` stale cancellation.
  - Forward bounded 64-hex `knownDigests` during `/api/compiler/poll` so repeated WASM compiles omit unchanged base64 inputs (`cached: true`), and gzip-compress `/api/compiler/result` uploads with streaming server decompression.
- **Terminal reader and paged preview (`tools/flow-reader/terminal/`, `crates/tinymist/src/tool/preview/`, `tools/typst-preview-frontend/`)**:
  - Add terminal input coalescing and adaptive SIXEL burst quality.
  - Enable `TCP_NODELAY` in the Rust preview HTTP/WS server and add an activity stall watchdog and RTT EMA in the paged frontend WebSocket client.

## Capabilities

### Modified Capabilities

- `responsive-reader`: HTTP/1.1 transport, SSE push with graceful rotation, Web reader caching/RTT adaptation, WASM delta sync/gzip upload, and compiler API validation/early rejection contracts.
- `terminal-reader`: Terminal input coalescing and adaptive SIXEL burst quality contracts.
- `shared-flow-preview`: Paged preview socket `TCP_NODELAY`, stall watchdog, and RTT EMA transport contract.

## Impact

- `tools/flow-reader/flow_reader/` (`server/`, `compiler/`, `document/`), `tools/flow-reader/web/`
- `tools/flow-reader/terminal/`
- `crates/tinymist/src/tool/preview/http.rs`, `tools/typst-preview-frontend/src/`
- `tools/flow-reader/tests/`, `tests/flow-app/`
- Native reader provenance metadata (`backend-delivery.json`, `native-reader-delivery.typ`)

## Non-goals

- Changing native Swift UI layout rules, document source mutation semantics, or reader security/origin/revision boundaries.
- Introducing HTTP/2 or QUIC termination inside the local loopback server.
