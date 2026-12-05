export interface OutlineRow {
  id: string;
  title: string;
  level: number;
}
export function createOutlineList(
  outline: HTMLElement,
  setLanguage?: (element: HTMLAnchorElement, language: string) => void,
): {
  index(manifest: { outline: OutlineRow[]; language?: string }): void;
  reveal(id: string | null, focus?: boolean): void;
};
