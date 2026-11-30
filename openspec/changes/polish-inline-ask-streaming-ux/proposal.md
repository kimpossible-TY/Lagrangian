## Why

Opening Ask or invoking quick study currently focuses the textarea and can summon the mobile keyboard before the reader intends to type. Streaming also lacks a clear return-to-bottom affordance and live typeset mathematics, while redundant status text and a text-only stop control weaken the floating capsule's visual continuity.

## Goals

- Make opening and quick study keyboard-safe while preserving immediate Escape and explicit typing.
- Restore the ChatGPT identity inside the existing paragraph-end orb.
- Make unseen transcript content, connecting/waiting progress, cancellation and closed streaming mathematics clear without disrupting reading.

## What changes

- Focus the mounted `.reader-chat-panel` (`tabindex='-1'`) on Ask, orb or summary opening and quick-study activation; never automatically focus the composer textarea.
- Center the local monochrome `chatgpt.ico` at 15–16px inside the existing 24px frosted-glass orb, retaining its 44x44px hit target, status rings and source exclusion.
- Add a bottom-right transcript scroll-to-bottom Liquid Glass control: 34px visual circle, 44x44px hit target, rounded 1.6px downward arrow and a forest-sage unread dot during streaming with unseen content below.
- Replace redundant visible connecting/streaming rows with an accessible live status, an assistant-label glass progress pill, two empty-answer shimmer bars and a 38px circular Stop control in the composer send slot. Preserve visible recovery/error notices and accessibility fallbacks.
- Typeset closed TeX expressions during visible streaming using the existing safe MathJax path, TeX-keyed caching and throttled incremental updates; leave unfinished fragments literal and flush final rendering on completion.

## Non-goals

This work does not change `/api/chat/*`, provider requests, cancellation authority, account/model behavior, history, immutable selection context, draft recovery or source anchoring. It does not change floating/sheet geometry or add panel-driven document reflow. This proposal contains documentation only; source, tests and live services are untouched in this work item.

## Capabilities

### Modified Capabilities

- `reader-paragraph-chat`: refine focus, orb identity, transcript navigation, streaming presentation and safe live mathematics. This capability currently lives in the active paragraph-chat changes; integrate this delta after `redesign-inline-ask-floating-capsule` and its prerequisites rather than introducing a second capability.

## Impact

Future implementation belongs to the HTML Reader paragraph-chat controller, keyed transcript/content renderer, local icon module and Reader CSS. Reuse the registered `chatgpt.ico` and local MathJax base+AMS loader without new dependencies, network resources or backend changes. Focused controller/content tests, isolated browser/device checks and visual accessibility checks will verify the five behaviors; those implementation checks remain pending.
