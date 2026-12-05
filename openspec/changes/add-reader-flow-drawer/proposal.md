# Proposal

## Why

Readers need a chapter's reasoning structure beside the accepted document, including nested proof steps and reliable navigation. FLOW-01 supplies the backend; source drift and conditional HTTP delivery need explicit contracts before FLOW-02 adds the drawer.

## What Changes

- Accept the flow-v3 extractor's schema-version-1 `.lagrangian/chapter-flow.json` through a bounded, project-local store with graceful absence and reload detection.
- Resolve flow nodes onto accepted passages, navigation containers, labels and outline headings, preserving raw UTF-8/CRLF offsets and excluding stale source hashes.
- Revalidate accepted inputs before cache reuse and never cache stale-source fallback resolutions.
- Serve revision-bound `GET /api/flow` with gzip and weak-comparison conditional GET; omit flow metadata from offline snapshots.
- Implement the right-side floating Flow drawer, desktop docking, mobile modality, fractal proof expansion and bidirectional scroll synchronization.

## Capabilities

### New Capabilities

- `reader-flow-drawer`: chapter-flow ingestion, accepted target projection, HTTP delivery and responsive reasoning navigation.

### Modified Capabilities

None. Existing source-action, reader architecture and offline snapshot contracts remain in force.

## Impact

FLOW-01 affects `flow_reader/compiler/inputs.py`, `flow_reader/services/chapter_flow.py`, `document/sections.py` (`SectionBundle.flow_labels`), `server/state.py`, `server/http.py`, `server/offline.py`, and focused Python tests. FLOW-02 adds the pure Flow index/expansion/math/footer model (`web/features/flow/model.js`), right-side floating drawer controller (`web/features/flow/controller.js`), shell/CSS/overlay integration (`web/index.html`, `web/reader.css`, `web/reader.js`, `web/features/navigation/reading-navigation.js`, `web/assets.json`), automated Node/Chromium tests, and architecture ownership docs. Interactive human GUI inspection remains pending before archiving this change. No Rust changes, source writes, live installation or new dependencies are required.
