## ADDED Requirements

### Requirement: Registered Paged Reader reuses browser toolbar and outline

The registered Paged Reader SHALL use the Web Viewer toolbar presentation and outline drawer with the paged document’s supported controls. Opening and dismissing the outline SHALL preserve the document viewport and focus return. Existing slide, standalone, and embedded preview controls SHALL remain supported.

#### Scenario: Navigate by page number in registered document mode

- **WHEN** a registered document preview renders multiple PDF pages
- **THEN** its top toolbar reports the current and total page count and expands to show the existing page input and previous and next controls, including when Flow is available
- **AND** valid selections use the existing paged scroller and the indicator follows the visible page after a selection, scroll or viewport redraw
- **AND** the page field follows the visible page while focused until the user edits it, and an edited value remains available until commit or dismissal
- **AND** at a scroll limit or in a non-scrollable viewport an explicitly selected page remains current while its nonzero-height box overlaps the unobscured scrollport and the scroll offset holds
- **AND** a scroll, a verified outline or Flow jump, or a redraw that hides or removes the selected page returns the indicator to the live reading position
- **AND** invalid Enter preserves the draft and viewport, and a redraw preserves an edited draft while the controls stay open
- **AND** the navigator supports keyboard opening and dismissal and does not reflow the PDF when expanded
- **AND** the controls remain readable at narrow widths and use the active Reader chrome tokens in both themes

#### Scenario: Dismiss the page navigator while Flow is docked

- **WHEN** the page navigator and desktop docked Flow are both open and the user presses Escape, including after moving focus to the PDF
- **THEN** the navigator closes, discards the draft and returns focus to the page indicator
- **AND** Flow stays open and retains its docked reading behavior

#### Scenario: Read to the end of a registered PDF

- **WHEN** the registered document scroller reaches its lower limit
- **THEN** the scrollport fits below the toolbar within the viewport, and the end of the document is readable without scrolling the outer browser page

#### Scenario: Navigate a bookmark

- **WHEN** a registered paged document accepts a rendered frame with bookmarks
- **THEN** the outline displays the compiler’s ordered titles and nesting
- **AND** activating a bookmark navigates to its verified page and coordinates from that frame
- **AND** absent, out-of-bounds, or superseded positions cannot navigate

#### Scenario: Rendering a replacement frame fails

- **WHEN** a queued frame supersedes the displayed frame and a merge or render fails before publication
- **THEN** page navigation, bookmarks and Flow from the failed or superseded frames are unavailable
- **AND** a viewport redraw alone cannot restore these controls
- **AND** the registered browser requests one full frame for recovery and restores controls from a successfully rendered full frame

#### Scenario: Reconnect after an engine rollback

- **WHEN** a registered browser reconnects to a peer that accepts the original document protocol
- **THEN** it requests the existing PDF document stream with `current`
- **AND** it uses the optional Flow command only after the current connection explicitly advertises support

#### Scenario: Land below the toolbar after dismissing the outline

- **WHEN** a verified bookmark is activated from the outline
- **THEN** after the drawer closes the verified compiler anchor lands at a small CSS-pixel inset below the live toolbar when the requested offset falls within the scroll range
- **AND** a requested offset outside that range settles at the corresponding scroll limit
- **AND** the destination heading and first context line are readable when they fit below the toolbar at the settled position
- **AND** the original page coordinates and outline focus return are preserved

#### Scenario: Operate the outline with the keyboard

- **WHEN** Space is pressed on a focused toolbar or outline button
- **THEN** the button performs its native action
- **AND** the open outline scopes keyboard input so document scrolling and keyboard zoom resume after dismissal

#### Scenario: Reconcile the open outline after a document edit

- **WHEN** a new rendered frame arrives while the outline is open
- **THEN** a surviving focused entry with a unique compiler bookmark identity retains focus and the outline marks the current reading location using the accepted frame
- **AND** if the previous focused entry cannot be identified, focus moves to an available drawer control instead of reusing a title occurrence
- **AND** if the last bookmark disappears, the outline closes and focus returns to an available toolbar control

### Requirement: Accepted page fills supply chrome appearance

The registered Paged Reader SHALL apply the active accepted page’s supported solid background to browser chrome tokens. The existing Reader palette SHALL cover unavailable or unsupported fills. Chrome SHALL provide legible foreground, focus, and opaque reduced-transparency states without modifying document paint, layout, zoom, selection, or link behavior.

#### Scenario: Accepted theme replacement

- **WHEN** a new theme is requested and its paged frame settles
- **THEN** chrome adopts that accepted frame’s page fill while reading position uses the existing restoration behavior

#### Scenario: Viewport redraw crosses a page-fill boundary

- **WHEN** zoom or another viewport redraw moves the reading line onto a different accepted page
- **THEN** toolbar and outline tokens reflect that page’s fill as soon as the redraw settles, even without scrolling or a new document frame

### Requirement: Paged Flow requires independently verified accepted targets

The registered Paged Reader SHALL expose the shared Flow Drawer only when its project-local backend and the accepted paged render prove exact managed project, entry and source identity. Paged targets and reverse synchronization SHALL use compiler-resolved coordinates from the verified render. Unsupported, absent, stale or ambiguous targets SHALL remain unavailable.

#### Scenario: HTML and paged accepted inputs diverge

- **WHEN** the two readers cannot independently prove the same accepted inputs
- **THEN** no Flow location is offered or treated as successfully navigated
- **AND** the verified paged outline and toolbar remain available

#### Scenario: HTML source bytes change at publication

- **WHEN** an HTML compile uses bytes that differ from the saved inputs, including a resident cached dependency or a same-size, same-mtime source or configured font replacement
- **THEN** Paged Flow is withheld unless the resident compiler's exact source, binary dependency and configured font evidence matches the saved bytes
- **AND** parsed and binary reads use the original compiler bytes, including UTF-8 BOMs, in the proof
- **AND** the [HTML content gate](../../design.md#content-gate) and normal HTML publication and restore behavior still apply

#### Scenario: Authoritative compiler evidence is unavailable

- **WHEN** the compile path has no authoritative evidence, a legacy HTML snapshot lacks the verified fingerprint, or optional evidence checks encounter missing files, read errors or exhausted budgets
- **THEN** the normal HTML publication or restoration path proceeds and Paged Flow is withheld
- **AND** the optional checks use one fingerprint definition, no more than 1,024 inputs and 32 MiB, and a shared budget of 1,024 metadata probes including individual path components, symlink reads, directory and font classification, and the final identity recheck

#### Scenario: A dependency alias changes after the compiler reads it

- **WHEN** a dependency alias changes after the compiler reads it, including before frame preparation or when the replacement has identical bytes
- **THEN** the engine uses the canonical file ownership proven at the read and does not attribute the old coordinates to the new path
- **AND** unproven paths and legacy HTML evidence withhold Paged Flow while the document and ordinary controls remain available
- **AND** each unlabeled query checks the captured raw file proof before using parsed source positions

#### Scenario: Follow verified proof steps between sections

- **WHEN** a registered preview accepts a frame whose versioned input proof matches its managed Web Viewer peer
- **THEN** the shared Flow Drawer uses the accepted page fill and the existing responsive and proof expansion behavior
- **AND** activating a [proof step](../../design.md#follow-a-flow-proof-step-and-read-back) uses the bounded compiler position resolved for that frame and request
- **AND** reading into another section updates the drawer from the same verified positions

#### Scenario: Use keyboard controls while Flow is modal

- **WHEN** the narrow Flow drawer is open and the user presses O
- **THEN** the outline stays closed and focus remains inside Flow
- **AND** Escape dismisses Flow and returns focus to its opener once the drawer's section menu is closed

#### Scenario: Keep a Flow destination visible at different document scales

- **WHEN** a verified Flow target is activated in light or dark, including after viewport or zoom changes
- **THEN** the existing paged scroller places its compiler anchor below the live toolbar with a small CSS-pixel inset when the scroll range permits
- **AND** the destination heading and nearby text that fit in the unobscured scrollport are readable
- **AND** reverse position tracking uses the same reading line as the jump

#### Scenario: A frame changes before a target response arrives

- **WHEN** a Flow target response arrives after its accepted frame or connection was superseded
- **THEN** that response neither moves the viewport nor changes the current Flow observation

#### Scenario: The projected targets exceed one WebSocket request

- **WHEN** valid Flow targets exceed the request limit after JSON serialization and UTF-8 encoding
- **THEN** the browser sends ordered batches within 262,144 bytes of JSON and 256 targets per batch
- **AND** it publishes the merged results in target order after the replies match the frame, proof and requests and the [Flow token](../../design.md#flowtoken) is current

#### Scenario: The reader navigates again before Flow resolves

- **WHEN** the reader scrolls or uses the page navigator, outline or a PDF link while a Flow jump is pending
- **THEN** the newer action retains the reading position and the cancelled Flow reply has no navigation or active-item effect

#### Scenario: Extraction predates the accepted source

- **WHEN** both readers accept updated inputs while Flow still describes the earlier source
- **THEN** an unlabeled target is available only when the extractor names the managed entry and its file digest matches the exact accepted source bytes
- **AND** a label remains usable only when the accepted compiler resolves it uniquely in the managed input file and declared line range

#### Scenario: Flow changes while a target request is pending

- **WHEN** Flow metadata is replaced or deleted before the response is applied, even when the accepted frame stays the same
- **THEN** the browser checks the current [Flow token](../../design.md#flowtoken) after receiving the response and discards the stale navigation

#### Scenario: A request has no matching publication or Flow data

- **WHEN** a Paged Flow request supplies a foreign proof or has no available accepted publication or Flow data
- **THEN** the backend rejects it before rechecking compiler source contents
- **AND** matching requests use the shared accepted-snapshot validator outside the publication and Flow locks, limiting metadata reads, directory and configured font enumeration, and compiler input reads
- **AND** Flow records must identify canonical paths in the [accepted graph](../../design.md#accepted-html-world-and-graph) and cannot use a live filesystem alias to find a target
- **AND** a final bounded metadata pass detects source and font replacements during the scan, including after an earlier input has been read
- **AND** budget exhaustion withholds paged Flow and successful requests return only while the captured publication and Flow data remain current

#### Scenario: Reject a malformed Flow request

- **WHEN** a Paged Flow request is not valid JSON, exceeds the request budget, or fails the frame, proof, target-count or target bounds
- **THEN** the engine ignores it and sends no reply
- **AND** no Flow observation, navigation or accepted frame changes

#### Scenario: A parsed Flow request no longer matches the accepted identity

- **WHEN** a parsed Flow request names a frame or proof that is no longer current, or its compile is no longer successful
- **THEN** the engine replies with the request's `request`, `frame` and `proof` and `results: null`
- **AND** the browser leaves the batch unresolved and does not move the viewport
