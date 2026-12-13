export function createOutlineList(outline, setLanguage = () => {}) {
  function index(nextManifest, { reconcile = false } = {}) {
    const focused =
      reconcile && outline.contains(document.activeElement) ? document.activeElement : null;
    const existing = new Map();
    if (reconcile) {
      for (const link of outline.querySelectorAll("a")) {
        const identity = link.dataset.outlineIdentity;
        if (identity !== undefined) existing.set(identity, link);
      }
    } else outline.replaceChildren();
    const rootLevel = nextManifest.outline.reduce(
      (level, node) => Math.min(level, node.level),
      Infinity,
    );
    const counts = new Map();
    for (const { identity } of nextManifest.outline) {
      if (identity !== undefined) counts.set(identity, (counts.get(identity) ?? 0) + 1);
    }
    const occurrences = new Map();
    const ordered = nextManifest.outline.map((node) => {
      const identity = counts.get(node.identity) === 1 ? node.identity : undefined;
      const link = existing.get(identity) ?? document.createElement("a");
      existing.delete(identity);
      link.href = `#${encodeURIComponent(node.id)}`;
      if (link.textContent !== node.title) link.textContent = node.title;
      link.dataset.level = node.level;
      if (identity !== undefined) link.dataset.outlineIdentity = identity;
      if (!reconcile) {
        // HTML reading intents use this fallback when regenerated section IDs change.
        const key = JSON.stringify([node.level, node.title]);
        const occurrence = occurrences.get(key) ?? 0;
        occurrences.set(key, occurrence + 1);
        link.dataset.outlineTitle = node.title;
        link.dataset.outlineOccurrence = occurrence;
      }
      link.style.setProperty("--outline-depth", node.level - rootLevel);
      setLanguage(link, nextManifest.language ?? "");
      return link;
    });
    if (!reconcile) {
      for (const link of ordered) outline.append(link);
      return;
    }
    const retained = new Set(ordered);
    for (const link of Array.from(outline.children)) {
      if (!retained.has(link)) link.remove();
    }
    let cursor = outline.firstElementChild;
    for (const link of ordered) {
      if (link === cursor) cursor = cursor.nextElementSibling;
      else outline.insertBefore(link, cursor);
    }
    if (focused && outline.contains(focused) && document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
  }

  function markCurrent(current) {
    let selected = null;
    for (const link of outline.querySelectorAll("a")) {
      if (decodeURIComponent(link.hash.slice(1)) === current) {
        link.setAttribute("aria-current", "location");
        selected = link;
      } else link.removeAttribute("aria-current");
    }
    return selected;
  }

  function reveal(current, focus = true) {
    const selected = markCurrent(current);
    if (selected) {
      if (focus) selected.focus({ preventScroll: true });
      const list = outline.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      outline.scrollTop += item.top - list.top - (list.height - item.height) / 2;
    }
  }

  return { index, markCurrent, reveal };
}
