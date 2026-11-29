const drawings = {
  explain: [["path", { d: "M9 4H5v4M5 13v6h4M15 19h4v-4M9 9h6M9 12h7M9 15h5" }], ["path", { d: "M18 2l.8 2.2L21 5l-2.2.8L18 8l-.8-2.2L15 5l2.2-.8z" }]],
  omit: [["rect", { x: "3", y: "7", width: "17", height: "10", rx: "5", "stroke-dasharray": "2 2" }], ["path", { d: "M5 19L19 5M19 17c0-1 2-1 2 0s-1 1-1 2M20 21h.01" }]],
  settings: [["path", { d: "M5 12h.01M12 12h.01M19 12h.01", "stroke-width": "2.5" }]],
  close: [["path", { d: "M6 6l12 12M18 6L6 18" }]],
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
