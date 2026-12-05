import "../../../../reader-common/flow/flow.css";
import { FlowDrawer, type FlowPositionIndex } from "../../../../reader-common/flow/drawer.js";
import { mountFlowView } from "../../../../reader-common/flow/view.js";
import { requestReaderBody } from "../../../../reader-common/session/activity.js";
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

// FlowRequest::parse limits the UTF-8 JSON after the command prefix.
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_REQUEST_TARGETS = 256;
const utf8 = new TextEncoder();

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
    private scroller: HTMLElement,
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
    this.cancelNavigation();
    clearTimeout(this.poll);
    this.targets.clear();
    this.token = undefined;
    this.drawer.suspend();
  }

  cancelNavigation() {
    this.jump?.abort();
    this.jump = undefined;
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

  private async resolve(connection: Connection, targets: Target[], signal: AbortSignal) {
    const { frame, proof } = connection.identity;
    const encoded = targets.map((target) => {
      const json = JSON.stringify(target);
      return { json, bytes: utf8.encode(json).length };
    });
    const positions: (PagedPosition | undefined)[] = [];
    while (positions.length < encoded.length) {
      if (signal.aborted || this.connection !== connection || this.pending) return;
      const request = ++this.request;
      const prefix = `${JSON.stringify({ request, frame, proof }).slice(0, -1)},"targets":[`;
      let bytes = utf8.encode(prefix).length + 2; // Closing array and object.
      const batch: string[] = [];
      for (const target of encoded.slice(positions.length, positions.length + MAX_REQUEST_TARGETS)) {
        bytes += target.bytes + (batch.length ? 1 : 0);
        if (bytes > MAX_REQUEST_BYTES) break;
        batch.push(target.json);
      }
      if (!batch.length) return;
      const reply = await this.resolveBatch(
        connection, request, `${prefix}${batch.join(",")}]}`, batch.length, signal,
      );
      if (!reply) return;
      positions.push(...reply);
    }
    return positions;
  }

  private resolveBatch(
    connection: Connection,
    request: number,
    body: string,
    count: number,
    signal: AbortSignal,
  ) {
    return new Promise<(PagedPosition | undefined)[] | undefined>((done) => {
      const finish = (positions?: (PagedPosition | undefined)[]) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
        this.pending = undefined;
        done(positions?.length === count ? positions : undefined);
      };
      const cancel = () => finish();
      const timeout = setTimeout(cancel, 4000);
      this.pending = { request, identity: connection.identity, finish };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        connection.send(`paged-flow ${body}`);
      } catch {
        finish();
      }
    });
  }

  private async fetch(connection: Connection, signal: AbortSignal): Promise<Payload | undefined> {
    const url = new URL(this.url);
    url.search = `proof=${connection.identity.proof}`;
    const value = await requestReaderBody<Payload>(
      (signal) => fetch(url, { signal, cache: "no-store", redirect: "error" }),
      { signal, timeout: 5000, onHttpError: () => undefined },
    );
    if (
      value?.available &&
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
      this.cancelNavigation();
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
    this.cancelNavigation();
    const jump = (this.jump = new AbortController());
    const signal = AbortSignal.any([jump.signal, connection.abort.signal]);
    const { scrollTop, scrollLeft } = this.scroller;
    const current = () =>
      !signal.aborted && this.connection === connection && this.token === token &&
      this.scroller.scrollTop === scrollTop && this.scroller.scrollLeft === scrollLeft;
    const verifyToken = async () => {
      const payload = await this.fetch(connection, signal).catch(() => undefined);
      if (!current()) return false;
      if (payload?.flowToken === token) return true;
      this.targets.clear();
      this.token = undefined;
      this.drawer.clear();
      return false;
    };
    try {
      if (!(await verifyToken()) || !current()) return false;
      const [position] = (await this.resolve(connection, [target.query], signal)) ?? [];
      if (!current() || !position || compare(position, target.position) !== 0) return false;
      return (
        (await verifyToken()) && current() && this.validPosition(position) && this.navigate(position)
      );
    } finally {
      if (this.jump === jump) this.jump = undefined;
    }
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
