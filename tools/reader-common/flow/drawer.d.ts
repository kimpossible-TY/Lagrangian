export interface FlowPositionNode {
  target: string | null;
  sectionIndexId: string;
  lines: [number, number];
}

export interface FlowPositionIndex {
  nodeById: Map<string, FlowPositionNode>;
  sectionById: Map<string, { target: string | null }>;
}

export class FlowDrawer<Anchor> {
  constructor(options: {
    article: HTMLElement;
    scrollTarget: HTMLElement;
    navigateAnchor: (target: string) => Promise<boolean>;
    readingPosition: { capture(): Anchor; restore(anchor: Anchor): void };
    closeNavigation: () => void;
    otherOverlayOpen: () => boolean;
    observe: (index: FlowPositionIndex) => { id: string | null; sectionId?: string };
    confirmNavigation: boolean;
  });
  readonly modal: boolean;
  clear(): void;
  suspend(): void;
  present(payload: unknown): void;
  dispose(): void;
}

export function requestFlowJson<T>(
  request: (signal: AbortSignal) => Promise<Response>,
  options: { signal: AbortSignal; timeout: number; onHttpError: (status: number) => T | undefined },
): Promise<T | undefined>;
