## 1. HTML warning policy

- [x] 1.1 Apply and test the warning classification in the Rust kernel. <!-- evidence: file=crates/tinymist-reader-html/src/audit.rs test=crates/tinymist-reader-html/src/audit.rs#layout_warnings_preserve_content_gate commit=8fab0a00 -->
- [x] 1.2 Verify initial and incremental Python validation accept font fallback and flush while rejecting scale. <!-- evidence: file=tools/flow-reader/flow_reader/compiler/audit.py test=tools/flow-reader/tests/test_build.py#test_layout_warnings_preserve_content_gate commit=8fab0a00 -->
