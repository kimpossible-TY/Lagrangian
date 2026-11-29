## Purpose

Define the zero-reflow viewport-fixed floating capsule (`>=720px`) and detached keyboard-aware bottom sheet (`<720px`) placement, paragraph-end anchor orbs, and inline quick-study icon actions for attached HTML Reader conversations.

## ADDED Requirements

### Requirement: Floating attached conversation placement

The HTML Reader SHALL allocate natural inline-wrapping height for paragraph-end orbs; adding an attachment can therefore reflow subsequent paragraphs. Attached conversations SHALL appear as bounded viewport-fixed overlays in `#reader-chat-overlay-layer`, whose panel interactions do not move subsequent paragraphs.

#### Scenario: Responsive placement without reflow

- **WHEN** an attached conversation opens or changes size at `>=720px` or `<720px`
- **THEN** at `>=720px` it SHALL be a draggable floating panel with `data-layout='floating'`; at `<720px` it SHALL be a detached bottom sheet with `data-layout='sheet'`; both stay viewport-fixed; opening, closing, morphing, dragging, or resizing any attached panel or sheet SHALL never move subsequent paragraphs
- **AND** this change supersedes conflicting placement, collapsed in-flow summary-bubble, and sole-paragraph-marker clauses across [`add-reader-paragraph-chat`](../../../add-reader-paragraph-chat/specs/reader-paragraph-chat/spec.md), [`redesign-inline-chat`](../../../redesign-inline-chat/specs/reader-paragraph-chat/spec.md), and [`refine-reader-paragraph-chat`](../../../refine-reader-paragraph-chat/specs/reader-paragraph-chat/spec.md), retaining non-conflicting contracts including typography and immutable context.
- **AND** each attached conversation SHALL use its own mounted 24px paragraph-end orb in a 44x44px hit target instead of a visible in-flow summary bubble, whether collapsed or open; the unresolved section SHALL retain its summary toggle.
- **AND** floating panel width SHALL be `min(400px, viewportWidth - 24px)` in `compact` stage and `min(420px, viewportWidth - 24px)` in `expanded` stage, with `max-height: min(680px, calc(100dvh - 24px))` in both stages.
- **AND** in both stages the sheet SHALL have `left: 12px; right: 12px; bottom: calc(12px + var(--reader-chat-kb-inset, 0px) + env(safe-area-inset-bottom, 0px)); max-height: calc(var(--reader-chat-vvh, 100dvh) - 24px - env(safe-area-inset-bottom, 0px) - env(safe-area-inset-top, 0px))`.
- **WHEN** the on-screen keyboard opens, changes height, or dismisses on a narrow viewport (`<720px`)
- **THEN** the detached sheet tracks `window.visualViewport` `height` and `offsetTop` so the sheet stays above the on-screen keyboard with a 12px margin. When `visualViewport` is available, `--reader-chat-vvh` SHALL be its `height` in CSS px and `--reader-chat-kb-inset` SHALL be `max(0, window.innerHeight - visualViewport.height - visualViewport.offsetTop)` in CSS px; otherwise they SHALL be `100dvh` and `0px`, respectively.

#### Scenario: Bounded internal scrolling

- **WHEN** content exceeds the panel's available height in either layout or stage
- **THEN** `.reader-chat-panel[data-layout]` SHALL use `overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain`.
- **AND** in `expanded` stage `.reader-chat-messages` SHALL use `flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain`, scrolling internally while the header and composer stay pinned at normal heights when space permits.
- **WHEN** the viewport is too short or a recovered draft is long
- **THEN** the panel and `.reader-chat-composer` SHALL allow internal scrolling, with the composer using `flex: 0 1 auto; min-height: 0; overflow-y: auto` and `.reader-chat-draft-recovery pre` using `max-height: 6.5rem; overflow: auto`, so recovery controls, textarea and send button remain reachable without clipping.

#### Scenario: Keyboard, safe area and overflowing recovery

- **WHEN** a narrow viewport has a visible keyboard, nonzero top and bottom safe-area insets and recovered content exceeding the sheet's available height
- **THEN** the sheet's height limit SHALL be `calc(var(--reader-chat-vvh, 100dvh) - 24px - env(safe-area-inset-bottom, 0px) - env(safe-area-inset-top, 0px))` and its bottom offset SHALL include the bottom inset, keeping its header at least 12 CSS px plus the top safe-area inset below the visual viewport's top and its bottom at least 12 CSS px plus the bottom safe-area inset above the keyboard
- **AND** recovery controls, textarea and send button SHALL remain reachable through internal scrolling as the keyboard changes height or dismisses, without losing the draft.

#### Scenario: Drag retention and reset

- **WHEN** a floating panel is dragged or the viewport changes
- **THEN** its position is clamped to the viewport with a 12px margin and retained per conversation while open
- **AND** collapse or double-click on the centered top `.reader-chat-drag-handle` resets that position to automatic placement; reopening uses automatic placement.

#### Scenario: Anchor-relative placement and scrolling

- **WHEN** an attached floating conversation first opens or resets with its orb mounted
- **THEN** when right-margin space fits (`anchor.right + 16 + width <= viewport.width - 12`), the primary initial candidate aligns the panel's left edge 16 CSS px to the right of the orb's right edge and its top edge 12 CSS px above the orb's top edge; when right-margin space does not fit, the fallback initial candidate aligns the panel's right edge to the orb's right edge and its top edge 12 CSS px below the orb's bottom edge; both initial candidates are clamped to the 12 CSS px viewport margin before applying collision offsets.
- **WHEN** the document scrolls or a mounted anchor moves
- **THEN** an automatically placed panel follows the recomputed anchor-relative candidate subject to clamping, while a dragged panel retains its viewport position subject to resize clamping
- **AND** an offscreen anchor remains identified by the quote chip defined under “Panel controls”; activating `.reader-chat-source` SHALL call `scrollIntoView({ block: 'center' })` on that conversation's mounted `.reader-chat-marker` orb without closing the panel or changing its draft; anchor movement alone never scrolls the document.

#### Scenario: Temporary section unmounting and remounting

- **WHEN** an attached paragraph's section temporarily unmounts or is replaced
- **THEN** the conversation SHALL remain attached, retaining its mounted overlay panel, open or collapsed state, draft, model and transcript; an unmounted orb alone SHALL NOT make the attachment unresolved
- **AND** automatic floating placement without a mounted anchor SHALL pass the synthetic anchor `{ right: viewport.width, top: 12, bottom: 12 }` to `panelPosition`, yielding the clamped top-right viewport fallback `(viewport.width - width - 12, 24)` unless offset by obstacles (subject to viewport clamping); a dragged panel SHALL retain its clamped viewport position.
- **AND** activating `.reader-chat-source` while the attached paragraph is unmounted from `#reader-document` SHALL be a safe no-op without failing or throwing, preserving the mounted overlay panel, draft, model, transcript and attached state.
- **WHEN** `#reader-document` later remounts the attached paragraph
- **THEN** the controller SHALL remount the conversation's own orb at that paragraph; automatic placement SHALL resume anchor following while a dragged panel retains its clamped position
- **AND** activating the remounted orb SHALL reopen a collapsed conversation at automatic placement with its retained draft, model and transcript.

#### Scenario: Multiple panels

- **WHEN** multiple conversations are open and one is focused or opened
- **THEN** the most recently focused or opened conversation renders on top via incremental z-index within the `90–115` band (above the `60` toolbar and below the `120` modal/dialog layer)
- **AND** when the band reaches `115`, rebasing SHALL sort the other open panels by ascending prior z-index, retaining their existing iteration order on ties, and assign each sorted panel at zero-based index `i` the level `min(114, 90 + i)`; the raised panel SHALL remain strictly above them. Counter and assignment mechanics belong to the [`raise(node)` implementation](../../../../../tools/flow-reader/web/features/paragraph-chat/controller.js).
- **AND** with more than 25 other open panels (more than 26 total), multiple panels SHALL share `114` and their visual order SHALL follow DOM order, even if that changes their previous relative stacking; the most recently focused or opened panel SHALL receive `115`, strictly above them and below the `120` modal/dialog layer.
- **AND** each desktop layout pass SHALL process attached open conversations in the insertion order of `state.records` (skipping records without a node or with a hidden panel), independently of z-index. Each positioned panel, including a dragged panel, becomes an obstacle for later panels in that pass. Automatic placement SHALL test the candidate against those previously positioned open panels using strict axis-aligned bounding-box intersection: `a.left < b.left + b.width && a.left + a.width > b.left && a.top < b.top + b.height && a.top + a.height > b.top`. On collision, it SHALL try candidates strictly downward at `initial.top + 32 * i` for `i = 1..8`, clamping each to the 12 CSS px viewport margin and selecting the first non-intersecting candidate; if all eight collide, it SHALL fall back to the clamped initial candidate. Incremental z-index controls stacking order when panels overlap so the most recently focused or opened panel appears on top. Geometry unit and browser coverage are in [`test_paragraph_chat.mjs`](../../../../../tools/flow-reader/tests/test_paragraph_chat.mjs) and [`paragraph-chat-browser.mjs`](../../../../../tools/flow-reader/tests/paragraph-chat-browser.mjs).

#### Scenario: Source access and mobile sheet switching

- **WHEN** a floating panel or sheet obscures source text, equations, annotations or controls
- **THEN** the reader can collapse it by close, Escape, or its orb to access the unchanged source, and reopen it from that conversation's own orb with its conversation state retained and without shifting document paragraphs.
- **WHEN** the viewport is `<720px` and another conversation is selected through its anchor orb
- **THEN** the current sheet collapses and the selected conversation opens as the only visible sheet, preserving both conversations' state
- **AND** if the desired orb is covered, the reader can first close the current sheet and then activate that orb by keyboard or touch.

#### Scenario: Multiple panels across the mobile threshold

- **WHEN** multiple desktop panels are open and the viewport becomes narrower than 720px
- **THEN** only the most recently focused or opened conversation remains open as a sheet; the others collapse, reset their drag positions and retain their drafts, models and transcripts
- **AND** if focus was in a collapsing panel, focus moves to the remaining sheet's source-identifying quote control; otherwise focus and caret remain unchanged.
- **WHEN** the viewport returns to at least 720px
- **THEN** that sheet remains open as a floating panel at its retained floating position (subject to clamping) or automatic placement if none was retained, while collapsed panels reopen only on explicit activation at automatic placement without restoring stale focus.

#### Scenario: Morph and resize continuity

- **WHEN** the thread is empty, has messages, or streams
- **THEN** the same mounted panel uses `data-stage='compact'` for an empty thread and `data-stage='expanded'` when messages exist or a response streams
- **AND** morphing and layout changes preserve mounted DOM, focus, caret, draft, model and transcript scroll for panels that remain open, subject to the focus transfer on mobile collapse above.
- **AND** changing stage is not collapse and does not reset drag position.

#### Scenario: Collapse and reopen

- **WHEN** the reader activates close, presses Escape, activates the open panel's orb, or switches mobile sheets
- **THEN** the previous panel collapses without deleting the conversation and its dragged position resets; close and Escape SHALL return focus to that conversation's own connected orb, or to the Reader document-navigation button `#reader-menu` when its section is unmounted and that button is connected, visible and focusable; if it is unavailable, focus SHALL move to the connected, visible, focusable skip link `.reader-skip`, or to the document body made programmatically focusable as a last resort without scrolling
- **AND** focus SHALL NOT target a detached or hidden orb; after remounting, that conversation's own orb SHALL reopen it at automatic placement with its draft, model and transcript retained.

#### Scenario: Panel controls

- **WHEN** the panel uses desktop floating layout (`>=720px`) or mobile sheet layout (`<720px`)
- **THEN** the centered top drag handle SHALL be displayed in floating layout and hidden in sheet layout.
- **WHEN** a reader uses the centered top drag handle or the collapsible quote chip
- **THEN** the handle supports the floating drag and reset behavior, while the collapsed quote chip shows a 1-line ellipsis preview of `record.quote` beside a 2px accent bar and toggling it expands the full quote in place (with its keyboard-accessible source action staying available in both states)
- **AND** circular icon buttons offer `⋯` settings opening `#reader-chat-settings` and `✕` close; Escape SHALL follow the “Collapse and reopen” focus-return contract.

#### Scenario: Paragraph-end anchor and source safety

- **WHEN** an attached conversation is collapsed or open and its paragraph is mounted
- **THEN** it keeps its own mounted minimal 24px frosted-glass anchor orb within a 44x44px hit target at the paragraph end, replacing the ChatGPT favicon speech bubble
- **AND** streaming, failed and interrupted status indicators and `data-flow-selection-ignore='paragraph-chat'` remain present, while selection, copying, source matching and model context exclude the control.

#### Scenario: Multiple attached orbs

- **WHEN** several conversations are attached to a mounted paragraph
- **THEN** every attached conversation keeps its own mounted 24px anchor orb inside a distinct non-overlapping 44x44px hit target at the paragraph end, wrapping inline in creation order without hiding, clipping, or collapsing additional orbs into an overflow control
- **AND** each new attachment SHALL allocate the natural height needed in document flow for its 44x44px orb marker, including any additional inline-wrapped marker rows, so those rows never overlap one another or subsequent paragraphs; opening, closing, morphing, dragging, or resizing any attached panel or sheet SHALL never move subsequent paragraphs
- **AND** reopening and Escape focus-return SHALL target that conversation's own connected orb, allowing keyboard and touch users to individually select every conversation without another target intercepting activation; temporary unmounting SHALL follow the “Collapse and reopen” focus fallback.

### Requirement: Floating conversation continuity and accessibility

The redesigned presentation SHALL preserve attachment, draft recovery, partial answers, message state, the unresolved fallback section, `/api/chat/*` transport and the shared account dialog (`#reader-chat-settings`). It SHALL support reduced motion, reduced transparency, increased contrast, forced colors, visible focus and `>=44x44px` touch targets.

#### Scenario: Recovery and accessibility

- **WHEN** a draft is recovered, a response streams, fails or is interrupted, or an anchor becomes unresolved
- **THEN** the existing recovery and status actions remain usable and unresolved history remains available in its fallback section.
- **AND** reduced-motion, reduced-transparency, increased-contrast and forced-colors settings retain legible controls and visible focus.

#### Scenario: Distinct attachment and context recovery

- **WHEN** the paragraph match is absent or ambiguous
- **THEN** the conversation is unresolved, its history remains accessible in the unresolved section without guessing an anchor, and a later uniquely matching accepted document can reattach it, as specified in [attachment recovery](../../../add-reader-paragraph-chat/specs/reader-paragraph-chat/spec.md).
- **WHEN** a conversation is attached but its composer context belongs to an older revision
- **THEN** it needs reselection: a notice directs the reader to select the current passage and invoke Ask again before sending, retaining draft and history; an active response must finish or be interrupted before changing context, per [recovery](../../../refine-reader-paragraph-chat/specs/reader-paragraph-chat/spec.md) and immutable-context contracts.

#### Scenario: Shared account access

- **WHEN** any panel's `⋯` button opens settings
- **THEN** it SHALL open `#reader-chat-settings`, the shared ChatGPT connection and model settings dialog preserved from [add-reader-paragraph-chat](../../../add-reader-paragraph-chat/specs/reader-paragraph-chat/spec.md), in the modal dialog layer above `z-index: 120` and return focus to its triggering control when closed.

### Requirement: Floating conversation model and quick study

New conversations SHALL default to GPT-6 Luna when available with xhigh reasoning, including tool continuations, and SHALL preserve explicit model selection and persistence. Quick-study actions SHALL use the existing send path and SHALL NOT overwrite a non-empty draft.

#### Scenario: Model persistence

- **WHEN** a conversation is reopened or its layout changes
- **THEN** its saved model selection remains selected when available; a new conversation with no saved selection defaults to GPT-6 Luna if available, and Luna requests use xhigh reasoning.
- **AND** if Luna or a saved model is unavailable after the catalog loads, the selection SHALL be empty and sending disabled until the reader selects an available model; no other model SHALL be chosen silently. An explicit empty selection SHALL remain empty for the current controller lifetime, distinct from an absent selection, and remove the saved session-storage entry; after a fresh controller starts with no saved entry, the Luna default is applied again if available. Non-empty explicit selections SHALL be saved per conversation in session storage, with an in-memory fallback if storage is unavailable.

#### Scenario: Quick-study actions

- **WHEN** the draft is empty and the conversation has a model, is resolved, does not need reselection and is not streaming
- **THEN** two custom SVG icon buttons with a `1.6px` rounded monoline stroke appear inline in `.reader-chat-composer-actions`, with `aria-label` and frosted `data-tooltip` matching their labels
- **AND** `자세히 설명` ("Explain in detail") sends exactly `이 구절과 수식의 의미와 전개 과정을 자세히 설명해 주세요.` ("Please explain the meaning and derivation of this passage and its equations in detail.")
- **AND** `삭제해도 되는지` ("Can this be omitted?") sends exactly `이 부분을 삭제하거나 생략해도 전체 논리와 전개에 문제가 없는지 검토해 주세요.` ("Please review whether deleting or omitting this part causes any problem in the overall logic and exposition.").

#### Scenario: Quick-study guard

- **WHEN** the input is non-empty, or the conversation is streaming, unresolved, needs reselection, or has no model
- **THEN** both quick-study buttons are disabled or hidden and cannot send or replace the draft.
