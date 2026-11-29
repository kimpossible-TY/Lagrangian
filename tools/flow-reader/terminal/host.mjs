// Own browser interaction, capture ordering and editor/service lifetime.
// Concrete transports own terminal modes or the editor's framed stdio channel.
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import {
  browserKey,
  graphicsProtocol,
  mousePosition,
  pngSequence,
  terminalSize,
} from "./protocol.mjs";
import { EditorBridge } from "./editor-bridge.mjs";
import { frameMetrics } from "./metrics.mjs";
import { readerControls } from "./options.mjs";
import { startScreencastSignals } from "./screencast.mjs";
import { sixelSequence } from "./sixel.mjs";
import { NativeTransport } from "./native-transport.mjs";
import { EditorTransport } from "./editor-transport.mjs";

// Frame metrics are diagnostic; keep sub-millisecond encoding visible.
function elapsed(start) {
  return Math.round((performance.now() - start) * 100) / 100;
}

export class AdaptiveQualityController {
  constructor({ now = () => performance.now(), mode = "adaptive", burstHoldMs = 250 } = {}) {
    if (!["adaptive", "sharp", "burst"].includes(mode)) throw new Error("Invalid quality mode");
    this.now = now;
    this.mode = mode;
    this.burstHoldMs = burstHoldMs;
    this.burstUntil = -Infinity;
    this.presentEmaMs = null;
  }

  activate() {
    this.burstUntil = this.now() + this.burstHoldMs;
  }
  get burst() {
    return this.now() < this.burstUntil;
  }
  get quality() {
    return this.mode === "burst" || (this.mode === "adaptive" && this.burst)
      ? "burst"
      : "sharp";
  }
  present(sample) {
    this.presentEmaMs = this.presentEmaMs === null ? sample : 0.35 * sample + 0.65 * this.presentEmaMs;
  }
}

export class InputCoalescer {
  constructor({
    now = () => performance.now(),
    pointerIntervalMs = 6,
    wheelIntervalMs = 12,
    maxWheelDelta = 600,
    dispatch = async () => {},
    schedule = (fn) => fn(),
  } = {}) {
    Object.assign(this, { now, pointerIntervalMs, wheelIntervalMs, maxWheelDelta, dispatch, schedule });
    this.coalescedMoves = 0;
    this.coalescedScrolls = 0;
    this.cancelledScrolls = 0;
    this.directionReversals = 0;
    this.lastMove = -Infinity;
    this.lastWheel = -Infinity;
    this.pendingMove = null;
    this.pendingWheelDelta = 0;
    this.pendingWheelSteps = 0;
    this.pendingWheelPoint = null;
    this.timer = null;
    this.generation = 0;
    this.delivery = null;
    this.pointerDelivery = null;
  }

  send(kind, value) {
    const generation = this.generation;
    const dispatch = async () => {
      if (generation === this.generation) return this.dispatch(kind, value);
    };
    // Collect subsequent events without waiting for the browser. Only delivery
    // is serialized; barriers explicitly join it before touching browser state.
    const delivery = this.delivery
      ? this.delivery.then(dispatch, dispatch)
      : dispatch();
    this.delivery = delivery;
    if (kind === "move" || value.point !== null) this.pointerDelivery = delivery;
    // Keep detached collection safe on rejection; flush still observes errors.
    delivery.then(() => {
      if (this.delivery === delivery) this.delivery = null;
    }, () => {});
  }

  arm(delay) {
    if (this.timer) return;
    const timer = setTimeout(() => {
      const flush = () => this.schedule(() => {
        // A FIFO barrier or stop may have cleared this batch while the timer's
        // callback waited in the host queue. It must not flush a newer batch.
        if (this.timer === timer) this.flushPending();
      });
      // Leave the batch cancellable while a slow browser call is outstanding,
      // rather than building a second queue of obsolete moves/scrolls.
      if (this.delivery) this.delivery.then(flush, flush);
      else flush();
    }, Math.max(0, delay));
    this.timer = timer;
  }

  async move(point) {
    if (this.pendingWheelSteps) this.flushPending();
    const time = this.now();
    if (!this.delivery && this.pendingMove && time - this.lastMove >= this.pointerIntervalMs) {
      this.pendingMove = null;
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.delivery && !this.pendingMove && time - this.lastMove >= this.pointerIntervalMs) {
      this.lastMove = time;
      this.send("move", point);
    } else {
      this.coalescedMoves++;
      this.pendingMove = point;
      this.arm(this.lastMove + this.pointerIntervalMs - time);
    }
  }

  async wheel(delta, point = null) {
    if (this.pendingMove) this.flushPending();
    if (
      this.pendingWheelSteps &&
      (this.pendingWheelPoint?.x !== point?.x || this.pendingWheelPoint?.y !== point?.y)
    ) {
      // Independent scroll targets cannot share or cancel each other's batch.
      this.flushPending();
    }
    if (this.pendingWheelDelta * delta < 0) {
      this.cancelledScrolls += this.pendingWheelSteps;
      this.directionReversals++;
      this.pendingWheelDelta = 0;
      this.pendingWheelSteps = 0;
      this.pendingWheelPoint = null;
    }
    const time = this.now();
    if (!this.delivery && !this.pendingWheelSteps && time - this.lastWheel >= this.wheelIntervalMs) {
      this.lastWheel = time;
      this.send("wheel", { delta: this.clampWheel(delta), point });
    } else {
      this.coalescedScrolls++;
      this.pendingWheelDelta = this.clampWheel(this.pendingWheelDelta + delta);
      this.pendingWheelSteps++;
      this.pendingWheelPoint = point;
      if (!this.delivery && time - this.lastWheel >= this.wheelIntervalMs) this.flushPending();
      else this.arm(this.lastWheel + this.wheelIntervalMs - time);
    }
  }

  clampWheel(delta) {
    return Math.max(-this.maxWheelDelta, Math.min(this.maxWheelDelta, delta));
  }

  flushPending() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.pendingMove) {
      const point = this.pendingMove;
      this.pendingMove = null;
      this.lastMove = this.now();
      this.send("move", point);
    }
    if (this.pendingWheelSteps) {
      const delta = this.pendingWheelDelta;
      const point = this.pendingWheelPoint;
      this.pendingWheelDelta = 0;
      this.pendingWheelSteps = 0;
      this.pendingWheelPoint = null;
      this.lastWheel = this.now();
      this.send("wheel", { delta, point });
    }
  }

  async flush() {
    this.flushPending();
    await this.delivery;
  }

  async flushPointer() {
    if (this.pendingMove || this.pendingWheelPoint !== null) this.flushPending();
    // In-flight coordinate input can change focus too. Keyboard-only batches
    // remain queued and never hold up the next j/k classification.
    await this.pointerDelivery;
  }

  clear() {
    this.generation++;
    clearTimeout(this.timer);
    this.timer = null;
    this.pendingMove = null;
    this.pendingWheelDelta = 0;
    this.pendingWheelSteps = 0;
    this.pendingWheelPoint = null;
  }
}

export class TerminalReader {
  constructor(options, page, transport = new NativeTransport()) {
    this.options = options;
    this.page = page;
    this.transport = transport;
    this.protocol = options.protocol || graphicsProtocol();
    this.cellWidth = options["cell-width"] || 9;
    this.cellHeight = options["cell-height"] || 18;
    this.cellGeometryPriority = 0;
    this.isIterm = process.env.TERM_PROGRAM === "iTerm.app";
    this.size = terminalSize(...transport.dimensions(), this.cellWidth, this.cellHeight);
    this.bridge = new EditorBridge(options, page);
    this.queue = Promise.resolve();
    this.mouseDown = false;
    this.message = readerControls;
    this.stopped = false;
    this.ready = false;
    this.visible = true;
    this.frameHash = "";
    this.frameGeneration = 0;
    this.layoutGeneration = 0;
    this.clearBeforeFrame = false;
    this.outputAbort = new AbortController();
    this.metrics = frameMetrics(options);
    this.frameCount = 0;
    this.unchangedTotal = 0;
    this.captureInterval = 1000 / (options.fps || (this.protocol === "sixel" ? 2 : 5));
    this.captureBusy = false;
    this.capturePending = false;
    this.captureTimer = null;
    this.lastCaptureAt = 0;
    this.stopWatching = null;
    this.qualityController = new AdaptiveQualityController({ mode: options.quality ?? "adaptive" });
    this.lastPresentedDegraded = false;
    this.settleTimer = null;
    this.input = new InputCoalescer({
      schedule: (action) => this.enqueue(action),
      dispatch: async (kind, value) => {
        if (this.stopped) return;
        try {
          if (kind === "move") await this.page.mouse.move(value.x, value.y);
          else {
            if (value.point) await this.page.mouse.move(value.point.x, value.point.y);
            if (!this.stopped) await this.page.mouse.wheel(0, value.delta);
          }
        } catch (error) {
          if (!this.stopped) this.setMessage(error.message);
        }
      },
    });
  }

  burstInput() {
    if (this.stopped) return;
    this.qualityController.activate();
    // An idle capture may already be scheduled sooner than the burst interval.
    if (this.captureTimer) {
      clearTimeout(this.captureTimer);
      this.captureTimer = null;
      this.armCapture();
    }
    clearTimeout(this.settleTimer);
    const settle = () => {
      this.settleTimer = null;
      const remaining = this.qualityController.burstUntil - this.qualityController.now();
      if (remaining > 0) this.settleTimer = setTimeout(settle, remaining);
      else {
        // A timer armed with burst latency must yield to normal idle spacing.
        clearTimeout(this.captureTimer);
        this.captureTimer = null;
        if (this.lastPresentedDegraded && this.qualityController.quality === "sharp")
          this.requestCapture();
        else this.armCapture();
      }
    };
    this.settleTimer = setTimeout(settle, this.qualityController.burstHoldMs);
  }

  enqueue(action) {
    this.queue = this.queue
      .then(async () => {
        if (!this.stopped) await action();
      })
      .catch((error) => {
        if (!this.stopped) this.setMessage(error.message);
      });
    return this.queue;
  }

  builtinTransportReader() {
    // The two built-in transports submit only event and resize closures. Inspect
    // those immediately so interrupt keys can bypass blocked browser operations.
    const reader = this;
    return new Proxy(this, {
      get(target, property) {
        if (property === "enqueue") return (action) => Promise.resolve(action());
        if (property === "event") return (event) => {
          if (event.type === "key" && (event.value === "\x03" || event.value === "\x11")) {
            reader.stop();
            return Promise.resolve();
          }
          return reader.enqueue(() => reader.event(event));
        };
        if (property === "resize") return (...args) => reader.enqueue(() => reader.resize(...args));
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  transportReader() {
    // Other transports retain the public enqueue FIFO and Promise contract.
    if (this.transport?.open === NativeTransport.prototype.open ||
        this.transport?.open === EditorTransport.prototype.open)
      return this.builtinTransportReader();
    return this;
  }

  setMessage(message) {
    if (this.message === message) return;
    this.message = message;
    // The statusline is part of a frame even when browser pixels do not change.
    this.requestCapture();
  }

  requestCapture() {
    if (this.stopped || !this.ready) return;
    this.capturePending = true;
    this.armCapture();
  }

  armCapture() {
    if (
      this.stopped ||
      !this.ready ||
      !this.capturePending ||
      this.captureBusy ||
      this.captureTimer
    )
      return;
    // fps is the minimum spacing between captures, not a polling period.
    const controller = this.qualityController;
    const interval = controller.burst && controller.quality === "burst" && controller.presentEmaMs !== null
      ? Math.max(this.captureInterval, Math.min(Math.round(controller.presentEmaMs), 1000))
      : this.captureInterval;
    const wait = Math.max(0, this.lastCaptureAt + interval - Date.now());
    this.captureTimer = setTimeout(() => {
      this.captureTimer = null;
      this.capture().finally(() => {
        if (this.capturePending) this.armCapture();
      });
    }, wait);
  }

  async resize(layout) {
    if (this.stopped) return;
    await this.input.flush();
    if (this.stopped) return;
    this.frameGeneration++;
    if (layout) {
      this.cellWidth = layout.cellWidth;
      this.cellHeight = layout.cellHeight;
      this.layoutGeneration = layout.generation;
      this.visible = layout.visible;
    }
    this.size = terminalSize(
      ...(layout ? [layout.columns, layout.rows] : this.transport.dimensions()),
      this.cellWidth,
      this.cellHeight,
    );
    await this.page.setViewportSize({ width: this.size.width, height: this.size.height });
    this.frameHash = "";
    this.clearBeforeFrame = true;
    this.requestCapture();
  }

  async event(event) {
    if (this.stopped) return;
    if (event.type === "paste") {
      await this.input.flush();
      if (this.stopped) return;
      await this.page.keyboard.insertText(event.value);
      return;
    }
    if (event.type === "geometry") {
      await this.input.flush();
      if (this.stopped) return;
      // iTerm2's CSI14t reports the entire OS window, including other panes.
      // Its OSC cell report is in logical points, matching browser CSS pixels;
      // multiplying by the Retina backing scale would make text too small.
      if (event.kind === 4 && this.isIterm) return;
      const priority = event.kind === "iterm" ? 3 : event.kind === 6 ? 2 : 1;
      if (priority < this.cellGeometryPriority) return;
      const width =
        this.options["cell-width"] ||
        (event.kind === 4 ? event.width / this.size.columns : event.width);
      const height =
        this.options["cell-height"] ||
        (event.kind === 4 ? event.height / this.size.rows : event.height);
      if (
        Number.isFinite(width) &&
        Number.isFinite(height) &&
        width > 0 &&
        height > 0 &&
        width <= 200 &&
        height <= 400
      ) {
        this.cellWidth = width;
        this.cellHeight = height;
        this.cellGeometryPriority = priority;
        await this.resize();
      }
      return;
    }
    if (event.type === "mouse") {
      const point = mousePosition(event, this.size);
      if (event.button & 64) {
        if (point) {
          this.burstInput();
          await this.input.wheel(event.button & 1 ? 100 : -100, point);
        }
      } else if (event.button & 32 && !event.released) {
        if (this.mouseDown) this.burstInput();
        if (point) await this.input.move(point);
      } else {
        await this.input.flush();
        if (this.stopped) return;
        if (this.mouseDown && event.released) this.burstInput();
        if (point) await this.page.mouse.move(point.x, point.y);
        if (this.stopped) return;
        if (event.released) {
          if (this.mouseDown) await this.page.mouse.up();
          this.mouseDown = false;
        } else if (point && (event.button & 3) === 0 && !this.mouseDown) {
          await this.page.mouse.down();
          this.mouseDown = true;
        }
      }
      return;
    }
    const value = event.value;
    if (value === "\x03" || value === "\x11") {
      this.stop();
      return;
    }
    const scrollKey = value === "j" || value === "k";
    // Move and wheel batches are mutually exclusive. Pointer-affecting input
    // must land before focus classification, but keyboard-only scroll stays
    // queued so successive j/k presses can coalesce or cancel on reversal.
    if (scrollKey) await this.input.flushPointer();
    else await this.input.flush();
    if (this.stopped) return;
    const editable = await this.page.evaluate(() =>
      Boolean(
        document.activeElement?.matches(
          "input,textarea,[contenteditable='true'],[contenteditable='']",
        ),
      ),
    );
    if (this.stopped) return;
    if (!editable) {
      if (value === "q") {
        this.stop();
        return;
      }
      const action = { h: "highlight", s: "strike", u: "undo", X: "clear" }[value];
      if (action) {
        const accepted = await this.page.evaluate(
          (name) => window.flowReaderTerminal?.action(name),
          action,
        );
        this.setMessage(accepted ? readerControls : "Select text to use that action");
        return;
      }
      if (value === "g") {
        await this.bridge.source();
        this.setMessage("Source cursor synchronized");
        return;
      }
      if (scrollKey) {
        this.burstInput();
        await this.input.wheel(value === "j" ? 80 : -80, null);
        return;
      }
      if (value === "?") {
        this.setMessage(readerControls);
        return;
      }
    }
    await this.input.flush();
    if (this.stopped) return;
    const key = browserKey(value);
    if (key) await this.page.keyboard.press(key);
    else if (value.length && !value.startsWith("\x1b") && value.codePointAt(0) >= 32)
      await this.page.keyboard.insertText(value);
  }

  stop() {
    this.stopped = true;
    this.input.clear();
    clearTimeout(this.settleTimer);
    this.settleTimer = null;
    clearTimeout(this.captureTimer);
    this.captureTimer = null;
    this.capturePending = false;
    this.outputAbort.abort();
    this.resolveStop?.();
  }

  async capture() {
    if (this.stopped) return;
    if (!this.visible) {
      this.capturePending = false;
      return;
    }
    if (this.captureBusy) {
      this.capturePending = true;
      return;
    }
    this.captureBusy = true;
    this.capturePending = false;
    this.lastCaptureAt = Date.now();
    const controller = this.qualityController;
    const metric = {
      type: "frame",
      frame: ++this.frameCount,
      protocol: this.protocol,
      qualityMode: controller.mode,
      quality: controller.quality,
      burst: controller.burst,
      sharpRefresh: false,
    };
    try {
      let captured;
      await this.enqueue(async () => {
        await this.input.delivery;
        if (this.stopped) return;
        // Input ahead of this capture can activate or settle a burst.
        const quality = controller.quality;
        const sharpRefresh = quality === "sharp" && this.lastPresentedDegraded;
        Object.assign(metric, { quality, burst: controller.burst, sharpRefresh });
        const generation = this.frameGeneration;
        const screenshotStart = performance.now();
        const jpeg = this.protocol === "iterm2" && quality === "burst";
        const png = await this.page.screenshot(jpeg
          ? { type: "jpeg", quality: 60, scale: "css", timeout: 10000 }
          : { type: "png", scale: "css", timeout: 10000 });
        const screenshotMs = elapsed(screenshotStart);
        if (this.stopped) return;
        if (generation !== this.frameGeneration) {
          captured = { discarded: "generation", screenshotMs };
          return;
        }
        const hash = createHash("sha256").update(png).digest("hex");
        const unchanged = hash === this.frameHash;
        if (unchanged) this.unchangedTotal++;
        let image = null;
        let encodeMs = 0;
        if (!unchanged || sharpRefresh) {
          const encodeStart = performance.now();
          image =
            this.protocol === "sixel"
              ? sixelSequence(png, { quality })
              : pngSequence(png, this.size, this.protocol);
          encodeMs = elapsed(encodeStart);
        }
        captured = {
          hash,
          frameGeneration: generation,
          screenshotMs,
          encodeMs,
          unchanged,
          frame: {
            image,
            // SIXEL output remains unchanged until its synchronized-update
            // behavior is verified in a physical Windows Terminal.
            sync: this.protocol !== "sixel",
            size: this.size,
            status: this.message,
            generation: this.layoutGeneration,
            clear: this.clearBeforeFrame,
          },
        };
      });
      // Slow presentation must not block browser input, resize or cancellation.
      if (!captured) {
        metric.discarded = this.stopped ? "stopped" : "queue";
      } else if (captured.discarded) {
        Object.assign(metric, captured);
      } else if (!this.stopped) {
        metric.screenshotMs = captured.screenshotMs;
        metric.encodeMs = captured.encodeMs;
        metric.unchanged = captured.unchanged;
        const presentStart = performance.now();
        metric.bytes = Number(
          (await this.transport.present(captured.frame, this.outputAbort.signal)) || 0,
        );
        metric.presentMs = elapsed(presentStart);
        if (captured.frameGeneration === this.frameGeneration) {
          this.clearBeforeFrame = false;
          this.frameHash = captured.hash;
          if (captured.frame.image)
            this.lastPresentedDegraded = metric.quality === "burst" &&
              (this.protocol === "sixel" || this.protocol === "iterm2");
          controller.present(metric.presentMs);
          if (this.lastPresentedDegraded && controller.quality === "sharp") this.requestCapture();
        }
      }
    } catch (error) {
      if (!this.stopped) this.setMessage(error.message);
    } finally {
      this.captureBusy = false;
      metric.unchangedTotal = this.unchangedTotal;
      metric.presentEmaMs = controller.presentEmaMs;
      for (const key of ["coalescedMoves", "coalescedScrolls", "cancelledScrolls", "directionReversals"])
        metric[key] = this.input[key];
      this.metrics.record(metric);
      if (this.capturePending && !this.stopped) this.armCapture();
    }
  }

  async run() {
    const stopPromise = new Promise((resolve) => {
      this.resolveStop = resolve;
    });
    const timers = [];
    let close;
    let cursorBusy = false;
    let ownerBusy = false;
    try {
      close = await this.transport.open(this.transportReader());
      if (this.stopped) return;
      this.ready = true;
      // Browser changes are the capture signal; fps only bounds their frequency.
      this.stopWatching = await startScreencastSignals(this.page, () => this.requestCapture());
      await this.capture();
      if (this.options["editor-server"] || this.options["sync-file"])
        timers.push(
          setInterval(async () => {
            if (cursorBusy || this.mouseDown || this.stopped || !this.visible) return;
            cursorBusy = true;
            try {
              await this.bridge.cursor();
            } catch (error) {
              this.setMessage(error.message);
            } finally {
              cursorBusy = false;
            }
          }, 400),
        );
      if (this.options["parent-pid"] || this.options["control-file"])
        timers.push(
          setInterval(async () => {
            if (ownerBusy || this.stopped) return;
            ownerBusy = true;
            try {
              if (this.options["parent-pid"]) process.kill(this.options["parent-pid"], 0);
              if (this.options["control-file"]) await access(this.options["control-file"]);
            } catch {
              this.stop();
            } finally {
              ownerBusy = false;
            }
          }, 500),
        );
      await stopPromise;
    } finally {
      this.stop();
      for (const timer of timers) clearInterval(timer);
      await this.stopWatching?.();
      this.stopWatching = null;
      await close?.();
      await this.queue;
      await this.input.delivery;
      await this.metrics.close();
    }
  }
}
