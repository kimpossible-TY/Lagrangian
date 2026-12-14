# Spec Delta

## Purpose

Keep an inline paragraph conversation that was only opened transiently out of
host history and out of the reading surface, while preserving the existing
collapse, reopen and orb-focus behavior for conversations that contain real
work.

## ADDED Requirements

### Requirement: Empty open is not history

Opening inline paragraph chat SHALL remain an in-memory pending conversation. It
SHALL NOT persist a SQLite row or appear in `list()` until the reader sends a
message or saves a non-empty draft. Reopening the same pending paragraph MAY
reuse its identity without creating history. A legacy `empty_idle` row SHALL be
deleted when encountered instead of being returned as an invisible
conversation.

#### Scenario: Opening without sending or drafting

- **WHEN** the reader opens inline paragraph chat and neither sends a question nor saves a non-empty draft
- **THEN** no conversation row is written to SQLite and the identity is absent from `list()`
- **AND** closing the panel leaves no persisted conversation behind

#### Scenario: Saving a non-empty draft makes history

- **WHEN** the reader saves a non-empty draft for that conversation
- **THEN** the conversation appears in `list()` with its own draft, independent of other paragraphs
- **AND** clearing that draft or cancelling before sending does not leave an empty visible row

#### Scenario: Legacy empty row

- **WHEN** an older version left an `empty_idle` SQLite row for a reopened paragraph
- **THEN** the row is deleted and its identity is not reused as history

### Requirement: Empty close and Escape discard the ephemeral conversation

Closing or pressing Escape on an inline paragraph conversation that has no
messages, is not streaming and has no non-empty draft or in-flight non-empty
draft save SHALL discard its ephemeral panel, `.reader-chat-marker` and any
empty `.reader-chat-anchor-group`, and SHALL return focus without scrolling to
`#reader-menu`, `.reader-skip` or `document.body`.

#### Scenario: Empty Escape and close

- **WHEN** the reader presses Escape or activates close before sending, drafting or streaming
- **THEN** the panel, marker and empty anchor group are removed immediately
- **AND** focus moves to a connected, visible `#reader-menu`, then `.reader-skip`, then a programmatically focusable body without scrolling the document
- **AND** no conversation is persisted and history is not resurrected by a racing list or stream snapshot

#### Scenario: Conversations with content retain collapse and reopen

- **WHEN** the conversation has messages, is streaming, or has a non-empty draft
- **THEN** close and Escape retain the existing collapse behavior and its panel, draft, model and transcript
- **AND** reopening returns to that conversation's own connected orb with the existing orb-focus fallback
- **AND** an in-flight non-empty draft save is acknowledged before an empty clear request uses its version

#### Scenario: Clearing a scheduled or in-flight draft on close

- **WHEN** the reader clears the composer and closes while a non-empty draft save is scheduled or in flight
- **THEN** the controller cancels the debounce and sends `api/chat/draft` with an empty draft so the host deletes the row
- **AND** a discarded identity stays filtered from list and stream snapshots until its clear request settles or an explicit open re-admits it
- **AND** list requests and streams started before or during discard continue filtering that identity after a newer reload releases the tombstone, including when the clear fails

#### Scenario: Untouched discard without a host clear

- **WHEN** the reader closes an untouched pending conversation that needs no draft clear
- **THEN** that identity remains hidden in the current view until explicit Ask activation reopens it or the document session changes
- **AND** saving the same pending identity from another view does not silently restore the discarded marker

### Requirement: Supersede empty-conversation Escape and open clauses

This change SHALL supersede only the empty-conversation Escape and open clauses
in `polish-inline-ask-streaming-ux` and `redesign-inline-ask-floating-capsule`.
All other placement, streaming, draft-recovery, accessibility and non-empty
collapse/reopen contracts remain in force.

#### Scenario: Superseded empty Escape and open

- **WHEN** an inline paragraph conversation has no messages, is not streaming and has no non-empty draft or in-flight non-empty save
- **THEN** opening it does not persist a SQLite row or appear in `list()`, and closing or pressing Escape discards its ephemeral panel, marker and empty anchor group
- **AND** the [`polish-inline-ask-streaming-ux` Immediate Escape and focus return](../../../polish-inline-ask-streaming-ux/specs/reader-paragraph-chat/spec.md#scenario-immediate-escape-and-focus-return) clause that collapses "without deleting its conversation, draft or partial response" is replaced for empty conversations by this change
- **AND** the [`redesign-inline-ask-floating-capsule` Collapse and reopen](../../../redesign-inline-ask-floating-capsule/specs/reader-paragraph-chat/spec.md#scenario-collapse-and-reopen) clause that collapses "without deleting the conversation" and reopens "with its draft, model and transcript retained" is replaced for empty conversations by this change
- **AND** both changes' non-empty conversation contracts remain

