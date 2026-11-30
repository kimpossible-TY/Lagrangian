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

The delta's [Panel focus on activation](specs/reader-paragraph-chat/spec.md#requirement-panel-focus-on-activation) defines attached/resolved versus unresolved and needs-selection, with links to the lifecycle, summary focus-return, quick-study prompts/guards, accepted-send recovery and immutable question-context requirements. Those linked contracts govern every decision below; resolved attachment does not imply completed generation.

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

Pass existing record progress into the keyed assistant view without changing provider semantics. Beside `답변`, show a translucent glass pill with a breathing sage dot. Map known progress to `연결 중`, `생각 중`, `문서를 살펴보는 중`; otherwise use `생성 중` for the active pill, leaving unknown provider text available through status. Only an active assistant with empty text shows two shimmer skeleton bars using Reader `--paper`/`--wash` surface tokens. Remove skeletons on first text or termination and the active pill on termination, preserving partial/error message state. Decorative visuals are hidden from assistive technology; the status supplies progress without making the entire transcript a token-by-token live region.

Morph the composer send slot between Send and Stop using one stable focusable control or an equivalent explicit focus-preserving handoff. Stop is `type='button'`, named `생성 중단`, with a 38px forest-sage glass visual inside a 44x44px target, a rounded-square SVG and a decorative progress ring. It invokes only the existing `cancel` action. Send submit enablement and quick-study guards remain authoritative; cancellation never resubmits, overwrites a newer draft or deletes partial output. Keep the target mounted/usable during pending cancellation and let authoritative terminal state restore Send. A second text cancel row would duplicate the action and is removed from visual presentation.

### Incrementally typeset closed math through the existing safe renderer

Replace the completion-only gate in `content.js` with visible-stream scheduling. Preserve escaped delimiters and code-span/fence exclusions when recognizing `$...$`, `$$...$$`, `\(...\)` and `\[...\]`. Treat an unclosed trailing span as literal source including delimiters; a later closing delimiter makes it eligible without disturbing previously closed expressions.

Keep message and expression nodes keyed. Coalesce streaming updates into at most one content/typesetting batch per 100ms across the controller, with the aggregate limits below, and serialize asynchronous MathJax conversions through the existing loader. Progress-only rerenders do not rebuild answer DOM. Reconcile changed content blocks, retain unchanged successful math nodes and convert only missing/changed expressions. Do not clear a whole answer back to raw TeX on every token.

Use in-memory caches of successful sanitized typeset results keyed by exact TeX plus display mode and relevant width/font/MathJax metrics. Cache detached safe output for compatible reuse, not unreviewed markup; do not share live DOM nodes between messages or persist cache content. `content.js` owns transcript cache lifetime and controller-wide accounting as detailed below. Every cache insertion follows `forbiddenTex`, `mjx-merror` and output-element guards. Every attachment, including cache reuse, verifies current message/document generation, visibility and connected target. Width/font changes invalidate incompatible entries. Loader/conversion failures leave source without retries on every unchanged status poll.

The authoritative [Safe formatted answers requirement](../refine-reader-paragraph-chat/specs/reader-paragraph-chat/spec.md#requirement-safe-formatted-answers) and [security design](../refine-reader-paragraph-chat/design.md) remain in force. Concrete guard definitions live in [`content.js`](../../../tools/flow-reader/web/features/paragraph-chat/content.js): `mathLimit=8000` per expression; answers over 120000 characters render entirely literally; `forbiddenTex` rejects `href`, `url`, `style`, `class`, `cssId`, `html*`, `includegraphics`, `require`, `def`, `gdef`, `newcommand`, `renewcommand`, `label` and `tag` commands. Keep `appendTokens`' explicit `allowed` DOM vocabulary, no raw HTML/`innerHTML`, Markdown images as alt text and `safeChatLink`'s credential-free HTTP(S)/mailto policy with `noopener noreferrer` for new-tab links. The Markdown link allowance does not apply to mathematical output: preserve `mjx-merror` and `a[href],img,image,foreignObject,script,iframe` output rejection. Retain local base+AMS only, without require/autoload/HTML/URL/image or user-defined extensions.

Questions remain literal. Unsupported, oversized, forbidden, invalid, unfinished or over-budget math retains its source in both live and final rendering. Cancel pending timers/invalidate tickets on replacement, hide or disposal; a late result cannot paint newer content or enter a cache. Hiding defers new work, and reopening catches up with the latest message within its remaining budget. Completion bypasses the throttle for one final complete reconciliation, using the bounded final allowance below. Failure/interruption retains partial content and safely rendered closed expressions.

### Rendering budgets and lifetime

Per-expression limits and a throttle alone cannot bound a long stream's work or retained output. `content.js` owns one bounded work coordinator for each controller and transcript-scoped caches; controller disposal calls its cleanup. This is local answer-rendering state, not a new global service or a change to the shared scheduler. Use these acceptance bounds:

| Resource | Bound and overflow behavior |
| --- | --- |
| Controller work | One in-flight MathJax conversion, at most 32 distinct pending expression jobs total and one latest pending answer snapshot per message. Coalesce replacements instead of queuing token deltas; admit at most four new conversions per 100ms live batch across all visible transcripts. Overflow expressions stay literal rather than expanding the queue. |
| Live turn allowance | At most 128 conversion attempts and 128000 input TeX characters summed across those attempts per assistant turn, including failures and retries after metric changes. Ordinary deltas, resize and hide/reopen do not create a new allowance. Already rendered compatible expressions cost no further conversions. |
| Final completion | Reconcile the entire latest answer once without waiting for the stream throttle, invalidating pending streaming jobs. Retain reusable safe output; allow at most 128 additional conversion attempts and 128000 input TeX characters for the final pass, under the same one-in-flight, pending-job, output and security limits. Reopening a completed message does not grant another final allowance. Unprocessed/over-budget expressions stay literal; the full answer is neither truncated nor failed because of presentation limits. |
| Per-expression output | Reject attachment/cache insertion above 64 KiB serialized UTF-8 or 4096 element nodes, preserving literal source. This check complements the existing 8000-character TeX limit. |
| Detached cache | LRU, at most 128 entries and 1 MiB serialized UTF-8 output per transcript, with a combined controller ceiling of 512 entries and 4 MiB. Evict the least-recently-used entries before either local or aggregate limit is exceeded; do not remove mounted safe output on eviction. Keys retain only bounded TeX and metrics, and entries contain only checked output. |

When a batch or queue is full, later visible batches may admit still-eligible literal expressions while the turn allowance remains. No unchanged progress/status poll retries a failed expression or renews exhausted capacity. Only one latest snapshot is retained, so processing catches up to current content without replaying every delta. A terminal pass enumerates the complete latest answer under the final limits, including expressions deferred during streaming.

Hide cancels timers and queued live work, invalidates in-flight tickets and releases that transcript's detached cache. Reopening reconciles current content while preserving mounted safe nodes where compatible and the same turn counters. Replacement/disposal releases transcript cache entries, snapshots, jobs and timers; controller disposal clears all aggregate accounting. In-flight work cannot be synchronously interrupted by the existing MathJax API, so invalidation discards its eventual output before painting or caching; do not start another conversion until it settles. These bounds limit admitted work, not the wall time of an individual MathJax call. Text delivery, navigation and the existing cancel action never wait for the math queue.

### Alternatives for streaming presentation and mathematics

| Alternative | Benefit | Cost and decision |
| --- | --- | --- |
| Keep visible connecting/streaming text rows and a separate text Stop row | Fewest presentation changes; progress is readable without glass or animation. | Duplicates assistant progress and consumes transcript/composer height, especially in a mobile sheet. Choose a named send-slot Stop, assistant-label pill and live status instead; retain visible errors/recovery and opaque/static/system-color fallbacks for equally readable status and controls. |
| Animate the whole transcript or announce every token | Makes each incoming delta apparent. | Repeated motion and live announcements disrupt reading and assistive navigation. Choose decorative local dot/skeleton/ring effects and deduplicated live phase text; render actual content without token animations. |
| Completion-only math (existing gate) | Lowest streaming conversion cost and simpler parser lifetime; no changing-math layout during generation. | Closed equations remain raw TeX until a potentially long tool/answer turn completes, defeating live mathematical reading. Choose incremental closed-expression rendering while retaining literal unclosed/unsafe/over-budget fragments and a final complete reconciliation. |
| Periodic whole-answer rendering (for example every 100ms) | Simple implementation reuses the completed renderer and eventually catches delimiter closures. | Re-parses and retypesets unchanged expressions as the answer grows, repeatedly replaces DOM/focus/scroll anchors and can flicker or multiply aggregate work despite throttling. Choose keyed nodes, latest-snapshot coalescing, serialized bounded jobs and TeX/metrics-keyed safe caches; this costs lifecycle and invalidation bookkeeping, covered by budget/disposal tests. |
| Convert each closed expression immediately on every delta without limits | Lowest apparent latency for short responses. | Many expressions, repeated metrics or multiple panels can overwhelm work and memory. Choose controller-wide batch/queue caps, per-turn conversion allowances and LRU byte/count ceilings; literal fallback is the explicit latency/resource trade-off when those bounds are reached. |

### Make glass and motion progressive enhancements

Reuse Reader paper/ink/accent/glass tokens with a forest-sage accent and `--paper`/`--wash` skeleton surfaces. Reduced motion disables breathing, shimmer, rotating rings and animated morphing, and makes bottom navigation instant. Reduced transparency substitutes opaque surfaces; increased contrast strengthens boundaries; forced colors use explicit system-color borders, icons and focus outlines. State meaning comes from text/named actions/shape as well as sage or animation. Verify light/dark inversion, native keyboard focus and all 44x44px targets.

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
