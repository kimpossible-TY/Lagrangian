type Socket = Pick<WebSocket, "readyState" | "binaryType" | "send" | "close" | "addEventListener">;

/** Recover suspended viewers without closing a healthy socket or polling in the background. */
export class PreviewConnection {
  private socket?: Socket;
  private timer?: ReturnType<typeof setTimeout>;
  private watchdog?: ReturnType<typeof setTimeout>;
  private probing = false;
  private probeSentAt?: number;
  private rttMs?: number;
  private pingSupported = false;
  private paused = false;
  private offline = false;
  private disposed = false;
  private failures = 0;
  private visibility = () => (this.page.hidden ? this.pause() : this.resume());
  private hide = () => this.pause();
  private show = () => this.resume();
  private online = () => {
    const wasOffline = this.offline;
    this.offline = false;
    // Older engines cannot answer probes. An explicit network loss still
    // invalidates their apparently-open transport, without sending new commands.
    if (wasOffline && this.socket?.readyState === 1 && !this.pingSupported) {
      this.fail(this.socket, true);
    } else {
      this.resume();
    }
  };
  private wentOffline = () => {
    this.offline = true;
    this.clearTimer();
  };

  constructor(
    private url: string,
    private callbacks: {
      opened: (socket: Socket) => void;
      message: (data: ArrayBuffer, socket: Socket) => void;
      disconnected: () => void;
    },
    private page: Pick<Document, "hidden" | "addEventListener" | "removeEventListener"> = document,
    private lifecycle: Pick<Window, "addEventListener" | "removeEventListener"> = window,
    private createSocket: (url: string) => Socket = (url) => new WebSocket(url),
    network: Pick<Navigator, "onLine"> = navigator,
  ) {
    this.paused = page.hidden;
    this.offline = network.onLine === false;
    page.addEventListener("visibilitychange", this.visibility);
    lifecycle.addEventListener("pagehide", this.hide);
    lifecycle.addEventListener("pageshow", this.show);
    lifecycle.addEventListener("online", this.online);
    lifecycle.addEventListener("offline", this.wentOffline);
    if (!this.paused) this.connect();
  }

  supportPing() {
    this.pingSupported = true;
  }

  get rttEstimateMs(): number | undefined {
    return this.rttMs;
  }

  notifyActivity() {
    const socket = this.socket;
    if (this.disposed || this.paused || this.page.hidden || this.offline || !this.pingSupported ||
        socket?.readyState !== 1 || this.probing || this.watchdog !== undefined) return;
    const delay = this.rttMs === undefined ? 1500 : Math.min(4000, Math.max(1500, Math.round(3 * this.rttMs)));
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined;
      if (!this.disposed && !this.paused && !this.page.hidden && !this.offline &&
          this.pingSupported && this.socket === socket && socket.readyState === 1 && !this.probing) {
        this.probe(socket);
      }
    }, delay);
  }

  private clearWatchdog() {
    clearTimeout(this.watchdog);
    this.watchdog = undefined;
  }

  private clearTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.probing = false;
    this.probeSentAt = undefined;
    this.clearWatchdog();
  }

  private probe(socket: Socket) {
    this.clearTimer();
    this.probing = true;
    this.probeSentAt = Date.now();
    this.timer = setTimeout(() => this.fail(socket, true), 3000);
    try {
      socket.send("ping");
    } catch {
      this.fail(socket, true);
    }
  }

  private pause() {
    this.paused = true;
    this.clearTimer();
  }

  private resume() {
    if (this.disposed || this.page.hidden || this.offline) return;
    this.paused = false;
    const socket = this.socket;
    if (!socket) {
      this.clearTimer();
      this.connect();
    } else if (socket.readyState === 1) {
      if (!this.pingSupported || this.probing) return;
      // Only upgraded servers accept this application-level ping. A probe is
      // sent once on foreground entry, never on a periodic background timer.
      this.probe(socket);
    } else if (socket.readyState === 0) {
      if (this.timer === undefined) this.watchOpening(socket);
    } else {
      this.fail(socket, true);
    }
  }

  private watchOpening(socket: Socket) {
    this.timer = setTimeout(() => this.fail(socket), 10000);
  }

  private connect() {
    if (this.disposed || this.paused || this.offline || this.socket) return;
    this.clearTimer();
    this.rttMs = undefined;
    let socket: Socket;
    try {
      socket = this.createSocket(this.url);
    } catch {
      this.callbacks.disconnected();
      this.retry();
      return;
    }
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    this.pingSupported = false;
    this.watchOpening(socket);
    const current = () => !this.disposed && this.socket === socket;
    socket.addEventListener("open", () => {
      if (!current()) return;
      this.clearTimer();
      this.failures = 0;
      this.callbacks.opened(socket);
    });
    socket.addEventListener("message", (event) => {
      if (!current()) return;
      this.clearWatchdog();
      if (this.probing && this.probeSentAt !== undefined) {
        const sample = Math.max(0, Date.now() - this.probeSentAt);
        this.rttMs = this.rttMs === undefined ? sample : 0.35 * sample + 0.65 * this.rttMs;
        this.clearTimer();
      }
      this.callbacks.message((event as MessageEvent).data, socket);
    });
    socket.addEventListener("close", () => {
      if (current()) this.fail(socket);
    });
    socket.addEventListener("error", () => {
      if (current()) this.fail(socket);
    });
  }

  private fail(socket: Socket, immediate = false) {
    if (this.disposed || this.socket !== socket) return;
    this.socket = undefined;
    this.clearTimer();
    try {
      socket.close();
    } catch {
      // Some browsers reject close() while the handshake is still pending.
    }
    this.callbacks.disconnected();
    if (immediate && !this.paused) this.connect();
    else this.retry();
  }

  private retry() {
    if (this.disposed || this.paused || this.offline) return;
    const delay = Math.min(1000 * 2 ** this.failures++, 10000);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  dispose() {
    this.disposed = true;
    this.clearTimer();
    this.page.removeEventListener("visibilitychange", this.visibility);
    this.lifecycle.removeEventListener("pagehide", this.hide);
    this.lifecycle.removeEventListener("pageshow", this.show);
    this.lifecycle.removeEventListener("online", this.online);
    this.lifecycle.removeEventListener("offline", this.wentOffline);
    try {
      this.socket?.close();
    } catch {
      // Disposal also covers an unfinished browser handshake.
    }
    this.socket = undefined;
  }
}
