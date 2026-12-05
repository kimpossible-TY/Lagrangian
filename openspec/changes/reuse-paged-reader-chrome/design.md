## Context

The registered preview proxy provides an exact loopback data-plane route. It does not assert HTML and paged source equivalence. The engine creates a separate Typst document for each preview theme. The existing compiler bookmark tree exposes titles and editor span IDs on the control plane. Browser previews need genuine paged positions from the same compiled document as their rendered vector frame.

## Decisions

- Reader Common owns the Web Viewer toolbar presentation, section row rendering and existing outline drawer interaction. Shells keep their own capability slots. The registered paged adapter uses the existing page scroller and verified same-frame bookmark positions. The existing outline gesture callers remain in Web Viewer.
- Send a `paged-chrome` JSON packet directly before its paged vector frame on the ordered stream. Use the compiler bookmark tree and paged positions from the same document, omitting bookmarks without a real position. Bind the packet to that specific queue entry. Only completed rendering can publish its chrome. No source path or editor token is needed.
- Use the accepted solid page fill for toolbar and outline surfaces and choose contrast tokens from the active page. Transparent, patterned or unavailable fills use the existing Reader palette. The adapter writes chrome tokens without changing page paint. Existing theme transitions retain their reading-state handling.
- Reserve Flow until both readers can prove an exact managed project/entry and identical accepted inputs. The paged focus document identifier hashes root and entry, while the focus revision is local to the preview. The paged source fingerprint is internal and uses a different digest and dependency representation from the HTML snapshots. Unsaved inputs, theme-specific dependencies and independent recompilation can diverge. HTML Flow publishes semantic target IDs and passage keys, including title fallbacks, without paged source-position evidence. The editor source-to-document jump uses nearest geometry and emits an uncorrelated jump. Matching routes, titles, edition names or revision counters cannot establish either equivalence or an exact target.

## Flow prerequisite

Extend the accepted snapshots to compare an independently computed, versioned identity over canonical project/entry and exact relevant input bytes, with explicit unsupported inputs. The paged engine must provide a bounded, read-only resolution operation scoped to the same accepted render and correlation ID. It must return explicit unmapped or ambiguous results and verify exact labels or compiler-carried spans before projecting positions. Reverse scroll needs the same verified positions. The registered proxy must scope the reused project-local Flow backend to its exact managed peer and withhold nodes on identity drift. Existing HTML title fallbacks remain HTML behavior. The canonical FLOW-02 drawer can be reused once this data and navigation adapter is available.

## PGR-S62 verification

The isolated Chromium fixture in `tests/preview/paged-chrome-browser.mjs` served a three-page Typst document through the registered preview proxy using the remote engine built with the chrome implementation from `5976e828dab1529a2969dc64346ddffceac5d016`. It checked ordered and nested bookmarks, an outline jump in each theme, exact opaque toolbar and drawer colors under reduced transparency, viewport and focus restoration, narrow modal focus, and standalone theme controls. Wide light and narrow dark captures accompany `recovery-paged-browser.log`.

The previous response began mid-document and the browser received no WebSocket frames. The restarted fixture served the complete frontend. `embedded-preview-hash.log` records the matching local and remote embedded asset SHA-256 (`62c73ba89d98619ebb05f2aa1fa878f830c918ea0462f5fcdc2d35b487900e95`). `recovery-served-preview.log` records the byte comparison after the engine's preview argument substitutions. The Reader bundle carries the three allow-listed shared chrome runtime assets, and native delivery binds the chrome source and fixture to their fixed Git revisions.

Independent GUI and visual acceptance of the full branch, including Flow identity and target handling, remains pending.
