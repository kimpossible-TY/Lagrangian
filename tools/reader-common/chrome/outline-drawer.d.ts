export class OutlineDrawer {
  constructor(
    dialog: HTMLDialogElement,
    trigger: HTMLButtonElement,
    options?: { reducedMotion?: MediaQueryList; beforeOpen?: () => void; onVisible?: () => void },
  );
  target: boolean;
  open(): void;
  close(): void;
}
