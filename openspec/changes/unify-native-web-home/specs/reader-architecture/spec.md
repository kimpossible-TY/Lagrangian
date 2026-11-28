## ADDED Requirements

### Requirement: Web Viewer Home settings trigger and cards

Web Viewer Home SHALL provide an accessible Orbital Dial settings trigger and a card-grouped Settings dialog while preserving existing DOM selectors, account states and control contrast in light and dark themes.

#### Scenario: Open settings from the header

- **WHEN** the user encounters the Home settings trigger
- **THEN** the button has accessible label and title `설정` and displays the shared non-gear Orbital Dial, with decorative artwork hidden from assistive technology
- **AND** the existing settings button selector and dialog behavior remain available
- **AND** exact SVG coordinates remain in [design.md](../../design.md#shared-orbital-dial-geometry) and the geometry fixture, rather than defining the semantic requirement

#### Scenario: Inspect settings sections

- **WHEN** the Settings dialog opens
- **THEN** it presents separate `화면 설정` and `ChatGPT 연결` cards and a collapsible `서비스 상태` card with a chevron indicating its state
- **AND** appearance, account, model and service selectors and their hidden states retain their existing contracts

#### Scenario: Disclose service status accessibly

- **WHEN** Settings first opens
- **THEN** `서비스 상태` is initially collapsed using native `<details>` without `open` and a `<summary>` with a state-indicating chevron
- **AND** Tab reaches the summary, Enter/Space toggles it, and native disclosure semantics expose its label and expanded/collapsed state to screen readers
- **AND** expansion exposes key-value rows `호스트`, `HTML 문서`, `마지막 확인`, retaining `#host-state`, `#document-state` and `#last-checked`
- **AND** inventory failures in `#inventory-message` and account failures in `#account-notice` remain outside the collapsed service card and visible in their Home/dialog contexts without expanding it

#### Scenario: Preserve measurable interaction contrast

- **WHEN** controls are hovered, active or keyboard-focused in Light or Dark themes, including explicit and system Dark
- **THEN** text on opaque hover/active surfaces meets WCAG AA contrast of at least 4.5:1, and control/focus boundaries contrast at least 3:1 with adjacent surfaces
- **AND** fallback and color-mix styling preserve these thresholds

#### Scenario: Verify existing Web contracts

- **WHEN** the Web Home presentation is validated
- **THEN** [selector-contract.mjs](../../../../../tools/flow-reader/tests/selector-contract.mjs) defines authoritative shell hooks, exercised by `test_selector_contract.mjs`
- **AND** [test_home_account.mjs](../../../../../tools/flow-reader/tests/test_home_account.mjs) owns account/control visibility behavior, [test_homepage.py](../../../../../tools/flow-reader/tests/test_homepage.py) owns served Home structure and dial geometry, and [test_home_hover_contrast.mjs](../../../../../tools/flow-reader/tests/test_home_hover_contrast.mjs) owns measurable interaction contrast
