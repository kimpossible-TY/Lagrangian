# Tasks

## 1. Initial Tailnet latency optimizations (PR #40)

- [x] 1.1 Enable HTTP/1.1 persistent keep-alive and `TCP_NODELAY` across reader, home, proxy, and Rust preview sockets.
- [x] 1.2 Add gzip compression, strong `ETag` / `304 Not Modified` manifest revalidation, `contentHash` section digests, and immutable caching for versioned/vendor assets.
- [x] 1.3 Add `/api/events` and `/d/<id>/api/events` SSE streams and integrate `ReaderRecovery` + `offline-worker.js` bypass + RTT EMA adaptation + `AbortController` cancellation.
- [x] 1.4 Implement 64-hex `knownDigests` WASM compiler delta sync and bounded streaming gzip upload/decompression for `/api/compiler/result`.
- [x] 1.5 Add terminal input coalescing, adaptive SIXEL burst quality, and paged preview stall watchdog.

## 2. Post-merge review remediation (S1–S5)

- [x] 2.1 S1: Document transport, SSE lifecycle, compiler API validation, terminal coalescing, and paged watchdog contracts in OpenSpec.
- [x] 2.2 S2: Emit `event: rotate` on normal `EVENT_LIFETIME_SECONDS` close and handle graceful reconnection without failure backoff or polling fallback in `ReaderRecovery`.
- [x] 2.3 S3: Consolidate duplicated transport/cache helpers (`etag_matches`, `static_asset_payload`, `send_transport_headers`, `IMMUTABLE`) into `http.py` and reuse from `home.py`.
- [x] 2.4 S4: Unify `/api/compiler/poll` `knownDigests` validation onto `pool.checked_known_digests` (strict 64-hex).
- [x] 2.5 S5: Reject disabled `compiler_pool` POST requests with `503` before reading headers or up to 90 MiB request bodies.
- [x] 2.6 Add regression tests (`test_server_transport_perf.py`, `test_web_reader_perf.mjs`) and register native-reader delivery provenance.
