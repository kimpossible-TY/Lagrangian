## ADDED Requirements

### Requirement: HTML font and layout warnings

The HTML compiler audit SHALL permit warnings beginning with `unknown font family: ` and the exact warnings `flush was ignored during HTML export` and `scale was ignored during HTML export`. The Rust kernel and Python Reader SHALL classify these warnings consistently for initial compilation and incremental updates.

#### Scenario: Valid document with font fallback or ignored layout

- **WHEN** Typst produces structurally valid HTML and emits only allowed warnings
- **THEN** the audit accepts the HTML

#### Scenario: Unhandled warning or structural failure

- **WHEN** the compiler emits an unhandled warning or error, or the HTML fails structural validation
- **THEN** the Reader rejects the revision
