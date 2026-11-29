## ADDED Requirements

### Requirement: Paged preview TCP_NODELAY and WebSocket stall watchdog
The paged preview backend SHALL enable `TCP_NODELAY` on client sockets, and the paged preview frontend connection manager SHALL track RTT EMA and recycle stalled WebSocket connections using activity-based watchdog deadlines.

#### Scenario: Silent WebSocket stall detection
- **WHEN** a connected paged preview socket emits no activity past the watchdog deadline
- **THEN** the connection manager closes and reconnects the WebSocket rather than hanging indefinitely
