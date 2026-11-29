const MARGIN = 12;

export function clampPosition({ left, top, width, height, viewport }) {
  const x = Math.max(MARGIN, viewport.width - width - MARGIN);
  const y = Math.max(MARGIN, viewport.height - height - MARGIN);
  return { left: Math.min(x, Math.max(MARGIN, left)), top: Math.min(y, Math.max(MARGIN, top)), width, height };
}

export function panelPosition({ anchor, viewport, height, expanded = false, obstacles = [], previous }) {
  const width = Math.min(expanded ? 420 : 400, Math.max(0, viewport.width - 24));
  const place = (left, top) => clampPosition({ left, top, width, height, viewport });
  if (previous) return place(previous.left, previous.top);
  const initial = anchor.right + 16 + width <= viewport.width - MARGIN
    ? place(anchor.right + 16, anchor.top - 12)
    : place(anchor.right - width, anchor.bottom + 12);
  const intersects = (a, b) => a.left < b.left + b.width && a.left + a.width > b.left &&
    a.top < b.top + b.height && a.top + a.height > b.top;
  if (!obstacles.some((box) => intersects(initial, box))) return initial;
  for (let i = 1; i <= 8; i++) {
    const candidate = place(initial.left, initial.top + 32 * i);
    if (!obstacles.some((box) => intersects(candidate, box))) return candidate;
  }
  return initial;
}

export function sheetViewport(innerHeight, visualViewport) {
  if (!visualViewport) return { height: "100dvh", inset: 0 };
  return { height: `${visualViewport.height}px`, inset: Math.max(0, innerHeight - visualViewport.height - visualViewport.offsetTop) };
}
