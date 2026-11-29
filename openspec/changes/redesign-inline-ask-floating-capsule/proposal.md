## Why

This redesign addresses two coupled user goals for attached Ask conversations:

1. **Zero-reflow floating placement and visual alignment**: An attached conversation can currently fall below its paragraph, shifting the document while someone is reading, while its speech-bubble anchor and inline box do not use the Reader's surface tokens. Opening, resizing, or growing a conversation should leave the document in place and match the Reader's visual tokens.
2. **Inline quick-study prompts**: Readers frequently invoke the same two study prompts on selected passages and formulas, so the compact Ask bar should provide 1-tap custom-icon quick-study prompts (`자세히 설명` / "Explain in detail", `삭제해도 되는지` / "Can this be omitted?") inline without manual typing.

## Goals

- Eliminate document reflow when opening, morphing, dragging, resizing, or closing any attached floating panel or bottom sheet across desktop (`>=720px`) and mobile (`<720px`) viewports. Newly attached paragraph-end orb markers allocate natural inline-wrapping flow height so their 44x44px touch targets never overlap each other or subsequent paragraphs.
- Provide a draggable floating panel on desktop (so readers can move a panel aside when comparing adjacent equations, notes, or figures) and a keyboard-aware detached bottom sheet on mobile.
- Surface the two quick-study icon actions inline in the compact composer bar with deterministic guards and no draft clobbering.

## What changes

Supersede the attached conversation's in-flow below-paragraph fallback, mobile inline fallback, and local whitespace placement across `add-reader-paragraph-chat`, `redesign-inline-chat`, and `refine-reader-paragraph-chat` with a zero-reflow, viewport-fixed floating capsule or card. A compact empty thread morphs into an expanded conversation without replacing its DOM. Each attached conversation keeps a small paragraph-end anchor orb; a drag handle, bounded stacking rules, keyboard-aware responsive bottom sheet, and 1-tap custom-icon quick-study prompts (`자세히 설명`, `삭제해도 되는지`) inline in the compact bar make it usable across viewport sizes.

## Non-goals

Do not change the `/api/chat/*` transport, provider or history authority, source anchoring, or account implementation. Do not remove draft recovery, the unresolved fallback section, or the shared account dialog. This change does not redesign the terminal Reader.

## Capabilities

### Modified Capabilities

- `reader-paragraph-chat`: attached HTML conversation placement and controls.

## Impact

HTML Reader paragraph-chat geometry, controller, icons, styles, explicit asset registration, delivery provenance, and architecture/UI documentation (`docs/tinymist/dev/reader-architecture.typ` and `ui-baseline.typ`); focused unit, accessibility, and browser coverage. Existing message, model, recovery, and account contracts remain in force.
