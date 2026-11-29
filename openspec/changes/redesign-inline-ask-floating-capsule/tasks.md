## IAF01 — OpenSpec

- [ ] Validate this change strictly; integrate `redesign-inline-chat` first and replace its conflicting placement scenarios while retaining its non-conflicting contracts.

## IAF02 — Geometry, controller and icons

- [ ] Implement bounded viewport geometry, responsive placement, drag retention/reset and stacking; add focused geometry unit tests.
- [ ] Implement the mounted compact/expanded panel, orb, controls and quick-study actions in the controller; add state and interaction unit tests.
- [ ] Add the specified custom SVGs in `icons.js` and register the module in `assets.json`.

## IAF03 — Presentation and browser verification

- [ ] Implement token-based capsule, sheet, orb and accessibility styles; verify contrast and forced-colors, reduced-transparency and reduced-motion fallbacks.
- [ ] Exercise both viewport thresholds, zero reflow, anchor-following and offscreen source access, occlusion recovery, mobile sheet switching, drag/reset, stacking, morph continuity, quick-action guards, focus and recovery in isolated Playwright tests.

## IAF04 — Delivery provenance

- [ ] Register and verify the icon module in the explicit asset allow-list and reader bundle provenance; verify installed-layout delivery from an isolated bundle without installing or restarting live services.
