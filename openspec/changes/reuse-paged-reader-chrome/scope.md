# Phase file inventories

Phases 1 through 7 are historical. Phase 8 records the committed review
follow-up and current delivery scope. A marks creation,
M marks modification and D marks deletion. A path can recur across phases.

## 1. Registered chrome

- M `crates/typst-preview/src/actor/render.rs`
- M `crates/typst-preview/src/outline.rs`
- M `docs/tinymist/dev/reader-architecture.typ`
- A `openspec/changes/reuse-paged-reader-chrome/.openspec.yaml`
- A `openspec/changes/reuse-paged-reader-chrome/design.md`
- A `openspec/changes/reuse-paged-reader-chrome/proposal.md`
- A `openspec/changes/reuse-paged-reader-chrome/specs/paged-preview-chrome/spec.md`
- A `openspec/changes/reuse-paged-reader-chrome/tasks.md`
- M `tests/flow-app/test_native_source_binding.py`
- A `tests/preview/fixtures/paged-chrome.typ`
- A `tests/preview/paged-chrome-browser.mjs`
- M `tools/flow-reader/AGENTS.md`
- M `tools/flow-reader/native/runtime/backend-delivery.json`
- M `tools/flow-reader/tests/test_logo_home_swipe.mjs`
- M `tools/flow-reader/tests/test_reader_chrome_contrast.mjs`
- M `tools/flow-reader/web/assets.json`
- M `tools/flow-reader/web/features/navigation/outline.js`
- M `tools/flow-reader/web/features/navigation/reading-navigation.js`
- M `tools/flow-reader/web/reader.css`
- A `tools/reader-common/chrome/chrome.css`
- A `tools/reader-common/chrome/outline-drawer.d.ts`
- A `tools/reader-common/chrome/outline-drawer.js`
- A `tools/reader-common/chrome/outline-list.d.ts`
- A `tools/reader-common/chrome/outline-list.js`
- M `tools/typst-dom/src/typst-doc.mts`
- M `tools/typst-preview-frontend/AGENTS.md`
- M `tools/typst-preview-frontend/index.html`
- A `tools/typst-preview-frontend/src/features/chrome/paged-chrome.css`
- A `tools/typst-preview-frontend/src/features/chrome/paged-chrome.ts`
- M `tools/typst-preview-frontend/src/main.js`
- M `tools/typst-preview-frontend/src/ws.ts`

## 2. Verified Flow

- M `crates/tinymist/src/tool/preview.rs`
- M `crates/tinymist/src/tool/preview/compile.rs`
- A `crates/tinymist/src/tool/preview/flow.rs`
- M `crates/typst-preview/src/actor/render.rs`
- M `crates/typst-preview/src/actor/webview.rs`
- M `crates/typst-preview/src/lib.rs`
- M `crates/typst-preview/src/outline.rs`
- A `crates/typst-preview/src/paged_flow.rs`
- A `docs/tinymist/dev/reader-architecture.md`
- M `docs/tinymist/dev/reader-architecture.typ`
- M `openspec/changes/reuse-paged-reader-chrome/design.md`
- M `openspec/changes/reuse-paged-reader-chrome/proposal.md`
- M `openspec/changes/reuse-paged-reader-chrome/specs/paged-preview-chrome/spec.md`
- M `openspec/changes/reuse-paged-reader-chrome/tasks.md`
- M `scripts/link-docs.mjs`
- M `tests/flow-app/test_native_source_binding.py`
- A `tests/preview/fixtures/paged-flow.typ`
- M `tests/preview/paged-chrome-browser.mjs`
- A `tests/preview/paged-flow-browser.mjs`
- A `tests/preview/paged-flow-fixture.py`
- M `tools/flow-reader/AGENTS.md`
- M `tools/flow-reader/flow_reader/server/cli.py`
- M `tools/flow-reader/flow_reader/server/preview_proxy.py`
- M `tools/flow-reader/flow_reader/server/routing.py`
- M `tools/flow-reader/flow_reader/server/state.py`
- A `tools/flow-reader/flow_reader/services/paged_flow.py`
- M `tools/flow-reader/native/runtime/backend-delivery.json`
- M `tools/flow-reader/tests/test_flow_drawer.mjs`
- M `tools/flow-reader/tests/test_flow_model.mjs`
- A `tools/flow-reader/tests/test_paged_flow.py`
- M `tools/flow-reader/web/assets.json`
- M `tools/flow-reader/web/features/flow/controller.js`
- D `tools/flow-reader/web/features/flow/model.js`
- M `tools/flow-reader/web/index.html`
- M `tools/flow-reader/web/reader.css`
- M `tools/reader-common/chrome/chrome.css`
- A `tools/reader-common/flow/drawer.d.ts`
- A `tools/reader-common/flow/drawer.js`
- A `tools/reader-common/flow/flow.css`
- A `tools/reader-common/flow/model.js`
- A `tools/reader-common/flow/view.d.ts`
- A `tools/reader-common/flow/view.js`
- M `tools/typst-dom/src/typst-doc.mts`
- M `tools/typst-preview-frontend/AGENTS.md`
- M `tools/typst-preview-frontend/src/features/chrome/paged-chrome.css`
- M `tools/typst-preview-frontend/src/features/chrome/paged-chrome.ts`
- A `tools/typst-preview-frontend/src/features/chrome/paged-flow.ts`
- M `tools/typst-preview-frontend/src/ws.ts`

## 3. Integrated review corrections

- M `crates/tinymist/src/tool/preview/flow.rs`
- M `crates/typst-preview/src/outline.rs`
- M `crates/typst-preview/src/paged_flow.rs`
- M `docs/tinymist/dev/reader-architecture.md`
- M `docs/tinymist/dev/reader-architecture.typ`
- M `openspec/changes/reuse-paged-reader-chrome/design.md`
- M `openspec/changes/reuse-paged-reader-chrome/specs/paged-preview-chrome/spec.md`
- M `openspec/changes/reuse-paged-reader-chrome/tasks.md`
- M `tests/flow-app/test_native_source_binding.py`
- M `tests/preview/fixtures/paged-chrome.typ`
- M `tests/preview/paged-chrome-browser.mjs`
- M `tests/preview/paged-flow-browser.mjs`
- M `tests/preview/paged-flow-fixture.py`
- M `tools/flow-reader/flow_reader/compiler/inputs.py`
- M `tools/flow-reader/flow_reader/server/state.py`
- M `tools/flow-reader/flow_reader/services/chapter_flow.py`
- M `tools/flow-reader/flow_reader/services/paged_flow.py`
- M `tools/flow-reader/native/runtime/backend-delivery.json`
- M `tools/flow-reader/tests/test_paged_flow.py`
- M `tools/reader-common/chrome/outline-list.d.ts`
- M `tools/reader-common/chrome/outline-list.js`
- M `tools/typst-preview-frontend/src/features/chrome/paged-chrome.ts`
- A `tools/typst-preview-frontend/src/features/chrome/paged-flow.test.ts`
- M `tools/typst-preview-frontend/src/features/chrome/paged-flow.ts`

## 4. Jump clearance

- M `openspec/changes/reuse-paged-reader-chrome/design.md`
- M `openspec/changes/reuse-paged-reader-chrome/proposal.md`
- M `openspec/changes/reuse-paged-reader-chrome/specs/paged-preview-chrome/spec.md`
- M `openspec/changes/reuse-paged-reader-chrome/tasks.md`
- M `tests/flow-app/test_native_source_binding.py`
- M `tests/preview/paged-chrome-browser.mjs`
- M `tests/preview/paged-flow-browser.mjs`
- A `tests/preview/paged-jump-geometry.mjs`
- M `tools/flow-reader/native/runtime/backend-delivery.json`
- M `tools/typst-preview-frontend/src/features/chrome/paged-chrome.ts`

## 5. Document navigator and initial review corrections

- M `openspec/changes/reuse-paged-reader-chrome/design.md`
- M `openspec/changes/reuse-paged-reader-chrome/proposal.md`
- M `openspec/changes/reuse-paged-reader-chrome/specs/paged-preview-chrome/spec.md`
- M `openspec/changes/reuse-paged-reader-chrome/tasks.md`
- M `tests/flow-app/test_native_source_binding.py`
- M `tests/preview/paged-flow-browser.mjs`
- M `tests/preview/paged-jump-geometry.mjs`
- M `tools/flow-reader/flow_reader/compiler/inputs.py`
- M `tools/flow-reader/flow_reader/server/state.py`
- M `tools/flow-reader/flow_reader/services/accepted_snapshot.py`
- M `tools/flow-reader/native/runtime/backend-delivery.json`
- M `tools/flow-reader/tests/test_paged_flow.py`
- M `tools/typst-preview-frontend/index.html`
- M `tools/typst-preview-frontend/src/features/chrome/paged-chrome.css`
- M `tools/typst-preview-frontend/src/features/chrome/paged-chrome.ts`
- M `tools/typst-preview-frontend/src/ws.ts`

## 6. Compiler-evidence audit

- M `crates/tinymist-cli/src/cmd/reader_compile.rs`
- M `openspec/changes/reuse-paged-reader-chrome/design.md`
- M `openspec/changes/reuse-paged-reader-chrome/proposal.md`
- A `openspec/changes/reuse-paged-reader-chrome/scope.md`
- M `openspec/changes/reuse-paged-reader-chrome/specs/paged-preview-chrome/spec.md`
- M `openspec/changes/reuse-paged-reader-chrome/tasks.md`
- M `tests/flow-app/test_native_source_binding.py`
- M `tests/preview/paged-flow-browser.mjs`
- M `tools/flow-reader/flow_reader/compiler/build.py`
- M `tools/flow-reader/flow_reader/compiler/execution.py`
- M `tools/flow-reader/flow_reader/compiler/inputs.py`
- M `tools/flow-reader/flow_reader/server/state.py`
- M `tools/flow-reader/flow_reader/services/accepted_snapshot.py`
- M `tools/flow-reader/flow_reader/services/compile_daemon.py`
- M `tools/flow-reader/flow_reader/services/paged_flow.py`
- M `tools/flow-reader/native/runtime/backend-delivery.json`
- M `tools/flow-reader/tests/test_paged_flow.py`
- M `tools/flow-reader/tests/test_resident_compiler.py`
- M `tools/typst-preview-frontend/src/features/chrome/paged-chrome.ts`

## 7. Frame proof review corrections

The worker commits through `b92565706b39a22780bbe70af3613aa3b8aa0829`
contain the implementation and its regressions. The closeout commits update
this OpenSpec change and the native delivery manifest and its owning golden
test.

- M `crates/tinymist-cli/src/cmd/reader_compile.rs`
- M `crates/tinymist/src/tool/preview/compile.rs`
- M `crates/tinymist/src/tool/preview/flow.rs`
- M `crates/typst-preview/src/actor/webview.rs`
- M `crates/typst-preview/src/lib.rs`
- M `crates/typst-preview/src/paged_flow.rs`
- M `openspec/changes/reuse-paged-reader-chrome/design.md`
- M `openspec/changes/reuse-paged-reader-chrome/proposal.md`
- M `openspec/changes/reuse-paged-reader-chrome/scope.md`
- M `openspec/changes/reuse-paged-reader-chrome/specs/paged-preview-chrome/spec.md`
- M `openspec/changes/reuse-paged-reader-chrome/tasks.md`
- M `tests/flow-app/test_native_source_binding.py`
- M `tests/preview/paged-chrome-browser.mjs`
- M `tools/flow-reader/flow_reader/compiler/build.py`
- M `tools/flow-reader/flow_reader/compiler/inputs.py`
- M `tools/flow-reader/flow_reader/compiler/packages.py`
- M `tools/flow-reader/flow_reader/server/state.py`
- M `tools/flow-reader/flow_reader/services/paged_flow.py`
- M `tools/flow-reader/native/runtime/backend-delivery.json`
- M `tools/flow-reader/tests/test_flow_drawer.mjs`
- M `tools/flow-reader/tests/test_paged_flow.py`
- M `tools/flow-reader/web/features/flow/controller.js`
- M `tools/reader-common/flow/drawer.d.ts`
- M `tools/reader-common/flow/drawer.js`
- M `tools/typst-preview-frontend/src/features/chrome/paged-chrome.ts`
- M `tools/typst-preview-frontend/src/features/chrome/paged-flow.test.ts`
- M `tools/typst-preview-frontend/src/features/chrome/paged-flow.ts`
- M `tools/typst-preview-frontend/src/ws.ts`

## 8. Committed review follow-up

- M `crates/tinymist-cli/src/cmd/reader_compile.rs`
- M `crates/tinymist-vfs/src/lib.rs`
- M `crates/tinymist-vfs/src/system.rs`
- M `crates/tinymist/src/tool/preview/flow.rs`
- M `docs/tinymist/dev/reader-architecture.md`
- M `docs/tinymist/dev/reader-architecture.typ`
- M `openspec/changes/reuse-paged-reader-chrome/design.md`
- M `openspec/changes/reuse-paged-reader-chrome/proposal.md`
- M `openspec/changes/reuse-paged-reader-chrome/scope.md`
- M `openspec/changes/reuse-paged-reader-chrome/specs/paged-preview-chrome/spec.md`
- M `openspec/changes/reuse-paged-reader-chrome/tasks.md`
- M `tests/flow-app/test_native_source_binding.py`
- M `tests/preview/fixtures/paged-flow.typ`
- M `tests/preview/paged-flow-browser.mjs`
- M `tools/flow-reader/flow_reader/compiler/build.py`
- M `tools/flow-reader/flow_reader/compiler/inputs.py`
- M `tools/flow-reader/flow_reader/services/paged_flow.py`
- M `tools/flow-reader/native/runtime/backend-delivery.json`
- M `tools/flow-reader/tests/test_paged_flow.py`
- M `tools/flow-reader/tests/test_web_reader_perf.mjs`
- M `tools/flow-reader/web/features/flow/controller.js`
- M `tools/flow-reader/web/features/session/transport.js`
- M `tools/reader-common/flow/drawer.d.ts`
- M `tools/reader-common/flow/drawer.js`
- M `tools/reader-common/session/activity.d.ts`
- M `tools/reader-common/session/activity.js`
- M `tools/typst-preview-frontend/src/features/chrome/paged-chrome.ts`
- M `tools/typst-preview-frontend/src/features/chrome/paged-flow.test.ts`
- M `tools/typst-preview-frontend/src/features/chrome/paged-flow.ts`
- M `tools/typst-preview-frontend/src/features/navigation/change-navigation.ts`
- M `tools/typst-preview-frontend/src/ws.ts`
