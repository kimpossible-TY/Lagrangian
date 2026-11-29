## Why

An attached Ask conversation can currently fall below its paragraph and move the document while someone is reading. Opening, resizing or growing a conversation should leave the document in place.

## What changes

Supersede the attached conversation's in-flow below-paragraph fallback and local whitespace placement with a zero-reflow, viewport-fixed floating capsule or card. A compact empty thread morphs into an expanded conversation without replacing its DOM. A small margin orb opens it; a drag handle, stacking rules, responsive bottom sheet and quick-study actions make it usable across viewport sizes.

## Non-goals

Do not change the `/api/chat/*` transport, provider or history authority, source anchoring, or account implementation. Do not remove draft recovery, the unresolved fallback section, or the shared account dialog. This change does not redesign the terminal Reader.

## Capabilities

### Modified Capabilities

- `reader-paragraph-chat`: attached HTML conversation placement and controls.

## Impact

HTML Reader paragraph-chat geometry, controller, icons, styles, explicit asset registration and delivery provenance; focused unit, accessibility and browser coverage. Existing message, model, recovery and account contracts remain in force.
