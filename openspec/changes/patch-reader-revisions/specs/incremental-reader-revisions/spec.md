## ADDED Requirements

### Requirement: Incremental application of accepted Reader revisions

The Reader SHALL preserve compatible mounted content during an accepted update.

#### Scenario: An accepted update changes content in a compatible mounted slice

- **WHEN** an accepted revision changes a ready section and the Reader can preserve the current mounted slice and its loaded footnote dependencies
- **THEN** the Reader SHALL request changed ready sections and retain connected nodes for exact matches of independently prepared blocks
- **AND** an active selection, interaction hold, or superseded request SHALL continue to prevent publication
- **AND** publication SHALL restore the reading anchor and synchronize renderers.

### Requirement: Incremental offline snapshots

Offline snapshot publication SHALL reuse resources whose content identity matches.

#### Scenario: A section or content-addressed asset is already available

- **WHEN** the previous committed snapshot contains a matching section content hash or an asset at the same content-addressed URL
- **THEN** the service worker SHALL use that cached response while populating the staging snapshot
- **AND** it SHALL commit the pointer only after all resources and the final inventory identity check succeed.
