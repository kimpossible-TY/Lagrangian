## Context

The HTML Reader checks compiler diagnostics and document structure before publishing a revision. Typst can emit HTML with fallback fonts and without the requested scaling or flush layout.

## Decisions

Extend both audit implementations with exact matches for the ignored `flush` and `scale` warnings and a prefix match for `unknown font family: `. The existing diagnostic extraction and structural audit apply to the compiled output. HTML may display substitute fonts, unscaled content, or different spacing.
