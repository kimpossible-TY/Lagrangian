## Context

The Reader always owns source validation and publication. Previous releases could
send document compilation work to a browser using a worker lease. The latest
resident compiler change disabled those leases by default in managed mode and
retained controls for older servers and standalone installations.

## Decisions

- Run base and derived document compilation on the Reader host. Managed documents
  continue to share the resident daemon per capable engine. The existing host-side
  Typst fallback also serves standalone Readers and older engines.
- Remove the browser connection code, lease handling, and asset delivery. A
  cached shell receives the disabled compiler response and empty diagnostics.
  Obsolete worker mutations fail before the server reads their request bodies.
- Ignore legacy configuration during startup and remove it on installation.
  Preserve existing immutable releases and the current rollback bookkeeping.
  The Flow migration verifies the installed Reader manager through the release's
  file hashes.
- Keep standalone worker measurements in the test harness. The Reader uses its
  existing browser layout code for accepted output, including mathematics and
  figures.

## Validation

Exercise direct and mounted HTTP, managed daemon sharing, cached browser
preferences, ongoing reading and revision updates, and installation from a
configuration left by a previous release.
