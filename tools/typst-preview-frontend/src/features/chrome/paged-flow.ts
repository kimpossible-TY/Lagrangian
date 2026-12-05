import "../../../../reader-common/flow/flow.css";
import { FlowDrawer, type FlowPositionIndex } from "../../../../reader-common/flow/drawer.js";
import { mountFlowView } from "../../../../reader-common/flow/view.js";
import type { ReferenceOrigin } from "../navigation/reference-navigation";

export interface FlowIdentity {
  frame: string;
  proof: string;
}

export function flowIdentity(value: unknown): FlowIdentity | undefined {
  const candidate = value as Partial<FlowIdentity> | null;
  if (
    typeof candidate?.frame === "string" &&
    /^\d{1,20}$/.test(candidate.frame) &&
    typeof candidate.proof === "string" &&
    /^v1:[a-f0-9]{32}$/.test(candidate.proof)
  )
    return { frame: candidate.frame, proof: candidate.proof };
}

export interface PagedPosition {
  page_no: number;
  x: number;
  y: number;
}

interface Target {
  file: string;
  lines: [number, number];
  label?: string;
  sourceProof?: string;
}

interface Node {
  target: Target | null;
  children: Node[];
}

interface Section {
  target: Target | null;
  nodes: Node[];
}

interface Payload {
  available: true;
  flowToken: string;
  proof: string;
  files: { sections: Section[] }[];
}

interface FingerprintedTarget {
  query: Target;
  position: PagedPosition;
}

interface Connection {
  identity: FlowIdentity;
  send(message: string): void;
  abort: AbortController;
}

interface Pending {
  request: number;
  identity: FlowIdentity;
  finish: (positions?: (PagedPosition | undefined)[]) => void;
}

const compare = (a: PagedPosition, b: PagedPosition) =>
  a.page_no - b.page_no || a.y - b.y || a.x - b.x;

export class PagedFlow {
  private drawer: FlowDrawer<ReferenceOrigin | undefined>;
  private connection?: Connection;
  private pending?: Pending;
  private targets = new Map<string, FingerprintedTarget>();
  private token?: string;
  private request = 0;
  private poll?: ReturnType<typeof setTimeout>;
  private jump?: AbortController;

  constructor(
    private url: URL,
    slot: Element,
    app: HTMLElement,
    scroller: HTMLElement,
    closeNavigation: () => void,
    otherOverlayOpen: () => boolean,
    readingPosition: {
      capture(): ReferenceOrigin | undefined;
      restore(origin: ReferenceOrigin | undefined): void;
    },
    private readingPoint: () => PagedPosition | undefined,
    private validPosition: (position: PagedPosition) => boolean,
    private navigate: (position: PagedPosition) => boolean,
  ) {
    mountFlowView(document, slot);
    this.drawer = new FlowDrawer({
      article: app,
      scrollTarget: scroller,
      readingPosition,
      closeNavigation,
      otherOverlayOpen,
      observe: (index) => this.observe(index),
      navigateAnchor: (key) => this.activate(key),
      confirmNavigation: true,
    });
  }

  get modal() {
    return this.drawer.modal;
  }

  suspend() {
    this.connection?.abort.abort();
    this.connection = undefined;
    this.jump?.abort();
    clearTimeout(this.poll);
    this.targets.clear();
    this.token = undefined;
    this.drawer.suspend();
  }

  accept(identity: FlowIdentity | undefined, send: (message: string) => void) {
    this.suspend();
    if (!identity) {
      this.drawer.clear();
      return;
    }
    const connection = { identity, send, abort: new AbortController() };
    this.connection = connection;
    void this.refresh(connection);
  }

  receive(raw: string) {
    const pending = this.pending;
    if (!pending) return;
    try {
      const value = JSON.parse(raw);
      if (
        value.request !== pending.request ||
        value.frame !== pending.identity.frame ||
        value.proof !== pending.identity.proof
      )
        return;
      pending.finish(
        Array.isArray(value.results)
          ? value.results.map((result: { status: string; position?: PagedPosition } | null) => {
              const destination = result?.position;
              return result?.status === "mapped" && destination && this.validPosition(destination)
                ? destination
                : undefined;
            })
          : undefined,
      );
    } catch {
      pending.finish();
    }
  }

  private resolve(connection: Connection, targets: Target[], signal: AbortSignal) {
    if (!targets.length) return Promise.resolve([]);
    if (signal.aborted || this.pending) return Promise.resolve(undefined);
    const { frame, proof } = connection.identity;
    const request = ++this.request;
    return new Promise<(PagedPosition | undefined)[] | undefined>((done) => {
      const finish = (positions?: (PagedPosition | undefined)[]) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
        this.pending = undefined;
        done(positions?.length === targets.length ? positions : undefined);
      };
      const cancel = () => finish();
      const timeout = setTimeout(cancel, 4000);
      this.pending = { request, identity: connection.identity, finish };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        connection.send(`paged-flow ${JSON.stringify({ request, frame, proof, targets })}`);
      } catch {
        finish();
      }
    });
  }

  private async fetch(connection: Connection, signal: AbortSignal): Promise<Payload | undefined> {
    const url = new URL(this.url);
    url.search = `proof=${connection.identity.proof}`;
    const response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      cache: "no-store",
      redirect: "error",
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return;
    }
    const value: Payload = await response.json();
    if (
      value.available &&
      value.proof === connection.identity.proof &&
      /^[a-f0-9]{16}$/.test(value.flowToken) &&
      Array.isArray(value.files)
    )
      return value;
  }

  private async refresh(connection: Connection) {
    const { signal } = connection.abort;
    try {
      const payload = await this.fetch(connection, signal);
      if (signal.aborted || (payload?.flowToken === this.token && this.token !== undefined)) return;
      this.jump?.abort();
      this.drawer.suspend();
      this.targets.clear();
      this.token = undefined;
      if (!payload) {
        this.drawer.clear();
        return;
      }
      const records: (Node | Section)[] = [];
      const visit = (node: Node) => {
        if (node.target) records.push(node);
        node.children.forEach(visit);
      };
      for (const file of payload.files) {
        for (const section of file.sections) {
          if (section.target) records.push(section);
          section.nodes.forEach(visit);
        }
      }
      const queries = records.map((record) => record.target!);
      const positions = await this.resolve(connection, queries, signal);
      if (signal.aborted || !positions) return;
      const verified = await this.fetch(connection, signal);
      if (signal.aborted || verified?.flowToken !== payload.flowToken) return;
      records.forEach((record, i) => {
        const position = positions[i];
        const key = String(i);
        // The drawer/controller treats target keys as opaque navigation handles.
        Object.assign(record, { target: position ? key : null });
        if (position) this.targets.set(key, { query: queries[i], position });
      });
      if (!this.targets.size) {
        this.drawer.clear();
        return;
      }
      this.token = payload.flowToken;
      this.drawer.present({ ...payload, sourceMapStatus: "ready" });
    } catch {
      if (!signal.aborted) {
        this.token = undefined;
        this.targets.clear();
        this.drawer.clear();
      }
    } finally {
      if (!signal.aborted) this.poll = setTimeout(() => void this.refresh(connection), 2000);
    }
  }

  private async activate(key: string) {
    const connection = this.connection;
    const target = this.targets.get(key);
    const token = this.token;
    if (!connection || !target || !token) return false;
    this.jump?.abort();
    const jump = (this.jump = new AbortController());
    const signal = AbortSignal.any([jump.signal, connection.abort.signal]);
    const current = () => !signal.aborted && this.connection === connection && this.token === token;
    const verifyToken = async () => {
      const payload = await this.fetch(connection, signal).catch(() => undefined);
      if (!current()) return false;
      if (payload?.flowToken === token) return true;
      this.targets.clear();
      this.token = undefined;
      this.drawer.clear();
      return false;
    };
    if (!(await verifyToken()) || !current()) return false;
    const [position] = (await this.resolve(connection, [target.query], signal)) ?? [];
    if (!current() || !position || compare(position, target.position) !== 0) {
      return false;
    }
    return (
      (await verifyToken()) && current() && this.validPosition(position) && this.navigate(position)
    );
  }

  private observe(index: FlowPositionIndex) {
    const point = this.readingPoint();
    if (!point) return { id: null };
    const passed = (position: PagedPosition) =>
      position.page_no < point.page_no ||
      (position.page_no === point.page_no && position.y <= point.y + 0.5);
    let section: { id: string; position: PagedPosition } | undefined;
    for (const [id, { target: key }] of index.sectionById) {
      const target = key && this.targets.get(key);
      if (
        target &&
        passed(target.position) &&
        (!section || compare(target.position, section.position) > 0)
      )
        section = { id, position: target.position };
    }
    let result: { id: string; position: PagedPosition; size: number } | undefined;
    for (const [id, node] of index.nodeById) {
      const target = node.target && this.targets.get(node.target);
      if (!target || !passed(target.position)) continue;
      // A proven new subsection supersedes positions from the preceding one.
      if (section && compare(target.position, section.position) < 0) continue;
      const size = node.lines[1] - node.lines[0];
      const order = result ? compare(target.position, result.position) : 1;
      if (!result || order > 0 || (order === 0 && size < result.size))
        result = { id, position: target.position, size };
    }
    return { id: result?.id ?? null, sectionId: result ? undefined : section?.id };
  }
}
