## 1. Unified implementation and contract alignment

- [x] 1.1 Preserve the native library, card-scoped actions, keyboard navigation, failure attribution, isolated appearance and asynchronous lifecycle contracts from H1–H11/S1–S4/R1–R3 in [design.md](design.md#verification-and-acceptance-mapping).
- [x] 1.2 Align proposal scope to both `flow-macos-app` and `reader-architecture`, including Web `976cac58`, Native Home `e9c96387`, split Settings `e95246fa` and SRD02F `ef506e08`.
- [x] 1.3 Keep every requirement summary strictly below 450 characters; move detailed dimensions, conditions and acceptance behavior into scenarios.
- [x] 1.4 Document shared non-gear Orbital Dial identity and accessible `설정`; keep exact shared 24×24 geometry in design and geometry tests.
- [x] 1.5 Specify Home header/count/search alignment, content-sized banners/cards, left refresh link and O(N) reconciliation using profile/match ID Sets and retained card dictionaries.
- [x] 1.6 Specify separate top-origin flipped App/Project Settings sheets, immediate app preferences, single App Close, chevron service disclosure, project switching/H4, inline browse, port/URL columns and fixed Cancel/Save.
- [x] 1.7 Specify immediate synchronous/asynchronous save-error visibility and accessibility-contrast card invalidation in both native sheets.

## 2. Prior EGM findings resolved in this revision

- [x] 2.1 Remove stale Web-read-only/excluded scope and single-sheet descriptions across all five artifacts.
- [x] 2.2 Resolve SRD01W's four Major findings and Nit: semantic dial identity/label without SVG coordinates in the requirement; authoritative selector/account/served-Home/contrast suites; initially collapsed native details/summary with keyboard/screen-reader semantics and three key-value rows; failure feedback outside the disclosure; measurable WCAG AA text ≥4.5:1 and control/focus ≥3:1 across Light/Dark.
- [x] 2.3 Define H11 pre-Profile Add failure ownership: active Profile gets named banner/detail/card/exact log; no active Profile gets global detail/safe banner/no card/logRoot. Distinguish source-contract coverage from executed active-profile fixtures.
- [x] 2.4 Define the Save-only Settings-local error exception versus Read through `saveProfile`; split H10 acceptance and cite each owning fixture without claiming dedicated coverage for foreign-failure Save or no-active Add.
- [x] 2.5 Separate concise invariants, presentation attribution, controller ownership and threading paragraphs; omit duplicate private predicate bookkeeping.
- [x] 2.6 Keep regression chronology, harness reproduction and checkout-artifact guidance here; consolidate the loaded-PDF/physical-delivery caveat below.

## 3. Regression chronology and historical evidence

All results in this section are historical, not fresh verification of this Markdown revision. Prior path-count and byte-comparison claims applied to their own revisions only.

| Revision / stage | Regression scope | Recorded sequential results |
| --- | --- | --- |
| `b0691b83` baseline | Native library, card operations, offline profile isolation and identity | Strict exit 0; ReadingUI/NativeShell 27 pass; ReadingSessions 29 pass; optional offline/identity integration 6 pass |
| Review fixes on `b0691b83` | Reader Find sender tag, cancelled preparation, stale/coalesced inventory, B selection-save attribution, Reader appearance precedence, full H4 | Strict exit 0; UI 33 pass; sessions 29 pass |
| Follow-up on `2c93f6c8` | Cross-mode Reader appearance S3, post-failure inventory H6, delayed inactive-selection snapshot isolation H7 | Strict exit 0; UI 36 pass (83.420s); sessions 29 pass (9.017s) |
| Service observation on `9ccd1e28` | External stop/start after failure H8; retained failure/logs | Strict exit 0; UI 38 pass (103.005s); sessions 29 pass (8.629s) |
| Passive-probe isolation on `2c318b9d` | H9 foreign-failure retention, prior-card reconciliation, S2 seven-field draft discard/selection rollback | Strict exit 0; UI 40 pass (75.957s); sessions 29 pass (9.963s) |
| Explicit origin on `a7ce427c` | Explicit failures without busy transition; pre-mutation Read/Add H10/H11 with running/stopped B | Strict exit 0; UI 42 pass (75.835s); sessions 29 pass (7.986s) |
| Web `976cac58` | Dial SVG, card-grouped dialog, preserved hooks/account states, interaction contrast | Existing implementation and contract suites are the reference; fresh selected Web execution is recorded below |
| Native `e9c96387` / `e95246fa` / SRD02F `ef506e08` | Dial/Home refinements; split sheets; visible save errors and contrast invalidation | Current implementation baseline for this alignment; fresh execution is recorded below |

Earlier attempts found a redundant Swift cast and an obsolete passive-sleep error-brand expectation; those were corrected in their implementation revisions. Elevated-load runs also encountered AppKit subprocess timeouts/refresh waits. Only the passing final runs in the table count as historical success; unchanged time limits and unchanged sources passed after those transient failures.

## 4. Harness reproduction and checkout hygiene

Run from the repository root with macOS, Xcode command-line tools/AppKit/Foundation SDK, `/opt/homebrew/bin/python3`, Node, installed repository dependencies and `openspec`. Use the exact four sequential commands in [design.md](design.md#verification-and-acceptance-mapping). Always run Python with `-B`; also inherit `PYTHONDONTWRITEBYTECODE=1` into subprocesses. Repeated unittest filters `-k ReadingUI -k NativeShell` select either class. The module also expands the legacy single-expression filter; inspect actual test counts so empty selection is never accepted.

Swift fixtures compile current registered sources for arm64 macOS 13 with warnings as errors. They use hidden AppKit windows, prohibited activation, injected service/storage operations and self-cleaning temporary directories. Invisible windows cannot become key through `makeKey()`; `OffscreenApplication` overrides key-window lookup while retaining real Reader windows, first responder and responder-chain dispatch. The lock-protected Services fixture retains its Sendable contract for gated observations.

Historical optional recovery/identity integration used read-only prebuilt compiler/runtime inputs and a self-cleaning DevSSD temporary root with the shared Swift build lock. Recovery rejects symlink ancestors; Foundation may normalize `/private/var` back to `/var`, so use a non-symlink DevSSD temporary root for that optional fixture. This does not alter product recovery rules.

No generated binaries, temporary fixtures, `__pycache__`, bytecode or `error.log` belong in this checkout. This documentation-only revision may write only proposal.md, design.md, tasks.md and the two delta specs. Tests use isolated temporary data; no app installation/restart, live launchd operation, interactive desktop automation or Rust compilation is part of verification.

### Evidence limits

Loaded-PDF rendering preservation and physical screen/VoiceOver delivery remain outside these headless fixtures; S3 verifies retained theme properties, chrome/view visibility and Reflow transitions using simulated offline status. Web contrast tests inspect declarations and resolved palettes, not pixels. Web native `<details>`/`<summary>` keyboard and screen-reader operation is specified from HTML semantics, without claiming a physical assistive-technology run. The rendered Web selector fixture is optional and skips unless `FLOW_READER_PLAYWRIGHT_MODULE` is configured. `test_homepage.py` is the authoritative served-structure/geometry suite but is not one of the four requested commands. Historical R2/R3 integration was not freshly rerun. No-active Add and foreign-failure Save clearing are source-contract checks without dedicated acceptance fixtures in this sequence. These limits do not represent new implementation work in this five-file alignment. The <16ms reconciliation budget is an unmeasured design target.

## 5. Fresh sequential verification (2026-11-28)

Baseline: branch `feat/unify-native-web-home-20261128`, source HEAD `ef506e08` (SRD02F), clean working tree before this five-file Markdown edit.

- [x] 5.1 Run strict OpenSpec with exit 0 and zero warnings.
- [x] 5.2 Run ReadingUI/NativeShell with zero failures/errors.
- [x] 5.3 Run ReadingSessions with zero failures/errors.
- [x] 5.4 Run the four selected Web Node suites with zero failures/errors; report any optional skip explicitly.
- [x] 5.5 Inspect all five documents for cross-file consistency and listed EGM resolutions; verify diff/links/summary lengths and absence of checkout artifacts.
- [x] 5.6 Create one Conventional Commit: `docs(openspec): align native and web home/settings specs and design`; confirm a clean working tree.

The four requested commands ran sequentially against the unchanged implementation at `ef506e08`, with `PYTHONDONTWRITEBYTECODE=1` inherited for test subprocesses and `-B` on every Python invocation:

| Order | Command | Actual result |
| --- | --- | --- |
| 1 | `openspec validate unify-native-web-home --strict` | Exit 0, valid, zero warnings |
| 2 | `/opt/homebrew/bin/python3 -B -m unittest tests/flow-app/test_flow_ui.py -k ReadingUI -k NativeShell -v` | Exit 0; 43 tests, 0 failures, 0 errors, 0 skips (65.579s) |
| 3 | `/opt/homebrew/bin/python3 -B -m unittest tests/flow-app/test_reading_session.py -v` | Exit 0; 29 tests, 0 failures, 0 errors, 0 skips (7.116s) |
| 4 | `node --test tools/flow-reader/tests/test_home_assets.mjs tools/flow-reader/tests/test_home_hover_contrast.mjs tools/flow-reader/tests/test_home_account.mjs tools/flow-reader/tests/test_selector_contract.mjs` | Exit 0; 42 tests, 41 pass, 0 failures, 0 cancellations, 1 optional rendered-fixture skip (207.562ms); `FLOW_READER_PLAYWRIGHT_MODULE` unset |

Swift compilation used warnings as errors. All listed prior EGM findings are resolved in the five-document consistency review; this is an alignment review against implementation/contracts, not a newly executed independent Goldfish review. Requirement summaries range from 172 to 298 characters, local links resolve and `git diff --check` passes. The final strict validation is repeated after recording results and final wording. Only the five authorized Markdown files are changed; no Swift/Web/test source is edited and no checkout artifacts are retained.

## 6. Final pre-GUI documentation clarification and fresh verification (2026-11-28)

This follow-up starts from clean HEAD `e4ae1c75d3c117c1933c6faf0aa00d0cb99d509e` on `feat/unify-native-web-home-20261128`. Section 5 records the preceding five-file alignment; this final documentation commit changes only `design.md` and `tasks.md` in this change directory.

- [x] 6.1 Define accepted Reader identity as `NativeDocumentIdentity(documentID, serviceID, revision, scope)`, separating logical document, service lifetime and accepted revision so stale-service responses are rejected; distinguish profile/root/entry recovery-storage namespacing in `AppEnvironment.nativeRecoveryRoot(for:)`.
- [x] 6.2 Distinguish Project Settings `취소`/`설정 저장` and `FlowApp.save()` (`readAfterSaving: false`) from Home/menu `FlowApp.openPreview()` and `FlowApp.openExternalPreview()` (`readAfterSaving: true`, with `external: true` for Web); identify the H10 Read fixture's actual `openPreview()` invocation and the external entry's shared source contract.
- [x] 6.3 Execute the four requested verification commands sequentially against unchanged Native/Web/test sources, with `-B` on Python invocations and inherited `PYTHONDONTWRITEBYTECODE=1` for subprocesses.

| Order | Command | Fresh result |
| --- | --- | --- |
| 1 | `openspec validate unify-native-web-home --strict` | Exit 0, valid, zero warnings |
| 2 | `/opt/homebrew/bin/python3 -B -m unittest tests/flow-app/test_flow_ui.py -k ReadingUI -k NativeShell -v` | Exit 0; 43 tests pass, 0 failures, 0 errors, 0 skips (65.151s), including H10 Read and Project Settings Save |
| 3 | `/opt/homebrew/bin/python3 -B -m unittest tests/flow-app/test_reading_session.py -v` | Exit 0; 29 tests pass, 0 failures, 0 errors, 0 skips (7.173s) |
| 4 | `node --test tools/flow-reader/tests/test_home_assets.mjs tools/flow-reader/tests/test_home_hover_contrast.mjs tools/flow-reader/tests/test_home_account.mjs tools/flow-reader/tests/test_selector_contract.mjs` | Exit 0; 42 tests, 41 pass, 0 failures, 0 cancellations, 1 optional rendered-fixture skip (192.525709ms); `FLOW_READER_PLAYWRIGHT_MODULE` unset |

Swift compilation used warnings as errors. `git diff --check` passes and checkout scans find zero `__pycache__` directories or `error.log` files. Strict validation is repeated after this results entry before the single Conventional Commit `docs(openspec): clarify document identity and read-save entry points in design`; the final working tree is checked after committing. No Swift, Web or test source changes, installation, restart or live-service operations are included. These are pre-GUI documentation and headless regression results; the evidence limits in section 4, including unexecuted physical GUI/VoiceOver and optional rendered-browser coverage, still apply.

## 7. Visual-review follow-up verification (2026-11-28)

On `feat/unify-native-web-home-20261128`, `eca9e9d1` adds the borderless, left-aligned, high-contrast Native App Settings `서비스 상태` disclosure (SF-A1), equal-width action row (N-A3), and 760×656 default Home size (N-H1). `dc24ce59` updates Web Home/Settings files (`tools/flow-reader/web/home/index.html`, `tools/flow-reader/web/home/home.css`, `tools/flow-reader/tests/test_home_hover_contrast.mjs`, and `tools/flow-reader/tests/test_homepage.py`) to pin the Web Settings header (SF-W1), align the Web Home warm-paper/warm-charcoal palette with Native's tokens (SF-W2/N-W3), compact the `ChatGPT 연결` card with `word-break: keep-all` (SF-W3), and move Web disclosure summaries (`::before`) to a left-leading chevron matching Native (N-W1).

Commit `200e4510` tightens Web Settings modal vertical spacing in `tools/flow-reader/web/home/home.css`, with coverage in `tools/flow-reader/tests/test_home_hover_contrast.mjs`: `max-height: min(90dvh, 700px)`, compact heading/body/panel spacing, hidden empty `#model-notice` and `#model-list`, and `1.05em` disclosure chevrons allow all three cards (`화면 설정`, `ChatGPT 연결`, and collapsed `서비스 상태`) to fit above the fold at 1280×720 (SF-W3b / N-W4).

The following commands ran sequentially against HEAD `200e4510`, with `PYTHONDONTWRITEBYTECODE=1` inherited by the Python tests and their subprocesses:

| Order | Command | Fresh result |
| --- | --- | --- |
| 1 | `openspec validate unify-native-web-home --strict` | Exit 0; valid, 0 warnings |
| 2 | `node --test tools/flow-reader/tests/test_home_hover_contrast.mjs tools/flow-reader/tests/test_home_account.mjs` | Exit 0; 40 tests pass, 0 failures, 0 cancellations, 0 skips (255.419625ms) |
| 3 | `/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_flow_ui.py -k ReadingUI -k NativeShell -v` | Exit 0; 43 tests pass, 0 failures, 0 errors, 0 skips (67.472s) |
| 4 | `/opt/homebrew/bin/python3 -m unittest tests/flow-app/test_reading_session.py -v` | Exit 0; 29 tests pass, 0 failures, 0 errors, 0 skips (7.119s) |

`test_homepage.py` was not rerun in this sequence. Final physical GUI and visual re-verification remain queued for the external acceptance gate.
