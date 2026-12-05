import "../../../../reader-common/chrome/chrome.css";
import "./paged-chrome.css";
import { OutlineDrawer } from "../../../../reader-common/chrome/outline-drawer.js";
import { createOutlineList } from "../../../../reader-common/chrome/outline-list.js";
import { captureReferenceOrigin, restoreReferenceOrigin } from "../navigation/reference-navigation";

import { PagedFlow, flowIdentity, type FlowIdentity, type PagedPosition } from "./paged-flow";

interface Bookmark {
  title: string;
  level: number;
  identity?: string;
  position: { page_no: number; x: number; y: number };
}

export interface PagedChromeFrame {
  bookmarks: Bookmark[];
  pageFills: (string | null)[];
  flow?: FlowIdentity;
}

export function readPagedChromeFrame(raw: string): PagedChromeFrame | undefined {
  try {
    const value = JSON.parse(raw);
    if (!Array.isArray(value?.bookmarks) || !Array.isArray(value?.pageFills)) return;
    const pageFills = value.pageFills.map((fill: unknown) =>
      typeof fill === "string" && /^#[0-9a-f]{6}$/i.test(fill) ? fill : null,
    );
    const bookmarks = value.bookmarks
      .filter((item: Bookmark | null) => {
        if (
          !item ||
          typeof item.title !== "string" ||
          !Number.isSafeInteger(item.level) ||
          item.level <= 0 ||
          !item.position
        )
          return false;
        const { page_no, x, y } = item.position;
        return (
          Number.isSafeInteger(page_no) &&
          page_no > 0 &&
          page_no <= pageFills.length &&
          Number.isFinite(x) &&
          x >= 0 &&
          Number.isFinite(y) &&
          y >= 0
        );
      })
      .map(
        ({ title, level, position, identity }: Bookmark): Bookmark => ({
          title,
          level,
          position,
          identity: typeof identity === "string" && identity.length > 0 ? identity : undefined,
        }),
      );
    return { bookmarks, pageFills, flow: flowIdentity(value.flow) };
  } catch {
    return;
  }
}

export function pagedChromeColors(fill: string) {
  const coefficients = [0.2126, 0.7152, 0.0722];
  const luminance = coefficients.reduce((sum, coefficient, index) => {
    const channel = parseInt(fill.slice(1 + index * 2, 3 + index * 2), 16) / 255;
    const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    return sum + coefficient * linear;
  }, 0);
  // Black or white gives at least 4.58:1 for every opaque sRGB fill.
  const light = luminance >= Math.sqrt(0.0525) - 0.05;
  return {
    fill,
    ink: light ? "#000000" : "#ffffff",
    tint: light ? "#ffffff" : "#000000",
    opacity: Math.max((luminance + 0.05) / 0.05, 1.05 / (luminance + 0.05)) < 5 ? "100%" : "98%",
  };
}

export function mountPagedChrome() {
  // This marker is inserted by the registered preview proxy. Standalone, slide
  // and editor previews retain their existing controls and capabilities.
  const bridge = document.querySelector<HTMLScriptElement>("script[data-reader-preview-port]");
  if (!bridge) return;
  const root = document.documentElement;
  const scroller = document.getElementById("typst-container-main")!;
  const app = document.getElementById("typst-app")!;
  const korean = navigator.language.startsWith("ko");
  const template = document.querySelector<HTMLTemplateElement>("#paged-reader-chrome")!;
  const view = template.content.cloneNode(true) as DocumentFragment;
  const toolbar = view.querySelector<HTMLElement>(".reader-toolbar")!;
  const menu = view.querySelector<HTMLButtonElement>("#reader-menu")!;
  const dialog = view.querySelector<HTMLDialogElement>("#reader-navigation")!;
  const close = view.querySelector<HTMLButtonElement>("#reader-navigation-close")!;
  const list = view.querySelector<HTMLElement>("#reader-outline")!;
  const help = view.querySelector<HTMLButtonElement>("#paged-reader-help")!;
  const pages = view.querySelector<HTMLDetailsElement>("#paged-reader-pages")!;
  const pageSummary = pages.querySelector("summary")!;
  const pageControls = document.getElementById("typst-top-toolbar-end")!;
  const pageInput = pageControls.querySelector<HTMLInputElement>("#typst-page-selector")!;
  const pageTotal = pageControls.querySelector(".typst-page-number-indicator")!;
  const pageLabel = korean ? "현재 페이지" : "Current page";
  pageInput.setAttribute("aria-label", pageLabel);
  pageInput.inputMode = "numeric";
  pages.append(pageControls);
  for (const [id, label, position] of [
    ["typst-page-prev-selector", korean ? "이전 페이지" : "Previous page", "prepend"],
    ["typst-page-next-selector", korean ? "다음 페이지" : "Next page", "append"],
  ]) {
    const control = pageControls.querySelector<HTMLElement>(`#${id}`)!;
    control.setAttribute("role", "button");
    control.setAttribute("aria-label", label);
    control.tabIndex = 0;
    if (position === "prepend") pageControls.prepend(control);
    else pageControls.append(control);
    control.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      control.click();
    });
  }
  if (korean) {
    menu.setAttribute("aria-label", "목차 열기");
    list.setAttribute("aria-label", "문서 목차");
    dialog.querySelector("h2")!.textContent = "목차";
    close.setAttribute("aria-label", "목차 닫기");
  }
  root.toggleAttribute("data-paged-reader-chrome", true);
  scroller.parentElement!.before(toolbar);
  document.body.append(view);
  const rows = createOutlineList(list);
  let frame: PagedChromeFrame | undefined;
  let ready = false;
  let sampledPage = -1;
  let previousFill: string | undefined;
  let paintFrame = 0;
  let pageCount = 0;
  let currentPage = 0;
  let pageEdited = false;
  let pageSelection: { page: number; scrollTop: number } | undefined;
  const syncPageInput = () => {
    const value = String(currentPage);
    if (!pageEdited && pageInput.value !== value) pageInput.value = value;
  };
  const resetPageInput = () => {
    pageEdited = false;
    syncPageInput();
  };
  const closePages = () => {
    pages.open = false;
    resetPageInput();
  };

  const visibleTop = () =>
    Math.max(0, toolbar.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top);
  // Leave room for heading ink around the compiler anchor. Keep the inset in CSS
  // pixels so document zoom only scales the page-relative part of the jump.
  const readingY = () => visibleTop() + 24;
  const readViewport = () => captureReferenceOrigin(scroller, app, readingY());
  const sheet = (page: number) =>
    app.querySelector<SVGRectElement>(`.typst-page-inner[data-page-number="${page - 1}"]`);
  const dimensions = (page: number) => {
    const element = sheet(page);
    return {
      width: Number(element?.getAttribute("data-page-width")),
      height: Number(element?.getAttribute("data-page-height")),
    };
  };
  const validPosition = ({ page_no, x, y }: PagedPosition) => {
    const { width, height } = dimensions(page_no);
    return (
      ready &&
      Number.isSafeInteger(page_no) &&
      page_no > 0 &&
      width > 0 &&
      height > 0 &&
      x >= 0 &&
      y >= 0 &&
      x <= width &&
      y <= height
    );
  };
  const navigate = (destination: PagedPosition) => {
    if (!validPosition(destination)) return false;
    closePages();
    pageSelection = undefined;
    const { page_no, x, y } = destination;
    const { width, height } = dimensions(page_no);
    const moved = restoreReferenceOrigin(
      { page: page_no - 1, x: x / width, y: y / height, viewportY: readingY() },
      scroller,
      app,
    );
    if (moved) viewportChanged();
    return moved;
  };
  const viewportChanged = (selectedPage?: number) => {
    if (!pageCount) return;
    const index = captureReferenceOrigin(scroller, app, visibleTop())?.page;
    if (index === undefined) return;
    if (selectedPage !== undefined) {
      pageSelection = selectedPage === index + 1
        ? undefined
        : { page: selectedPage, scrollTop: scroller.scrollTop };
    }
    // Scroll bounds may leave the chosen page visible below the reading line.
    // Keep that selection until the viewport moves or the page stops being visible.
    if (pageSelection) {
      const rect = sheet(pageSelection.page)?.getBoundingClientRect();
      if (
        pageSelection.scrollTop !== scroller.scrollTop ||
        !rect?.height ||
        rect.bottom <= toolbar.getBoundingClientRect().bottom ||
        rect.top >= Math.min(scroller.getBoundingClientRect().bottom, window.innerHeight)
      ) {
        pageSelection = undefined;
      }
    }
    currentPage = pageSelection?.page ?? index + 1;
    syncPageInput();
    const indicator = `${currentPage} / ${pageCount}`;
    if (pageSummary.textContent !== indicator) pageSummary.textContent = indicator;
    if (!frame || !ready) return;
    if (index === sampledPage) return;
    sampledPage = index;
    applyFill(frame.pageFills[index] ?? undefined);
  };
  const applyFill = (fill?: string) => {
    if (fill === previousFill) return;
    previousFill = fill;
    if (fill) {
      const colors = pagedChromeColors(fill);
      root.style.setProperty("--paged-accepted-fill", colors.fill);
      root.style.setProperty("--paged-accepted-ink", colors.ink);
      root.style.setProperty("--paged-accepted-tint", colors.tint);
      root.style.setProperty("--paged-accepted-opacity", colors.opacity);
    } else {
      root.style.removeProperty("--paged-accepted-fill");
      root.style.removeProperty("--paged-accepted-ink");
      root.style.removeProperty("--paged-accepted-tint");
      root.style.removeProperty("--paged-accepted-opacity");
    }
  };
  let bookmarkGeneration = 0;
  let bookmarkTargets = new Map<string, Bookmark>();
  const currentBookmark = () => {
    const reading = readViewport();
    if (!reading) return null;
    let current = null;
    bookmarkTargets.forEach(({ position }, id) => {
      const page = position.page_no - 1;
      const { height } = dimensions(position.page_no);
      if (
        page < reading.page ||
        (page === reading.page && height > 0 && position.y <= reading.y * height)
      ) {
        current = id;
      }
    });
    return current;
  };
  const drawer = new OutlineDrawer(dialog, menu, {
    beforeOpen: () => {
      closePages();
      rows.reveal(currentBookmark());
    },
  });
  const flow = new PagedFlow(
    new URL("__reader_paged_flow__", bridge.src),
    toolbar.querySelector(".reader-toolbar-trailing")!,
    app,
    scroller,
    () => {
      closePages();
      if (drawer.target) drawer.close();
    },
    () => drawer.target || pages.open,
    {
      capture: readViewport,
      restore: (origin) => {
        if (origin) restoreReferenceOrigin(origin, scroller, app);
      },
    },
    () => {
      const origin = readViewport();
      if (!ready || !origin) return;
      const page_no = origin.page + 1;
      const { width, height } = dimensions(page_no);
      return { page_no, x: origin.x * width, y: origin.y * height };
    },
    validPosition,
    navigate,
  );
  const setOutlineAvailable = (available: boolean) => {
    const returnToHelp = !available && (drawer.target || document.activeElement === menu);
    menu.disabled = !available;
    if (!available && drawer.target) drawer.close();
    if (returnToHelp) help.focus({ preventScroll: true });
  };
  pages.hidden = true;
  const dismissPages = () => {
    if (!pages.open) return;
    closePages();
    pageSummary.focus({ preventScroll: true });
  };
  const selectPage = (page: number) => {
    if (!ready || !Number.isSafeInteger(page) || page < 1 || page > pageCount) return false;
    flow.cancelNavigation();
    const moved = restoreReferenceOrigin(
      { page: page - 1, x: 0, y: 0, viewportY: visibleTop() },
      scroller,
      app,
    );
    if (moved) {
      viewportChanged(page);
      resetPageInput();
    }
    return moved;
  };
  pages.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !pages.open || event.defaultPrevented) return;
    event.preventDefault();
    dismissPages();
  });
  pageInput.addEventListener("input", () => {
    pageEdited = true;
  });
  pages.addEventListener("toggle", () => {
    if (!pages.open) resetPageInput();
  });
  help.addEventListener("click", () => document.getElementById("typst-top-help-button")?.click());
  list.addEventListener("click", (event) => {
    const link = (event.target as Element).closest("a");
    if (!link) return;
    event.preventDefault();
    const bookmark = ready && bookmarkTargets.get(link.hash.slice(1));
    if (!bookmark) return;
    flow.cancelNavigation();
    if (navigate(bookmark.position)) drawer.close();
  });
  window.addEventListener("keydown", (event) => {
    if (
      event.key !== "o" ||
      event.repeat ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      flow.modal ||
      menu.disabled ||
      (event.target as Element)?.closest("input, select, textarea, [contenteditable]")
    )
      return;
    event.preventDefault();
    if (drawer.target) drawer.close();
    else {
      menu.focus({ preventScroll: true });
      drawer.open();
    }
  });
  const cancelFlowNavigation = () => flow.cancelNavigation();
  for (const name of ["wheel", "touchmove", "pointerdown"]) {
    scroller.addEventListener(name, cancelFlowNavigation, { passive: true });
  }
  scroller.addEventListener(
    "scroll",
    () => {
      cancelFlowNavigation();
      if (paintFrame) return;
      paintFrame = requestAnimationFrame(() => {
        paintFrame = 0;
        viewportChanged();
      });
    },
    { passive: true },
  );

  return {
    setThemeControl(select: HTMLSelectElement) {
      toolbar.querySelector(".reader-toolbar-trailing")!.prepend(select);
    },
    suspend() {
      closePages();
      pages.hidden = true;
      pageCount = 0;
      currentPage = 0;
      pageSelection = undefined;
      ready = false;
      setOutlineAvailable(false);
      flow.suspend();
    },
    pauseNavigation() {
      ready = false;
      flow.suspend();
    },
    get modal() {
      return drawer.target || flow.modal;
    },
    pages: {
      get current() {
        return currentPage;
      },
      focus() {
        if (pages.hidden) return;
        pages.open = true;
        pageInput.focus({ preventScroll: true });
        pageInput.select();
      },
      commit() {
        if (pageEdited && (!/^[0-9]+$/.test(pageInput.value) || !selectPage(Number(pageInput.value))))
          return;
        dismissPages();
      },
      dismiss: dismissPages,
      select: selectPage,
    },
    afterViewport() {
      if (!ready) return;
      pageCount = app.querySelectorAll(".typst-page-inner").length;
      pageTotal.textContent = String(pageCount);
      pageInput.style.setProperty("--page-length-digits", String(String(pageCount).length));
      pages.hidden = !pageCount;
      viewportChanged();
    },
    flowResponse: (raw: string) => flow.receive(raw),
    suspendFlow: () => flow.suspend(),
    cancelFlowNavigation,
    accept(next: PagedChromeFrame | undefined, send: (message: string) => void) {
      if (next?.pageFills.length !== app.querySelectorAll(".typst-page-inner").length) {
        next = undefined;
      }
      if (next !== frame) {
        frame = next;
        bookmarkGeneration++;
        bookmarkTargets = new Map(
          frame?.bookmarks.map((bookmark, index) => [
            `bookmark-${bookmarkGeneration}-${index}`,
            bookmark,
          ]),
        );
        rows.index(
          {
            outline: Array.from(bookmarkTargets, ([id, { title, level, identity }]) => ({
              id,
              title,
              level,
              identity,
            })),
          },
          { reconcile: true },
        );
      }
      ready = true;
      setOutlineAvailable(Boolean(next?.bookmarks.length));
      if (drawer.target) {
        rows.markCurrent(currentBookmark());
        if (!dialog.contains(document.activeElement)) close.focus({ preventScroll: true });
      }
      flow.accept(next?.flow, send);
      sampledPage = -1;
      if (!next) applyFill();
    },
  };
}

export type PagedChrome = NonNullable<ReturnType<typeof mountPagedChrome>>;
