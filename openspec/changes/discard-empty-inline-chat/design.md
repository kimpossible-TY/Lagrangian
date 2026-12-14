# Design

## Ownership

`flow_reader/services/paragraph_chat.py` remains the sole owner of host history.
Opening a conversation creates or reuses only an in-memory pending record.
Messages and non-empty drafts persist it; empty first drafts leave it pending.
Legacy `empty_idle` rows are deleted when reopened rather than returned as
invisible history. `_remember_pending` refreshes an existing key's insertion
order so the bounded pending cache evicts the least recently used conversation.

`web/features/paragraph-chat/controller.js` remains the owner of ephemeral DOM
and focus. It records a discarded identity before removing the panel, marker and
empty anchor group. List and stream receivers filter those identities, while a
conversation is removed from that tombstone set only after its clear-draft
request settles or an explicit `submit()` reopens it. Every active list or stream
receiver remembers both existing discards and those made after its request
started. A newer reload can release the global tombstone after settlement, but
older receivers still filter their stale snapshots, including after a failed
clear. Receivers release their tracking on completion, failure or disposal.
An untouched open requires no clear request, so its identity stays hidden in
that view until explicit `submit()` reopens it or the document session changes;
another view saving that pending identity does not silently restore its marker.

## Draft clearing

The controller tracks scheduled and in-flight non-empty draft saves in a
per-controller set. Closing an empty conversation cancels the debounce and
sends a clearing `api/chat/draft` request when the host draft is non-empty or a
non-empty save is still pending. When an earlier save is in flight, the clear
waits for its acknowledged version so the server can delete the row without a
version race.

## Focus

An empty close removes the conversation's own orb. Focus tries the connected,
visible `#reader-menu`, then `.reader-skip`, then a programmatically focusable
body, using `preventScroll` throughout. Conversations with content keep the
existing orb-first collapse/reopen focus contract.

## Supersession

This change supersedes only the empty-conversation clauses in
[`polish-inline-ask-streaming-ux`](../polish-inline-ask-streaming-ux/specs/reader-paragraph-chat/spec.md#scenario-immediate-escape-and-focus-return)
and
[`redesign-inline-ask-floating-capsule`](../redesign-inline-ask-floating-capsule/specs/reader-paragraph-chat/spec.md#scenario-collapse-and-reopen).
Their placement, streaming, draft-recovery and non-empty collapse contracts
remain in force.
