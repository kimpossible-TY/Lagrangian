import { logicalTextIndex, visualFragments } from "./math/identity.js";
import { setLanguage, uiLanguage } from "../ui/language.js";
import { pathHits, routeConnection } from "./graphics/connector-routing.js";

export function shortAnnotation(text, rich = false) {
  const name = text.trim().replace(/\s+/gu, " ");
  const length =
    typeof Intl.Segmenter === "function"
      ? [...new Intl.Segmenter().segment(name)].length
      : [...name.normalize("NFC")].length;
  return !rich && name.length > 0 && length <= 24 && name.split(" ").length <= 3;
}

export function sideAnnotations({ width, height, articleWidth, fontSize }) {
  return (
    width >= 960 &&
    width / height >= 1.15 &&
    articleWidth >= Math.max(360, fontSize * 26) + Math.max(220, fontSize * 14) + 20
  );
}

export function popoverPosition(target, size, viewport) {
  const gap = 10;
  const above = target.top - viewport.top - gap;
  const below = viewport.bottom - target.bottom - gap;
  const onTop = above >= size.height || above > below;
  const height = Math.min(size.height, Math.max(44, onTop ? above : below));
  return {
    left: Math.max(
      viewport.left,
      Math.min((target.left + target.right - size.width) / 2, viewport.right - size.width),
    ),
    top: onTop ? Math.max(viewport.top, target.top - height - gap) : target.bottom + gap,
    maxHeight: height,
    side: onTop ? "above" : "below",
  };
}

const painted = (node) => !node.closest("mjx-assistive-mml,.flow-math-stage");
const noteHost = (node) =>
  node?.closest(
    ".flow-equation,p,h1,h2,h3,h4,h5,h6,li,.flow-callout,.flow-table,table,figcaption,blockquote",
  );

function inkRectangles(host) {
  const ink = [
    ...host.querySelectorAll(
      "mjx-c,mjx-utext,mjx-stretchy-h,mjx-stretchy-v,mi,mn,mo,mtext,.flow-equation-number",
    ),
  ]
    .filter(painted)
    .flatMap((node) => [...node.getClientRects()]);
  const text = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  for (let node = text.nextNode(); node; node = text.nextNode()) {
    if (
      !node.data.trim() ||
      node.parentElement.closest(
        "math,.flow-math-view,.flow-note,svg,.flow-math-status,.flow-decoration-notice",
      )
    )
      continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    ink.push(...range.getClientRects());
  }
  return ink.filter((rect) => rect.width > 0 && rect.height > 0);
}

function coarsenObstacles(rects, verticalGap = 4, horizontalGap = 16) {
  if (!rects.length) return [];
  const sorted = [...rects].sort((a, b) => a.top - b.top || a.left - b.left);
  const bands = [];
  for (const rect of sorted) {
    const band = bands.at(-1);
    if (!band || rect.top > band.bottom + verticalGap) {
      bands.push({ bottom: rect.bottom, rects: [rect] });
    } else {
      band.bottom = Math.max(band.bottom, rect.bottom);
      band.rects.push(rect);
    }
  }
  const merged = [];
  for (const band of bands) {
    band.rects.sort((a, b) => a.left - b.left);
    let current = null;
    for (const rect of band.rects) {
      if (!current || rect.left > current.right + horizontalGap) {
        current = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
        merged.push(current);
      } else {
        current.right = Math.max(current.right, rect.right);
        current.top = Math.min(current.top, rect.top);
        current.bottom = Math.max(current.bottom, rect.bottom);
      }
    }
  }
  return merged;
}

export function labelPosition(target, size, bounds, obstacles) {
  const gap = 6;
  if (size.width > bounds.right - bounds.left) return null;
  const idealTop = target.top - size.height - gap;
  const idealLeft = (target.left + target.right - size.width) / 2;
  const tops = [
    ...new Set([idealTop, bounds.top, ...obstacles.map((rect) => rect.top - size.height - gap)]),
  ].filter((top) => top >= bounds.top && top <= idealTop);
  let best = null;
  let distance = Infinity;
  for (const top of tops) {
    // Project only ink crossing this row onto the horizontal axis. The gaps
    // between merged intervals are usable even when the full equation box is not.
    const blocked = obstacles
      .filter((rect) => top < rect.bottom + 3 && top + size.height > rect.top - 3)
      .map((rect) => [Math.max(bounds.left, rect.left - 3), Math.min(bounds.right, rect.right + 3)])
      .filter(([left, right]) => left < right)
      .sort((a, b) => a[0] - b[0]);
    let left = bounds.left;
    for (const [start, end] of [...blocked, [bounds.right, bounds.right]]) {
      if (start - left >= size.width) {
        const x = Math.max(left, Math.min(idealLeft, start - size.width));
        const score = (idealTop - top) * 2 + Math.abs(x - idealLeft);
        if (score < distance) {
          best = { left: x, right: x + size.width, top, bottom: top + size.height };
          distance = score;
        }
      }
      left = Math.max(left, end);
    }
  }
  return best;
}

// Keep the authored note node once. Only its presentation changes; the original
// mathematical nodes and their canonical text never acquire UI label children.
export class TextAnnotations {
  constructor(article, { preserve, changed, loadFootnote, prepareNote }) {
    Object.assign(this, { article, preserve, changed, loadFootnote, prepareNote });
    this.records = new Map();
    this.reserved = new Map();
    this.sides = new Map();
    this.resize = new ResizeObserver(() => this.schedule());
    this.resize.observe(article);
    this.mutations = new MutationObserver(() => this.schedule());
    this.mutations.observe(article, { childList: true, subtree: true });
    window.addEventListener("resize", () => this.schedule());
    window.addEventListener("scroll", () => this.schedule(), { passive: true });
    window.visualViewport?.addEventListener("resize", () => this.schedule());
    window.visualViewport?.addEventListener("scroll", () => this.schedule());
    document.fonts.addEventListener("loadingdone", () => {
      this.schedule();
    });
    document.addEventListener("selectionchange", () => this.schedule());
    article.addEventListener("click", (event) => this.activate(event));
    article.addEventListener("keydown", (event) => {
      if (
        !["Enter", " "].includes(event.key) ||
        event.target.closest("button,input") ||
        (event.target.closest("a") && !event.target.closest('a[data-note-interactive="true"]'))
      )
        return;
      if (this.activate(event)) event.preventDefault();
    });
    document.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape" && this.active) {
          event.preventDefault();
          this.close(true);
        }
      },
      true,
    );
    document.addEventListener("pointerdown", (event) => {
      const target = event.target.closest("[data-reader-note]");
      if (
        this.active &&
        !this.active.note.contains(event.target) &&
        !(target?.dataset.readerNote ?? "").split(" ").includes(this.active.note.id)
      )
        this.close();
    });
  }

  register(nodes, note, { kind = "text", number = "", load = null } = {}) {
    const body = document.createElement("div");
    body.className = "flow-note-body";
    body.append(...note.childNodes);
    note.append(body);
    const rich = Boolean(
      body.querySelector("a,img,svg,table,mfrac,msqrt,mroot,mtable,munder,mover,munderover"),
    );
    const record = {
      nodes: nodes.filter(Boolean),
      note,
      body,
      kind,
      number,
      load,
      short:
        kind === "text" &&
        shortAnnotation(
          logicalTextIndex(body, { includeNotes: true, includeNested: true }).text,
          rich,
        ),
    };
    note.dataset.noteKind = kind;
    note.dataset.noteShort = String(record.short);
    const reference = document.createElement("div");
    reference.className = "flow-note-reference";
    reference.setAttribute("aria-hidden", "true");
    note.prepend(reference);
    record.reference = reference;
    if (load) note.hidden = true;
    const close = document.createElement("button");
    close.type = "button";
    close.className = "flow-note-close";
    close.textContent = "×";
    close.setAttribute("aria-label", "주석 닫기");
    setLanguage(close, uiLanguage());
    close.addEventListener("click", () => this.close(true));
    note.prepend(close);
    note.addEventListener("toggle", (event) => {
      if (event.newState === "closed" && this.active === record) this.closed(record);
    });
    this.records.set(note.id, record);
    if (record.short) {
      for (const node of record.nodes)
        node.closest(".flow-equation,p")?.classList.add("flow-annotation-space");
    }
    // The visible body is also the no-JavaScript/diagnostic fallback. Hide it
    // only after a connected record has successfully entered an adaptive mode.
    return record;
  }

  prepareFootnotes(root, section) {
    const hosts = new Map();
    let count = 0;
    for (const reference of root.querySelectorAll('[role="doc-noteref"]')) {
      if (reference.closest('a,nav,[role="doc-endnotes"],.flow-notes')) continue;
      const link = reference.querySelector('a[href^="#"]');
      const host = noteHost(reference) ?? reference.parentElement;
      if (!link || !host) continue;
      let target;
      try {
        target = decodeURIComponent(link.hash.slice(1));
      } catch {
        continue;
      }
      if (!hosts.has(host)) {
        const group = document.createElement("aside");
        group.className = "flow-notes";
        if (host === root) root.append(group);
        else host.after(group);
        hosts.set(host, { notes: new Map(), group });
      }
      const { notes, group } = hosts.get(host);
      let record = notes.get(target);
      const source = reference.closest("mtext") ?? reference;
      // Let MathIdentity bind HTML footnote markers inside composed mathematics.
      if (source.closest("math")) {
        source.dataset.flowMark = `footnote-${section}-${++count}`;
        source.dataset.flowSelectionIgnore = "footnote";
      }
      if (!record) {
        const note = document.createElement("div");
        note.className = "flow-note";
        note.id = `reader-footnote-${section}-${++count}`;
        note.dataset.footnoteTarget = target;
        group.append(note);
        record = this.register([], note, {
          kind: "footnote",
          number: link.textContent.trim(),
          load: () => this.loadFootnote(target),
        });
        notes.set(target, record);
      }
      record.nodes.push(source);
      source.dataset.readerNote = [source.dataset.readerNote, record.note.id]
        .filter(Boolean)
        .join(" ");
    }
  }

  async load(record) {
    if (record.loading || record.retryAt > Date.now()) return;
    record.loading = true;
    record.body.setAttribute("aria-busy", "true");
    this.loadStatus(record, "주석을 불러오는 중…");
    try {
      const body = await record.load();
      if (this.records.get(record.note.id) !== record || !record.note.isConnected) return;
      if (!body) throw new Error("Footnote unavailable");
      setLanguage(record.note, body.closest("[lang]")?.getAttribute("lang") ?? "");
      body.querySelectorAll('[role="doc-backlink"]').forEach((node) => node.remove());
      const ids = new Map(
        [...body.querySelectorAll("[id]")].map((node, index) => [
          node.id,
          `${record.note.id}-content-${index}`,
        ]),
      );
      for (const node of body.querySelectorAll("*")) {
        if (node.id) node.id = ids.get(node.id);
        for (const attribute of [...node.attributes]) {
          let value = attribute.value.replace(/url\(#([^)]*)\)/gu, (match, id) =>
            ids.has(id) ? `url(#${ids.get(id)})` : match,
          );
          if (value.startsWith("#") && ids.has(value.slice(1)))
            value = `#${ids.get(value.slice(1))}`;
          if (value !== attribute.value) node.setAttribute(attribute.name, value);
        }
      }
      record.body.replaceChildren(...body.childNodes);
      this.prepareNote(record.note);
      record.load = null;
      this.changed();
      this.schedule();
    } catch {
      if (this.records.get(record.note.id) !== record || !record.note.isConnected) return;
      record.retryAt = Date.now() + 5000;
      this.loadStatus(record, "주석을 불러오지 못했습니다.", true);
    } finally {
      record.loading = false;
      record.body.removeAttribute("aria-busy");
      this.schedule();
    }
  }

  loadStatus(record, text, retry = false) {
    const status = document.createElement("div");
    status.setAttribute("role", "status");
    setLanguage(status, uiLanguage());
    status.textContent = text;
    if (retry) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "다시 시도";
      button.addEventListener("click", () => {
        record.retryAt = 0;
        this.load(record);
      });
      status.append(" ", button);
    }
    record.body.replaceChildren(status);
  }

  footnoteLinks(record) {
    return this.fragments(record).flatMap((node) =>
      [...node.querySelectorAll('a[href^="#"]')].filter((link) => {
        try {
          return decodeURIComponent(link.hash.slice(1)) === record.note.dataset.footnoteTarget;
        } catch {
          return false;
        }
      }),
    );
  }

  footnote(target) {
    return [...this.records.values()].find(
      (record) =>
        record.note.dataset.footnoteTarget === target && record.note.dataset.noteMode === "side",
    )?.note;
  }

  clear() {
    this.close();
    this.records.clear();
    for (const host of this.reserved.keys()) host.style.removeProperty("--flow-annotation-padding");
    this.reserved.clear();
    for (const host of this.sides.keys()) this.clearSide(host);
    this.sides.clear();
    this.article.style.removeProperty("--flow-article-side-inset");
    this.article.style.removeProperty("--flow-side-bottom-clearance");
    cancelAnimationFrame(this.frame);
    this.frame = null;
  }

  sync() {
    for (const host of this.sides.keys()) {
      if (!host.isConnected) {
        this.clearSide(host);
        this.sides.delete(host);
      }
    }
    for (const host of this.reserved.keys()) {
      if (!host.isConnected) {
        host.style.removeProperty("--flow-annotation-padding");
        this.reserved.delete(host);
      }
    }
    for (const [id, record] of this.records) {
      if (!record.note.isConnected) {
        if (this.active === record) this.close();
        this.records.delete(id);
      }
    }
    this.schedule();
  }

  schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.layout();
    });
  }

  fragments(record) {
    return record.nodes
      .flatMap(visualFragments)
      .filter((node) => node.isConnected && painted(node));
  }

  rectangles(record) {
    return this.fragments(record)
      .flatMap((node) => [...node.getClientRects()])
      .filter((rect) => rect.width > 0 && rect.height > 0);
  }

  place(note, left, top) {
    // Graphical scenes and authored callouts can establish a nearer positioned
    // ancestor than the article. Convert viewport coordinates for that parent.
    const parent = note.offsetParent ?? this.article;
    const origin = parent.getBoundingClientRect();
    note.style.left = `${left - origin.left - parent.clientLeft + parent.scrollLeft}px`;
    note.style.top = `${top - origin.top - parent.clientTop + parent.scrollTop}px`;
  }

  mode(record, mode) {
    const { note } = record;
    if (note.dataset.noteMode === mode) return;
    if (this.active === record) this.close(true);
    note.removeAttribute("popover");
    note.removeAttribute("role");
    note.style.cssText = "";
    note.dataset.noteMode = mode;
    note.hidden = mode === "popover";
    if (mode === "popover") {
      if (typeof note.showPopover === "function") note.setAttribute("popover", "auto");
      note.setAttribute("role", "dialog");
      note.setAttribute("aria-label", "주석");
    } else if (record.kind === "footnote" && mode === "side") {
      note.setAttribute("role", "note");
      note.setAttribute("aria-label", record.number);
      note.setAttribute("tabindex", "-1");
    } else {
      note.removeAttribute("aria-label");
      note.removeAttribute("tabindex");
    }
  }

  clearSide(host) {
    this.sides.get(host)?.lines?.remove();
    host.classList.remove("flow-annotation-side");
    host.style.removeProperty("--flow-side-width");
    host.style.removeProperty("--flow-side-height");
  }

  sideGroups(enabled, fontSize) {
    const groups = new Map();
    if (enabled) {
      for (const record of this.records.values()) {
        if (record.note.classList.contains("flow-unresolved")) continue;
        // Short mannot names keep their nearby labels even on a wide screen.
        // Footnotes and longer explanations use the available side column.
        if (record.kind === "text" && record.short) continue;
        const fragment = this.fragments(record)[0];
        const host =
          noteHost(fragment) ?? (record.kind === "footnote" ? fragment?.parentElement : null);
        if (!host) continue;
        if (record.load) {
          this.load(record);
          continue;
        }
        if (!groups.has(host)) groups.set(host, { records: [] });
        groups.get(host).records.push(record);
      }
    }
    const leftNotes = this.article.classList.contains("reader-paragraph-chat");
    const bounds = this.article.getBoundingClientRect();
    const width = leftNotes ? Math.max(150, fontSize * 11) : Math.max(220, fontSize * 14);
    const margin = leftNotes
      ? bounds.left - 12
      : document.documentElement.clientWidth - bounds.right - 12;
    const inset = groups.size ? Math.max(0, width + 20 - margin) : 0;
    const value = `${inset}px`;
    if (this.article.style.getPropertyValue("--flow-article-side-inset") !== value) {
      this.preserve(() => this.article.style.setProperty("--flow-article-side-inset", value));
      this.changed();
      this.schedule();
    }
    // Spend the outside margin before taking any body width. The article's
    // ordinary padding remains the clear channel between body ink and rail.
    const edge = leftNotes ? bounds.left + inset : bounds.right - inset;
    for (const [host, group] of groups) {
      group.lines = this.sides.get(host)?.lines;
      group.leftNotes = leftNotes;
      group.width = width;
      group.left = leftNotes ? edge - 20 - width : edge + 20;
      if (!host.classList.contains("flow-annotation-side"))
        host.classList.add("flow-annotation-side");
      for (const record of group.records) {
        const reference =
          record.kind === "footnote"
            ? record.number
            : (host.querySelector(".flow-equation-number")?.textContent.trim() ?? "");
        if (record.reference.textContent !== reference) record.reference.textContent = reference;
        this.mode(record, "side");
        const value = `${width}px`;
        if (record.note.style.width !== value) record.note.style.width = value;
      }
    }
    for (const host of this.sides.keys()) if (!groups.has(host)) this.clearSide(host);
    this.sides = groups;
    return groups;
  }

  connect(host, group, labels, articleInk = inkRectangles(this.article)) {
    const previous = this.sides.get(host);
    let lines = previous?.lines;
    if (!lines) {
      lines = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      lines.classList.add("flow-side-lines");
      lines.setAttribute("fill", "none");
      lines.setAttribute("aria-hidden", "true");
      lines.setAttribute("focusable", "false");
      this.article.append(lines);
    }
    group.lines = lines;
    if (previous) previous.lines = lines;
    // Leaders span the rail and the anchor's passage, including later passages
    // alongside a long note. Their obstacles therefore belong to the article.
    const hostBounds = host.getBoundingClientRect();
    const noteBounds = group.records.map((record) => record.note.getBoundingClientRect());
    const left = Math.min(hostBounds.left, group.left);
    const right = Math.max(hostBounds.right, group.left + group.width);
    const top = Math.min(hostBounds.top, ...noteBounds.map((rect) => rect.top)) - 8;
    const bottom = Math.max(hostBounds.bottom, ...noteBounds.map((rect) => rect.bottom)) + 8;
    const bounds = { left, right, top, bottom };
    this.place(lines, left, top);
    const width = right - left,
      height = bottom - top,
      divider = group.leftNotes ? right - group.left - group.width : group.left - left;
    lines.style.width = `${width}px`;
    lines.style.height = `${height}px`;
    const local = (rect) => ({
      left: group.leftNotes ? bounds.right - rect.right : rect.left - bounds.left,
      right: group.leftNotes ? bounds.right - rect.left : rect.right - bounds.left,
      top: rect.top - bounds.top,
      bottom: rect.bottom - bounds.top,
    });
    const ink = articleInk
      .concat(labels.filter((box) => box.top < bounds.bottom && box.bottom > bounds.top))
      .filter(
        (rect) => rect.top < bottom && rect.bottom > top && rect.left < right && rect.right > left,
      )
      .map(local);
    const targets = group.records.map((record) => ({
      record,
      target: this.rectangles(record).at(-1) && local(this.rectangles(record).at(-1)),
      note: local(record.body.getBoundingClientRect()),
    }));
    const key = JSON.stringify(
      [
        width,
        height,
        divider,
        ink,
        targets.map(({ record, target, note }) => [record.note.id, target, note]),
      ],
      (_, value) => (typeof value === "number" ? Math.round(value * 4) / 4 : value),
    );
    if (lines.flowSideGeometry === key) return;
    lines.flowSideGeometry = key;
    const fontSize = parseFloat(getComputedStyle(host).fontSize);
    const boundsObstacles = [
      { left: 0, right: width, top: -1000, bottom: 0 },
      { left: 0, right: width, top: height, bottom: height + 1000 },
    ];
    let wordEnvelopes = null;
    let rowEnvelopes = null;
    let inkMinTop = Infinity;
    let inkMaxBottom = -Infinity;
    for (const rect of ink) {
      if (rect.top < inkMinTop) inkMinTop = rect.top;
      if (rect.bottom > inkMaxBottom) inkMaxBottom = rect.bottom;
    }
    let svg = group.leftNotes
      ? `<g transform="translate(${width},0) scale(-1,1)">`
      : `<path class="flow-side-divider" d="M${divider},0 V${height}"/>`;
    for (const { record, target, note } of targets) {
      if (!target) continue;
      const end = { x: divider, y: Math.max(4, note.top - 4) };
      const candidates = [
        [target.right + 2, target.top - 4, "north"],
        [(target.left + target.right) / 2, target.top - 4, "north"],
        [target.right + 4, (target.top + target.bottom) / 2, "east"],
        [(target.left + target.right) / 2, target.bottom + 4, "south"],
      ].map(([x, y, anchor]) => ({
        point: {
          x: Math.max(4, Math.min(divider - 8, x)),
          y: Math.max(4, Math.min(height - 4, y)),
        },
        anchor,
      }));
      const spanTop = Math.min(target.top, end.y) - 16;
      const spanBottom = Math.max(target.bottom, end.y) + 16;
      const spanInk = ink.filter((rect) => rect.top < spanBottom && rect.bottom > spanTop);
      const getPasses = () => {
        const passes = [spanInk];
        wordEnvelopes ??= coarsenObstacles(ink, 4, 16);
        if (wordEnvelopes.length < ink.length) passes.push(wordEnvelopes);
        rowEnvelopes ??= coarsenObstacles(ink, 4, Infinity);
        if (rowEnvelopes.length < wordEnvelopes.length) passes.push(rowEnvelopes);
        return passes;
      };
      let route = null;
      let point = candidates[0].point;
      for (const obstacles of getPasses()) {
        for (const candidate of candidates) {
          const result = routeConnection(
            {
              kind: "line",
              points: [
                candidate.point,
                { x: divider - 8, y: candidate.point.y },
                { x: divider - 8, y: end.y },
                end,
              ],
              start: { anchor: candidate.anchor },
              end: { anchor: "west" },
            },
            obstacles.concat(boundsObstacles),
            width,
            height,
            fontSize,
          );
          if (result && !pathHits(result.points, ink)) {
            route = result;
            point = candidate.point;
            break;
          }
        }
        if (route) break;
      }
      if (!route && ink.length) {
        const detourYs = [Math.max(4, inkMinTop - 6), Math.min(height - 4, inkMaxBottom + 6)];
        for (const clearY of detourYs) {
          for (const candidate of candidates) {
            const detour = [
              candidate.point,
              { x: candidate.point.x, y: clearY },
              { x: divider - 8, y: clearY },
              { x: divider - 8, y: end.y },
              end,
            ];
            if (!pathHits(detour, ink) && !pathHits(detour, boundsObstacles)) {
              route = { points: detour };
              point = candidate.point;
              break;
            }
          }
          if (route) break;
        }
      }
      if (route) {
        const path = route.points.map((p, i) => `${i ? "L" : "M"}${p.x},${p.y}`).join(" ");
        svg += `<path class="flow-side-connector" data-note="${record.note.id}" d="${path}"/>`;
      }
      svg += `<circle class="flow-side-dot" cx="${point.x}" cy="${point.y}" r="2.5"/>`;
    }
    if (group.leftNotes) svg += "</g>";
    if (lines.flowSidePaint !== svg) {
      lines.innerHTML = svg;
      lines.flowSidePaint = svg;
    }
  }

  layout() {
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    const area = this.article.getBoundingClientRect();
    const fontSize = parseFloat(getComputedStyle(this.article).fontSize);
    const style = getComputedStyle(this.article);
    const leftNotes = this.article.classList.contains("reader-paragraph-chat");
    const margin = Math.max(
      0,
      leftNotes ? area.left - 12 : document.documentElement.clientWidth - area.right - 12,
    );
    const side = sideAnnotations({
      width: document.documentElement.clientWidth,
      height: innerHeight,
      articleWidth:
        area.width -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight) +
        (parseFloat(this.article.style.getPropertyValue("--flow-article-side-inset")) || 0) +
        margin,
      fontSize,
    });
    const layout = side ? "side" : "compact";
    const geometry = `${area.width}:${fontSize}:${layout}`;
    if (this.geometry !== geometry) {
      this.geometry = geometry;
      if (this.reserved.size) {
        this.preserve(() => {
          for (const host of this.reserved.keys())
            host.style.removeProperty("--flow-annotation-padding");
          this.reserved.clear();
        });
        this.changed();
        this.schedule();
        return;
      }
    }
    if (this.article.dataset.annotationLayout !== layout) {
      this.preserve(() => {
        this.article.dataset.annotationLayout = layout;
      });
      this.changed();
    }
    const groups = this.sideGroups(side, fontSize);
    const sideRecords = new Set();
    const ordered = [...groups.values()].flatMap((group) =>
      group.records.map((record) => ({ record, group })),
    );
    ordered.sort((a, b) => {
      const first = this.fragments(a.record)[0];
      const second = this.fragments(b.record)[0];
      return first === second ? 0 : first.compareDocumentPosition(second) & 2 ? 1 : -1;
    });
    let bottom = -Infinity;
    for (const { record, group } of ordered) {
      sideRecords.add(record);
      const target = this.rectangles(record)[0];
      const top = Math.max(target?.top ?? area.top, bottom + 16);
      this.place(record.note, group.left, top);
      bottom = record.note.getBoundingClientRect().bottom;
    }
    const currentClearance =
      parseFloat(this.article.style.getPropertyValue("--flow-side-bottom-clearance")) || 0;
    const naturalBottom = this.article.getBoundingClientRect().bottom - currentClearance;
    const clearance = `${Math.max(0, Math.ceil(bottom - naturalBottom))}px`;
    if (this.article.style.getPropertyValue("--flow-side-bottom-clearance") !== clearance) {
      this.preserve(() =>
        this.article.style.setProperty("--flow-side-bottom-clearance", clearance),
      );
      this.changed();
      this.schedule();
    }
    const labels = [];
    const spacing = new Map();
    for (const record of this.records.values()) {
      const { note } = record;
      if (note.classList.contains("flow-unresolved") || !record.nodes.length) continue;
      if (sideRecords.has(record)) continue;
      if (record.kind === "footnote") {
        this.mode(record, "popover");
        continue;
      }
      const rects = this.rectangles(record);
      if (!rects.length) {
        if (this.active === record) this.close();
        this.mode(record, "popover");
        continue;
      }
      const target = rects[0];
      if (
        record.short &&
        this.active !== record &&
        target.bottom > -500 &&
        target.top < innerHeight + 500
      ) {
        // Measuring a label temporarily changes its presentation. Keep an open
        // fallback popover in place until dismissal instead of closing it just
        // to discover the same collision again on the next layout pass.
        this.mode(record, "label");
        const anchor = rects.at(-1);
        const host = this.fragments(record)[0]?.closest(".flow-equation,p");
        const hostBounds = host?.getBoundingClientRect();
        const right = hostBounds?.right;
        const available = host
          ? Math.min(area.right, right) - Math.max(area.left, hostBounds.left) - 8
          : 0;
        note.style.setProperty("--flow-label-width", `${Math.max(0, available)}px`);
        const size = note.getBoundingClientRect();
        const ink = [
          ...(host?.querySelectorAll(
            "mjx-c,mjx-utext,mjx-stretchy-h,mjx-stretchy-v,mi,mn,mo,mtext",
          ) ?? []),
        ]
          .filter(painted)
          .flatMap((node) => [...node.getClientRects()])
          .filter((rect) => rect.width > 0 && rect.height > 0);
        if (host?.matches("p")) {
          const text = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
          for (let node = text.nextNode(); node; node = text.nextNode()) {
            if (
              !node.data.trim() ||
              node.parentElement.closest(
                "math,.flow-math-view,.flow-note,svg,.flow-math-status,.flow-decoration-notice",
              )
            )
              continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            ink.push(...range.getClientRects());
          }
        }
        const fits = host && note.scrollWidth <= note.clientWidth + 1 && size.width <= available;
        const box = fits
          ? labelPosition(
              anchor,
              size,
              {
                left: Math.max(area.left, hostBounds.left) + 4,
                right: Math.min(area.right, right) - 4,
                top: hostBounds.top + 3,
              },
              [...ink, ...labels],
            )
          : null;
        if (!box && fits && !host.querySelector('.flow-math-view[data-math-state="pending"]')) {
          // A pending note still has measurable native math. Give it a bounded
          // label row so it can stay visible long enough to finish composing;
          // hiding it as a popover would leave its width unmeasurable forever.
          const count = [...this.records.values()].filter(
            (other) =>
              other.short && this.fragments(other)[0]?.closest(".flow-equation,p") === host,
          ).length;
          const rows = this.reserved.get(host) ?? 0;
          if (rows < count)
            spacing.set(host, {
              rows: rows + 1,
              padding: parseFloat(getComputedStyle(host).paddingTop) + size.height + 9,
            });
        }
        if (!box) this.mode(record, "popover");
        else {
          this.place(note, box.left, box.top);
          labels.push(box);
        }
      } else this.mode(record, "popover");
    }
    const articleInk = groups.size ? inkRectangles(this.article) : [];
    for (const [host, group] of groups) this.connect(host, group, labels, articleInk);
    if (spacing.size) {
      this.preserve(() => {
        for (const [host, { rows, padding }] of spacing) {
          this.reserved.set(host, rows);
          host.style.setProperty("--flow-annotation-padding", `${padding}px`);
        }
      });
      this.changed();
      this.schedule();
      return;
    }
    for (const record of this.records.values()) {
      const footnote = record.kind === "footnote";
      for (const node of footnote ? this.footnoteLinks(record) : this.fragments(record)) {
        const ids = footnote
          ? [record.note.id]
          : (node.dataset.readerNote ?? "").split(" ").filter(Boolean);
        const interactive = ids.some(
          (id) => this.records.get(id)?.note.dataset.noteMode === "popover",
        );
        if (interactive) {
          if (!footnote) node.setAttribute("role", "button");
          node.setAttribute("tabindex", "0");
          node.setAttribute("aria-haspopup", "dialog");
          node.setAttribute("aria-controls", ids.join(" "));
          node.setAttribute("aria-expanded", String(ids.includes(this.active?.note.id)));
          node.dataset.noteInteractive = "true";
        } else {
          for (const attribute of [
            "role",
            "tabindex",
            "aria-haspopup",
            "aria-controls",
            "aria-expanded",
          ])
            if (!footnote || attribute !== "role") node.removeAttribute(attribute);
          delete node.dataset.noteInteractive;
        }
      }
    }
    if (this.active) this.position(this.active);
  }

  activate(event) {
    if (!window.getSelection()?.isCollapsed || event.target.closest("button")) return false;
    const link = event.target.closest("a");
    if (link) {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
      const record = [...this.records.values()].find(
        (record) =>
          record.kind === "footnote" &&
          record.note.dataset.noteMode === "popover" &&
          this.footnoteLinks(record).includes(link),
      );
      if (!record) return false;
      // Keep the numbered link as a fallback, but consume ordinary activation
      // before the Reader's anchor navigation can jump to a distant endnote.
      event.preventDefault();
      event.stopImmediatePropagation();
      if (this.active === record) this.close(true);
      else this.open(record, link);
      return true;
    }
    const target = event.target.closest('[data-note-interactive="true"]');
    if (!target) return false;
    const choices = (target.dataset.readerNote ?? "")
      .split(" ")
      .map((id) => this.records.get(id))
      .filter((record) => record?.note.dataset.noteMode === "popover");
    if (!choices.length) return false;
    if (choices.includes(this.active)) this.close(true);
    else this.open(choices[0], target, choices);
    return true;
  }

  open(record, target, choices = [record]) {
    this.close();
    const { note } = record;
    this.active = record;
    record.trigger = target;
    record.triggerReference = target.closest('[role="doc-noteref"]')?.id;
    target.setAttribute("aria-expanded", "true");
    if (record.load) this.load(record);
    note.hidden = false;
    const previous = note.querySelector(".flow-note-next");
    previous?.remove();
    if (choices.length > 1) {
      const next = document.createElement("button");
      next.type = "button";
      next.className = "flow-note-next";
      next.textContent = `다음 주석 (${choices.indexOf(record) + 1}/${choices.length})`;
      setLanguage(next, uiLanguage());
      next.addEventListener("click", () =>
        this.open(choices[(choices.indexOf(record) + 1) % choices.length], target, choices),
      );
      note.append(next);
    }
    note.dataset.open = "true";
    if (typeof note.showPopover === "function") note.showPopover();
    this.position(record);
    note.querySelector(".flow-note-close").focus({ preventScroll: true });
    this.changed();
    this.schedule();
  }

  position(record) {
    const rects = this.rectangles(record);
    const viewport = window.visualViewport;
    const top =
      Math.max(
        document.querySelector(".reader-toolbar")?.getBoundingClientRect().bottom ?? 0,
        viewport?.offsetTop ?? 0,
      ) + 12;
    const bottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight) - 12;
    const target = rects.find((rect) => rect.bottom > top && rect.top < bottom);
    if (!target) {
      this.close();
      return;
    }
    const left = (viewport?.offsetLeft ?? 0) + 12;
    const right = left + (viewport?.width ?? document.documentElement.clientWidth) - 24;
    record.note.style.width = `${Math.min(right - left, 360)}px`;
    record.note.style.maxHeight = `${bottom - top}px`;
    const size = record.note.getBoundingClientRect();
    const placed = popoverPosition(target, size, { top, bottom, left, right });
    Object.assign(record.note.style, {
      left: `${placed.left}px`,
      top: `${placed.top}px`,
      maxHeight: `${placed.maxHeight}px`,
    });
    record.note.dataset.popoverSide = placed.side;
  }

  closed(record) {
    delete record.note.dataset.open;
    record.note.hidden = true;
    record.trigger?.setAttribute("aria-expanded", "false");
    if (this.active === record) this.active = null;
    this.changed();
    this.schedule();
  }

  close(focus = false) {
    const record = this.active;
    if (!record) return;
    if (typeof record.note.hidePopover === "function" && record.note.matches(":popover-open"))
      record.note.hidePopover();
    this.closed(record);
    const links = record.kind === "footnote" ? this.footnoteLinks(record) : [];
    const target = links.length
      ? (links.find((link) => link === record.trigger) ??
        links.find(
          (link) => link.closest('[role="doc-noteref"]')?.id === record.triggerReference,
        ) ??
        links[0])
      : record.trigger?.isConnected
        ? record.trigger
        : this.fragments(record)[0];
    if (focus) target?.focus({ preventScroll: true });
  }
}
