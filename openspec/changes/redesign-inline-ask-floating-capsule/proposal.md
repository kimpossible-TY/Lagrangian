## Why

This redesign addresses two coupled user goals for attached Ask conversations. First, an attached conversation can currently fall below its paragraph, shifting the document while someone is reading, while its speech-bubble anchor and inline box visually mismatch the Reader's surface; opening, resizing or growing a conversation should leave the document in place and match the Reader's visual tokens. Second, readers repeatedly ask the same two study questions about selected passages and formulas, so the compact Ask bar should provide 1-tap custom-icon quick-study prompts (`자세히 설명`, `삭제해도 되는지`) inline without manual typing.

## What changes

Supersede the attached conversation's in-flow below-paragraph fallback, mobile inline fallback, and local whitespace placement with a zero-reflow, viewport-fixed floating capsule or card. A compact empty thread morphs into an expanded conversation without replacing its DOM. Each attached conversation keeps a small paragraph-end anchor orb; a drag handle, stacking rules, keyboard-aware responsive bottom sheet, and 1-tap custom-icon quick-study prompts (`자세히 설명`, `삭제해도 되는지`) inline in the compact bar make it usable across viewport sizes.

## Non-goals

Do not change the `/api/chat/*` transport, provider or history authority, source anchoring, or account implementation. Do not remove draft recovery, the unresolved fallback section, or the shared account dialog. This change does not redesign the terminal Reader.

## Capabilities

### Modified Capabilities

- `reader-paragraph-chat`: attached HTML conversation placement and controls.

## Impact

HTML Reader paragraph-chat geometry, controller, icons, styles, explicit asset registration and delivery provenance; focused unit, accessibility and browser coverage. Existing message, model, recovery and account contracts remain in force.
