# Design

## Context

Lagrangian serves the HTML Reader, browser WASM compiler endpoints, terminal SIXEL host, and paged Tinymist preview over Tailscale Tailnet. Over higher-RTT cellular/WAN links, connection setup, uncompressed transfers, redundant WASM base64 uploads, uncoalesced pointer/key events, and fixed-cadence polling dominate perceived latency.

## Decisions

### 1. Single-owner HTTP/1.1 transport, compression, and cache policy
- `flow_reader/server/http.py` owns shared transport helpers: `IMMUTABLE`, `COMPRESSIBLE_STATIC_SUFFIXES`, `etag_matches`, `static_asset_payload`, and `send_transport_headers`.
- Both document handlers (`http.py`) and Homepage handlers (`home.py`) delegate shared HTTP/1.1 keep-alive framing, `Connection: close` on unread POST rejections, `Cache-Control`, `Vary: Accept-Encoding`, `Content-Encoding: gzip`, and `X-Content-Type-Options: nosniff` to `send_transport_headers`, while retaining endpoint-specific `Referrer-Policy`, `Content-Security-Policy`, and `Set-Cookie` headers.
- Versioned `/api/sections/<id>?revision=...`, `/api/assets/<id>`, `/vendor/...`, and pinned `/compiler-assets/...` responses use `IMMUTABLE`; `/api/manifest?revision=...` uses `Cache-Control: no-cache` with strong SHA-256 `ETag` and `304 Not Modified` validation.

### 2. Graceful SSE rotation vs. connection failure backoff
- `Handler.state_events` streams initial and state-change JSON frames, periodic `: keepalive` comments, and closes cleanly at `EVENT_LIFETIME_SECONDS` after emitting `event: rotate\ndata: {}\n\n`.
- `ReaderRecovery` (`web/features/session/recovery.js`) listens for `rotate` and calls `rotateEvents()`, reconnecting immediately with `eventsFailures = 0` and `eventsRetryAt = 0` instead of incrementing failure backoff or triggering polling timers. `onopen` also clears transient `eventsFailures`/`eventsRetryAt`. Genuine transport `onerror` events continue exponential backoff and immediate fallback refresh.

### 3. Compiler API early rejection and digest validation parity
- `Handler.do_POST` checks `if path in compiler_actions and not compiler_pool:` immediately after origin validation and before parsing headers or reading up to `MAX_COMPILER_RESULT` (90 MiB), returning `503` with `Connection: close` and zero body bytes consumed.
- `/api/compiler/poll` validates `knownDigests` with `pool.checked_known_digests` (strict 64-character lowercase hex, max 8,192 items) so HTTP validation matches `BrowserCompilePool.poll`.
- `/api/compiler/result` supports streaming gzip decompression via `read_json_body` capped at `MAX_COMPILER_RESULT` expanded bytes, aborting and closing immediately on overflow without draining remaining wire bytes.

### 4. Web client adaptation, terminal coalescing, and paged watchdog
- Web reader tracks smoothed RTT EMA in `ReaderTransport`, scales prefetch concurrency and scroll-burst debounce dynamically, preserves DOM for unchanged `contentHash` sections, and aborts stale fetches via `AbortController`.
- `terminal/host.mjs` and `sixel.mjs` coalesce rapid input/wheel bursts and temporarily lower SIXEL quantization during active motion before restoring full quality on settle.
- `crates/tinymist/src/tool/preview/http.rs` enables `TCP_NODELAY` on paged sockets, while `typst-preview-frontend` adds an activity-based stall watchdog and RTT EMA without altering document geometry or edit protocols.
