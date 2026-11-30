## Scope and ownership

See [proposal.md](proposal.md) for motivation and [the delta](specs/reader-paragraph-chat/spec.md) for normative behavior. This documentation-only work item creates the five planning files; the implementation and verification tasks below remain pending.

Integration order: apply `add-reader-paragraph-chat`, `redesign-inline-chat`, `refine-reader-paragraph-chat`, then `redesign-inline-ask-floating-capsule`, then this change. `reader-paragraph-chat` currently has active deltas rather than an accepted `openspec/specs/reader-paragraph-chat/spec.md`. These added refinements extend that same capability and must be reconciled on integration, not archived as duplicate or contradictory definitions.

This change supersedes only automatic textarea focus on opening/quick study, the icon-free interior of the paragraph-end orb, redundant visible normal-status rows, the text-only stop presentation, and the completion-only math gate described in `refine-reader-paragraph-chat/design.md`. Restoring the ChatGPT icon inside an orb does not restore the former speech bubble, local-whitespace placement or in-flow panel. All other floating-capsule placement, lifetime, stacking, drag, mobile threshold and focus-return contracts remain.

The concrete HTML Reader keeps these responsibilities:

- `web/features/paragraph-chat/controller.js`: mounted panel focus, orb DOM, transcript scroll/unread state, status visibility, send/Stop slot and existing transport action wiring.
- `web/features/paragraph-chat/content.js`: keyed message/context DOM, localized assistant progress presentation, skeleton lifetime, Markdown allowlisting and safe incremental MathJax work/cache.
- `web/features/paragraph-chat/icons.js`: static decorative arrow and rounded-square Stop SVGs, using existing icon conventions.
- `web/reader.css`: orb icon sizing/inversion, Liquid Glass surfaces, progress/skeleton/morph styling and accessibility fallbacks.

Reuse the registered `features/paragraph-chat/chatgpt.ico`, its attribution and the existing local MathJax loader. No new dependency, backend endpoint, provider event, shared policy owner, asset fetch or storage format is needed. Geometry remains in its existing owner; transport, source/revision validation, immutable context, model guards, history, draft recovery and account access retain their owners.

## Goals / Non-Goals

Use existing mounted panel and keyed message lifetimes so focus, scroll and safe rendered math survive ordinary updates. Presentation state is ephemeral and per conversation/message; it never becomes host history or model input. Do not expand the shared scheduler or create a second rendering/transport subsystem for this feature.

## Decisions

### Focus the mounted panel at explicit entry points

Give `.reader-chat-panel` `tabindex='-1'` while retaining its named region semantics. Once mounted and visible, opening from Ask/orb/summary and an enabled quick-study activation call panel focus with `preventScroll: true`. Remove textarea-focus calls from these paths, including any legacy open flag or post-send callback that could restore them. Focusing nothing would leave Escape dependent on the originating toolbar/document control; focusing the panel routes it through the existing panel collapse handler immediately.

Normal rerenders never refocus the panel: manual click/tap/Tab into the textarea remains intentional typing and follows existing keyboard-aware sheet geometry. Keep the floating-capsule Escape/close return chain (own connected orb, `#reader-menu`, `.reader-skip`, focusable body), its detached-target checks and the unresolved summary return behavior. Do not replace the distinct shared-settings dialog focus-return contract or the existing mobile-threshold focus transfer.

### Restore identity inside the existing orb

Insert a decorative local image (`alt=''`) inside `.reader-chat-marker-orb`, which remains 24px. Size the image at 15–16px and center it; invert in dark mode and verify forced-colors visibility against the fallback surface. Keep expanded/streaming/failed/interrupted rings on the orb's existing state layers so the icon cannot displace them. Retain the outer 44x44px marker and selection exclusion.

This updates the interior rather than returning to a ChatGPT speech-bubble anchor. Existing inline wrapping allocates height only when attaching/remounting markers as already specified; changing focus, status or panel size adds no flow height and never moves following paragraphs.

### Derive bottom navigation from the transcript viewport

Keep scroll metrics in the controller for each mounted transcript. Compute `max(0, scrollHeight - clientHeight - scrollTop)` after scroll events, message changes, math layout completion and viewport changes. Show the control only above 24px. Place it as an overlay sibling of the scroller in a positioned transcript viewport wrapper, at bottom-right above the composer divider; reserve internal clearance so it does not block text or composer controls. Do not put it inside scrolling message content or change outer floating/sheet placement.

Use a 34px glass circle inside a 44x44px button with a decorative static 1.6px rounded monoline down-arrow SVG and `aria-label='맨 아래로 이동'`. Mark `data-unread='true'` only when streamed assistant content becomes unseen below while away from the bottom. Scrolling into old content alone does not set unread. Reaching the bottom clears unread. Preserve the reader's position when reviewing older messages; retain existing follow-bottom behavior for readers already at the bottom.

Activation scrolls only `.reader-chat-messages` to its latest bottom, smoothly unless reduced motion requests an instant jump. Reevaluate as streaming/math changes height. If the focused button hides, move focus to the mounted panel without scrolling; never to the textarea. Remove listeners/observers and reset transient state when its node is disposed. A permanently visible control was rejected because it would imply unseen content even for a short transcript.

### Separate accessible status, progress ornament and recovery

Set `.reader-chat-status` explicitly to `aria-live='polite'` while retaining its status semantics and composer description association. Visually hide it only in normal resolved idle/connecting/streaming/completed states using the existing visually-hidden utility; never remove it from the accessibility tree. Error/recovery precedence is decisive: failed, interrupted, needs-selection, request-failed, unresolved and unknown-state notices remain visible, as do draft/storage warnings. Do not blanket-hide the status container or persist a hidden class across a failure. Update live text only when it changes to avoid repeated polling announcements.

Pass existing record progress into the keyed assistant view without changing provider semantics. Beside `답변`, show a translucent glass pill with a breathing sage dot. Map known progress to `연결 중`, `생각 중`, `문서를 살펴보는 중`; otherwise use `생성 중` for the active pill, leaving unknown provider text available through status. Only an active assistant with empty text shows two warm-toned shimmer skeleton bars. Remove skeletons on first text or termination and the active pill on termination, preserving partial/error message state. Decorative visuals are hidden from assistive technology; the status supplies progress without making the entire transcript a token-by-token live region.

Morph the composer send slot between Send and Stop using one stable focusable control or an equivalent explicit focus-preserving handoff. Stop is `type='button'`, named `생성 중단`, with a 38px forest-sage glass visual inside a 44x44px target, a rounded-square SVG and a subtle decorative progress ring. It invokes only the existing `cancel` action. Send submit enablement and quick-study guards remain authoritative; cancellation never resubmits, overwrites a newer draft or deletes partial output. Keep the target mounted/usable during pending cancellation and let authoritative terminal state restore Send. A second text cancel row would duplicate the action and is removed from visual presentation.

### Incrementally typeset closed math through the existing safe renderer

Replace the completion-only gate in `content.js` with visible-stream scheduling. Preserve escaped delimiters and code-span/fence exclusions when recognizing `$...$`, `$$...$$`, `\(...\)` and `\[...\]`. Treat an unclosed trailing span as literal source including delimiters; a later closing delimiter makes it eligible without disturbing previously closed expressions.

Keep message and expression nodes keyed. Coalesce streaming updates with a trailing throttle (initial target: at most one content/typesetting batch per 100ms per visible message) and serialize asynchronous MathJax conversions through the existing loader. Progress-only rerenders do not rebuild answer DOM. Reconcile changed content blocks, retain unchanged successful math nodes and convert only missing/changed expressions. Do not clear a whole answer back to raw TeX on every token.

Use a bounded in-memory cache of successful sanitized typeset results keyed by exact TeX plus display mode and relevant width/font/MathJax metrics. Cache detached safe output for compatible reuse, not unreviewed markup; do not share live DOM nodes between messages or persist cache content. Start with a 128-entry LRU per transcript, disposed with it, while preserving existing per-expression and whole-answer size limits. Every cache insertion follows `forbiddenTex`, `mjx-merror` and output-element guards. Every attachment, including cache reuse, verifies current message/document generation, visibility and connected target. Width/font changes invalidate incompatible metrics. Loader/conversion failures leave source without retries on every unchanged status poll.

Retain local base+AMS only: no require/autoload/HTML/URL/image extensions; no MathJax output links, scripts, images, `foreignObject` or frames. Existing Markdown DOM allowlisting and HTTP(S)/mailto safe-link policy remain separate and unchanged. Questions remain literal. Unsupported, oversized, forbidden, invalid or unfinished math retains its source. Cancel pending timers/invalidate tickets on replacement, hide or disposal; a late result cannot paint newer content. Hiding defers new work, and reopening catches up with the latest message. Completion bypasses the throttle for a final complete safe render. Failure/interruption retains partial content and safely rendered closed expressions.

### Make glass and motion progressive enhancements

Reuse Reader paper/ink/accent/glass tokens with a forest-sage accent and warm skeleton tones. Reduced motion disables breathing, shimmer, rotating rings and animated morphing, and makes bottom navigation instant. Reduced transparency substitutes opaque surfaces; increased contrast strengthens boundaries; forced colors use explicit system-color borders, icons and focus outlines. State meaning comes from text/named actions/shape as well as sage or animation. Verify light/dark inversion, native keyboard focus and all 44x44px targets.

## Risks / Trade-offs

- Partial Markdown can change token boundaries as text arrives → retain stable closed expression nodes and reparse only changed blocks; verify delimiter splits, code and mixed display math with deterministic delta fixtures.
- Async typesetting or cached output could repaint a newer message → preserve generation/connected-target checks before and after awaited work and on every cache reuse; completion invalidates pending stream batches.
- Math height changes could pull a reader out of older text → preserve scroll anchoring when away from bottom, recalculate the bottom control, and never apply unconditional scroll-to-bottom on deltas.
- Glass or decorative progress could obscure errors or duplicate announcements → visible-notice precedence, unchanged-status deduplication and opaque/system-color fallbacks are acceptance conditions.
- Synthetic mobile layout cannot prove absence of a physical keyboard popup → record a real mobile touch check separately from isolated browser automation; leave that path unverified until performed.

## Verification and rollout

For this documentation work item run `PATH=/opt/homebrew/bin:$PATH openspec validate polish-inline-ask-streaming-ux --strict`, review the five-file diff and create the requested Conventional Commit. No implementation, runtime tests, build, deployment or live install is part of this checkpoint.

Future implementation uses focused Node controller/content tests and isolated browser fixtures for every scenario, including both sides of 720px, short/long transcripts, scroll during streaming/math updates, immediate Escape, quick-study guards and all error notices. Verify real mobile opening versus intentional typing, desktop keyboard/assistive status behavior and accessibility appearance separately. Record exact tested revision, actions, expected/observed results and remaining device coverage; assigning a task is not evidence of passing it.

Implement on a branch after prerequisites, then use the existing reviewed delivery pipeline; do not install or restart live services for development verification. No data migration is required. A presentation rollback must retain stored history/context/drafts and all existing transport/security guards.
