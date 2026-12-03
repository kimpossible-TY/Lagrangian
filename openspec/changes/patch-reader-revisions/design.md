## Design

The continuous-section owner resolves a compatible mounted slice against the incoming manifest. It loads changed ready sections only and validates the slice again before applying the revision. Within a changed section, an unchanged independently prepared block keeps its live node when its key and source markup match. Note-dependent blocks are prepared together, and previously loaded external footnotes participate in compatibility checks. Changed blocks are applied under the existing scroll-anchor and selection rules.

The service worker reads the previous committed manifest and copies matching section responses into revision-qualified keys in the staging cache. Content-addressed assets use their existing keys. Manifest and state are freshly committed after the final inventory identity check.

The server includes a bounded advisory section delta for the most recent accepted revision change. The manifest remains authoritative. A separate Rust serving plane depends on measured transport bottlenecks after these changes.

Reader state advertises browser compiler availability. The Viewer disables the High setting and hides browser compiler diagnostics before opening a worker connection on a server that has disabled browser compilation, while retaining the saved setting.
