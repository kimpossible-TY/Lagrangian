## ADDED Requirements

### Requirement: Web Viewer Home settings trigger and cards

Web Viewer Home SHALL provide an accessible Orbital Dial settings trigger and a card-grouped Settings dialog while preserving existing DOM selectors, account states and control contrast in light and dark themes.

#### Scenario: Open settings from the header

- **WHEN** the user encounters the Home settings trigger
- **THEN** the button has the accessible label and title `설정` and displays a non-gear Orbital Dial in a 24 by 24 viewBox: a circle centered at (12, 12) with radius 7.5, an ellipse centered at (12, 12) with radii 10.2 and 4.4 rotated -38 degrees, an ink node at (20, 5.7) with radius 1.55, and an accent node at (15.4, 14.9) with radius 2
- **AND** the existing settings button selector and dialog behavior remain available

#### Scenario: Inspect settings sections

- **WHEN** the Settings dialog opens
- **THEN** it presents separate `화면 설정` and `ChatGPT 연결` cards and a collapsible `서비스 상태` card with a chevron indicating its state
- **AND** appearance, account, model and service selectors and their hidden states retain their existing contracts
- **AND** controls retain opaque, contrasting light and dark interaction states
