## ADDED Requirements

### Requirement: Compile Reader documents on the host

The HTML Reader SHALL execute its Typst document compilation on the Reader host in
standalone and managed modes. Viewer preferences, launch options, and installed
configuration MUST NOT activate device compilation.

#### Scenario: A viewer with a saved device compiler preference opens a document

- **WHEN** a viewer opens a document with the old High preference in browser storage
- **THEN** the Reader displays accepted content without compiler controls or a browser worker request
- **AND** the viewer can use local layout, offline reading, and highlight status

#### Scenario: A previous Reader shell connects to the new server

- **WHEN** a cached shell asks for compiler configuration or submits a worker request
- **THEN** the server reports that compilation is disabled or rejects the worker request
- **AND** the server serves no browser compiler assets

### Requirement: Retire device compilation during installation

The Reader installer SHALL remove the legacy compiler activation field from the
installed configuration and install the new release without generated device
compiler assets. It SHALL preserve the bytes of retained immutable releases.

#### Scenario: Install over a Reader with the previous compiler configured

- **WHEN** a managed Reader installation still references a previous browser compiler
- **THEN** Reader startup ignores the old field and an upgrade removes it
- **AND** the new release uses the existing host compiler and keeps the previous release available through existing rollback retention
