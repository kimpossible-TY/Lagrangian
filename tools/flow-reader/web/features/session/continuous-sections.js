import { mapConcurrent } from "./transport.js";
import { modalFlowOpen } from "../navigation/reading-navigation.js";

export function latencyScale(rttMs) {
  return Math.max(0, Math.min(1, ((rttMs ?? 100) - 100) / 200));
}

export function sectionCacheKey(manifest, section) {
  const hash = manifest.sections.find((item) => item.id === section)?.contentHash;
  return `${manifest.documentID}:${section}:${hash || manifest.revision}`;
}

export function sectionCacheLimit(rttMs) {
  return Math.round(6 + 10 * latencyScale(rttMs));
}

export function cacheSection(cache, key, html, rttMs) {
  cache.delete(key);
  cache.set(key, html);
  while (cache.size > sectionCacheLimit(rttMs)) cache.delete(cache.keys().next().value);
}

/** Find a compatible mounted slice and the ready sections that need fresh HTML. */
export function sectionRevisionPlan(previous, next, entries, loadedFootnoteSections = []) {
  if (!previous || previous.documentID !== next.documentID || !entries.length) return null;
  const beforeByID = new Map(previous.sections.map((section) => [section.id, section]));
  const nextByID = new Map(next.sections.map((section) => [section.id, section]));
  for (const id of loadedFootnoteSections) {
    const before = beforeByID.get(id);
    if (!before?.contentHash || before.contentHash !== nextByID.get(id)?.contentHash) return null;
  }
  const ordered = [...entries].sort((a, b) => a.index - b.index);
  const first = next.sections.findIndex(
    (item) => item.id === previous.sections[ordered[0].index]?.id,
  );
  if (first < 0 || !ordered.some((entry) => entry.ready)) return null;
  const changed = [];
  for (const [offset, entry] of ordered.entries()) {
    const before = previous.sections[entry.index];
    const after = next.sections[first + offset];
    if (entry.index !== ordered[0].index + offset || !before || before.id !== after?.id)
      return null;
    if (!entry.ready) continue;
    if (!before.contentHash || !after.contentHash) return null;
    if (before.contentHash !== after.contentHash) changed.push(after.id);
  }
  return changed;
}

export function reusableSectionSlice(previous, next, entries, loadedFootnoteSections = []) {
  return sectionRevisionPlan(previous, next, entries, loadedFootnoteSections)?.length === 0;
}

/** Keep exact prepared blocks connected while inserting and removing their neighbors. */
export function patchSectionBlocks(section, fragment, fingerprints) {
  const retained = new Map();
  for (const node of section.children) {
    const fingerprint = fingerprints.get(node);
    if (fingerprint !== undefined) retained.set(node.dataset.readerKey, node);
  }
  const desired = [...fragment.childNodes].map((node) => {
    const fingerprint = fingerprints.get(node);
    if (fingerprint === undefined) return node;
    const previous = retained.get(node.dataset.readerKey);
    if (previous && fingerprints.get(previous) === fingerprint) {
      retained.delete(node.dataset.readerKey);
      return previous;
    }
    return node;
  });
  const keep = new Set(desired);
  for (const node of [...section.childNodes]) if (!keep.has(node)) node.remove();
  let cursor = section.firstChild;
  for (const node of desired) {
    if (node === cursor) cursor = cursor.nextSibling;
    else section.insertBefore(node, cursor);
  }
}

// Transport sections form one reading flow. Only distant, unselected sections
// are parked; their measured height preserves the surrounding scroll geometry.
export class ContinuousSections {
  constructor(
    article,
    { fetchSection, prepare, changed, anchor, restore, getRttMs = () => null, concurrency = 4 },
  ) {
    Object.assign(this, {
      article,
      fetchSection,
      prepare,
      changed,
      anchor,
      restore,
      getRttMs,
      concurrency,
    });
    this.generation = 0;
    this.entries = new Map();
    this.listeners = [];
    const listen = (target, type, handler) => {
      target.addEventListener(type, handler, { passive: true });
      this.listeners.push(() => target.removeEventListener(type, handler));
    };
    this.resize = new ResizeObserver(() => this.schedule());
    this.resize.observe(article);
    listen(window, "scroll", () => this.schedule());
    listen(window, "resize", () => this.schedule());
    listen(window, "online", () => this.resume());
    listen(window, "offline", () => this.pause());
    listen(window, "pagehide", () => {
      this.suspended = true;
      this.pause();
    });
    listen(window, "pageshow", () => {
      this.suspended = false;
      this.resume();
    });
    listen(document, "visibilitychange", () => (document.hidden ? this.pause() : this.resume()));
    listen(document, "selectionchange", () => this.schedule());
  }

  reset(manifest, section, html) {
    this.generation++;
    this.controller?.abort();
    this.controller = new AbortController();
    this.observer?.disconnect();
    clearTimeout(this.timer);
    this.running = null;
    this.manifest = manifest;
    this.retry = {};
    this.entries.clear();
    this.first = this.last = manifest.sections.findIndex((item) => item.id === section);
    this.before = this.boundary("before");
    this.after = this.boundary("after");
    const entry = this.create(this.first, html);
    this.article.replaceChildren(this.before, entry.node, this.after);
    this.observer = new IntersectionObserver(() => this.schedule(), {
      rootMargin: `${this.prefetchMargin()}px 0px`,
    });
    this.observer.observe(this.before);
    this.observer.observe(this.after);
    this.observer.observe(entry.node);
    this.updateBoundaries();
  }

  revisionPlan(manifest, dependencies) {
    return sectionRevisionPlan(this.manifest, manifest, [...this.entries.values()], dependencies);
  }

  patchRevision(manifest, html, fingerprints) {
    this.mutate(() => {
      // Preparing a new shell can apply styles and change the old DOM's geometry.
      const patches = [...this.entries.values()]
        .filter((entry) => entry.ready && html.has(entry.node.dataset.readerSection))
        .map(({ node }) => [
          node,
          this.prepare(html.get(node.dataset.readerSection), node.dataset.readerSection),
        ]);
      this.adoptManifest(manifest);
      for (const [node, content] of patches) patchSectionBlocks(node, content, fingerprints);
    });
  }

  adoptManifest(manifest) {
    this.pause();
    this.controller = new AbortController();
    const previous = this.manifest;
    this.manifest = manifest;
    this.entries = new Map(
      [...this.entries.values()].map((entry) => {
        entry.index = manifest.sections.findIndex(
          (item) => item.id === previous.sections[entry.index].id,
        );
        entry.retryAt = 0;
        return [entry.index, entry];
      }),
    );
    this.first = Math.min(...this.entries.keys());
    this.last = Math.max(...this.entries.keys());
    this.retry = {};
    this.updateBoundaries();
  }

  prefetchMargin() {
    return 1200 + 1200 * latencyScale(this.getRttMs?.());
  }

  retentionLimit() {
    return Math.round(6 + 6 * latencyScale(this.getRttMs?.()));
  }

  boundary(direction) {
    const node = document.createElement("div");
    node.className = "reader-continuation";
    node.dataset.direction = direction;
    node.setAttribute("role", "status");
    return node;
  }

  updateBoundaries() {
    this.before.hidden = this.first === 0;
    this.after.hidden = this.last === this.manifest.sections.length - 1;
    if (!this.retry.before) this.before.textContent = "앞의 내용을 불러오는 중…";
    if (!this.retry.after) this.after.textContent = "이어지는 내용을 불러오는 중…";
  }

  create(index, html) {
    const section = this.manifest.sections[index].id;
    const node = document.createElement("section");
    node.className = "reader-section";
    node.dataset.readerSection = section;
    node.append(this.prepare(html, section));
    node.dataset.sectionState = "ready";
    const entry = { index, node, ready: true, retryAt: 0 };
    this.entries.set(index, entry);
    return entry;
  }

  schedule(delay = 80) {
    clearTimeout(this.timer);
    if (!this.available()) return;
    this.timer = setTimeout(() => this.pump(), delay);
  }

  available() {
    return (
      !this.disposed &&
      !this.suspended &&
      !globalThis.document?.hidden &&
      globalThis.navigator?.onLine !== false
    );
  }

  pause() {
    this.generation++;
    this.controller?.abort();
    this.running = null;
    clearTimeout(this.timer);
  }

  resume() {
    if (!this.available()) return;
    if (!this.controller || this.controller.signal.aborted) this.controller = new AbortController();
    this.retry = {};
    for (const entry of this.entries.values()) entry.retryAt = 0;
    this.schedule(0);
  }

  dispose() {
    this.disposed = true;
    this.pause();
    this.resize.disconnect();
    this.observer?.disconnect();
    for (const remove of this.listeners) remove();
  }

  near(node, margin = this.prefetchMargin()) {
    if (node.hidden) return false;
    const rect = node.getBoundingClientRect();
    return rect.bottom >= -margin && rect.top <= window.innerHeight + margin;
  }

  mutate(action) {
    // Capture at application time: the reader may have scrolled while fetching.
    const anchor = this.anchor();
    action();
    this.changed();
    this.restore(anchor);
  }

  async extend(direction, generation) {
    const apply = await this.prepareExtension(direction, generation);
    return apply ? apply() : false;
  }

  async prepareExtension(direction, generation) {
    const index = direction === "before" ? this.first - 1 : this.last + 1;
    if (index < 0 || index >= this.manifest.sections.length) return false;
    const boundary = this[direction];
    if (!this.near(boundary) || (this.retry[direction] ?? 0) > Date.now()) return false;
    try {
      const html = await this.fetchSection(
        this.manifest,
        this.manifest.sections[index].id,
        this.controller.signal,
      );
      if (this.generation !== generation) return false;
      this.retry[direction] = 0;
      return () => {
        if (
          this.generation !== generation ||
          index !== (direction === "before" ? this.first - 1 : this.last + 1)
        )
          return false;
        try {
          this.mutate(() => {
            const entry = this.create(index, html);
            if (direction === "before") {
              this.before.after(entry.node);
              this.first = index;
            } else {
              this.after.before(entry.node);
              this.last = index;
            }
            this.observer.observe(entry.node);
            this.updateBoundaries();
          });
          return true;
        } catch (error) {
          return this.extensionFailed(error, direction, generation);
        }
      };
    } catch (error) {
      return this.extensionFailed(error, direction, generation);
    }
  }

  extensionFailed(error, direction, generation) {
    if (this.generation === generation && error.name !== "AbortError") {
      this[direction].textContent = "내용을 불러오지 못했습니다. 연결 후 자동으로 다시 시도합니다.";
      this.retry[direction] = Date.now() + 5000;
    }
    return false;
  }

  async restoreEntry(entry, generation) {
    const apply = await this.prepareRestoration(entry, generation);
    return apply ? apply() : false;
  }

  async prepareRestoration(entry, generation) {
    if (entry.ready || !this.near(entry.node) || entry.retryAt > Date.now()) return false;
    try {
      const html = await this.fetchSection(
        this.manifest,
        this.manifest.sections[entry.index].id,
        this.controller.signal,
      );
      if (this.generation !== generation) return false;
      return () => {
        if (this.generation !== generation) return false;
        try {
          this.mutate(() => {
            entry.node.replaceChildren(this.prepare(html, entry.node.dataset.readerSection));
            entry.node.style.removeProperty("height");
            entry.node.removeAttribute("aria-busy");
            entry.node.dataset.sectionState = "ready";
            entry.ready = true;
            entry.retryAt = 0;
          });
          return true;
        } catch (error) {
          return this.restorationFailed(error, entry, generation);
        }
      };
    } catch (error) {
      return this.restorationFailed(error, entry, generation);
    }
  }

  restorationFailed(error, entry, generation) {
    if (this.generation === generation && error.name !== "AbortError") {
      entry.node.firstElementChild.textContent =
        "내용을 불러오지 못했습니다. 연결 후 자동으로 다시 시도합니다.";
      entry.retryAt = Date.now() + 5000;
    }
    return false;
  }

  protected(node) {
    if (
      document.querySelector("dialog[open]") ||
      modalFlowOpen(document) ||
      node.contains(document.activeElement) ||
      node.querySelector('.flow-note[data-open="true"]')
    )
      return true;
    const selection = window.getSelection();
    for (let index = 0; selection && index < selection.rangeCount; index++) {
      if (!selection.isCollapsed && selection.getRangeAt(index).intersectsNode(node)) return true;
    }
    return false;
  }

  hasVisibleSideNote(node, margin = this.prefetchMargin() * 1.5) {
    if (typeof node.querySelectorAll !== "function") return false;
    for (const note of node.querySelectorAll('.flow-note[data-note-mode="side"]')) {
      if (this.near(note, margin)) return true;
    }
    return false;
  }

  park() {
    const ready = [...this.entries.values()].filter((entry) => entry.ready);
    const margin = this.prefetchMargin() * 1.5;
    const candidates = ready
      .filter(
        (entry) =>
          !this.near(entry.node, margin) &&
          !this.hasVisibleSideNote(entry.node, margin) &&
          !this.protected(entry.node),
      )
      .sort((a, b) => {
        const distance = (entry) =>
          Math.abs(entry.node.getBoundingClientRect().top - innerHeight / 2);
        return distance(b) - distance(a);
      });
    const remove = candidates.slice(0, Math.max(0, ready.length - this.retentionLimit()));
    if (!remove.length) return;
    this.mutate(() => {
      for (const entry of remove) {
        const height = entry.node.getBoundingClientRect().height;
        const message = document.createElement("div");
        message.className = "reader-continuation";
        message.textContent = "이 부분을 다시 불러오는 중…";
        entry.node.style.height = `${height}px`;
        entry.node.replaceChildren(message);
        entry.node.dataset.sectionState = "parked";
        entry.node.setAttribute("aria-busy", "true");
        entry.ready = false;
      }
    });
  }

  async pump() {
    if (!this.available() || !this.manifest || this.running === this.generation) return;
    const generation = this.generation;
    this.running = generation;
    let changed = false;
    try {
      // Download together, then restore in document order before either edge.
      const jobs = [
        ...[...this.entries.values()]
          .sort((a, b) => a.index - b.index)
          .map((entry) => () => this.prepareRestoration(entry, generation)),
        () => this.prepareExtension("before", generation),
        () => this.prepareExtension("after", generation),
      ];
      const applications = await mapConcurrent(jobs, this.concurrency ?? 4, (job) =>
        this.generation === generation ? job() : false,
      );
      for (const apply of applications) {
        if (this.generation !== generation) return;
        if (apply) changed = apply() || changed;
      }
      this.park();
    } finally {
      if (this.generation === generation) {
        this.running = null;
        // Short documents may need more than one neighbor to fill the viewport.
        // Failures use automatic retry and never require a next/retry click.
        this.schedule(changed ? 80 : 5000);
      }
    }
  }
}
