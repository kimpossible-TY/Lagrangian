## 1. Server and delivery

- [x] 1.1 Remove browser worker execution, activation, and asset distribution. Return disabled status to cached clients. <!-- evidence: file=tools/flow-reader/flow_reader/server/http.py test=tools/flow-reader/tests/test_server_transport_perf.py#test_retired_compiler_cannot_be_reached_on_direct_or_mounted_reader commit=c7c583a7 -->
- [x] 1.2 Strip the legacy setting on installation and preserve immutable release retention. <!-- evidence: file=tools/flow-reader/install.py test=tools/flow-reader/tests/test_install.py#test_upgrade_preserves_immutable_legacy_release_until_next_upgrade commit=c7c583a7 -->

## 2. Reader and verification

- [x] 2.1 Remove viewer controls and diagnostics, preserving document layout and reading status. <!-- evidence: file=tools/flow-reader/web/reader.js test=tools/flow-reader/tests/session-recovery-browser.mjs#beforeCompilerRequests commit=c7c583a7 -->
- [x] 2.2 Verify the direct and mounted viewer, cached preferences, installation and rollback, and update the maintained documentation. <!-- evidence: file=tools/flow-reader/web/features/session/offline-worker.js test=tools/flow-reader/tests/test_resident_compiler_web.mjs#runOfflineWorker commit=c7c583a7 -->
