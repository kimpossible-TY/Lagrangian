This work item authors OpenSpec documentation only. All implementation and runtime verification below remain pending; document validation is not evidence that the UI has been implemented or tested. Apply after `redesign-inline-ask-floating-capsule` and its prerequisites, preserving the contracts listed in `design.md`.

## 1. OpenSpec integration

- [ ] 1.1 Before implementation, reconcile this delta with the prerequisite paragraph-chat changes in their stated order; verify that only the explicitly superseded focus, orb interior, normal-status, stop presentation and completion-only math clauses change, retaining transport/security, source exclusion, recovery and zero-reflow invariants.
- [ ] 1.2 Validate the implementation-ready change with `PATH=/opt/homebrew/bin:$PATH openspec validate polish-inline-ask-streaming-ux --strict`; review every spec scenario against its assigned focused test or manual check before starting runtime work.

## 2. Explicit composer focus

- [ ] 2.1 Update the controller's Ask/orb/summary opening and enabled quick-study paths to focus the mounted `.reader-chat-panel` with `tabindex='-1'` and `preventScroll`, removing automatic textarea focus; verify activeElement, unchanged scroll position, exact quick prompts and existing draft/model/context guards in `test_paragraph_chat.mjs`.
- [ ] 2.2 Add isolated browser checks for immediate Escape, own-orb and unmounted-anchor fallback focus return, unresolved summary return, intentional click/tap/Tab typing, streaming rerenders and mobile threshold changes; verify retained draft/caret/context and record actual mobile keyboard opening behavior separately.
- [ ] 2.3 Update the canonical `docs/tinymist/dev/ui-baseline.typ` focus guidance and regenerate its Markdown with `node scripts/link-docs.mjs`; verify the documentation distinguishes panel opening from intentional typing and retains the shared-dialog focus-return contract.

## 3. ChatGPT anchor orb identity

- [ ] 3.1 Restore the existing local `chatgpt.ico` within `.reader-chat-marker-orb` at centered 15–16px with `alt=''` and dark inversion; verify the 24px orb, 44x44px target, expanded/streaming/failed/interrupted rings, existing asset registration and attribution with controller assertions and light/dark browser captures.
- [ ] 3.2 Extend isolated browser checks for selection/copy/model-context exclusion, multiple wrapped orbs and paragraph remounting; verify natural new-attachment height remains distinct from zero reflow during panel/orb state changes and document the icon in the canonical UI baseline.

## 4. Transcript return to bottom

- [ ] 4.1 Add the controller-owned viewport overlay and local 1.6px rounded down-arrow icon with `aria-label='맨 아래로 이동'`, 34px glass circle and 44x44px target; verify hidden at distance <=24px and visible above 24px after scroll, content, math-height and resize updates, including non-overflowing transcripts.
- [ ] 4.2 Implement streaming-only unseen-content tracking with the forest-sage dot and `data-unread='true'`, smooth transcript-only bottom navigation, reduced-motion instant navigation, focus handoff on hiding and disposal cleanup; verify older-text scroll preservation, no false unread on old history, bottom clearing and no document scroll in focused tests and isolated browser interaction.
- [ ] 4.3 Document bottom navigation in the canonical UI baseline; verify desktop floating and mobile sheet captures place the button above the composer divider without covering controls, breaking touch targets or changing document geometry.

## 5. Liquid Glass progress and Stop

- [ ] 5.1 Keep `.reader-chat-status` as deduplicated `aria-live='polite'` status, visually hidden only for ordinary resolved idle/connecting/streaming/completed states; add state-table tests proving failed, interrupted, needs-selection, request-failed, unresolved, unknown-state and draft/storage notices remain visible through rerenders.
- [ ] 5.2 Render the localized assistant-label glass pill, breathing sage dot and exactly two warm shimmer skeleton bars for an empty active answer; verify known labels, generic fallback, accessible unknown progress, first-text/terminal cleanup and decorative accessibility semantics in content and browser fixtures.
- [ ] 5.3 Morph the composer send slot into the 38px visual/44x44px target circular forest-sage Stop with rounded-square SVG, progress ring and `aria-label='생성 중단'`; verify existing cancel dispatch only, keyboard focus continuity, no form submit/new turn, restored send enablement and preserved partial output/newer drafts on completion, failure and interruption.
- [ ] 5.4 Extend `test_chat_panel_contrast.mjs` and isolated browser captures for light/dark, reduced motion, reduced transparency, increased contrast and forced colors across the orb, bottom navigation, pill, skeleton and Stop; verify static/opaque/system-color fallbacks, visible focus, shape/text state cues and all target sizes, then document the states in the canonical UI baseline.

## 6. Safe live streaming mathematics

- [ ] 6.1 Extend `content.js` parsing/rendering for visible closed `$...$`, `$$...$$`, `\(...\)` and `\[...\]` during streaming; add deterministic split-delta tests covering delimiter boundaries, escaped delimiters, code spans/fences, mixed inline/display math and literal unclosed trailing fragments.
- [ ] 6.2 Add throttled/coalesced incremental reconciliation and bounded TeX/display/metrics-keyed safe-result caching; verify unchanged expressions reuse rendered nodes, progress-only updates cause no retypesetting, width/font changes invalidate incompatible results, memory is bounded, and transcript scroll/focused context details survive later deltas.
- [ ] 6.3 Preserve `forbiddenTex`, existing size limits, base+AMS-only loading, `mjx-merror` and output-element rejection; verify malicious TeX/markup, links/scripts/images, loader/conversion failure and invalid math retain literal source without external requests or executable DOM, while ordinary Markdown safe links retain their current policy.
- [ ] 6.4 Verify async generation checks for late results/cache hits, replacement, hide/reopen, disposal, final completion flush, failure and interruption with delayed fake MathJax; add isolated browser evidence that closed math renders before completion without flicker or forced transcript/document jumps.
- [ ] 6.5 Update the canonical architecture source map and UI baseline for live math ownership, cache lifetime and unchanged security boundaries; regenerate Markdown with `node scripts/link-docs.mjs` and verify the docs no longer promise completion-only rendering.

## 7. Integrated acceptance

- [ ] 7.1 Run focused Node/controller/content/contrast checks, affected isolated browser fixtures, scoped Reader lint and architecture checks from the development guide, plus strict OpenSpec validation; report commands, actual exit statuses, skips and tested revision without changing live services.
- [ ] 7.2 Exercise the five requirements together at desktop and narrow widths: open without typing, quick study, Escape/reopen, stream empty/text/math, scroll upward/unread/return, cancel, fail/recover and intentionally type; record actions, expected/observed results, target revision and evidence for each path, keeping real mobile keyboard and assistive-technology coverage distinct from synthetic checks and assigning follow-up for any unverified path.
