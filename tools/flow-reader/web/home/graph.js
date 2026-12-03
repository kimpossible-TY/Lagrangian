import { readerLink } from "../ui/reader-links.js";
import { createArrowUpRightIcon, createPdfFolioIcon, sanitizeProjectName } from "./icons.js";

const LIGHT_AREA_TINTS = [
  { fill: "rgba(81, 74, 131, 0.08)", stroke: "rgba(81, 74, 131, 0.28)", dot: "#514a83" },
  { fill: "rgba(86, 118, 91, 0.09)", stroke: "rgba(86, 118, 91, 0.30)", dot: "#56765b" },
  { fill: "rgba(150, 98, 52, 0.08)", stroke: "rgba(150, 98, 52, 0.28)", dot: "#966234" },
  { fill: "rgba(74, 108, 131, 0.08)", stroke: "rgba(74, 108, 131, 0.28)", dot: "#4a6c83" },
  { fill: "rgba(128, 78, 108, 0.08)", stroke: "rgba(128, 78, 108, 0.28)", dot: "#804e6c" },
  { fill: "rgba(116, 104, 58, 0.09)", stroke: "rgba(116, 104, 58, 0.28)", dot: "#74683a" },
];

const DARK_AREA_TINTS = [
  { fill: "rgba(198, 190, 255, 0.09)", stroke: "rgba(198, 190, 255, 0.30)", dot: "#c6beff" },
  { fill: "rgba(135, 179, 141, 0.09)", stroke: "rgba(135, 179, 141, 0.30)", dot: "#87b38d" },
  { fill: "rgba(242, 207, 140, 0.09)", stroke: "rgba(242, 207, 140, 0.28)", dot: "#f2cf8c" },
  { fill: "rgba(148, 198, 224, 0.09)", stroke: "rgba(148, 198, 224, 0.28)", dot: "#94c6e0" },
  { fill: "rgba(224, 166, 200, 0.09)", stroke: "rgba(224, 166, 200, 0.28)", dot: "#e0a6c8" },
  { fill: "rgba(209, 198, 142, 0.09)", stroke: "rgba(209, 198, 142, 0.28)", dot: "#d1c68e" },
];

export function nodeRadius(inDegree) {
  const deg = Math.max(0, Number(inDegree) || 0);
  return 4.2 + 3.1 * Math.log(1 + deg);
}

// The radial distance r maps to r + strength * R * r / (R + r).
// Its derivative is always >= 1, so inverse picking preserves spatial-index bounds.
export function focusProjection(point, focus, strength, inverse = false) {
  if (!strength) return point;
  const dx = point.x - focus.x, dy = point.y - focus.y;
  const distance = Math.hypot(dx, dy);
  const radius = 135;
  const b = radius * (1 + strength) - distance;
  const scale = inverse
    ? 2 * radius / (Math.sqrt(b * b + 4 * radius * distance) + b)
    : 1 + strength * radius / (radius + distance);
  return { x: focus.x + dx * scale, y: focus.y + dy * scale };
}

export class Quadtree {
  constructor(bounds, capacity = 12, depth = 0, maxDepth = 8) {
    this.bounds = bounds;
    this.capacity = capacity;
    this.depth = depth;
    this.maxDepth = maxDepth;
    this.points = [];
    this.children = null;
    this.maxRadius = 0;
  }

  contains(x, y) {
    const b = this.bounds;
    return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
  }

  subdivide() {
    const { x, y, w, h } = this.bounds;
    const hw = w / 2;
    const hh = h / 2;
    const nextDepth = this.depth + 1;
    this.children = [
      new Quadtree({ x, y, w: hw, h: hh }, this.capacity, nextDepth, this.maxDepth),
      new Quadtree({ x: x + hw, y, w: hw, h: hh }, this.capacity, nextDepth, this.maxDepth),
      new Quadtree({ x, y: y + hh, w: hw, h: hh }, this.capacity, nextDepth, this.maxDepth),
      new Quadtree({ x: x + hw, y: y + hh, w: hw, h: hh }, this.capacity, nextDepth, this.maxDepth),
    ];
    for (const pt of this.points) {
      for (const child of this.children) {
        if (child.insert(pt)) break;
      }
    }
    this.points = [];
  }

  insert(point) {
    if (!this.contains(point.x, point.y)) return false;
    if ((point.r || 0) > this.maxRadius) this.maxRadius = point.r || 0;
    if (!this.children && (this.points.length < this.capacity || this.depth >= this.maxDepth)) {
      this.points.push(point);
      return true;
    }
    if (!this.children) this.subdivide();
    for (const child of this.children) {
      if (child.insert(point)) return true;
    }
    this.points.push(point);
    return true;
  }

  queryCircle(cx, cy, radius, found = []) {
    const b = this.bounds;
    const nearestX = Math.max(b.x, Math.min(cx, b.x + b.w));
    const nearestY = Math.max(b.y, Math.min(cy, b.y + b.h));
    const dx = cx - nearestX;
    const dy = cy - nearestY;
    const expanded = radius + this.maxRadius;
    if (dx * dx + dy * dy > expanded * expanded) return found;

    if (this.children) {
      for (const child of this.children) child.queryCircle(cx, cy, radius, found);
    } else {
      for (const pt of this.points) {
        const px = pt.x - cx;
        const py = pt.y - cy;
        const hitR = radius + (pt.r || 0);
        if (px * px + py * py <= hitR * hitR) found.push(pt);
      }
    }
    return found;
  }
}

export function convexHull(points) {
  if (points.length <= 2) return points.slice();
  const sorted = [...points].sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function deterministicHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

export function computeClusterLayout(rawData) {
  const areas = (rawData?.areas || []).map((area, index) => ({
    ...area,
    name: sanitizeProjectName(area.name || area.id),
    colorIndex: index,
    cx: 0,
    cy: 0,
    radius: 110,
    nodes: [],
  }));
  const areaById = new Map(areas.map((a) => [a.id, a]));

  const nodes = (rawData?.nodes || []).map((node) => {
    const r = nodeRadius(node.inDegree);
    return {
      ...node,
      r,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      degree: 0,
      hasCrossEdge: Boolean(node.crossMentions > 0),
    };
  });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  const edges = (rawData?.edges || [])
    .filter((edge) => nodeById.has(edge.source) && nodeById.has(edge.target))
    .map((edge) => {
      const s = nodeById.get(edge.source);
      const t = nodeById.get(edge.target);
      s.degree++;
      t.degree++;
      if (edge.kind === "cross") {
        s.hasCrossEdge = true;
        t.hasCrossEdge = true;
      }
      return { ...edge, sourceNode: s, targetNode: t };
    });

  const projectEdges = (rawData?.projectEdges || []).flatMap((edge) => {
    const sourceArea = areaById.get(edge.source);
    const targetArea = areaById.get(edge.target);
    if (!sourceArea || !targetArea || sourceArea === targetArea ||
        !Number.isSafeInteger(edge.count) || edge.count <= 0) return [];
    const sourceNode = nodeById.get(edge.sourceNodeId);
    const targetNode = nodeById.get(edge.targetNodeId);
    if ((edge.sourceNodeId != null && sourceNode?.areaId !== sourceArea.id) ||
        (edge.targetNodeId != null && targetNode?.areaId !== targetArea.id)) return [];
    for (const node of [sourceNode, targetNode]) {
      if (!node) continue;
      node.degree++;
      node.hasCrossEdge = true;
    }
    return [{ ...edge, sourceArea, targetArea, sourceNode, targetNode }];
  });

  for (const node of nodes) {
    const area = areaById.get(node.areaId);
    if (area) area.nodes.push(node);
  }

  // Tier 1: Position project areas in a balanced constellation and relax with cross-project edges.
  const areaCount = Math.max(1, areas.length);
  const ringRadius = areaCount === 1 ? 0 : Math.max(240, areaCount * 76);
  for (let i = 0; i < areas.length; i++) {
    const area = areas[i];
    const angle = (i / areaCount) * Math.PI * 2 - Math.PI / 2;
    area.radius = Math.max(85, Math.sqrt(Math.max(1, area.nodes.length)) * 22 + 42);
    area.cx = Math.cos(angle) * ringRadius;
    area.cy = Math.sin(angle) * ringRadius;
  }

  // Cross-project area weights
  const areaLinks = new Map();
  function connectAreas(a1, a2, count) {
    if (!a1 || !a2 || a1 === a2) return;
    const key = a1 < a2 ? `${a1}::${a2}` : `${a2}::${a1}`;
    areaLinks.set(key, (areaLinks.get(key) || 0) + count);
  }
  for (const edge of edges) {
    if (edge.kind === "cross") connectAreas(edge.sourceNode.areaId, edge.targetNode.areaId, 1);
  }
  for (const edge of projectEdges) connectAreas(edge.sourceArea.id, edge.targetArea.id, edge.count);

  for (let iter = 0; iter < 45; iter++) {
    for (let i = 0; i < areas.length; i++) {
      for (let j = i + 1; j < areas.length; j++) {
        const a = areas[i];
        const b = areas[j];
        const dx = b.cx - a.cx;
        const dy = b.cy - a.cy;
        const dist = Math.hypot(dx, dy) || 1;
        const minDist = a.radius + b.radius + 95;
        if (dist < minDist) {
          const push = (minDist - dist) * 0.25;
          const ux = dx / dist;
          const uy = dy / dist;
          a.cx -= ux * push;
          a.cy -= uy * push;
          b.cx += ux * push;
          b.cy += uy * push;
        }
      }
    }
    for (const [key, weight] of areaLinks.entries()) {
      const [id1, id2] = key.split("::");
      const a = areaById.get(id1);
      const b = areaById.get(id2);
      if (!a || !b) continue;
      const dx = b.cx - a.cx;
      const dy = b.cy - a.cy;
      const dist = Math.hypot(dx, dy) || 1;
      const targetDist = a.radius + b.radius + 110;
      if (dist > targetDist) {
        const pull = Math.min(20, (dist - targetDist) * 0.03 * Math.min(4, weight));
        const ux = dx / dist;
        const uy = dy / dist;
        a.cx += ux * pull;
        a.cy += uy * pull;
        b.cx -= ux * pull;
        b.cy -= uy * pull;
      }
    }
  }

  // Tier 2: Spiral-seed nodes inside each area (hubs closer to center) and run bounded relaxation.
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (const area of areas) {
    const sorted = [...area.nodes].sort((a, b) => (b.inDegree || 0) - (a.inDegree || 0));
    const count = sorted.length;
    for (let i = 0; i < count; i++) {
      const node = sorted[i];
      const frac = count <= 1 ? 0 : Math.sqrt((i + 0.5) / count);
      const dist = frac * (area.radius - 26);
      const angle = i * goldenAngle + deterministicHash(node.id) * 0.4;
      node.x = area.cx + Math.cos(angle) * dist;
      node.y = area.cy + Math.sin(angle) * dist;
    }
  }

  // Internal edge spring relaxation + gentle area gravity
  for (let step = 0; step < 30; step++) {
    const alpha = 0.22 * (1 - step / 35);
    for (const edge of edges) {
      if (edge.kind !== "internal") continue;
      const s = edge.sourceNode;
      const t = edge.targetNode;
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const dist = Math.hypot(dx, dy) || 1;
      const desired = 36 + s.r + t.r;
      const force = ((dist - desired) / dist) * alpha * 0.35;
      s.x += dx * force;
      s.y += dy * force;
      t.x -= dx * force;
      t.y -= dy * force;
    }
    for (const node of nodes) {
      const area = areaById.get(node.areaId);
      if (!area) continue;
      const dx = area.cx - node.x;
      const dy = area.cy - node.y;
      const dist = Math.hypot(dx, dy);
      const maxR = area.radius - 18;
      if (dist > maxR) {
        const pull = (dist - maxR) / dist;
        node.x += dx * pull * 0.65;
        node.y += dy * pull * 0.65;
      }
    }
  }

  // Compute bounding box & Quadtree
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const area of areas) {
    minX = Math.min(minX, area.cx - area.radius - 60);
    minY = Math.min(minY, area.cy - area.radius - 60);
    maxX = Math.max(maxX, area.cx + area.radius + 60);
    maxY = Math.max(maxY, area.cy + area.radius + 60);
  }
  if (!Number.isFinite(minX)) {
    minX = -400;
    minY = -300;
    maxX = 400;
    maxY = 300;
  }

  const quadtree = new Quadtree({
    x: minX - 100,
    y: minY - 100,
    w: maxX - minX + 200,
    h: maxY - minY + 200,
  });
  for (const node of nodes) quadtree.insert(node);

  return {
    areas,
    areaById,
    nodes,
    nodeById,
    edges,
    projectEdges,
    quadtree,
    bounds: { minX, minY, maxX, maxY },
  };
}

function isDarkTheme() {
  const attr = document.documentElement?.getAttribute?.("data-theme");
  if (attr === "dark") return true;
  if (attr === "light") return false;
  return Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
}

function roundedHullPath(hullPoints, pad) {
  const path = new Path2D();
  if (hullPoints.length === 1) {
    path.arc(hullPoints[0].x, hullPoints[0].y, pad, 0, Math.PI * 2);
    path.closePath();
    return path;
  }
  let cx = 0,
    cy = 0;
  for (const p of hullPoints) {
    cx += p.x;
    cy += p.y;
  }
  cx /= hullPoints.length;
  cy /= hullPoints.length;

  const expanded = hullPoints.map((p) => {
    const dx = p.x - cx;
    const dy = p.y - cy;
    const len = Math.hypot(dx, dy) || 1;
    return { x: p.x + (dx / len) * pad, y: p.y + (dy / len) * pad };
  });

  if (expanded.length === 2) {
    const [a, b] = expanded;
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    path.arc(a.x, a.y, pad * 0.7, angle + Math.PI / 2, angle + (Math.PI * 3) / 2);
    path.arc(b.x, b.y, pad * 0.7, angle - Math.PI / 2, angle + Math.PI / 2);
    path.closePath();
    return path;
  }

  const n = expanded.length;
  for (let i = 0; i < n; i++) {
    const prev = expanded[(i - 1 + n) % n];
    const curr = expanded[i];
    const next = expanded[(i + 1) % n];
    const mx1 = (prev.x + curr.x) / 2;
    const my1 = (prev.y + curr.y) / 2;
    const mx2 = (curr.x + next.x) / 2;
    const my2 = (curr.y + next.y) / 2;
    if (i === 0) path.moveTo(mx1, my1);
    path.quadraticCurveTo(curr.x, curr.y, mx2, my2);
  }
  path.closePath();
  return path;
}

function areaBoundary(ctx, { path, center, radius }, toward) {
  const dx = toward.x - center.x;
  const dy = toward.y - center.y;
  const length = Math.hypot(dx, dy);
  if (!length) return center;
  const ux = dx / length;
  const uy = dy / length;
  let inside = 0;
  let outside = radius;
  // Test the rendered hull and the sample points in the same world coordinates.
  ctx.save();
  ctx.resetTransform();
  for (let step = 0; step < 12; step++) {
    const distance = (inside + outside) / 2;
    if (ctx.isPointInPath(path, center.x + ux * distance, center.y + uy * distance)) inside = distance;
    else outside = distance;
  }
  ctx.restore();
  return { x: center.x + ux * inside, y: center.y + uy * inside };
}

export function initGraphView({
  section,
  canvas,
  backButton,
  openButton,
  statsEl,
  statusEl,
  inspectorEl,
  filterButtons = [],
  zoomInBtn,
  zoomOutBtn,
  zoomResetBtn,
  onEnter = () => {},
  onExit = () => {},
  onNavigate = () => {},
}) {
  if (!section || !canvas) {
    return { open() {}, close() {}, isOpen: () => false, dispose() {} };
  }

  let visible = false;
  let filterMode = "all"; // "all" | "connected" | "cross"
  let layout = null;
  let hoveredNode = null;
  let selectedNode = null;
  let camera = { x: 0, y: 0, zoom: 1 };
  let fitZoom = 1;
  let focus = { x: 0, y: 0 };
  function project(point, inverse = false) {
    return focusProjection(point, focus, Math.min(1.5, Math.max(0, camera.zoom / fitZoom - 1) * 0.45), inverse);
  }
  let dragStart = null;
  let movedDuringDrag = false;
  let rafId = 0;
  let fetchController = null;
  let fetchGeneration = 0;
  let dirty = true;

  function setFilter(nextMode) {
    filterMode = nextMode;
    for (const btn of filterButtons) {
      const active = btn.dataset?.filter === filterMode;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
      btn.classList?.toggle("is-active", active);
    }
    requestDraw();
  }

  function screenToWorld(sx, sy) {
    const rect = canvas.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    return {
      x: (sx - cx) / camera.zoom + camera.x,
      y: (sy - cy) / camera.zoom + camera.y,
    };
  }

  function fitToView() {
    if (!layout) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(300, rect.width || 800);
    const h = Math.max(240, rect.height || 520);
    const { minX, minY, maxX, maxY } = layout.bounds;
    const spanX = Math.max(200, maxX - minX);
    const spanY = Math.max(200, maxY - minY);
    camera.x = (minX + maxX) / 2;
    camera.y = (minY + maxY) / 2;
    camera.zoom = Math.max(0.25, Math.min(1.35, Math.min((w - 80) / spanX, (h - 80) / spanY)));
    fitZoom = camera.zoom;
    requestDraw();
  }

  function requestDraw() {
    dirty = true;
    if (!visible || rafId) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      if (dirty) {
        dirty = false;
        draw();
      }
    });
  }

  function isNodeVisible(node) {
    if (filterMode === "connected") return node.degree > 0;
    return true;
  }

  function draw() {
    const ctx = canvas.getContext?.("2d");
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }

    ctx.save();
    ctx.scale(dpr, dpr);

    const dark = isDarkTheme();
    const bgColor = dark ? "#24231f" : "#f7f2e8";
    const gridColor = dark ? "rgba(247, 242, 232, 0.08)" : "rgba(41, 39, 34, 0.09)";
    const inkColor = dark ? "#f7f2e8" : "#292722";
    const mutedColor = dark ? "#d0c9bc" : "#625d53";
    const accentColor = dark ? "#c6beff" : "#514a83";
    const internalEdgeColor = dark ? "rgba(208, 201, 188, 0.16)" : "rgba(98, 93, 83, 0.18)";
    const tints = dark ? DARK_AREA_TINTS : LIGHT_AREA_TINTS;

    // Background + subtle dot grid
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, width, height);

    const gridSpacing = Math.max(18, 28 * camera.zoom);
    const offsetX = (((width / 2 - camera.x * camera.zoom) % gridSpacing) + gridSpacing) % gridSpacing;
    const offsetY =
      (((height / 2 - camera.y * camera.zoom) % gridSpacing) + gridSpacing) % gridSpacing;
    ctx.fillStyle = gridColor;
    for (let gx = offsetX; gx < width; gx += gridSpacing) {
      for (let gy = offsetY; gy < height; gy += gridSpacing) {
        ctx.beginPath();
        ctx.arc(gx, gy, 1, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    if (!layout) {
      ctx.restore();
      return;
    }

    ctx.translate(width / 2, height / 2);
    ctx.scale(camera.zoom, camera.zoom);
    ctx.translate(-camera.x, -camera.y);

    const positions = new Map(layout.nodes.map(node => [node, project(node)]));
    const labels = [];
    const buckets = new Map();
    const cell = 48 / camera.zoom;
    const left = camera.x - width / (2 * camera.zoom), top = camera.y - height / (2 * camera.zoom);
    const right = 2 * camera.x - left, bottom = 2 * camera.y - top;
    const columns = Math.ceil(width / 48) + 1;
    function visitCells(box, visit) {
      const x0 = Math.max(0, Math.floor((box.x - left) / cell));
      const y0 = Math.max(0, Math.floor((box.y - top) / cell));
      const x1 = Math.floor((Math.min(right, box.x + box.w) - left) / cell);
      const y1 = Math.floor((Math.min(bottom, box.y + box.h) - top) / cell);
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          if (visit(y * columns + x)) return true;
        }
      }
      return false;
    }
    function reserve(box) {
      visitCells(box, key => {
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(box);
      });
    }
    function fits(box) {
      if (box.x < left || box.y < top || box.x + box.w > right || box.y + box.h > bottom) return false;
      return !visitCells(box, key => buckets.get(key)?.some(b =>
        box.x < b.x + b.w && box.x + box.w > b.x && box.y < b.y + b.h && box.y + box.h > b.y));
    }
    function queueLabel(s, c, t, name, priority) {
      if (camera.zoom / fitZoom < 1.3) return;
      // A quadratic curve stays inside the bounds of its three control points.
      if (Math.max(s.x, c.x, t.x) < left || Math.min(s.x, c.x, t.x) > right ||
          Math.max(s.y, c.y, t.y) < top || Math.min(s.y, c.y, t.y) > bottom) return;
      labels.push({ s, c, t, name, priority });
    }
    for (const node of layout.nodes) {
      if (!isNodeVisible(node)) continue;
      const { x, y } = positions.get(node), r = node.r;
      if (x + r >= left && x - r <= right && y + r >= top && y - r <= bottom)
        reserve({ x: x-r, y: y-r, w: 2*r, h: 2*r });
    }

    // 1. Project Territory Areas (organic padded hulls)
    const areaGeometry = new Map();
    for (const area of layout.areas) {
      const tint = tints[area.colorIndex % tints.length];
      const areaNodes = area.nodes.filter(isNodeVisible);
      const pts = areaNodes.length ? areaNodes.map(n => positions.get(n)) : [project({ x: area.cx, y: area.cy })];
      const hull = convexHull(pts);
      const pad = areaNodes.length > 2 ? 32 : Math.max(46, area.radius * 0.55);

      const path = roundedHullPath(hull, pad);
      const center = {
        x: hull.reduce((total, point) => total + point.x, 0) / hull.length,
        y: hull.reduce((total, point) => total + point.y, 0) / hull.length,
      };
      const radius = hull.reduce(
        (max, point) => Math.max(max, Math.hypot(point.x - center.x, point.y - center.y)), 0,
      ) + 2 * pad;
      const labelY = Math.min(...pts.map((p) => p.y)) - pad - 10;
      areaGeometry.set(area, { path, center, radius, labelY });
      ctx.fillStyle = tint.fill;
      ctx.fill(path);
      ctx.lineWidth = 1.25 / camera.zoom;
      ctx.strokeStyle = tint.stroke;
      ctx.stroke(path);
    }

    // 2. Internal @label hairline edges
    const activeNode = selectedNode || hoveredNode;
    ctx.lineCap = "round";
    for (const edge of layout.edges) {
      if (edge.kind !== "internal") continue;
      if (!isNodeVisible(edge.sourceNode) || !isNodeVisible(edge.targetNode)) continue;
      const isFocused =
        activeNode && (edge.sourceNode === activeNode || edge.targetNode === activeNode);
      if (filterMode === "cross" && !isFocused) continue;

      ctx.beginPath();
      const s = positions.get(edge.sourceNode), t = positions.get(edge.targetNode);
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(t.x, t.y);
      queueLabel(s, { x: (s.x + t.x)/2, y: (s.y + t.y)/2 }, t, "블록 인용", isFocused ? 2 : 0);
      ctx.strokeStyle = isFocused ? accentColor : internalEdgeColor;
      ctx.lineWidth = (isFocused ? 1.5 : 0.85) / camera.zoom;
      ctx.stroke();
    }

    // 3. Cross-project citation curves join labeled blocks or their project areas.
    function drawCrossBridge(s, t, isFocused, { fade = false, arrow = false, targetRadius = 0, count = 1 } = {}) {
      const mx = (s.x + t.x) / 2;
      const my = (s.y + t.y) / 2;
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const bend = Math.min(90, Math.hypot(dx, dy) * 0.16);
      const len = Math.hypot(dx, dy) || 1;
      const cpx = mx - (dy / len) * bend;
      const cpy = my + (dx / len) * bend;
      const heading = Math.atan2(t.y - cpy, t.x - cpx);
      const tip = {
        x: t.x - Math.cos(heading) * targetRadius,
        y: t.y - Math.sin(heading) * targetRadius,
      };

      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.strokeStyle = accentColor;
      if (fade) {
        const stop = Math.min(0.6, (28 / camera.zoom) / len);
        const gradient = ctx.createLinearGradient(s.x, s.y, s.x + dx * stop, s.y + dy * stop);
        gradient.addColorStop(0, "transparent");
        gradient.addColorStop(1, accentColor);
        ctx.strokeStyle = gradient;
      }
      const name = fade ? "본문 인용" : "블록 인용";
      queueLabel(s, { x: cpx, y: cpy }, tip, count > 1 ? `${name} ×${count}` : name, isFocused ? 2 : 1);
      ctx.quadraticCurveTo(cpx, cpy, tip.x, tip.y);
      ctx.globalAlpha = isFocused ? 0.95 : filterMode === "cross" ? 0.82 : 0.52;
      ctx.lineWidth = (isFocused ? 2.4 : filterMode === "cross" ? 1.9 : 1.35) / camera.zoom;
      ctx.stroke();
      if (arrow) {
        const size = 7 / camera.zoom;
        ctx.beginPath();
        ctx.moveTo(tip.x, tip.y);
        for (const angle of [heading - 0.46, heading + 0.46]) {
          ctx.lineTo(tip.x - Math.cos(angle) * size, tip.y - Math.sin(angle) * size);
        }
        ctx.closePath();
        ctx.fillStyle = accentColor;
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }
    for (const edge of layout.edges) {
      if (edge.kind !== "cross") continue;
      const s = edge.sourceNode;
      const t = edge.targetNode;
      if (!isNodeVisible(s) || !isNodeVisible(t)) continue;
      drawCrossBridge(positions.get(s), positions.get(t), s === activeNode || t === activeNode);
    }
    for (const { sourceArea, targetArea, sourceNode, targetNode, count } of layout.projectEdges) {
      const source = areaGeometry.get(sourceArea);
      const target = areaGeometry.get(targetArea);
      const s = positions.get(sourceNode) || areaBoundary(ctx, source, positions.get(targetNode) || target.center);
      const t = positions.get(targetNode) || areaBoundary(ctx, target, positions.get(sourceNode) || source.center);
      drawCrossBridge(s, t, activeNode && (sourceNode === activeNode || targetNode === activeNode), {
        count, fade: !sourceNode,
        arrow: true,
        targetRadius: targetNode?.r,
      });
    }

    // Keep project names legible where a citation crosses the label.
    ctx.font = `600 ${Math.max(11, 13 / Math.sqrt(camera.zoom))}px -apple-system, BlinkMacSystemFont, system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    ctx.fillStyle = inkColor;
    ctx.strokeStyle = bgColor;
    ctx.lineWidth = 3 / camera.zoom;
    for (const [area, { labelY }] of areaGeometry) {
      const x = project({ x: area.cx, y: area.cy }).x;
      const w = ctx.measureText(area.name).width + 4;
      const h = Math.max(11, 13 / Math.sqrt(camera.zoom)) * 1.4;
      reserve({ x: x-w/2, y: labelY-h, w, h });
      ctx.strokeText(area.name, x, labelY);
      ctx.fillText(area.name, x, labelY);
    }

    // 4. Math Block & Equation Nodes
    for (const node of layout.nodes) {
      if (!isNodeVisible(node)) continue;
      const { x, y } = positions.get(node);
      const area = layout.areaById.get(node.areaId);
      const tint = tints[(area?.colorIndex || 0) % tints.length];
      const isSelected = node === selectedNode;
      const isHovered = node === hoveredNode;
      const dimmed = filterMode === "cross" && !node.hasCrossEdge && !isSelected && !isHovered;

      ctx.globalAlpha = dimmed ? 0.22 : 1;

      if (isSelected || isHovered || node.inDegree >= 4) {
        ctx.beginPath();
        ctx.arc(x, y, node.r + (isSelected ? 4.5 : 3), 0, Math.PI * 2);
        ctx.fillStyle = isSelected || isHovered ? accentColor : tint.dot;
        ctx.globalAlpha = isSelected ? 0.28 : isHovered ? 0.22 : 0.12;
        ctx.fill();
        ctx.globalAlpha = dimmed ? 0.22 : 1;
      }

      ctx.beginPath();
      ctx.arc(x, y, node.r, 0, Math.PI * 2);
      ctx.fillStyle = isSelected || isHovered ? accentColor : tint.dot;
      ctx.fill();

      if (isSelected || isHovered) {
        ctx.lineWidth = 1.6 / camera.zoom;
        ctx.strokeStyle = bgColor;
        ctx.stroke();
      }

      // Semantic zoom labels
      const showLabel =
        isSelected ||
        isHovered ||
        (camera.zoom >= 1.25 && !dimmed) ||
        (camera.zoom >= 0.75 && node.inDegree >= 2 && !dimmed) ||
        (node.inDegree >= 5 && !dimmed);

      if (showLabel && node.title) {
        ctx.font = `${isSelected || isHovered ? "600" : "500"} ${11 / Math.max(0.75, Math.sqrt(camera.zoom))}px -apple-system, BlinkMacSystemFont, system-ui, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillStyle = isSelected || isHovered ? inkColor : mutedColor;
        const short = node.title.length > 26 ? `${node.title.slice(0, 25)}…` : node.title;
        const w = ctx.measureText(short).width + 4 / camera.zoom;
        const h = 15 / Math.max(0.75, Math.sqrt(camera.zoom));
        for (const labelY of [y + node.r + 3.5, y - node.r - h - 3.5]) {
          const box = { x: x-w/2, y: labelY, w, h };
          if (!fits(box)) continue;
          reserve(box);
          ctx.fillText(short, x, labelY);
          break;
        }
      }

      ctx.globalAlpha = 1;
    }

    if (camera.zoom / fitZoom >= 1.3) {
      ctx.font = `500 ${11 / camera.zoom}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = inkColor;
      ctx.strokeStyle = bgColor;
      ctx.lineWidth = 3 / camera.zoom;
      for (const { s, t, c, name } of labels.sort((a,b) => b.priority-a.priority)) {
        const w = ctx.measureText(name).width + 6 / camera.zoom, h = 17 / camera.zoom;
        let placed = false;
        for (const u of [0.5, 0.35, 0.65]) {
          const v = 1-u, x = v*v*s.x + 2*u*v*c.x + u*u*t.x, y = v*v*s.y + 2*u*v*c.y + u*u*t.y;
          for (const side of [-1, 1]) {
            const cy = y + side*h/2, box = { x: x-w/2, y: cy-h/2, w, h };
            if (!fits(box)) continue;
            reserve(box);
            ctx.strokeText(name, x, cy);
            ctx.fillText(name, x, cy);
            placed = true;
            break;
          }
          if (placed) break;
        }
      }
    }
    ctx.restore();
  }

  function renderInspector(node) {
    if (!inspectorEl) return;
    if (!node || !layout) {
      inspectorEl.hidden = true;
      inspectorEl.replaceChildren();
      return;
    }
    inspectorEl.hidden = false;
    const area = layout.areaById.get(node.areaId);

    const card = document.createElement("div");
    card.className = "graph-inspector-card";

    const topRow = document.createElement("div");
    topRow.className = "graph-inspector-top";

    const meta = document.createElement("span");
    meta.className = "graph-inspector-meta";
    meta.textContent = `${area ? area.name : node.areaId} · ${node.kind || "Block"}`;

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "graph-inspector-close";
    closeBtn.setAttribute("aria-label", "상세 닫기");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => {
      selectedNode = null;
      renderInspector(null);
      requestDraw();
    });
    topRow.append(meta, closeBtn);

    const title = document.createElement("h3");
    title.className = "graph-inspector-title";
    title.textContent = node.title || node.label || node.id;

    card.append(topRow, title);

    if (node.preview) {
      const preview = document.createElement("p");
      preview.className = "graph-inspector-preview";
      preview.textContent = node.preview;
      card.append(preview);
    }

    // Actions: Direct open + [∫≡ PDF] icon button
    const actions = document.createElement("div");
    actions.className = "graph-inspector-actions";

    const webUrl = readerLink(node.url) || readerLink(area?.url);
    if (webUrl) {
      const openLink = document.createElement("a");
      openLink.className = "graph-action-primary";
      openLink.href = webUrl;
      openLink.append(document.createTextNode("열기"), createArrowUpRightIcon());
      openLink.addEventListener("click", onNavigate);
      actions.append(openLink);
    }

    const pdfUrl = readerLink(node.pdfUrl) || readerLink(area?.pdfUrl);
    if (pdfUrl) {
      const pdfLink = document.createElement("a");
      pdfLink.className = "graph-action-pdf";
      pdfLink.href = pdfUrl;
      pdfLink.setAttribute("aria-label", `${area ? area.name : node.title} · PDF`);
      pdfLink.append(createPdfFolioIcon(), document.createTextNode("PDF"));
      pdfLink.addEventListener("click", onNavigate);
      actions.append(pdfLink);
    }
    if (actions.children.length) card.append(actions);

    // Mentions list (incoming & outgoing)
    const related = layout.edges.filter(
      (e) => e.sourceNode === node || e.targetNode === node,
    );
    const crossList = related.filter((e) => e.kind === "cross").concat(
      layout.projectEdges.filter((e) => e.sourceNode === node || e.targetNode === node),
    );
    const internalList = related.filter((e) => e.kind === "internal");

    if (crossList.length || internalList.length) {
      const mentionsWrap = document.createElement("div");
      mentionsWrap.className = "graph-inspector-mentions";

      const addSection = (headingText, list) => {
        if (!list.length) return;
        const h = document.createElement("h4");
        h.textContent = `${headingText} (${list.reduce((count, edge) => count + (edge.count ?? 1), 0)})`;
        mentionsWrap.append(h);
        const ul = document.createElement("ul");
        for (const edge of list.slice(0, 12)) {
          const other = edge.sourceNode === node ? edge.targetNode : edge.sourceNode;
          const dir = edge.sourceNode === node ? "→" : "←";
          const li = document.createElement("li");
          if (!other) {
            const project = edge.sourceNode === node ? edge.targetArea : edge.sourceArea;
            const context = edge.sourceNode === node ? "프로젝트" : "본문";
            li.textContent = `${dir} ${project.name} · ${context}${edge.count > 1 ? ` ${edge.count}건` : ""}`;
            ul.append(li);
            continue;
          }
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "graph-mention-btn";
          const otherArea = layout.areaById.get(other.areaId);
          btn.textContent =
            edge.kind === "cross" && otherArea
              ? `${dir} ${otherArea.name}: ${other.title || other.label}`
              : `${dir} ${other.title || other.label}`;
          btn.addEventListener("click", () => {
            selectedNode = other;
            focus = other;
            camera.x = other.x;
            camera.y = other.y;
            camera.zoom = Math.max(camera.zoom, 1.05);
            renderInspector(other);
            requestDraw();
          });
          li.append(btn);
          ul.append(li);
        }
        mentionsWrap.append(ul);
      };

      addSection("프로젝트 간 인용", crossList);
      addSection("내부 인용", internalList);
      card.append(mentionsWrap);
    }

    inspectorEl.replaceChildren(card);
  }

  async function loadGraph() {
    if (fetchController) fetchController.abort();
    const controller = new AbortController();
    fetchController = controller;
    const requestId = ++fetchGeneration;
    if (statusEl) statusEl.textContent = "연결 그래프를 불러오는 중…";
    try {
      const response = await fetch("/api/home/graph", {
        method: "GET",
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error("graph load failed");
      const data = await response.json();
      if (requestId !== fetchGeneration || !visible || controller.signal.aborted) return;
      layout = computeClusterLayout(data);
      if (statsEl) {
        const aCount = layout.areas.length;
        const nCount = layout.nodes.length;
        const crossCount = layout.edges.filter((e) => e.kind === "cross").length +
          layout.projectEdges.reduce((count, edge) => count + edge.count, 0);
        statsEl.textContent = `영역 ${aCount} · 블록 ${nCount} · 교차 인용 ${crossCount}`;
      }
      if (statusEl) {
        statusEl.textContent = layout.nodes.length || layout.projectEdges.length
          ? ""
          : "표시할 라벨된 수식·정리 블록이 아직 없습니다.";
      }
      fitToView();
    } catch (err) {
      if (requestId !== fetchGeneration || !visible || err?.name === "AbortError") return;
      if (statusEl) statusEl.textContent = "그래프 데이터를 불러오지 못했습니다.";
    } finally {
      if (fetchController === controller) fetchController = null;
    }
  }

  function open() {
    if (visible) return;
    visible = true;
    section.hidden = false;
    onEnter();
    if (location.pathname !== "/graph" && location.hash !== "#graph") {
      try {
        history.pushState(null, "", "#graph");
      } catch {
        location.hash = "#graph";
      }
    }
    loadGraph();
  }

  function close() {
    if (!visible) return;
    if (dragStart) endDrag(dragStart.pointerId);
    visible = false;
    section.hidden = true;
    fetchGeneration++;
    if (fetchController) {
      fetchController.abort();
      fetchController = null;
    }
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (location.pathname === "/graph") {
      try {
        history.replaceState(null, "", "/" + (location.search || ""));
      } catch {
        location.hash = "";
      }
    } else if (location.hash === "#graph") {
      try {
        history.replaceState(null, "", location.pathname + (location.search || ""));
      } catch {
        location.hash = "";
      }
    }
    onExit();
  }

  function hitTest(clientX, clientY) {
    if (!layout) return null;
    const rect = canvas.getBoundingClientRect();
    const world = screenToWorld(clientX - rect.left, clientY - rect.top);
    const searchR = 16 / camera.zoom;
    const original = project(world, true);
    const candidates = layout.quadtree.queryCircle(original.x, original.y, searchR);
    let best = null;
    let bestDist = Infinity;
    for (const node of candidates) {
      if (!isNodeVisible(node)) continue;
      const point = project(node);
      const d = Math.hypot(point.x - world.x, point.y - world.y) - node.r;
      if (d < bestDist && d <= 8 / camera.zoom) {
        best = node;
        bestDist = d;
      }
    }
    return best;
  }

  function onPointerDown(event) {
    if (dragStart) return;
    movedDuringDrag = false;
    dragStart = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, camX: camera.x, camY: camera.y };
    canvas.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event) {
    if (dragStart) {
      if (event.pointerId !== dragStart.pointerId) return;
      const dx = event.clientX - dragStart.x;
      const dy = event.clientY - dragStart.y;
      if (Math.hypot(dx, dy) > 3) movedDuringDrag = true;
      camera.x = dragStart.camX - dx / camera.zoom;
      camera.y = dragStart.camY - dy / camera.zoom;
      requestDraw();
      return;
    }
    const hit = hitTest(event.clientX, event.clientY);
    if (hit !== hoveredNode) {
      hoveredNode = hit;
      if (canvas.style) canvas.style.cursor = hit ? "pointer" : "grab";
      requestDraw();
    }
  }

  function endDrag(pointerId) {
    if (!dragStart || dragStart.pointerId !== pointerId) return false;
    dragStart = null;
    if (canvas.hasPointerCapture?.(pointerId)) canvas.releasePointerCapture(pointerId);
    return true;
  }

  function onPointerCancel(event) {
    endDrag(event.pointerId);
  }

  function onPointerUp(event) {
    if (!endDrag(event.pointerId)) return;
    if (!movedDuringDrag) {
      const hit = hitTest(event.clientX, event.clientY);
      selectedNode = hit;
      renderInspector(selectedNode);
      requestDraw();
    }
  }

  let pinch = null;
  function touchPair(event) {
    if (event.touches.length !== 2) return null;
    const [a, b] = event.touches;
    const rect = canvas.getBoundingClientRect();
    return {
      x: (a.clientX + b.clientX) / 2 - rect.left,
      y: (a.clientY + b.clientY) / 2 - rect.top,
      distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
    };
  }
  function startPinch(event) {
    pinch = touchPair(event);
    if (pinch && dragStart) endDrag(dragStart.pointerId);
  }
  function movePinch(event) {
    const next = touchPair(event);
    if (!pinch || !next || !pinch.distance || !next.distance) return;
    event.preventDefault();
    zoomAt(pinch.x, pinch.y, next.distance / pinch.distance);
    camera.x -= (next.x - pinch.x) / camera.zoom;
    camera.y -= (next.y - pinch.y) / camera.zoom;
    pinch = next;
    requestDraw();
  }

  function onWheel(event) {
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;
    zoomAt(sx, sy, event.deltaY < 0 ? 1.12 : 1 / 1.12);
  }

  function zoomAt(sx, sy, factor) {
    const next = Math.max(0.18, Math.min(4.5, camera.zoom * factor));
    if (next === camera.zoom) return;
    focus = project(screenToWorld(sx, sy), true);
    camera.zoom = next;
    const after = screenToWorld(sx, sy);
    camera.x += focus.x - after.x;
    camera.y += focus.y - after.y;
    requestDraw();
  }

  function onResize() {
    if (visible) requestDraw();
  }

  function onHashOrRoute() {
    if (location.hash === "#graph" || location.pathname === "/graph") {
      open();
    } else if (visible) {
      close();
    }
  }

  const toggle = () => (visible ? close() : open());
  openButton?.addEventListener("click", toggle);
  backButton?.addEventListener("click", close);
  function zoomCenter(factor) {
    const rect = canvas.getBoundingClientRect();
    zoomAt(rect.width / 2, rect.height / 2, factor);
  }
  const zoomIn = () => zoomCenter(1.25);
  const zoomOut = () => zoomCenter(1 / 1.25);
  zoomInBtn?.addEventListener("click", zoomIn);
  zoomOutBtn?.addEventListener("click", zoomOut);
  zoomResetBtn?.addEventListener("click", fitToView);

  canvas.addEventListener("touchstart", startPinch, { passive: true });
  canvas.addEventListener("touchmove", movePinch, { passive: false });
  canvas.addEventListener("touchend", startPinch, { passive: true });
  canvas.addEventListener("touchcancel", startPinch, { passive: true });
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerCancel);
  canvas.addEventListener("lostpointercapture", onPointerCancel);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  window.addEventListener("resize", onResize);
  window.addEventListener("hashchange", onHashOrRoute);
  window.addEventListener("popstate", onHashOrRoute);

  const filterHandlers = filterButtons.map((btn) => {
    const handler = () => setFilter(btn.dataset?.filter || "all");
    btn.addEventListener("click", handler);
    return [btn, handler];
  });

  // Theme change observer so canvas repaints on light/dark toggle
  const themeObserver =
    typeof MutationObserver === "function" && document.documentElement
      ? new MutationObserver(() => {
          if (visible) requestDraw();
        })
      : null;
  themeObserver?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });

  if (location.hash === "#graph" || location.pathname === "/graph") {
    open();
  }

  return {
    open,
    close,
    isOpen: () => visible,
    dispose() {
      if (dragStart) endDrag(dragStart.pointerId);
      fetchGeneration++;
      if (fetchController) {
        fetchController.abort();
        fetchController = null;
      }
      if (rafId) window.cancelAnimationFrame(rafId);
      themeObserver?.disconnect();
      pinch = null;
      openButton?.removeEventListener("click", toggle);
      backButton?.removeEventListener("click", close);
      zoomInBtn?.removeEventListener("click", zoomIn);
      zoomOutBtn?.removeEventListener("click", zoomOut);
      zoomResetBtn?.removeEventListener("click", fitToView);
      canvas.removeEventListener("touchstart", startPinch);
      canvas.removeEventListener("touchmove", movePinch);
      canvas.removeEventListener("touchend", startPinch);
      canvas.removeEventListener("touchcancel", startPinch);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerCancel);
      canvas.removeEventListener("lostpointercapture", onPointerCancel);
      canvas.removeEventListener("wheel", onWheel);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("hashchange", onHashOrRoute);
      window.removeEventListener("popstate", onHashOrRoute);
      for (const [btn, handler] of filterHandlers) btn.removeEventListener("click", handler);
    },
  };
}
