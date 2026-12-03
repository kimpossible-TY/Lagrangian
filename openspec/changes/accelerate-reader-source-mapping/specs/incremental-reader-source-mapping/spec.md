## ADDED Requirements

### Requirement: Revision-bound incremental source mapping

The Reader SHALL preserve accepted-document and source freshness checks while computing source correspondence.

#### Scenario: A save changes one dependency

- **WHEN** a capable resident engine processes a new accepted revision of the same document
- **THEN** unchanged dependencies SHALL keep their carrier identities and cached instrumentation
- **AND** the source-map universe SHALL synchronize changed and removed overlays in isolation from ordinary compilation and use the existing extraction kernel.

#### Scenario: A direct plain-text span matches an accepted passage

- **WHEN** a unique accepted paragraph or heading exactly matches a direct saved-source text span
- **THEN** the Reader MAY publish its source range with partial status in the initial accepted snapshot
- **AND** full correspondence SHALL still be computed asynchronously and attached only while the accepted document and sources remain current.
