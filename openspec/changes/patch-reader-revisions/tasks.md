## Implementation and verification

- [x] Patch compatible mounted sections and preserve independently prepared blocks. <!-- evidence: file=tools/flow-reader/web/features/session/continuous-sections.js test=tools/flow-reader/tests/test_web_reader_perf.mjs#sectionRevisionPlan commit=65e36a71 -->
- [x] Reuse verified previous section and asset response identities during offline saves. <!-- evidence: file=tools/flow-reader/web/features/session/offline-worker.js test=tools/flow-reader/tests/test_offline.mjs#versionedResources commit=65e36a71 -->
- [x] Expose bounded changed-section hints in accepted state. <!-- evidence: file=tools/flow-reader/flow_reader/server/state.py test=tools/flow-reader/tests/test_server_transport_perf.py#test_sse_section_delta_tracks_publication_and_omits_large_changes commit=65e36a71 -->
- [x] Verify real browser node identity, selection and scroll behavior and run the Reader test suites. <!-- evidence: file=tools/flow-reader/web/reader.js test=tools/flow-reader/tests/session-recovery-browser.mjs#patchOnly commit=38fa79f4 -->
- [x] Validate documents and register native delivery sources. <!-- evidence: file=docs/tinymist/dev/web-computation.typ test=tests/flow-app/test_native_source_binding.py#test_fixed_owner_and_historical_bytes_are_distinct commit=f18fbe42 -->
