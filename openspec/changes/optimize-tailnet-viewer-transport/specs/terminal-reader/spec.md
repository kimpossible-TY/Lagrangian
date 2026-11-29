## ADDED Requirements

### Requirement: Coalesced terminal input and adaptive SIXEL burst quality
The terminal Reader host SHALL coalesce high-frequency pointer/scroll/keyboard inputs and dynamically adapt SIXEL quantization quality during rapid viewport transitions before restoring full quality when idle.

#### Scenario: Rapid scroll input over a remote session
- **WHEN** rapid wheel or pointer events arrive in sequence
- **THEN** the host coalesces inputs within bounds and uses burst quality during motion, restoring full frame quality after settling
