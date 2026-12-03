## Implementation and verification

- [x] Stabilize and cache file-local carriers within a Reader session. <!-- evidence: file=tools/flow-reader/flow_reader/compiler/source_map.py test=tools/flow-reader/tests/test_source_map_incremental.py#test_edit_reuses_other_carriers_and_removed_files_leave_no_ranges commit=52055c9c -->
- [x] Isolate carrier overlays in a warm resident slot and fuse extraction. <!-- evidence: file=crates/tinymist-cli/src/cmd/reader_compile.rs test=tools/flow-reader/tests/test_source_map_incremental.py#test_live_resident_mapping_matches_cold_kernel_across_source_edits commit=08151e5f -->
- [x] Attach an initial partial map for exact plain-text matches. <!-- evidence: file=tools/flow-reader/flow_reader/server/state.py test=tools/flow-reader/tests/test_source_map_incremental.py#sourceMapProvisional commit=08151e5f -->
- [x] Verify the live engine against cold mapping across edits and removals. <!-- evidence: file=tools/flow-reader/flow_reader/services/compile_daemon.py test=tools/flow-reader/tests/test_source_map_incremental.py#compile_cold commit=08151e5f -->
- [x] Validate documents and register the native delivery sources. <!-- evidence: file=docs/tinymist/dev/reader-architecture.typ test=tests/flow-app/test_native_source_binding.py#test_fixed_owner_and_historical_bytes_are_distinct commit=abad5db4 -->
