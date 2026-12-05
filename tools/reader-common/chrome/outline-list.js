export function createOutlineList(outline, setLanguage = () => {}) {
  function index(nextManifest) {
    outline.replaceChildren();
    const rootLevel = nextManifest.outline.reduce(
      (level, node) => Math.min(level, node.level),
      Infinity,
    );
    const occurrences = new Map();
    for (const node of nextManifest.outline) {
      const link = document.createElement("a");
      link.href = `#${encodeURIComponent(node.id)}`;
      link.textContent = node.title;
      link.dataset.level = node.level;
      link.dataset.outlineTitle = node.title;
      const key = JSON.stringify([node.level, node.title]);
      const occurrence = occurrences.get(key) ?? 0;
      link.dataset.outlineOccurrence = occurrence;
      occurrences.set(key, occurrence + 1);
      link.style.setProperty("--outline-depth", node.level - rootLevel);
      setLanguage(link, nextManifest.language ?? "");
      outline.append(link);
    }
  }

  function reveal(current, focus = true) {
    let selected = null;
    for (const link of outline.querySelectorAll("a")) {
      if (decodeURIComponent(link.hash.slice(1)) === current) {
        link.setAttribute("aria-current", "location");
        selected = link;
      } else link.removeAttribute("aria-current");
    }
    if (selected) {
      if (focus) selected.focus({ preventScroll: true });
      const list = outline.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      outline.scrollTop += item.top - list.top - (list.height - item.height) / 2;
    }
  }

  return { index, reveal };
}
