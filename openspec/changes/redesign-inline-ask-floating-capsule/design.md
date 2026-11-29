## Scope and ownership

This change supersedes all in-flow and local-whitespace placement contracts for attached HTML conversations across the three prior `reader-paragraph-chat` deltas:

- `openspec/changes/add-reader-paragraph-chat/specs/reader-paragraph-chat/spec.md`: supersedes the in-flow folded one-line summary and below-paragraph in-flow expansion (lines 117–148).
- `openspec/changes/redesign-inline-chat/specs/reader-paragraph-chat/spec.md`: supersedes the ChatGPT-logo-only annotation, 28x24px visual body, local whitespace search, side-capsule/margin bounds, below-paragraph fallback, and continuous-resize reflow scenarios, while retaining non-conflicting contracts in `Compact inline conversation`, `Reading continuity`, and `Default model and concise controls`.
- `openspec/changes/refine-reader-paragraph-chat/specs/reader-paragraph-chat/spec.md`: supersedes the below-paragraph placement and mobile inline fallback clauses in `Document-inline conversation typography`, while retaining its typography and immutable-context contracts.

Integration order: integrate `add-reader-paragraph-chat`, `redesign-inline-chat`, and `refine-reader-paragraph-chat` first, then merge this delta into `reader-paragraph-chat` without archiving conflicting changes as independent duplicate definitions.

The HTML Reader owns presentation; `/api/chat/*`, the shared account dialog, draft recovery, and the unresolved fallback section remain in their current owners. Unresolved conversations stay in that section rather than gaining a false anchor. Selection and source context exclude the controls.

## Proposed Architecture

The implementation updates five files in `tools/flow-reader/web/`:

- `tools/flow-reader/web/features/paragraph-chat/geometry.js`: viewport coordinates, initial placement, bounded collision offset, clamping, and resize calculations; remove the legacy ink-avoidance exports (`overlapsInk`, `documentInk`).
- `tools/flow-reader/web/features/paragraph-chat/controller.js`: mounted panel lifetime in a body-level overlay container (`#reader-chat-overlay-layer`), stages, per-open-conversation drag position and z-index stacking, focus, quick actions, and existing state/transport integration.
- New `tools/flow-reader/web/features/paragraph-chat/icons.js`: the two local custom SVG icons specified below, with no external assets or executable markup from data.
- `tools/flow-reader/web/assets.json`: explicitly register `features/paragraph-chat/icons.js` for static delivery.
- `tools/flow-reader/web/reader.css`: capsule, sheet, orb, controls, tooltip, state, and accessibility presentation. Reuse `--paper`, `--ink`, `--accent`, `--wash`, `--color-surface`, `--glass-fill`, and `--glass-blur`, with opaque and system-color fallbacks.

Data flow: anchor orbs mount at the end of their source paragraph with `data-flow-selection-ignore='paragraph-chat'`. Open panels mount in `#reader-chat-overlay-layer` outside the article/section DOM so `continuous-sections.js` section replacement does not destroy open panels; when a section unmounts or replaces, the controller re-resolves anchors on mount or transitions to offscreen/unresolved state without losing panel DOM or drafts.

## Placement and lifetime

Normative placement, stacking, morphing, and orb contracts live in `specs/reader-paragraph-chat/spec.md`. Architecturally:

- **Desktop (`>=720px`) vs. mobile (`<720px`)**: `data-layout='floating'` uses a viewport-fixed draggable overlay; `data-layout='sheet'` uses a detached viewport-fixed bottom sheet tracking `window.visualViewport` (`100dvh` fallback). Neither inserts into document flow.
- **Collision & stacking**: Initial automatic placement tries up to 8 vertical 32px offsets, falling back to the clamped initial candidate if exhausted. Stacking uses incremental z-index within a `90–115` band (above the `60` toolbar and below the `120` modal/dialog layer).
- **Quote chip & `record.quote`**: `record.quote` is the normalized excerpt string stored on the conversation record in the paragraph-chat store/controller. The collapsible quote chip renders a 1-line ellipsis preview of `record.quote` beside a 2px accent bar when collapsed and expands in place when toggled.
- **Drag & threshold transitions**: Dragging is retained per open conversation so readers can move a panel aside when comparing adjacent equations or figures. Crossing `<720px` demotes to a single sheet while retaining the conversation's floating position (subject to clamping) for return to `>=720px`.

## Alternatives

- **Retain local whitespace search and below-paragraph fallback**: avoids source occlusion where space exists, but the fallback reflows the document.
- **Use a permanently reserved sidebar**: avoids overlay occlusion, but narrows and reflows the reading column, especially on mobile.
- **Non-draggable anchored floating panels**: simpler state without drag-position memory, but prevents readers from moving a panel aside when it covers adjacent equations, notes, or figures they are comparing.
- **Single modal conversation at every width**: simplifies stacking, but blocks reading and switching among desktop conversations.

## Risks

- **Source/control occlusion**: collapse, Escape, and orb activation provide deterministic recovery, with a source action for offscreen anchors.
- **Viewport/keyboard clipping**: clamping, `window.visualViewport`-aware sheet bounds (`100dvh` fallback), size constraints, and internal scrolling keep controls reachable.
- **Unbounded placement or layer conflicts**: capping collision attempts at 8 and confining z-index to `90–115` prevents unbounded search and modal-layer collisions.
- **Section replacement / anchor invalidation**: mounting panels in `#reader-chat-overlay-layer` preserves open panels across `continuous-sections.js` replacements; unresolved history remains in its fallback section.
- **Security & accessibility**: icons are static local SVGs, quote text is rendered as text (never executable markup), and fallback styling covers reduced-transparency and forced-color modes.

## Quick study and icon drawing

Place two bespoke icon buttons inline in `.reader-chat-composer-actions` for `자세히 설명` ("Explain in detail") and `삭제해도 되는지` ("Can this be omitted?"), with normative prompts and guard rules in `specs/reader-paragraph-chat/spec.md`.

Both icons use a `24x24` `viewBox` and a `1.6px` rounded monoline style (no fill, `currentColor` stroke, `1.6px` stroke width, round line caps and joins). Semantically, `자세히 설명` depicts an open-corner focus bracket framing three prose lines with a four-point sparkle, and `삭제해도 되는지` depicts a centered dashed pill crossed by an editorial slash, with no tiny question mark; concrete SVG path geometry is left to `icons.js`. SVGs are decorative within named buttons.

## Recovery states

[Attachment recovery](../add-reader-paragraph-chat/specs/reader-paragraph-chat/spec.md) defines unresolved as an absent or ambiguous paragraph match: retain history in the accessible unresolved section without guessing an anchor; a later uniquely matching accepted document can reattach it. Needs-reselection means an attached conversation has composer context from an older document revision; explain the stale context and require reselection before sending while preserving draft and history.

## Continuity and verification

Preserve GPT-6 Luna default selection when available and xhigh reasoning including continuations, explicit model persistence, draft recovery, streaming/error/interruption status, and existing account/fallback behavior. Test geometry and state transitions with unit tests, and real interactions, viewport thresholds, stacking, accessibility, and contrast in isolated Playwright fixtures. Register and verify `icons.js` in delivery provenance and installed-layout tests without live installation.

## Implementation phases and file boundaries

Each phase builds on the completed preceding phases and has its own testable checkpoint. Paths below are repository-relative; “delete: none” means no files are deleted (obsolete exports may be removed within a modified file).

1. **Geometry.** Create: none. Modify: `tools/flow-reader/web/features/paragraph-chat/geometry.js`, `tools/flow-reader/tests/test_paragraph_chat.mjs`. Delete: none. Checkpoint: geometry unit tests cover placement, clamping and bounded collision offsets, including removal of legacy ink-avoidance exports.
2. **Controller and icons.** Create: `tools/flow-reader/web/features/paragraph-chat/icons.js`. Modify: `tools/flow-reader/web/features/paragraph-chat/controller.js`, `tools/flow-reader/web/assets.json`, `tools/flow-reader/tests/test_paragraph_chat.mjs`. Delete: none. Checkpoint: unit tests cover mounted orbs and overlay lifetime, state, drag/reset, stacking, quick-action guards and recovery; the icon module is registered for delivery.
3. **Presentation and browser verification.** Create: none. Modify: `tools/flow-reader/web/reader.css`, `tools/flow-reader/tests/test_chat_panel_contrast.mjs`, `tools/flow-reader/tests/paragraph-chat-browser.mjs`. Delete: none. Checkpoint: contrast tests and isolated browser tests exercise both layouts, the handle visibility threshold, zero reflow, keyboard viewport tracking, focus, accessibility fallbacks and interaction continuity.
4. **Delivery provenance and documentation.** Create: none. Modify: `tests/flow-app/test_reader_bundle.py`, `tools/flow-reader/tests/test_install.py`, `tools/flow-reader/tests/test_serving.py`, `docs/tinymist/dev/reader-architecture.typ`, `docs/tinymist/dev/ui-baseline.typ`. Delete: none. Checkpoint: bundle provenance, static serving and isolated installed-layout tests verify the registered icon module; documentation reflects the overlay and controls without installing or restarting live services.
