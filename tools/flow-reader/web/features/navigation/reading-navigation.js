export { OutlineDrawer, drawerMotionState, springState } from "../../reader-common/chrome/outline-drawer.js";
import { clampFontSize } from "../appearance/font-size.js";

// Reading gestures own horizontal drawer movement and two-finger text sizing.
// One-finger vertical scrolling stays with the browser.
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

export function pinchFont(size, distance, initial) {
  if (!(initial >= 24) || !Number.isFinite(distance)) return size;
  const ratio = distance / initial;
  return clampFontSize(Math.abs(ratio - 1) < 0.04 ? size : Math.round(size * ratio));
}

export class SwipeTracker {
  constructor({ x, y, time, open, width, offset = open ? 0 : -width }) {
    Object.assign(this, { x, y, open, width, offset });
    this.samples = [{ x, time }];
    this.intent = "pending";
    this.delta = 0;
  }

  move(x, y, time) {
    this.delta = x - this.x;
    const vertical = Math.abs(y - this.y);
    if (this.intent === "pending" && Math.max(Math.abs(this.delta), vertical) >= 6) {
      this.intent =
        vertical > Math.abs(this.delta) * 0.65 || (this.open ? this.delta > 0 : this.delta < 0)
          ? "rejected"
          : "horizontal";
    }
    this.samples.push({ x, time });
    this.samples = this.samples.filter((sample) => sample.time >= time - 100).slice(-12);
    return this.intent;
  }

  release(x, y, time, canceled = false) {
    this.move(x, y, time);
    const first = this.samples[0];
    const elapsed = time - first.time;
    const velocity = elapsed > 0 ? clamp(((x - first.x) * 1000) / elapsed, -3000, 3000) : 0;
    const progress = clamp(1 + (this.offset + this.delta) / this.width, 0, 1);
    let open = this.open;
    if (!canceled && this.intent === "horizontal") {
      if (velocity > 500 && (this.open || this.delta > 24)) open = true;
      else if (velocity < -500 && (!this.open || this.delta < -24)) open = false;
      else open = progress >= (this.open ? 0.55 : 0.45);
    }
    return { open, velocity: canceled ? 0 : velocity };
  }
}

const interactive = "a,button,input,select,textarea,[contenteditable]";
const point = (touch) => ({ x: touch.clientX, y: touch.clientY });
const distance = (touches) =>
  Math.hypot(touches[1].clientX - touches[0].clientX, touches[1].clientY - touches[0].clientY);

export function modalFlowOpen(doc = document) {
  return Boolean(doc.querySelector('#reader-flow[data-mode="modal"]:not([hidden])'));
}

// `:popover-open` is an unknown pseudo-class to engines without the Popover API,
// and one unknown pseudo-class rejects the whole selector list. Probe for the API
// before naming it, and never hand this selector to an engine that cannot parse it.
export function overlayOpen(doc = document) {
  return Boolean(
    doc.querySelector("dialog[open], [data-fallback]:not([hidden])") ||
      modalFlowOpen(doc) ||
      (typeof doc.body?.showPopover === "function" && doc.querySelector("[popover]:popover-open")),
  );
}

export class ReaderGestures {
  constructor(article, drawer, { getFont, setFont, previewFont, cancelFont, preview, announce }) {
    Object.assign(this, {
      article,
      drawer,
      getFont,
      setFont,
      previewFont,
      cancelFont,
      preview,
      announce,
    });
    this.state = null;
    this.waiting = false;
    this.listeners = new AbortController();
    const { signal } = this.listeners;
    article.dataset.readerGestures = "true";
    for (const root of [article, drawer.dialog]) {
      root.addEventListener("touchstart", (event) => this.start(event), { passive: false, signal });
      root.addEventListener("touchmove", (event) => this.move(event), { passive: false, signal });
      root.addEventListener("touchend", (event) => this.end(event), { passive: false, signal });
      root.addEventListener("touchcancel", (event) => this.end(event, true), {
        passive: false,
        signal,
      });
    }
    for (const name of ["gesturestart", "gesturechange", "gestureend"]) {
      window.addEventListener(name, (event) => this.gesture(event), { passive: false, signal });
    }
    window.addEventListener("wheel", (event) => this.wheel(event), { passive: false, signal });
    window.addEventListener("blur", () => this.cancel(), { signal });
    window.addEventListener("pagehide", () => this.cancel(), { signal });
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) this.cancel();
      },
      { signal },
    );
    document.addEventListener(
      "selectionchange",
      () => {
        if (["wheel", "gesture"].includes(this.state?.kind) && this.selected()) this.cancel();
      },
      { signal },
    );
    let viewportWidth = document.documentElement.clientWidth;
    window.addEventListener(
      "resize",
      () => {
        const nextWidth = document.documentElement.clientWidth;
        if (nextWidth !== viewportWidth) this.cancel();
        viewportWidth = nextWidth;
      },
      { signal },
    );
  }

  get active() {
    return ["pinch", "gesture", "wheel"].includes(this.state?.kind) || Boolean(this.state?.owned);
  }

  wheel(event) {
    if (event.ctrlKey !== true) return;
    event.preventDefault();
    if (!Number.isFinite(event.deltaY)) return;
    if (this.selected() || this.overlayOpen()) {
      this.cancel();
      return;
    }
    if (this.state?.kind !== "wheel") {
      this.cancel();
      this.state = { kind: "wheel", candidate: this.getFont(), delta: 0 };
    }
    const state = this.state;
    // A keyboard shortcut or a settings control may have committed a new size
    // while the wheel debounce was pending. Continue from that current size.
    if (state.candidate !== this.getFont()) {
      state.candidate = this.getFont();
      state.delta = 0;
    }
    state.delta += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1);
    const steps = Math.trunc(state.delta / 40);
    state.delta -= steps * 40;
    if (steps) {
      state.candidate = clampFontSize(state.candidate - steps);
      this.previewFont?.(state.candidate);
    }
    clearTimeout(this.wheelCommit);
    this.wheelCommit = setTimeout(() => {
      this.wheelCommit = undefined;
      if (this.state !== state) return;
      if (this.selected() || this.overlayOpen()) {
        this.cancel();
        return;
      }
      this.state = null;
      if (this.getFont() === state.candidate) this.setFont(state.candidate);
    }, 180);
  }

  gesture(event) {
    if (event.cancelable) event.preventDefault();
    // iOS also emits these during touch pinches; touch distances already own
    // that preview. Desktop Safari supplies scale without touch contacts.
    if (this.state?.kind === "pinch") return;
    if (typeof event.scale !== "number" || !Number.isFinite(event.scale) || event.scale <= 0)
      return;
    if (this.selected() || this.overlayOpen()) {
      this.cancel();
      return;
    }
    if (event.type === "gesturestart") {
      this.cancel();
      this.state = {
        kind: "gesture",
        size: this.getFont(),
        candidate: this.getFont(),
        expected: this.getFont(),
      };
    }
    const state = this.state;
    if (state?.kind !== "gesture") return;
    if (this.getFont() !== state.expected) {
      this.state = null;
      return;
    }
    state.candidate = pinchFont(state.size, event.scale * 100, 100);
    if (event.type === "gestureend") {
      this.state = null;
      this.setFont(state.candidate);
    } else {
      this.previewFont?.(state.candidate);
      state.expected = this.getFont();
    }
  }

  selected() {
    return !window.getSelection()?.isCollapsed;
  }

  overlayOpen() {
    return overlayOpen(document);
  }

  start(event) {
    const touches = [...event.touches];
    if (this.waiting) return;
    if (touches.length > 2) {
      this.cancel();
      this.waiting = true;
      return;
    }
    if (["wheel", "gesture"].includes(this.state?.kind)) this.cancel();
    const onArticle = this.article.contains(event.target);
    if (touches.length === 2) {
      if (
        this.state?.owned ||
        !onArticle ||
        this.selected() ||
        this.overlayOpen() ||
        touches.some((touch) => touch.target && !this.article.contains(touch.target))
      ) {
        this.cancel();
        this.waiting = true;
        return;
      }
      const initial = distance(touches);
      if (initial < 24) {
        this.state = null;
        return;
      }
      this.state = {
        kind: "pinch",
        ids: touches.map((touch) => touch.identifier),
        initial,
        size: this.getFont(),
        candidate: this.getFont(),
      };
      if (event.cancelable) event.preventDefault();
      return;
    }
    if (touches.length !== 1 || this.selected()) return;
    const open = this.drawer.dialog.open && this.drawer.target;
    if (event.target.closest(open ? "button,input,select,textarea,[contenteditable]" : interactive))
      return;
    const touch = touches[0];
    // Swiping from the middle of the passage is discoverable too; reserve only
    // the outer browser-navigation edges and normal interactive targets.
    if (onArticle && (touch.clientX < 24 || touch.clientX > innerWidth - 24)) return;
    if (!onArticle && (!open || !this.drawer.panel.contains(event.target))) return;
    if (onArticle && this.overlayOpen()) return;
    const start = point(touch);
    this.state = {
      kind: "swipe",
      id: touch.identifier,
      owned: false,
      tracker: new SwipeTracker({
        ...start,
        time: event.timeStamp,
        open,
        width: this.drawer.travel,
      }),
    };
  }

  move(event) {
    const state = this.state;
    if (!state) return;
    const touches = [...event.touches];
    if (this.selected()) {
      this.cancel();
      this.waiting = touches.length > 0;
      return;
    }
    if (state.kind === "pinch") {
      if (
        touches.length !== 2 ||
        touches.some((touch) => !state.ids.includes(touch.identifier)) ||
        this.selected()
      ) {
        this.cancel();
        this.waiting = touches.length > 0;
        return;
      }
      if (event.cancelable) event.preventDefault();
      state.candidate = pinchFont(state.size, distance(touches), state.initial);
      if (this.pinchFrame === undefined) {
        this.pinchFrame = requestAnimationFrame(() => {
          if (this.state !== state) return;
          this.pinchFrame = undefined;
          if (this.selected() || this.overlayOpen()) {
            this.cancel();
            return;
          }
          if (state.candidate !== this.getFont()) {
            this.previewFont?.(state.candidate);
            state.previewed = true;
          }
          this.preview.querySelector("output").value = `${state.candidate}px`;
          this.preview.style.setProperty("--pinch-size", `${state.candidate}px`);
          this.preview.hidden = false;
        });
      }
      return;
    }
    if (touches.length !== 1) {
      this.cancel();
      this.waiting = true;
      return;
    }
    const touch = touches.find((item) => item.identifier === state.id);
    if (!touch) return;
    const intent = state.tracker.move(touch.clientX, touch.clientY, event.timeStamp);
    if (intent !== "horizontal") {
      if (intent === "rejected") this.state = null;
      return;
    }
    if (!state.owned) {
      const geometry = this.drawer.beginDrag();
      Object.assign(state.tracker, geometry);
      state.owned = true;
    }
    if (event.cancelable) event.preventDefault();
    this.drawer.drag(state.tracker.delta);
  }

  end(event, canceled = false) {
    const state = this.state;
    if (state?.kind === "pinch" && event.touches.length < 2) {
      this.state = null;
      this.cancelPinchFrame();
      this.preview.hidden = true;
      if (event.cancelable) event.preventDefault();
      if (
        !canceled &&
        !this.selected() &&
        !this.overlayOpen() &&
        (state.candidate !== state.size || state.previewed)
      ) {
        this.setFont(state.candidate);
        this.announce.textContent = `글자 크기 ${state.candidate}픽셀`;
      } else this.cancelFont?.();
      this.waiting = event.touches.length > 0;
    } else if (state?.kind === "swipe") {
      const touch = [...event.changedTouches].find((item) => item.identifier === state.id);
      if (touch && state.owned) {
        if (event.cancelable) event.preventDefault();
        const result = state.tracker.release(
          touch.clientX,
          touch.clientY,
          event.timeStamp,
          canceled,
        );
        this.drawer.settle(result.open, result.velocity);
      }
      this.state = null;
    }
    if (event.touches.length === 0) this.waiting = false;
    if (canceled) this.cancel();
  }

  cancel() {
    if (this.state?.owned) this.drawer.settle(this.state.tracker.open, 0);
    const pinching = this.state?.kind === "pinch";
    const previewing = ["pinch", "gesture", "wheel"].includes(this.state?.kind);
    clearTimeout(this.wheelCommit);
    this.wheelCommit = undefined;
    this.state = null;
    this.cancelPinchFrame();
    this.preview.hidden = true;
    if (pinching) this.waiting = true;
    if (previewing) this.cancelFont?.();
  }

  cancelPinchFrame() {
    if (this.pinchFrame !== undefined) cancelAnimationFrame(this.pinchFrame);
    this.pinchFrame = undefined;
  }

  dispose() {
    this.cancel();
    this.listeners.abort();
  }
}
