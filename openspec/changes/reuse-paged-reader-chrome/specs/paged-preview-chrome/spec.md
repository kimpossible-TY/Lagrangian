## ADDED Requirements

### Requirement: Registered Paged Reader reuses browser toolbar and outline

The registered Paged Reader SHALL use the Web Viewer toolbar presentation and outline drawer with the paged document’s supported controls. Opening and dismissing the outline SHALL preserve the document viewport and focus return. Existing slide, standalone, and embedded preview controls SHALL remain supported.

#### Scenario: Navigate a bookmark

- **WHEN** a registered paged document accepts a rendered frame with bookmarks
- **THEN** the outline displays the compiler’s ordered titles and nesting
- **AND** activating a bookmark navigates to its verified page and coordinates from that frame
- **AND** absent, out-of-bounds, or superseded positions cannot navigate

### Requirement: Accepted page fills supply chrome appearance

The registered Paged Reader SHALL apply the active accepted page’s supported solid background to browser chrome tokens. The existing Reader palette SHALL cover unavailable or unsupported fills. Chrome SHALL provide legible foreground, focus, and opaque reduced-transparency states without modifying document paint, layout, zoom, selection, or link behavior.

#### Scenario: Accepted theme replacement

- **WHEN** a new theme is requested and its paged frame settles
- **THEN** chrome adopts that accepted frame’s page fill while reading position uses the existing restoration behavior

### Requirement: Paged Flow requires independently verified accepted targets

The registered Paged Reader SHALL expose the shared Flow Drawer only when its project-local backend and the accepted paged render prove exact managed project, entry and source identity. Paged targets and reverse synchronization SHALL use compiler-resolved coordinates from the verified render. Unsupported, absent, stale or ambiguous targets SHALL remain unavailable.

#### Scenario: HTML and paged accepted inputs diverge

- **WHEN** the two readers cannot independently prove the same accepted inputs
- **THEN** no Flow location is offered or treated as successfully navigated
- **AND** the verified paged outline and toolbar remain available


#### Scenario: Follow verified proof steps between sections

- **WHEN** a registered preview accepts a frame whose versioned input proof matches its managed Web Viewer peer
- **THEN** the shared Flow Drawer uses the accepted page fill and the existing responsive and proof expansion behavior
- **AND** activating a proof step uses the bounded compiler position resolved for that frame and request
- **AND** reading into another section updates the drawer from the same verified positions

#### Scenario: A frame changes before a target response arrives

- **WHEN** a Flow target response arrives after its accepted frame or connection was superseded
- **THEN** that response neither moves the viewport nor changes the current Flow observation
