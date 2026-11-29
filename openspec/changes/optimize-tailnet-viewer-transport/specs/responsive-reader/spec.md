## ADDED Requirements

### Requirement: Persistent HTTP/1.1 transport and versioned cache revalidation
The HTML Reader server SHALL maintain HTTP/1.1 keep-alive connections with `TCP_NODELAY`, shared transport headers, gzip response compression, and strong `ETag` revalidation on revision-pinned manifests (`304 Not Modified`) while serving immutable versioned sections and assets under single-owner helpers in `http.py`.

#### Scenario: Shared transport and manifest revalidation
- **WHEN** a client requests `/api/manifest?revision=<rev>` with a matching `If-None-Match` tag or requests static assets from Reader or Homepage handlers
- **THEN** the server uses shared header/payload helpers to return `304 Not Modified` without a body or gzipped responses with consistent `Cache-Control`, `Vary`, and `X-Content-Type-Options` headers

### Requirement: Graceful SSE stream rotation without polling downgrade
The `/api/events` and `/d/<id>/api/events` SSE endpoints SHALL emit `event: rotate\ndata: {}\n\n` when closing after `EVENT_LIFETIME_SECONDS`, and `ReaderRecovery` SHALL reconnect immediately with reset failure counters instead of degrading into fixed 3s polling.

#### Scenario: Multi-cycle server lifetime rotation
- **WHEN** the SSE stream reaches its server lifetime limit and emits `event: rotate` across repeated cycles
- **THEN** `ReaderRecovery` opens a replacement `EventSource` with `eventsFailures === 0`, `eventsRetryAt === 0`, and no active polling fallback timer
- **AND** genuine stream errors still apply exponential backoff while subsequent `onopen` resets failure counters

### Requirement: Early compiler service rejection and digest validation parity
The HTTP POST handler SHALL reject `/api/compiler/*` requests when browser compilation is disabled (`503` with `Connection: close`) before reading any request body, and `/api/compiler/poll` SHALL validate `knownDigests` using `checked_known_digests` (strict 64-hex lowercase strings).

#### Scenario: Disabled compiler pool and malformed knownDigests
- **WHEN** a client POSTs up to `MAX_COMPILER_RESULT` bytes to `/api/compiler/result` while `compiler_pool` is disabled, or sends non-64-hex `knownDigests` to `/api/compiler/poll`
- **THEN** disabled compiler requests return `503` with `Connection: close` without reading body bytes
- **AND** invalid `knownDigests` return `400` without invoking `compiler_pool.poll`
