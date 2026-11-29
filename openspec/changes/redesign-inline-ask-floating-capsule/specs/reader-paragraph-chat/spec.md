## ADDED Requirements

### Requirement: Compact inline conversation

The HTML Reader SHALL present attached conversations as bounded viewport-fixed overlays without changing document flow, superseding local whitespace and below-paragraph placement.

#### Scenario: Responsive placement without reflow

- **WHEN** an attached conversation opens or changes size at `>=720px` or `<720px`
- **THEN** it respectively has draggable `data-layout='floating'` or detached bottom-sheet `data-layout='sheet'`, stays viewport-fixed and never shifts subsequent document paragraphs
- **AND** the sheet is inset 12 CSS px from viewport edges in addition to safe-area insets.

#### Scenario: Drag retention and reset

- **WHEN** a floating panel is dragged or the viewport changes
- **THEN** its position is clamped to the viewport with a 12px margin and retained per conversation while open
- **AND** collapse or double-click on the centered top `.reader-chat-drag-handle` resets that position to automatic placement; reopening uses automatic placement.

#### Scenario: Multiple panels

- **WHEN** multiple conversations are open and one is focused or opened
- **THEN** the most recently focused or opened conversation renders on top via incremental z-index
- **AND** initial automatic placement offsets vertically by 32px per collision attempt with another open panel, clamps to bounds, and stops when clear or no distinct bounded candidate remains; z-index resolves remaining overlap.

#### Scenario: Morph and resize continuity

- **WHEN** the thread is empty, has messages, or streams
- **THEN** the same mounted panel respectively uses `data-stage='compact'` for an empty thread and `data-stage='expanded'` when messages exist or stream
- **AND** morphing and layout changes preserve mounted DOM, focus, caret, draft, model and transcript scroll.

#### Scenario: Panel controls

- **WHEN** a reader uses the centered top drag handle or the collapsible one-line quote chip
- **THEN** the handle supports the floating drag and reset behavior and the chip can be collapsed and expanded
- **AND** circular icon buttons offer `⋯` settings opening `#reader-chat-settings` and `✕` close; Escape also closes and returns focus to the anchor orb.

#### Scenario: Margin anchor and source safety

- **WHEN** an attached conversation is collapsed or open
- **THEN** its anchor is a minimal 24px frosted-glass margin orb within a 44x44px hit target, replacing the ChatGPT favicon speech bubble
- **AND** streaming, failed and interrupted status indicators and `data-flow-selection-ignore='paragraph-chat'` remain present, while selection, copying, source matching and model context exclude the control.

### Requirement: Reading continuity

The redesigned presentation SHALL preserve attachment, draft recovery, partial answers, message state, the unresolved fallback section, `/api/chat/*` transport and the shared account dialog. It SHALL support reduced motion, reduced transparency, increased contrast, forced colors, visible focus and usable touch targets.

#### Scenario: Recovery and accessibility

- **WHEN** a draft is recovered, a response streams, fails or is interrupted, or an anchor becomes unresolved
- **THEN** the existing recovery and status actions remain usable and unresolved history remains available in its fallback section.
- **AND** reduced-motion, reduced-transparency, increased-contrast and forced-colors settings retain legible controls and visible focus.

#### Scenario: Shared account access

- **WHEN** settings is opened and closed from a conversation
- **THEN** it uses the shared account dialog and returns focus to its triggering control.

### Requirement: Default model and concise controls

New conversations SHALL default to GPT-6 Luna when available with xhigh reasoning, including tool continuations, and SHALL preserve explicit model selection and persistence. Quick-study actions SHALL use the existing send path and SHALL NOT overwrite a non-empty draft.

#### Scenario: Model persistence

- **WHEN** a conversation is reopened or its layout changes
- **THEN** its saved model selection remains selected; a new conversation without a saved selection defaults to GPT-6 Luna if available, and Luna requests use xhigh reasoning.

#### Scenario: Quick-study actions

- **WHEN** the draft is empty and the conversation has a model, is resolved, does not need reselection and is not streaming
- **THEN** two bespoke 1.6px rounded monoline custom SVG icon buttons appear inline in `.reader-chat-composer-actions`, with `aria-label` and frosted `data-tooltip` matching their labels
- **AND** `자세히 설명` sends exactly `이 구절과 수식의 의미와 전개 과정을 자세히 설명해 주세요.`
- **AND** `삭제해도 되는지` sends exactly `이 부분을 삭제하거나 생략해도 전체 논리와 전개에 문제가 없는지 검토해 주세요.`.

#### Scenario: Quick-study guard

- **WHEN** the input is non-empty, streaming, unresolved, needs-reselection, or missing a model
- **THEN** both quick-study buttons are disabled or hidden and cannot send or replace the draft.
