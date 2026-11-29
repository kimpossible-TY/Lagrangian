import { MathIdentity } from "./identity.js";
import {
  mathOverflow,
  prepareNativeDecorations,
  promoteInlineMath,
  restoreNativeDecorations,
  splitDerivations,
} from "./layout.js";
import { namespaceClone } from "../graphics/annotations.js";
import { MathFrames } from "./frames.js";
import { loadMathJax } from "./loader.js";
import { languageOf, setLanguage, uiLanguage } from "../../ui/language.js";
import { RenderScheduler } from "../../reader-common/rendering/scheduler.js";

let serial = 0;

function restoreIdentifiers(root, ids) {
  const seen = new Set();
  for (const node of [root, ...root.querySelectorAll("*")]) {
    if (node.closest("mjx-assistive-mml")) {
      node.removeAttribute("id");
      continue;
    }
    if (ids.has(node.id)) {
      const id = ids.get(node.id);
      if (seen.has(id)) node.removeAttribute("id");
      else {
        node.id = id;
        seen.add(id);
      }
    }
    for (const attribute of [...node.attributes]) {
      let value = attribute.value;
      if (attribute.localName === "href" && value.startsWith("#") && ids.has(value.slice(1)))
        value = "#" + ids.get(value.slice(1));
      value = value.replace(/url\(#([^)]*)\)/g, (whole, id) =>
        ids.has(id) ? `url(#${ids.get(id)})` : whole,
      );
      if (value !== attribute.value)
        node.setAttributeNS(attribute.namespaceURI, attribute.name, value);
    }
  }
}

function accessibleLinks(root) {
  // Native assistive MathML carries the expression. Keep visible references
  // keyboard/screen-reader accessible without also exposing presentation glyphs.
  function exposeLinks(node) {
    if (node.matches("a[href]")) return;
    if (!node.querySelector("a[href]")) {
      node.setAttribute("aria-hidden", "true");
      return;
    }
    node.removeAttribute("aria-hidden");
    for (const child of node.children) exposeLinks(child);
  }
  for (const math of root.querySelectorAll("mjx-math")) exposeLinks(math);
  for (const link of root.querySelectorAll("mjx-assistive-mml a[href]")) {
    link.removeAttribute("href");
    link.removeAttribute("tabindex");
  }
}

export class ResponsiveMath {
  constructor(article, { preserve, changed, selectionActive, copyText = null }) {
    Object.assign(this, { article, preserve, changed, selectionActive, copyText });
    this.records = new Set();
    this.generation = 0;
    this.work = new RenderScheduler({
      render: () => this.render(),
      blocked: () => this.selectionActive(),
    });
    this.listeners = new AbortController();
    const { signal } = this.listeners;
    // schedule() may retire paint or prepare native geometry. Keep those
    // writes out of ResizeObserver's current notification delivery cycle.
    this.resize = new ResizeObserver(() => {
      cancelAnimationFrame(this.resizeFrame);
      this.resizeFrame = requestAnimationFrame(() => this.schedule());
    });
    this.intersection = new IntersectionObserver(() => this.schedule(), { rootMargin: "1200px" });
    window.addEventListener("resize", () => this.schedule(), { signal });
    document.addEventListener("selectionchange", () => this.schedule(), { signal });
    document.addEventListener("close", () => this.schedule(), { capture: true, signal });
    document.fonts.ready.then(() => this.schedule());
    article.addEventListener("copy", (event) => this.copy(event), { signal });
  }

  prepare(root) {
    for (const math of [...root.querySelectorAll("math")]) {
      if (
        math.closest('svg,mjx-assistive-mml,.flow-math-view,[role="doc-endnotes"]') ||
        math.parentElement.closest("math")
      )
        continue;
      const display = math.getAttribute("display") === "block";
      const view = document.createElement("span");
      view.className = "flow-math-view";
      setLanguage(view, languageOf(math) ?? "");
      view.dataset.mathDisplay = display ? "block" : "inline";
      view.dataset.mathState = "native";
      const model = new MathIdentity(math, `math-${++serial}`);
      const template = math.cloneNode(true);
      math.replaceWith(view);
      view.append(math);
      this.records.add({ view, model, template, display, key: null });
    }
  }

  clear() {
    this.generation++;
    this.work.cancel();
    if (this.resizeFrame !== undefined) cancelAnimationFrame(this.resizeFrame);
    this.resize.disconnect();
    this.intersection.disconnect();
    this.records.clear();
  }

  dispose() {
    this.disposed = true;
    this.clear();
    this.work.dispose();
    this.listeners.abort();
  }

  sync() {
    this.resize.disconnect();
    this.resize.observe(this.article);
    for (const record of this.records) {
      if (!record.view.isConnected) {
        this.intersection.unobserve(record.view);
        this.records.delete(record);
      } else {
        this.intersection.observe(record.view);
        this.resize.observe(record.view.parentElement);
      }
    }
    this.schedule();
  }

  schedule(delay = 100) {
    if (this.disposed) return;
    for (const record of this.records) {
      const measurement = this.measure(record);
      if (
        measurement &&
        record.key !== measurement.key &&
        record.view.dataset.mathState !== "error"
      )
        record.view.dataset.mathState = "pending";
    }
    this.work.request(delay);
  }

  measure(record) {
    if (!record.view.isConnected) return null;
    const rect = record.view.getBoundingClientRect();
    if (rect.bottom < -1200 || rect.top > innerHeight + 1200) {
      // A figure can have long semantic legends. Compose all its labels when
      // any part of their canvas is nearby, including a later legend passage.
      let canvas = record.view.closest("[data-flow-canvas-model]");
      while (canvas) {
        const area = canvas.getBoundingClientRect();
        if (area.bottom >= -1200 && area.top <= innerHeight + 1200) break;
        canvas = canvas.parentElement.closest("[data-flow-canvas-model]");
      }
      if (!canvas) return null;
    }
    let container = record.view.parentElement;
    while (
      container !== this.article &&
      ["inline", "inline-block", "contents"].includes(getComputedStyle(container).display)
    )
      container = container.parentElement;
    const parentStyle = getComputedStyle(container);
    const style = getComputedStyle(record.view);
    let width =
      container.clientWidth -
      parseFloat(parentStyle.paddingLeft) -
      parseFloat(parentStyle.paddingRight);
    if (record.display && container.matches(".flow-equation")) {
      // The equation grid reserves a separate column for its number. Compose
      // within the mathematical cell, rather than underneath that number.
      width = record.view.clientWidth;
    }
    const label = record.view.closest(".flow-canvas-label-body");
    const canvas = label?.closest("[data-flow-canvas-model]");
    if (canvas) {
      // Label boxes shrink to their natural content after composition. Their
      // intrinsic width is an output, not the next mathematical line budget:
      // otherwise a short accent alternates between inline and full-width block.
      width = Math.floor(canvas.getBoundingClientRect().width);
      for (let node = container; node && label.contains(node); node = node.parentElement) {
        const style = getComputedStyle(node);
        width -=
          parseFloat(style.paddingLeft) +
          parseFloat(style.paddingRight) +
          parseFloat(style.borderLeftWidth) +
          parseFloat(style.borderRightWidth);
      }
    }
    const annotation = record.view.closest('.flow-note[data-note-mode="label"]');
    if (annotation) {
      // A label's intrinsic width is the output of composition. Reusing that
      // width as its next budget can promote a tiny indexed name to a block,
      // collapse its max-content parent and strand it in a hidden popover.
      const labelStyle = getComputedStyle(annotation);
      const available = parseFloat(labelStyle.getPropertyValue("--flow-label-width"));
      if (Number.isFinite(available))
        width =
          available - parseFloat(labelStyle.paddingLeft) - parseFloat(labelStyle.paddingRight);
    }
    const fontSize = parseFloat(style.fontSize);
    if (width < 1 || fontSize < 1) return null;
    const key = JSON.stringify([
      Math.round(width * 100) / 100,
      fontSize,
      style.fontFamily,
      style.fontWeight,
      style.fontStyle,
    ]);
    return {
      width,
      fontSize,
      inset: { left: parseFloat(style.paddingLeft), right: parseFloat(style.paddingRight) },
      font: style.font,
      key,
      left:
        container.getBoundingClientRect().left +
        container.clientLeft +
        parseFloat(parentStyle.paddingLeft),
    };
  }

  notice(record, message) {
    if (!message) {
      record.notice?.remove();
      record.notice = null;
      return;
    }
    if (!record.notice) {
      record.notice = document.createElement("span");
      record.notice.className = "flow-math-status";
      setLanguage(record.notice, uiLanguage());
      record.notice.setAttribute("role", "status");
      record.view.after(record.notice);
    }
    record.notice.textContent = message;
  }

  async candidate(record, measurement, mathjax) {
    const stage = document.createElement("span");
    stage.className = "flow-math-stage";
    stage.setAttribute("aria-hidden", "true");
    stage.inert = true;
    stage.style.width = `${measurement.width}px`;
    stage.style.font = measurement.font;
    stage.style.paddingLeft = `${measurement.inset.left}px`;
    stage.style.paddingRight = `${measurement.inset.right}px`;
    const template = record.template.cloneNode(true);
    const prefix = `math-stage-${++serial}-`;
    const ids = new Map(
      [template, ...template.querySelectorAll("[id]")]
        .filter((n) => n.id)
        .map((n) => [prefix + n.id, n.id]),
    );
    namespaceClone(template, prefix);
    stage.append(template);
    for (const svg of stage.querySelectorAll("math mtext > svg")) {
      const span = document.createElement("span");
      svg.replaceWith(span);
      span.append(svg);
    }
    splitDerivations(stage);
    prepareNativeDecorations(stage);
    let frames = new MathFrames(stage);
    const metrics = {
      ...mathjax.getMetricsFor(record.view, record.display),
      containerWidth: Math.max(
        1,
        measurement.width - measurement.inset.left - measurement.inset.right,
      ),
    };
    let blueprint = [...stage.childNodes].map((node) => node.cloneNode(true));
    let promoted = false;
    let corrections = 0;
    let frameWidth = metrics.containerWidth - measurement.fontSize * 1.5;
    let frameAttempts = 0;
    let best;
    try {
      this.article.append(stage);
      for (let attempt = 0; attempt < 8; attempt++) {
        if (attempt) stage.replaceChildren(...blueprint.map((node) => node.cloneNode(true)));
        for (const math of [...stage.querySelectorAll("math")].filter(
          (n) => !n.parentElement.closest("math"),
        )) {
          const converted = await mathjax.mathml2chtmlPromise(
            new XMLSerializer().serializeToString(math),
            { ...metrics, display: math.getAttribute("display") === "block" },
          );
          math.replaceWith(converted);
        }
        mathjax.startup.document.reset();
        mathjax.startup.document.updateDocument();
        restoreNativeDecorations(stage);
        await document.fonts.ready;
        if (stage.querySelector("mjx-merror")) throw new Error("수식 조판 오류가 발생했습니다.");
        // Layout boxes do not include every italic/stretched glyph overhang.
        // Rebreak a small measured overhang at the same font; do not squeeze an
        // indivisible structure or loop trying to fix a fundamentally wide one.
        const overflow = mathOverflow(stage, { width: measurement.width });
        const excess = Math.max(overflow.left, overflow.right);
        if (!best || excess < best.excess)
          best = { excess, nodes: [...stage.childNodes].map((node) => node.cloneNode(true)) };
        if (!record.display && !promoted && excess > 1) {
          const source = document.createElement("span");
          source.append(...blueprint.map((node) => node.cloneNode(true)));
          promoteInlineMath(source);
          splitDerivations(source);
          frames = new MathFrames(source);
          blueprint = [...source.childNodes];
          promoted = true;
          best = null;
          continue;
        }
        if (excess > 1 && frameAttempts < 4) {
          if (!frameAttempts) frames.measure(stage);
          else frameWidth -= Math.max(measurement.fontSize * 0.5, excess + 1);
          const composed = frames.compose(Math.max(measurement.fontSize * 2, frameWidth));
          if (composed) {
            blueprint = [...composed.childNodes];
            frameAttempts++;
            continue;
          }
        }
        const correction = 2 * excess + 1;
        if (
          excess <= 1 ||
          corrections >= 2 ||
          measurement.width - metrics.containerWidth + correction > measurement.fontSize
        )
          break;
        metrics.containerWidth = Math.max(1, metrics.containerWidth - correction);
        corrections++;
      }
      if (best) stage.replaceChildren(...best.nodes);
      return { stage, ids, layout: record.display || promoted ? "block" : "inline" };
    } catch (error) {
      stage.remove();
      throw error;
    }
  }

  async render() {
    // Explicit composition probes also call render(); keep them out of a batch
    // already running through the shared scheduler.
    if (this.busy) return;
    if (this.selectionActive()) return;
    const outdated = [...this.records].filter((record) => {
      const measurement = this.measure(record);
      return measurement && record.key !== measurement.key;
    });
    const pending = outdated.filter((record) => (record.retryAt ?? 0) <= Date.now()).slice(0, 32);
    if (!pending.length) {
      if (outdated.length)
        this.schedule(
          Math.max(100, Math.min(...outdated.map((record) => record.retryAt)) - Date.now()),
        );
      return;
    }
    this.busy = true;
    const generation = this.generation;
    try {
      const mathjax = await loadMathJax();
      for (const record of pending) {
        if (generation !== this.generation || this.selectionActive()) break;
        const measurement = this.measure(record);
        if (!measurement) continue;
        record.view.dataset.mathState = "pending";
        let result;
        try {
          result = await this.candidate(record, measurement, mathjax);
          if (
            generation !== this.generation ||
            !this.records.has(record) ||
            this.selectionActive() ||
            this.measure(record)?.key !== measurement.key
          )
            continue;
          this.preserve(() => {
            restoreIdentifiers(result.stage, result.ids);
            accessibleLinks(result.stage);
            const errors = record.model.bind(result.stage, { view: record.view });
            if (errors.length) throw new Error("원본 수식과 조판 결과를 연결하지 못했습니다.");
            record.view.replaceChildren(...result.stage.childNodes);
            const layout = (value) => {
              record.view.dataset.mathLayout = value;
              if (record.view.parentElement.matches(".flow-inline-equation"))
                record.view.parentElement.dataset.mathLayout = value;
            };
            layout(result.layout);
            // A previous block notice changes an inline wrapper's line breaks.
            // Measure the actual reading layout after retiring that notice.
            this.notice(record, "");
            record.key = measurement.key;
            record.retryAt = 0;
            // Labels may move while asynchronous composition is running. Their
            // width/font key stays valid; an old x coordinate is not overflow.
            const overflowBounds = () =>
              mathOverflow(record.view, {
                ...measurement,
                left: this.measure(record)?.left ?? measurement.left,
              });
            let bounds = overflowBounds();
            if (result.layout === "inline" && Math.max(bounds.left, bounds.right) > 1) {
              // An accent/italic overhang can cross the paragraph edge when a
              // short formula lands at a line end, despite fitting alone in its
              // staging area. Give it an ordinary body line at the same size.
              layout("block");
              bounds = overflowBounds();
            }
            const overflow = Math.max(bounds.left, bounds.right) > 1;
            const inline = record.view.parentElement;
            if (inline.matches(".flow-inline-equation")) {
              if (overflow) inline.dataset.mathOverflow = "true";
              else delete inline.dataset.mathOverflow;
            }
            record.view.dataset.mathState = overflow ? "overflow" : "ready";
            this.notice(
              record,
              overflow ? "이 수식은 현재 글자 크기에서 추가 배치 조정이 필요합니다." : "",
            );
            this.changed();
          });
        } catch (error) {
          if (generation === this.generation && record.view.isConnected) {
            record.view.dataset.mathState = "error";
            record.retryAt = Date.now() + 5000;
            this.notice(record, `${error.message} 자동으로 다시 시도합니다.`);
          }
        } finally {
          result?.stage.remove();
        }
      }
    } catch (error) {
      if (generation === this.generation)
        for (const record of pending) {
          record.view.dataset.mathState = "error";
          record.retryAt = Date.now() + 5000;
          this.notice(record, `${error.message} 자동으로 다시 시도합니다.`);
        }
    } finally {
      this.busy = false;
      this.schedule(200);
    }
  }

  copy(event) {
    if (!event.clipboardData || !this.copyText) return;
    const selection = window.getSelection();
    if (
      !selection?.rangeCount ||
      selection.isCollapsed ||
      !this.article.contains(selection.anchorNode) ||
      !this.article.contains(selection.focusNode)
    )
      return;
    // The selection action owns formula snapping and verified Typst excerpts.
    // A prose-only result leaves the browser's ordinary copy untouched.
    const result = this.copyText(selection.getRangeAt(0).cloneRange());
    if (!result?.math || !result.text) return;
    event.clipboardData.setData("text/plain", result.text);
    event.preventDefault();
  }
}
