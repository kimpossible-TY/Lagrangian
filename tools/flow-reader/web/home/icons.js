const SVG_NS = "http://www.w3.org/2000/svg";
const LEGACY_PREFIX_RE = /^typst[- ]always[- ]preview\s*[·:\-–]\s*/i;

export function sanitizeProjectName(raw) {
  if (typeof raw !== "string") return "";
  const stripped = raw.replace(LEGACY_PREFIX_RE, "").trim();
  return stripped || raw.trim();
}

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS
    ? document.createElementNS(SVG_NS, tag)
    : document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, String(value));
  }
  return el;
}

export function createVernierSliderIcon() {
  const svg = svgEl("svg", {
    class: "vernier-slider-icon",
    viewBox: "0 0 24 24",
    width: "20",
    height: "20",
    "aria-hidden": "true",
    fill: "none",
  });
  // Top track
  svg.append(
    svgEl("line", {
      x1: "4",
      y1: "8.5",
      x2: "20",
      y2: "8.5",
      stroke: "currentColor",
      "stroke-width": "1.5",
      "stroke-linecap": "round",
    }),
  );
  // Bottom track
  svg.append(
    svgEl("line", {
      x1: "4",
      y1: "15.5",
      x2: "20",
      y2: "15.5",
      stroke: "currentColor",
      "stroke-width": "1.5",
      "stroke-linecap": "round",
    }),
  );
  // Subtle calibration ticks
  svg.append(
    svgEl("line", {
      x1: "8.5",
      y1: "6.5",
      x2: "8.5",
      y2: "10.5",
      stroke: "currentColor",
      "stroke-width": "1.2",
      "stroke-linecap": "round",
      opacity: "0.45",
    }),
  );
  // Top phase node (accent violet)
  svg.append(
    svgEl("circle", {
      class: "vernier-node-accent",
      cx: "15.5",
      cy: "8.5",
      r: "2.35",
      fill: "var(--accent)",
      stroke: "currentColor",
      "stroke-width": "1.35",
    }),
  );
  // Bottom phase node (surface-filled ring)
  svg.append(
    svgEl("circle", {
      cx: "9.5",
      cy: "15.5",
      r: "2.25",
      fill: "var(--surface)",
      stroke: "currentColor",
      "stroke-width": "1.5",
    }),
  );
  return svg;
}

export function createPdfFolioIcon() {
  const svg = svgEl("svg", {
    class: "pdf-folio-icon",
    viewBox: "0 0 24 24",
    width: "20",
    height: "20",
    "aria-hidden": "true",
    fill: "none",
  });
  // Page silhouette with folded top-right corner
  svg.append(
    svgEl("path", {
      d: "M6.5 3.5H14.5L18.5 7.5V20.5H6.5Z",
      stroke: "currentColor",
      "stroke-width": "1.5",
      "stroke-linejoin": "round",
    }),
  );
  svg.append(
    svgEl("path", {
      d: "M14.5 3.5V7.5H18.5",
      stroke: "currentColor",
      "stroke-width": "1.5",
      "stroke-linejoin": "round",
    }),
  );
  // Subtle integral motif (∫)
  svg.append(
    svgEl("path", {
      d: "M11.6 10.2C10.9 10.2 10.5 10.8 10.4 12L10 15.6C9.9 16.8 9.5 17.4 8.8 17.4",
      stroke: "var(--accent)",
      "stroke-width": "1.5",
      "stroke-linecap": "round",
    }),
  );
  // Equivalence / text lines (≡)
  svg.append(
    svgEl("path", {
      d: "M12.8 12.2H16M12.8 14.4H16M12.8 16.6H15.2",
      stroke: "currentColor",
      "stroke-width": "1.35",
      "stroke-linecap": "round",
    }),
  );
  return svg;
}

export function createPencilIcon() {
  const svg = svgEl("svg", {
    class: "popover-pencil-icon",
    viewBox: "0 0 24 24",
    width: "16",
    height: "16",
    "aria-hidden": "true",
    fill: "none",
  });
  svg.append(
    svgEl("path", {
      d: "M15.8 5.2L18.8 8.2L9.2 17.8L5.5 18.5L6.2 14.8Z",
      stroke: "currentColor",
      "stroke-width": "1.5",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
  );
  svg.append(
    svgEl("path", {
      d: "M13.6 7.4L16.6 10.4",
      stroke: "currentColor",
      "stroke-width": "1.5",
      "stroke-linecap": "round",
    }),
  );
  return svg;
}

export function createArrowUpRightIcon() {
  const svg = svgEl("svg", {
    class: "popover-launch-icon",
    viewBox: "0 0 24 24",
    width: "16",
    height: "16",
    "aria-hidden": "true",
    fill: "none",
  });
  svg.append(
    svgEl("path", {
      d: "M7.5 16.5L16.5 7.5M10 7.5H16.5V14",
      stroke: "currentColor",
      "stroke-width": "1.5",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
  );
  return svg;
}

const STATUS_DESCRIPTIONS = {
  ready: "준비 완료",
  compiling: "문서 준비 중",
  starting: "문서 준비 중",
  stopped: "서비스 중지됨",
  stale: "재확인 필요",
  error: "확인 필요",
  unavailable: "읽을 문서가 아직 없습니다",
  unknown: "상태 미확인",
};

export function statusCategory(state) {
  if (state === "ready") return "ready";
  if (state === "compiling" || state === "starting") return "compiling";
  return "warning";
}

export function statusLabel(state) {
  return STATUS_DESCRIPTIONS[state] || STATUS_DESCRIPTIONS.unknown;
}

export function updateStatusGlyph(el, state) {
  const normalized = state || "unknown";
  const category = statusCategory(normalized);
  const label = statusLabel(normalized);
  el.dataset.state = normalized;
  el.dataset.category = category;
  el.setAttribute("aria-label", label);
  el.setAttribute("title", label);
  el.setAttribute("role", "img");
  if (el.dataset.renderedCategory === category) return;
  el.dataset.renderedCategory = category;

  const svg = svgEl("svg", {
    class: `status-svg status-svg-${category}`,
    viewBox: "0 0 16 16",
    width: "14",
    height: "14",
    "aria-hidden": "true",
    fill: "none",
  });

  if (category === "ready") {
    svg.append(
      svgEl("circle", {
        cx: "8",
        cy: "8",
        r: "3.5",
        fill: "currentColor",
      }),
    );
  } else if (category === "compiling") {
    svg.append(
      svgEl("circle", {
        class: "status-orbital-track",
        cx: "8",
        cy: "8",
        r: "5.2",
        stroke: "currentColor",
        "stroke-width": "1.5",
        opacity: "0.24",
      }),
    );
    svg.append(
      svgEl("path", {
        class: "status-orbital-arc",
        d: "M8 2.8A5.2 5.2 0 0 1 13.2 8",
        stroke: "currentColor",
        "stroke-width": "1.6",
        "stroke-linecap": "round",
      }),
    );
  } else {
    svg.append(
      svgEl("rect", {
        x: "5",
        y: "5",
        width: "6",
        height: "6",
        rx: "1",
        transform: "rotate(45 8 8)",
        fill: "currentColor",
      }),
    );
  }

  el.replaceChildren(svg);
}
