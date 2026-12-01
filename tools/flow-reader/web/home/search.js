import { readerLink } from "../ui/reader-links.js";
import { sanitizeProjectName } from "./icons.js";

function normalizeQuery(text) {
  return String(text || "")
    .normalize("NFC")
    .trim()
    .toLocaleLowerCase();
}

export function resolveDocUrl(doc) {
  const variants = Array.isArray(doc?.variants) ? doc.variants : [];
  const preferred = doc?.defaultViewer === "pdf" ? "paged" : "html";
  const ordered = [
    ...variants.filter(
      (v) => v.kind === preferred || (preferred === "paged" && v.kind === "pdf"),
    ),
    ...variants.filter(
      (v) => v.kind !== preferred && !(preferred === "paged" && v.kind === "pdf"),
    ),
  ];
  for (const variant of ordered) {
    const safe = readerLink(variant.url);
    if (safe) return safe;
  }
  return null;
}

export function resolvePdfUrl(doc) {
  const variants = Array.isArray(doc?.variants) ? doc.variants : [];
  for (const variant of variants) {
    if (variant.kind === "paged" || variant.kind === "pdf") {
      const safe = readerLink(variant.url);
      if (safe) return safe;
    }
  }
  return null;
}

export function filterTitleMatches(documents, rawQuery) {
  const needle = normalizeQuery(rawQuery);
  if (!needle) return [];
  const groups = [];
  for (const doc of documents) {
    const name = sanitizeProjectName(doc.name);
    if (!normalizeQuery(name).includes(needle)) continue;
    groups.push({
      id: doc.id,
      name,
      url: resolveDocUrl(doc),
      pdfUrl: resolvePdfUrl(doc),
      state: doc.state || "unknown",
      titleMatch: true,
      matchCount: 0,
      hits: [],
    });
  }
  return groups;
}

export function mergeSearchResults(titleGroups, remoteGroups, scope) {
  const byId = new Map();
  if (scope !== "body") {
    for (const group of titleGroups) {
      byId.set(group.id, { ...group, hits: [] });
    }
  }
  if (scope !== "title" && Array.isArray(remoteGroups)) {
    for (const group of remoteGroups) {
      const name = sanitizeProjectName(group.name);
      const existing = byId.get(group.id);
      const hits = Array.isArray(group.hits) ? group.hits : [];
      if (existing) {
        existing.name = name || existing.name;
        existing.url = readerLink(group.url) || existing.url;
        existing.pdfUrl = readerLink(group.pdfUrl) || existing.pdfUrl;
        existing.titleMatch = Boolean(existing.titleMatch || group.titleMatch);
        existing.hits = hits;
        existing.matchCount = hits.length;
      } else if (hits.length > 0 || (scope === "all" && group.titleMatch)) {
        byId.set(group.id, {
          id: group.id,
          name,
          url: readerLink(group.url),
          pdfUrl: readerLink(group.pdfUrl),
          state: group.state || "unknown",
          titleMatch: Boolean(group.titleMatch),
          matchCount: hits.length,
          hits,
        });
      }
    }
  }
  return [...byId.values()].filter((group) => {
    if (scope === "title") return group.titleMatch;
    if (scope === "body") return group.hits.length > 0;
    return group.titleMatch || group.hits.length > 0;
  });
}

export function highlightSegments(text, query, matchStart, matchLength) {
  const source = String(text || "");
  if (!source) return [];
  if (
    typeof matchStart === "number" &&
    typeof matchLength === "number" &&
    matchStart >= 0 &&
    matchLength > 0 &&
    matchStart + matchLength <= source.length
  ) {
    const out = [];
    if (matchStart > 0) out.push({ text: source.slice(0, matchStart), mark: false });
    out.push({ text: source.slice(matchStart, matchStart + matchLength), mark: true });
    if (matchStart + matchLength < source.length) {
      out.push({ text: source.slice(matchStart + matchLength), mark: false });
    }
    return out;
  }
  const needle = normalizeQuery(query);
  if (!needle) return [{ text: source, mark: false }];
  const lower = source.toLocaleLowerCase();
  const idx = lower.indexOf(needle);
  if (idx < 0) return [{ text: source, mark: false }];
  const out = [];
  if (idx > 0) out.push({ text: source.slice(0, idx), mark: false });
  out.push({ text: source.slice(idx, idx + needle.length), mark: true });
  if (idx + needle.length < source.length) {
    out.push({ text: source.slice(idx + needle.length), mark: false });
  }
  return out;
}

function appendHighlighted(parent, text, query, matchStart, matchLength) {
  for (const part of highlightSegments(text, query, matchStart, matchLength)) {
    if (part.mark) {
      const mark = document.createElement("mark");
      mark.textContent = part.text;
      parent.append(mark);
    } else {
      parent.append(document.createTextNode(part.text));
    }
  }
}

function isEditableElement(target) {
  if (!target || typeof target.closest !== "function") return false;
  return Boolean(
    target.closest("input, textarea, select, [contenteditable='true'], dialog[open]"),
  );
}

export function initSearchOverlay({
  overlay,
  openButton,
  closeButton,
  input,
  resultsContainer,
  statusEl,
  elapsedEl,
  scopeButtons = [],
  getDocuments,
  onNavigate = () => {},
}) {
  if (!overlay || !input || !resultsContainer) {
    return { open() {}, close() {}, isOpen: () => false, dispose() {} };
  }

  let openState = false;
  let scope = "all";
  let debounceTimer = null;
  let activeController = null;
  let remoteGroups = [];
  let lastElapsedMs = null;
  let loadingRemote = false;
  let activeIndex = -1;
  let returnFocusTo = null;

  function setScope(nextScope) {
    scope = nextScope;
    for (const btn of scopeButtons) {
      const active = btn.dataset?.scope === scope;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
      if (btn.classList) btn.classList.toggle("is-active", active);
    }
    render();
    scheduleRemote();
  }

  function render() {
    const query = input.value.trim();
    const docs = getDocuments() || [];
    if (!query) {
      resultsContainer.replaceChildren();
      if (elapsedEl) elapsedEl.textContent = "";
      if (statusEl) {
        statusEl.textContent = docs.length
          ? `${docs.length}개 문서에서 제목과 순수 본문을 검색합니다.`
          : "검색어를 입력하세요.";
      }
      activeIndex = -1;
      return;
    }

    const titleGroups = filterTitleMatches(docs, query);
    const merged = mergeSearchResults(titleGroups, remoteGroups, scope);
    const nodes = [];
    let itemCounter = 0;

    for (const group of merged) {
      const section = document.createElement("section");
      section.className = "search-group";

      const header = document.createElement("div");
      header.className = "search-group-header";

      const titleHref = readerLink(group.url);
      const titleEl = titleHref ? document.createElement("a") : document.createElement("span");
      titleEl.className = "search-group-title";
      if (titleHref) {
        titleEl.href = titleHref;
        titleEl.dataset.searchItem = String(itemCounter++);
        titleEl.addEventListener("click", () => {
          onNavigate();
          close();
        });
      }
      appendHighlighted(titleEl, group.name, query);
      header.append(titleEl);

      if (group.titleMatch) {
        const badge = document.createElement("span");
        badge.className = "search-badge";
        badge.textContent = "제목";
        header.append(badge);
      }
      section.append(header);

      if (scope !== "title" && group.hits.length) {
        const list = document.createElement("ul");
        list.className = "search-hit-list";
        for (const hit of group.hits) {
          const li = document.createElement("li");
          const hitHref = readerLink(hit.url) || titleHref;
          const link = hitHref ? document.createElement("a") : document.createElement("div");
          link.className = "search-hit-link";
          if (hitHref) {
            link.href = hitHref;
            link.dataset.searchItem = String(itemCounter++);
            link.addEventListener("click", () => {
              onNavigate();
              close();
            });
          }

          if (hit.section) {
            const crumb = document.createElement("div");
            crumb.className = "search-hit-section";
            crumb.textContent = `§ ${hit.section}`;
            link.append(crumb);
          }

          const snippet = document.createElement("p");
          snippet.className = "search-hit-snippet";
          appendHighlighted(snippet, hit.snippet, query, hit.matchStart, hit.matchLength);
          link.append(snippet);

          li.append(link);
          list.append(li);
        }
        section.append(list);
      }

      nodes.push(section);
    }

    resultsContainer.replaceChildren(...nodes);
    activeIndex = -1;

    if (elapsedEl) {
      elapsedEl.textContent =
        typeof lastElapsedMs === "number" && scope !== "title"
          ? `${Math.max(0.1, lastElapsedMs).toFixed(lastElapsedMs < 10 ? 1 : 0)}ms`
          : "";
    }

    if (statusEl) {
      if (merged.length) {
        const totalHits = merged.reduce((sum, g) => sum + g.hits.length, 0);
        statusEl.textContent = loadingRemote
          ? "본문 검색 중…"
          : totalHits > 0
            ? `${merged.length}개 문서 · 본문 ${totalHits}건`
            : `${merged.length}개 문서 일치`;
      } else {
        statusEl.textContent = loadingRemote ? "본문 검색 중…" : "일치하는 결과가 없습니다.";
      }
    }
  }

  function scheduleRemote() {
    clearTimeout(debounceTimer);
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    const query = input.value.trim();
    if (!query || scope === "title") {
      remoteGroups = [];
      lastElapsedMs = null;
      loadingRemote = false;
      render();
      return;
    }
    loadingRemote = true;
    render();
    debounceTimer = setTimeout(async () => {
      const controller = new AbortController();
      activeController = controller;
      const started = typeof performance !== "undefined" ? performance.now() : Date.now();
      try {
        const params = new URLSearchParams({ q: query, scope, limit: "30" });
        const response = await fetch(`/api/home/search?${params.toString()}`, {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("search failed");
        const payload = await response.json();
        if (controller.signal.aborted) return;
        remoteGroups = Array.isArray(payload.groups) ? payload.groups : [];
        lastElapsedMs =
          typeof payload.elapsedMs === "number"
            ? payload.elapsedMs
            : (typeof performance !== "undefined" ? performance.now() : Date.now()) - started;
      } catch (err) {
        if (err?.name === "AbortError") return;
        remoteGroups = [];
        lastElapsedMs = null;
      } finally {
        if (activeController === controller) {
          activeController = null;
          loadingRemote = false;
          render();
        }
      }
    }, 80);
  }

  function selectableItems() {
    return [...(resultsContainer.querySelectorAll?.("a[data-search-item]") || [])];
  }

  function moveSelection(delta) {
    const items = selectableItems();
    if (!items.length) return;
    activeIndex = (activeIndex + delta + items.length) % items.length;
    for (const [idx, item] of items.entries()) {
      item.classList?.toggle("is-selected", idx === activeIndex);
    }
    items[activeIndex].scrollIntoView?.({ block: "nearest" });
  }

  function open() {
    if (openState) {
      input.focus?.({ preventScroll: true });
      return;
    }
    returnFocusTo = document.activeElement;
    openState = true;
    overlay.hidden = false;
    input.focus?.({ preventScroll: true });
    input.select?.();
    render();
    if (input.value.trim()) scheduleRemote();
  }

  function close() {
    if (!openState) return;
    openState = false;
    overlay.hidden = true;
    clearTimeout(debounceTimer);
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    loadingRemote = false;
    const target = returnFocusTo?.isConnected ? returnFocusTo : openButton;
    target?.focus?.({ preventScroll: true });
    returnFocusTo = null;
  }

  function onInput() {
    render();
    scheduleRemote();
  }

  function onOverlayClick(event) {
    if (event.target === overlay) close();
  }

  function onInputKeyDown(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSelection(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(-1);
    } else if (event.key === "Enter" && activeIndex >= 0) {
      const items = selectableItems();
      const chosen = items[activeIndex];
      if (chosen?.href) {
        event.preventDefault();
        onNavigate();
        close();
        location.assign(chosen.href);
      }
    }
  }

  function onGlobalKeyDown(event) {
    if (openState) {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
      return;
    }
    if (isEditableElement(event.target)) return;
    const key = event.key?.toLowerCase();
    if ((event.metaKey || event.ctrlKey) && (key === "k" || key === "f")) {
      event.preventDefault();
      open();
    } else if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key === "/") {
      event.preventDefault();
      open();
    }
  }

  openButton?.addEventListener("click", open);
  closeButton?.addEventListener("click", close);
  input.addEventListener("input", onInput);
  input.addEventListener("keydown", onInputKeyDown);
  overlay.addEventListener("click", onOverlayClick);
  window.addEventListener("keydown", onGlobalKeyDown);

  const scopeHandlers = scopeButtons.map((btn) => {
    const handler = () => setScope(btn.dataset?.scope || "all");
    btn.addEventListener("click", handler);
    return [btn, handler];
  });

  return {
    open,
    close,
    isOpen: () => openState,
    refresh: render,
    dispose() {
      clearTimeout(debounceTimer);
      if (activeController) activeController.abort();
      openButton?.removeEventListener("click", open);
      closeButton?.removeEventListener("click", close);
      input.removeEventListener("input", onInput);
      input.removeEventListener("keydown", onInputKeyDown);
      overlay.removeEventListener("click", onOverlayClick);
      window.removeEventListener("keydown", onGlobalKeyDown);
      for (const [btn, handler] of scopeHandlers) btn.removeEventListener("click", handler);
    },
  };
}
