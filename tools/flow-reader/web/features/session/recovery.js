/** Accepted HTML identity is independent of a service's process lifetime. */
export function sameSnapshot(left, right) {
  return Boolean(
    left && right && left.documentID === right.documentID && left.revision === right.revision,
  );
}

export function sameSession(left, right) {
  return (
    sameSnapshot(left, right) &&
    left.service?.pid === right.service?.pid &&
    left.service?.startedAt === right.service?.startedAt
  );
}

/** One visible, online HTTP polling lifetime; wake supersedes hung/obsolete work. */
export class ReaderRecovery {
  constructor({
    refresh,
    disconnected,
    resumed = () => {},
    eventsPath,
    EventSource: Events,
    window: view = window,
    document: page = document,
    navigator: network = navigator,
    schedule = (action, delay) => setTimeout(action, delay),
    cancel = (timer) => clearTimeout(timer),
  }) {
    Object.assign(this, { refresh, disconnected, resumed, view, page, network, schedule, cancel });
    this.eventsPath = eventsPath;
    this.Events = Events ?? view.EventSource ?? globalThis.EventSource;
    this.eventsFailures = 0;
    this.eventsRetryAt = 0;
    this.failures = 0;
    this.generation = 0;
    this.listeners = [];
    const listen = (target, event, handler) => {
      target.addEventListener(event, handler);
      this.listeners.push(() => target.removeEventListener(event, handler));
    };
    listen(view, "online", () => this.wake());
    listen(view, "offline", () => {
      this.pause();
      this.disconnected();
    });
    listen(view, "pagehide", () => {
      this.suspended = true;
      this.pause();
    });
    listen(view, "pageshow", () => {
      this.suspended = false;
      this.wake();
    });
    listen(page, "visibilitychange", () => (this.available() ? this.wake() : this.pause()));
  }

  available() {
    return !this.disposed && !this.suspended && this.network.onLine !== false && !this.page.hidden;
  }

  pause() {
    this.closeEvents();
    this.pushedState = undefined;
    this.generation++;
    this.cancel(this.timer);
    this.controller?.abort();
    this.controller = null;
    this.requested = false;
    this.retrying = false;
  }

  wake() {
    if (this.disposed) return;
    this.pause();
    this.failures = 0;
    this.eventsRetryAt = 0;
    this.eventsFailures = 0;
    if (!this.available()) return;
    this.resumed();
    this.request();
  }

  closeEvents() {
    const source = this.events;
    this.events = null;
    this.eventsOpen = false;
    source?.close();
  }

  failEvents() {
    this.closeEvents();
    this.eventsFailures++;
    this.eventsRetryAt = Date.now() + Math.min(30000, 3000 * 2 ** Math.min(this.eventsFailures, 4));
    this.request();
  }

  rotateEvents() {
    this.closeEvents();
    this.eventsFailures = 0;
    this.eventsRetryAt = 0;
    this.connectEvents();
  }

  connectEvents() {
    if (
      !this.available() ||
      !this.eventsPath ||
      !this.Events ||
      this.events ||
      Date.now() < this.eventsRetryAt
    )
      return;
    try {
      const source = (this.events = new this.Events(this.eventsPath));
      source.onopen = () => {
        if (this.events !== source || !this.available()) return;
        this.eventsOpen = true;
        this.eventsFailures = 0;
        this.eventsRetryAt = 0;
        if (!this.requested && !this.retrying) this.cancel(this.timer);
      };
      source.addEventListener?.("rotate", () => {
        if (this.events === source && this.available()) this.rotateEvents();
      });
      source.onmessage = (event) => {
        if (this.events !== source || !this.available()) return;
        try {
          const state = JSON.parse(event.data);
          if (!state || typeof state !== "object" || Array.isArray(state)) return;
          this.pushedState = state;
        } catch {
          return;
        }
        if (this.controller) this.requested = true;
        else {
          this.cancel(this.timer);
          void this.run();
        }
      };
      source.onerror = () => {
        if (this.events === source) this.failEvents();
      };
    } catch {
      this.failEvents();
    }
  }

  request() {
    if (!this.available()) return;
    if (this.controller) {
      this.requested = true;
      return;
    }
    this.cancel(this.timer);
    this.timer = this.schedule(() => this.run(), 0);
  }

  async run() {
    if (!this.available() || this.controller) return;
    if (!this.eventsFailures) this.connectEvents();
    const pushedState = this.pushedState;
    this.pushedState = undefined;
    const controller = (this.controller = new AbortController());
    const generation = this.generation;
    const current = () => generation === this.generation && this.available();
    this.requested = false;
    try {
      const result = await this.refresh(controller.signal, current, pushedState);
      if (current()) {
        this.retrying = result?.retry === true;
        if (this.retrying) this.failures++;
        else this.failures = 0;
        this.connectEvents();
      }
    } catch {
      if (current()) {
        if (this.events) this.failEvents();
        this.failures++;
        this.disconnected();
      }
    } finally {
      if (current()) {
        this.controller = null;
        this.cancel(this.timer);
        if (!this.eventsOpen || this.requested || this.retrying) {
          const delay = this.requested
            ? 0
            : Math.min(30000, 3000 * 2 ** Math.min(this.failures, 4));
          this.timer = this.schedule(() => this.run(), delay);
        }
      }
    }
  }

  dispose() {
    this.disposed = true;
    this.pause();
    for (const remove of this.listeners) remove();
  }
}
