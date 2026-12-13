# Discard empty inline paragraph chats

## Why

Opening an inline paragraph conversation can currently leave an empty host row
and an orphan paragraph marker even when the reader never asked a question or
saved a non-empty draft. An untouched panel is ephemeral reading UI, not
history, and should disappear when it is closed.

## What changes

- Opening inline paragraph chat without sending a message or saving a non-empty
  draft no longer persists a SQLite row or appears in `list()`.
- Closing or pressing Escape on an empty conversation discards its ephemeral
  panel, `.reader-chat-marker` and empty `.reader-chat-anchor-group`, returning
  focus without scrolling the document.
- Conversations with messages, streaming status or non-empty drafts retain the
  existing collapse/reopen, orb-focus and draft-recovery behavior.
- The backend deletes legacy `empty_idle` rows instead of returning them, and
  pending conversations refresh LRU order when reused.
- The controller filters discarded identities from racing `api/chat/list` and
  stream snapshots, and clears a non-empty or in-flight draft when an empty
  conversation closes.

## Impact

HTML Reader paragraph-chat controller and paragraph-chat service behavior,
focused Python/Node regression tests, and explicit supersession of the empty
Escape/open clauses in the streaming-polish and floating-capsule changes. No
provider, authentication, history schema or model-request changes.
