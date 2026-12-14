# Tasks

- [x] Create the OpenSpec change and explicitly supersede the empty-Escape and empty-open persistence clauses in `polish-inline-ask-streaming-ux` and `redesign-inline-ask-floating-capsule`.
- [x] Keep open-only conversations in the pending cache and delete legacy `empty_idle` rows instead of reusing them in `ParagraphChat.open()`.
- [x] Refresh pending LRU order when `_remember_pending()` reinserts an existing identity.
- [x] Assert in native service tests that open-only conversation `b` is absent from `list()` and appears with an independent draft after saving one.
- [x] Filter `this.discarded` identities in `reload()`/history receivers before `state.accept()`, releasing them only after a clear-draft request settles or an explicit `submit()` reopens them.
- [x] Track scheduled/in-flight non-empty draft saves and send an empty draft clear when an empty conversation closes.
- [x] Add Node regressions for a racing `api/chat/list` during discard, a scheduled non-empty draft clear and an acknowledged in-flight draft clear.
- [x] Keep request-local discard tracking for lists and SSE streams started before close, covering a newer reload after both successful and failed clears and releasing tracking on completion/failure.
- [x] Document and test untouched discards remaining hidden until explicit reopen when no host clear is needed.
- [x] Add Python regressions for LRU refresh on a reused non-first pending entry and legacy `empty_idle` cleanup in `open()`.
- [x] Run focused Python/Node suites, syntax checks and `yarn lint:readers`.
