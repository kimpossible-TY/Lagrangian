## ADDED Requirements

### Requirement: Floating attached conversation placement

The HTML Reader SHALL present attached conversations as bounded viewport-fixed overlays without changing document flow, superseding local whitespace and below-paragraph placement.

#### Scenario: Integrating the prerequisite

- **WHEN** this delta is integrated after [`redesign-inline-chat`](../../../redesign-inline-chat/specs/reader-paragraph-chat/spec.md)
- **THEN** its three requirements, `Compact inline conversation`, `Reading continuity`, and `Default model and concise controls`, retain their non-conflicting contracts
- **AND** conflicting annotation, local whitespace, below-paragraph and resize scenarios are replaced by the contracts here.

#### Scenario: Responsive placement without reflow

- **WHEN** an attached conversation opens or changes size at `>=720px` or `<720px`
- **THEN** it respectively has draggable `data-layout='floating'` or detached bottom-sheet `data-layout='sheet'`, stays viewport-fixed and never shifts subsequent document paragraphs
- **AND** the sheet is inset 12 CSS px from viewport edges in addition to safe-area insets.

#### Scenario: Drag retention and reset

- **WHEN** a floating panel is dragged or the viewport changes
- **THEN** its position is clamped to the viewport with a 12px margin and retained per conversation while open
- **AND** collapse or double-click on the centered top `.reader-chat-drag-handle` resets that position to automatic placement; reopening uses automatic placement.

#### Scenario: Anchor-relative placement and scrolling

- **WHEN** an attached floating conversation first opens or resets
- **THEN** its initial candidate aligns its top to the orb top and its right edge 16 CSS px left of the orb, clamped to the 12px viewport margin before collision offsets.
- **WHEN** the document scrolls or the anchor moves
- **THEN** an automatically placed panel follows the recomputed anchor-relative candidate subject to clamping, while a dragged panel retains its viewport position subject to resize clamping
- **AND** an offscreen anchor is identified by the one-line quote chip and a keyboard-accessible source action scrolls the anchor into view without closing the panel or changing its draft; anchor movement alone never scrolls the document.

#### Scenario: Multiple panels

- **WHEN** multiple conversations are open and one is focused or opened
- **THEN** the most recently focused or opened conversation renders on top via incremental z-index
- **AND** initial automatic placement offsets vertically by 32px per collision attempt with another open panel, clamps to bounds, and stops when clear or no distinct bounded candidate remains; z-index resolves remaining overlap.

#### Scenario: Source access and mobile sheet switching

- **WHEN** a floating panel or sheet obscures source text, equations, annotations or controls
- **THEN** the reader can collapse it by close, Escape, or its orb to access the unchanged source, and reopen it from the orb with its conversation state retained and without shifting document paragraphs.
- **WHEN** the viewport is `<720px` and another conversation is selected through its anchor orb
- **THEN** the current sheet collapses and the selected conversation opens as the only visible sheet, preserving both conversations' state
- **AND** if the desired orb is covered, the reader can first close the current sheet and then activate that orb by keyboard or touch.

#### Scenario: Multiple panels across the mobile threshold

- **WHEN** multiple desktop panels are open and the viewport becomes narrower than 720px
- **THEN** only the most recently focused or opened conversation remains open as a sheet; the others collapse, reset their drag positions and retain their drafts, models and transcripts
- **AND** if focus was in a collapsing panel, focus moves to the remaining sheet's source-identifying quote control; otherwise focus and caret remain unchanged.
- **WHEN** the viewport returns to at least 720px
- **THEN** that sheet remains open as a floating panel, while collapsed panels reopen only on explicit activation at automatic placement without restoring stale focus.

#### Scenario: Morph and resize continuity

- **WHEN** the thread is empty, has messages, or streams
- **THEN** the same mounted panel respectively uses `data-stage='compact'` for an empty thread and `data-stage='expanded'` when messages exist or stream
- **AND** morphing and layout changes preserve mounted DOM, focus, caret, draft, model and transcript scroll for panels that remain open, subject to the focus transfer on mobile collapse above.
- **AND** changing stage is not collapse and does not reset drag position.

#### Scenario: Collapse and reopen

- **WHEN** the reader activates close, presses Escape, activates the open panel's orb, or switches mobile sheets
- **THEN** the previous panel collapses without deleting the conversation and its dragged position resets; close and Escape return focus to its anchor orb
- **AND** activating that orb again reopens the conversation at automatic placement with its draft, model and transcript retained.

#### Scenario: Panel controls

- **WHEN** a reader uses the centered top drag handle or the collapsible one-line quote chip
- **THEN** the handle supports the floating drag and reset behavior and the chip can be collapsed and expanded
- **AND** circular icon buttons offer `⋯` settings opening `#reader-chat-settings` and `✕` close; Escape also closes and returns focus to the anchor orb.

#### Scenario: Margin anchor and source safety

- **WHEN** an attached conversation is collapsed or open
- **THEN** its anchor is a minimal 24px frosted-glass margin orb within a 44x44px hit target, replacing the ChatGPT favicon speech bubble
- **AND** streaming, failed and interrupted status indicators and `data-flow-selection-ignore='paragraph-chat'` remain present, while selection, copying, source matching and model context exclude the control.

#### Scenario: Adjacent orbs and insufficient margin

- **WHEN** adjacent paragraph orbs would have overlapping 44x44px hit targets
- **THEN** targets occupy distinct non-overlapping positions in a margin rail in document order, displacing later targets vertically without reflow.
- **WHEN** the margin or vertical space cannot accommodate those targets
- **THEN** a keyboard-focusable and touch-operable overflow control lists each conversation by source quote and opens the selected conversation, with 44x44px targets preserved
- **AND** keyboard and touch users can individually select every conversation without another target intercepting activation.

### Requirement: Floating conversation continuity and accessibility

The redesigned presentation SHALL preserve attachment, draft recovery, partial answers, message state, the unresolved fallback section, `/api/chat/*` transport and the shared account dialog. It SHALL support reduced motion, reduced transparency, increased contrast, forced colors, visible focus and usable touch targets.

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

- **WHEN** settings is opened and closed from a conversation
- **THEN** it uses the shared account dialog and returns focus to its triggering control.

### Requirement: Floating conversation model and quick study

New conversations SHALL default to GPT-6 Luna when available with xhigh reasoning, including tool continuations, and SHALL preserve explicit model selection and persistence. Quick-study actions SHALL use the existing send path and SHALL NOT overwrite a non-empty draft.

#### Scenario: Model persistence

- **WHEN** a conversation is reopened or its layout changes
- **THEN** its saved model selection remains selected; a new conversation without a saved selection defaults to GPT-6 Luna if available, and Luna requests use xhigh reasoning.

#### Scenario: Quick-study actions

- **WHEN** the draft is empty and the conversation has a model, is resolved, does not need reselection and is not streaming
- **THEN** two custom 1.6px rounded monoline SVG icon buttons appear inline in `.reader-chat-composer-actions`, with `aria-label` and frosted `data-tooltip` matching their labels
- **AND** `자세히 설명` sends exactly `이 구절과 수식의 의미와 전개 과정을 자세히 설명해 주세요.`
- **AND** `삭제해도 되는지` sends exactly `이 부분을 삭제하거나 생략해도 전체 논리와 전개에 문제가 없는지 검토해 주세요.`.

The labels mean “Explain in detail” and “Can this be omitted?”; the prompts request, respectively, a detailed explanation of the passage and formulas and a review of whether omission harms the overall logic.

#### Scenario: Quick-study guard

- **WHEN** the input is non-empty, or the conversation is streaming, unresolved, needs reselection, or has no model
- **THEN** both quick-study buttons are disabled or hidden and cannot send or replace the draft.
