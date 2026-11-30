const drawings = {
  explain: [["path", { d: "M10 4H6a2 2 0 0 0-2 2v3M4 14v4a2 2 0 0 0 2 2h4M14 20h4a2 2 0 0 0 2-2v-4M8 9h5M8 12h8M8 15h8" }], ["path", { d: "M18 2l.8 2.2L21 5l-2.2.8L18 8l-.8-2.2L15 5l2.2-.8z" }]],
  omit: [["rect", { x: "4", y: "7.5", width: "16", height: "9", rx: "4.5", "stroke-dasharray": "3 2.5" }], ["path", { d: "M5 19L19 5" }]],
  source: [["path", { d: "M13 5h6v6M19 5l-9 9M17 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4" }]],
  settings: [["path", { d: "M5 12h.01M12 12h.01M19 12h.01", "stroke-width": "2.5" }]],
  close: [["path", { d: "M6 6l12 12M18 6L6 18" }]],
  scrollBottom: [["path", { d: "M12 4v16M6 14l6 6 6-6" }]],
  stop: [["rect", { x: "7.5", y: "7.5", width: "9", height: "9", rx: "2", fill: "currentColor", stroke: "none" }]],
  send: [["path", { d: "M12 20V4M6 10l6-6 6 6" }]],
};

export function chatIcon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", width: "20", height: "20" })) svg.setAttribute(key, value);
  for (const [tag, attributes] of drawings[name]) {
    const part = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attributes)) part.setAttribute(key, value);
    svg.append(part);
  }
  return svg;
}
