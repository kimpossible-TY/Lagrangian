## Scope and ownership

This change supersedes the attached conversation's local whitespace search and in-flow below-paragraph insertion in `redesign-inline-chat`. The HTML Reader owns presentation; `/api/chat/*`, the shared account dialog, draft recovery, and the unresolved fallback section remain in their current owners. Unresolved conversations stay in that section rather than gaining a false anchor. Selection and source context exclude the controls.

- `tools/flow-reader/web/features/paragraph-chat/geometry.js`: viewport coordinates, initial placement, collision offset, clamping and resize calculations.
- `tools/flow-reader/web/features/paragraph-chat/controller.js`: mounted panel lifetime, stages, per-open-conversation drag position and stacking, focus, quick actions and existing state/transport integration.
- New `tools/flow-reader/web/features/paragraph-chat/icons.js`: the two local custom SVG icons defined below, with no external assets or executable markup from data.
- `tools/flow-reader/web/assets.json`: explicitly register `features/paragraph-chat/icons.js` for static delivery.
- `tools/flow-reader/web/reader.css`: capsule, sheet, orb, controls, tooltip, state and accessibility presentation. Reuse `--paper`, `--ink`, `--accent`, `--wash`, `--color-surface`, `--glass-fill`, and `--glass-blur`, with opaque and system-color fallbacks where appropriate.

## Placement and lifetime

At viewport width `>=720px`, an attached open conversation has `data-layout='floating'` and is a viewport-fixed draggable overlay. At `<720px`, it has `data-layout='sheet'`, a detached viewport-fixed bottom sheet inset 12 CSS px from viewport edges and safe-area insets; account for the safe area in addition to the 12px spacing. Neither mode inserts a panel into document flow or shifts subsequent paragraphs. The anchor is a minimal 24px frosted-glass margin orb inside a 44x44px hit target, replacing the ChatGPT favicon speech bubble. Keep streaming, failed and interrupted indicators and `data-flow-selection-ignore='paragraph-chat'`; exclude it from copied/source text and model context.

Clamp floating drag positions to the viewport with a 12px margin, including after resize. Retain a dragged position per conversation while open; reset it on collapse or a double-click on its centered top `.reader-chat-drag-handle`. Reopening or resetting uses automatic placement. If the viewport is too small for the panel, constrain its size and scrolling so its bounds remain reachable. A sheet remains edge-inset and does not adopt a floating drag position; crossing the threshold retains the open conversation's floating position for a return to desktop, subject to clamping.

Most recently focused or opened conversation renders on top via incremental z-index. For initial automatic placement, if the candidate collides with another open panel, offset it vertically by 32px per collision attempt, clamp to bounds, and stop when clear or no distinct bounded candidate remains; stacking resolves any remaining overlap. Reset uses the same placement rule. Dragging may overlap panels. These rules avoid an unbounded collision search.

The same mounted panel changes `data-stage='compact'` for an empty thread to `data-stage='expanded'` when messages exist or stream. Morphing, resize and placement changes preserve DOM identity, focus, caret, draft, model and transcript scroll. A collapsible one-line quote chip identifies the excerpt. Circular icon buttons provide `⋯` settings opening `#reader-chat-settings` and `✕` close; Escape also closes and returns focus to the anchor orb.

## Quick study and icon drawing

Place two bespoke icon buttons inline in `.reader-chat-composer-actions`. `자세히 설명` sends exactly `이 구절과 수식의 의미와 전개 과정을 자세히 설명해 주세요.`; `삭제해도 되는지` sends exactly `이 부분을 삭제하거나 생략해도 전체 논리와 전개에 문제가 없는지 검토해 주세요.`. Each has its label as `aria-label` and a frosted `data-tooltip`. Disable or hide both when the input is non-empty, streaming, unresolved, needs-reselection, or missing a model; activating an enabled action uses the existing send path without overwriting a draft.

Both icons use `viewBox="0 0 24 24"`, no fill, `currentColor` stroke, 1.6px stroke width, and round caps and joins. The explanation icon is an open book with paths `M4 5.5c3-1 5.5-.5 8 1.5v12c-2.5-2-5-2.5-8-1.5z`, `M20 5.5c-3-1-5.5-.5-8 1.5v12c2.5-2 5-2.5 8-1.5z`, and a short sparkle `M18 2v2 M17 3h2`. The omission-review icon is a document with paths `M6 3h9l3 3v15H6z`, `M15 3v3h3`, `M9 11h6`, `M9 15h2`, and a small circled question `M15 13a3 3 0 1 0 0 6a3 3 0 1 0 0-6`, `M14.3 15a.8.8 0 0 1 1.4.5c0 .6-.7.7-.7 1.2`, `M15 17.8h.01`. SVGs are decorative within named buttons.

## Continuity and verification

Preserve GPT-6 Luna default selection when available and xhigh reasoning including continuations, explicit model persistence, draft recovery, streaming/error/interruption status and existing account/fallback behavior. Respect reduced motion, reduced transparency, increased contrast and forced colors; keep focus visible and controls reachable. Test geometry and state transitions with unit tests, and real interactions, paragraph positions, viewport threshold, stacking, accessibility and contrast in isolated Playwright fixtures. Register and verify the new asset in delivery provenance and installed-layout tests; no live installation is needed.
