## Purpose

Refine the existing HTML Reader floating Ask conversation with keyboard-safe opening, recognizable orbs, transcript navigation, accessible Liquid Glass streaming controls and safe live mathematical notation.

## ADDED Requirements

### Requirement: Explicit composer focus

Opening Ask through the Ask button, paragraph-end anchor orb or summary, and activating a quick-study icon button, SHALL focus the mounted `.reader-chat-panel` with `tabindex='-1'`, without automatically focusing its composer textarea. Manual typing access and the existing Escape focus-return contract SHALL remain available.

#### Scenario: Opening without a virtual keyboard

- **WHEN** the reader opens a compact or expanded conversation through Ask, its orb or its summary in either floating or sheet layout
- **THEN** focus SHALL land on that conversation's visible, mounted `.reader-chat-panel` without scrolling the document or programmatically focusing the textarea, preventing an opening-induced mobile virtual keyboard
- **AND** ordinary status, streaming, stage, resize and anchor updates SHALL NOT steal focus from the panel or a manually focused control.

#### Scenario: Quick study without composer focus

- **WHEN** the reader activates an enabled quick-study icon button
- **THEN** focus SHALL land on the mounted panel container and the existing guarded send path SHALL run without focusing the textarea
- **AND** the exact quick-study prompts, model/context guards, non-empty-draft protection, accepted-send recovery and immutable question context SHALL remain unchanged; disabled actions SHALL NOT send or overwrite a draft.

#### Scenario: Immediate Escape and focus return

- **WHEN** Escape is pressed immediately after opening or quick-study activation, including before any typing
- **THEN** the panel SHALL collapse without deleting its conversation, draft or partial response, following the existing collapse/reset contract
- **AND** attached conversations SHALL return focus to their own connected orb, falling back to connected, visible, focusable `#reader-menu`, then `.reader-skip`, then a programmatically focusable body without scrolling when the orb is unavailable; detached or hidden controls SHALL NOT receive focus
- **AND** an unresolved conversation SHALL retain its existing summary-based focus-return behavior in the unresolved section.

#### Scenario: Intentional typing

- **WHEN** the reader manually taps, clicks or navigates with Tab into the textarea
- **THEN** normal focus, caret, editing and mobile keyboard behavior SHALL work, with existing keyboard-aware sheet bounds and draft preservation.

### Requirement: ChatGPT identity within the anchor orb

Each `.reader-chat-marker-orb` SHALL contain the local monochrome `chatgpt.ico`, centered at 15–16 CSS px inside the existing 24px frosted-glass orb, with `alt=''` and dark-mode inversion. The orb SHALL retain its 44x44px hit target, state rings, selection exclusion and existing placement invariants.

#### Scenario: Recognizable anchor in both themes

- **WHEN** an attached paragraph's orb is mounted in light or dark mode
- **THEN** the decorative icon SHALL be centered inside the orb and inverted in dark mode, while the containing button retains its accessible conversation name and expanded state
- **AND** the icon SHALL use the already bundled and explicitly registered asset without a remote fetch or changing its attribution.

#### Scenario: State, source safety and zero reflow

- **WHEN** the conversation expands, streams, fails, is interrupted, collapses or remounts its paragraph
- **THEN** expanded/streaming/failed/interrupted rings SHALL remain discernible around the icon and the hit target SHALL remain 44x44px
- **AND** `data-flow-selection-ignore='paragraph-chat'` SHALL remain on the control; selection, copying, source matching and model context SHALL exclude it
- **AND** existing natural inline-wrapping height allocation for newly attached orbs SHALL remain; adding an attachment can reflow the document, while opening, closing, morphing, dragging, resizing or updating an existing panel/orb SHALL NOT move subsequent paragraphs.

### Requirement: Transcript return to bottom

When `.reader-chat-messages` is more than 24 CSS px from its bottom, a Liquid Glass scroll-to-bottom button SHALL float at the transcript viewport's bottom-right, just above the composer divider. It SHALL have a 34px visual circle within a 44x44px touch target, a 1.6px rounded monoline downward arrow (`↓`) and `aria-label='맨 아래로 이동'`.

#### Scenario: Scroll threshold and placement

- **WHEN** transcript scrolling, content growth, typesetting or viewport resizing changes the distance `scrollHeight - clientHeight - scrollTop`
- **THEN** the button SHALL appear only when that distance is greater than 24 CSS px, and SHALL hide at 24px or less, including when the transcript does not overflow
- **AND** it SHALL stay fixed relative to the transcript viewport rather than scroll with the messages, without covering composer controls, entering document flow or changing panel placement.

#### Scenario: Streaming unseen content

- **WHEN** streaming adds unseen assistant content below the visible transcript while the reader is away from the bottom
- **THEN** the visible button SHALL show a subtle forest-sage unread dot with `data-unread='true'`, without forcing the reader to the bottom
- **AND** returning to the bottom SHALL clear unread state and hide the button; scrolling into older existing content alone SHALL NOT fabricate unread content.

#### Scenario: Activate and dismiss

- **WHEN** the reader activates the scroll-to-bottom button by pointer, touch or keyboard
- **THEN** only the transcript SHALL scroll smoothly to its latest bottom, using instant scrolling under `prefers-reduced-motion: reduce`, and the button SHALL hide once the bottom threshold is reached
- **AND** hiding a focused button SHALL leave focus on the mounted panel container without focusing the textarea or scrolling the document.

### Requirement: Liquid Glass streaming presentation

Connecting and streaming progress SHALL use an assistant-label glass pill and empty-answer skeletons, with Stop in the composer send slot. Redundant plain-text status rows SHALL be visually hidden in normal resolved states while accessible live status and visible recovery notices remain. Controls SHALL retain legibility across accessibility modes.

#### Scenario: Accessible status without duplicate rows

- **WHEN** a resolved conversation is connecting, streaming, idle or completed with no actionable notice
- **THEN** `.reader-chat-status` SHALL remain in the accessibility tree with `aria-live='polite'` while visually hidden, including after completion; it SHALL NOT use `display:none`, `hidden` or `aria-hidden` to suppress those announcements
- **AND** redundant plain-text connecting/streaming rows SHALL NOT take visual space; routine rerenders SHALL NOT repeatedly announce unchanged status
- **WHEN** a conversation has failed, interrupted, needs-selection, request-failed, unresolved or unknown-state information
- **THEN** that notice and its existing recovery actions SHALL remain visible and accessible, taking precedence over normal status hiding; draft/storage recovery warnings SHALL also remain visible.

#### Scenario: Assistant progress and empty answer

- **WHEN** an active assistant response is connecting or streaming
- **THEN** a breathing sage dot and translucent glass status pill SHALL appear beside its `답변` label, using `연결 중`, `생각 중`, `문서를 살펴보는 중` or `생성 중` according to known progress, with `생성 중` as the generic active fallback
- **AND** while that streaming assistant message's text is still empty, two warm-toned shimmer skeleton bars SHALL indicate connecting/waiting; they SHALL disappear when text arrives or the response terminates
- **AND** skeletons, dot and progress ring SHALL be decorative for assistive technology, with progress conveyed by the live status; neither skeletons nor pills SHALL enter stored messages or model context
- **AND** unknown provider progress SHALL remain available through accessible status without being falsely mapped to a known phase.

#### Scenario: Composer send slot morphs into Stop

- **WHEN** a response is streaming, including connecting/waiting
- **THEN** the composer send slot SHALL display a morphed circular Stop button in place of the send visual and plain-text `생성 중단` control: a 38px forest-sage Liquid Glass circle inside a 44x44px hit target, a crisp rounded-square `■` SVG icon, a subtle progress ring and `aria-label='생성 중단'`
- **AND** activating Stop SHALL invoke the existing cancel action without submitting the form, creating a turn, deleting partial output or overwriting a newer draft
- **WHEN** the response completes, fails or is interrupted
- **THEN** the send slot SHALL return to its ordinary send appearance and existing enablement rules, preserving usable focus through the transition and leaving failure/interruption notices visible.

#### Scenario: Accessible appearance and motion

- **WHEN** light/dark themes, reduced motion, reduced transparency, increased contrast or forced colors apply
- **THEN** text, icons, focus indicators, rings and control boundaries SHALL remain legible and every interactive hit target SHALL remain at least 44x44 CSS px
- **AND** reduced motion SHALL remove breathing, shimmer and ring animation and use an immediate send/Stop transition, retaining static progress cues; reduced transparency SHALL use opaque surfaces; increased contrast and forced colors SHALL provide explicit borders and suitable system colors without relying on blur, sage color or animation alone.

### Requirement: Safe live streaming mathematics

While an assistant message is streaming and visible, closed `$...$`, `$$...$$`, `\(...\)` and `\[...\]` TeX expressions SHALL render in real time through existing MathJax base+AMS, using TeX-keyed caching and throttled incremental updates to prevent flicker. Unclosed trailing math SHALL remain literal until closed. Existing sanitization and final complete rendering SHALL remain enforced.

#### Scenario: Closed expressions arrive across deltas

- **WHEN** a closing delimiter arrives for a supported inline or display expression in a visible streaming assistant answer
- **THEN** the closed expression SHALL be typeset during streaming without waiting for completion, respecting escaped delimiters and literal code spans/blocks
- **AND** an unclosed trailing expression SHALL remain literal with its delimiters intact until closure, without blocking previously closed expressions or replacing them with raw source on each later delta
- **AND** questions and their historical selection/revision context SHALL remain literal and unchanged.

#### Scenario: Incremental stability and scrolling

- **WHEN** successive answer deltas or progress-only updates retain the same closed TeX expressions
- **THEN** existing successful typeset results SHALL be reused by TeX key with compatible display mode and layout metrics; updates SHALL be throttled/coalesced and only new or changed expressions SHALL require conversion, avoiding whole-transcript replacement and visible math flicker
- **AND** the reader's transcript position, focused controls and open question-context details SHALL be preserved; new content or math height changes SHALL NOT force a reader away from older messages or reflow document paragraphs.

#### Scenario: Unsafe, invalid and stale results

- **WHEN** TeX exceeds existing limits, matches `forbiddenTex`, produces `mjx-merror`, yields links/scripts/images or other forbidden embedded content, fails conversion, or the loader is unavailable
- **THEN** its literal source SHALL remain, without enabling dynamic extensions, fetching model-specified resources or inserting executable markup; existing Markdown DOM allowlisting and safe-link restrictions SHALL remain unchanged
- **WHEN** an asynchronous conversion finishes after its document, message generation or mounted target has changed, or the controller has been disposed
- **THEN** it SHALL NOT paint that obsolete result into current content, including through a cache hit.

#### Scenario: Completion, hiding and interruption

- **WHEN** a visible response completes
- **THEN** a final complete render SHALL flush the latest answer independently of any pending stream throttle, retaining literal invalid or unfinished math and using the same security checks
- **WHEN** the panel is hidden during streaming and later reopened
- **THEN** unnecessary hidden live typesetting SHALL be deferred and the latest visible content SHALL catch up safely without stale paints or textarea focus
- **WHEN** streaming fails or is interrupted
- **THEN** partial text, safely rendered closed math and unclosed literal fragments SHALL remain available under the existing partial-answer and recovery contract.
