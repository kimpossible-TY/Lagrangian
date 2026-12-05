## Why

The registered PDF preview lacks the Web Viewer’s document outline and uses a separate toolbar appearance. Both readers can use the same browser chrome while retaining the accepted document and renderer-specific controls. Flow parity requires proof that its project-local targets belong to the accepted paged source.

## What Changes

- Reuse Web Viewer toolbar presentation, outline rows and drawer behavior on the registered Paged Reader.
- Carry the compiled paged bookmark positions and solid page fills with their corresponding preview frame.
- Bind chrome appearance to accepted page fills and keep page layout, reader controls and reading position under the existing paged renderer.
- Mount the existing page-number controls in the top toolbar of registered document previews.
- Reuse FLOW-02 when independent accepted input proofs and exact paged positions are available. Bind the paths and raw bytes observed by the compilers to their outputs, and recheck the HTML inputs and configured fonts before offering Flow.
- Resolve large Flow trees in frame-bound batches and let newer reading actions supersede pending Flow jumps.
- Recover registered navigation after a failed render and keep PDF delivery compatible with peers that support the original document protocol.
- Give verified bookmark and Flow destinations clearance below the live Paged Reader toolbar.

## Capabilities

### New Capabilities

- `paged-preview-chrome` defines registered toolbar, outline and page navigation, and the evidence contract for verified Flow.

### Modified Capabilities

- Browser Reader chrome shares presentation and outline interaction through Reader Common.

## Impact

Shared browser assets, registered paged preview composition, and the paged render stream. Web Viewer retains its existing Flow, semantic navigation and toolbar capabilities.

## Non-goals

A new position rail, a new Flow model, Web Viewer gesture changes, runtime installation, or replacing the PDF renderer.
