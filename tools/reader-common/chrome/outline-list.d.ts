export interface OutlineRow {
  id: string;
  title: string;
  level: number;
  identity?: string;
}
export function createOutlineList(
  outline: HTMLElement,
  setLanguage?: (element: HTMLAnchorElement, language: string) => void,
): {
  index(
    manifest: { outline: OutlineRow[]; language?: string },
    options?: { reconcile?: boolean },
  ): void;
  markCurrent(id: string | null): HTMLAnchorElement | null;
  reveal(id: string | null, focus?: boolean): void;
};
