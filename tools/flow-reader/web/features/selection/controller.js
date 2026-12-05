// Explicit source highlights, paragraph conversations and local review strikes.
import { ReaderReviewMarks } from "../review-strikes/renderer.js";
import { selectedReaderText } from "./dom-selection.js";
import { composeCopyText, hasCompleteMath } from "./copy-text.js";
import { mathSelectionUnit, snapRangeToMath } from "./math-snap.js";
import { SourceHighlightController } from "../source-highlight/controller.js";
import { SourceHighlightRenderer } from "../source-highlight/renderer.js";
import { HighlightIntents } from "../source-highlight/intents.js";
import { ParagraphChatController } from "../paragraph-chat/controller.js";
import { ReaderTransport } from "../session/transport.js";
import { SelectionPress } from "../../reader-common/selection/press.js";
import { modalFlowOpen } from "../navigation/reading-navigation.js";
export { textIndex } from "./dom-selection.js";

const MAX_PREFETCH_FORMULAS = 128;
const MAX_PREFETCH_CONCURRENCY = 4;
const MAX_SELECTION_SEGMENTS = 128;

const excerptKey = (fragment, segment) =>
  `${fragment.revision ?? ""}:${fragment.key}:${segment.start}:${segment.end}:${segment.text}`;

export class ReaderSelectionActions {
  constructor(
    article,
    {
      canHighlight = () => true,
      editorServer = null,
      editorAttachment = null,
      createChat = (...args) => new ParagraphChatController(...args),
    } = {},
  ) {
    this.article = article;
    this.canHighlight = canHighlight;
    this.editorServer = editorServer;
    this.editorAttachment = editorAttachment;
    this.pendingHighlightTiming = null;
    this.press = new SelectionPress();
    this.listeners = [];
    const listen = (target, type, listener) => {
      if (!target) return;
      target.addEventListener(type, listener);
      this.listeners.push(() => target.removeEventListener(type, listener));
    };
    this.viewerID = crypto.getRandomValues(new Uint32Array(1))[0] + 1;
    this.action = document.querySelector("#reader-selection");
    this.message = document.querySelector("#reader-highlight-message");
    this.copyButton = document.querySelector("#reader-copy");
    this.sourceButton = document.querySelector("#reader-source-highlight");
    this.saveButton = document.querySelector("#reader-chat-ask");
    this.strikeButton = document.querySelector("#reader-strike");
    this.undoButton = document.querySelector("#reader-strike-undo");
    this.clearButton = document.querySelector("#reader-strike-clear");
    this.review = new ReaderReviewMarks(article, () => this.updateActions());
    this.sourcePaint = new SourceHighlightRenderer(article);
    this.excerpts = new Map();
    this.excerptGeneration = 0;
    this.excerptSelectionKey = null;
    this.excerptDocument = null;
    this.excerptRevision = null;
    this.excerptBatch = null;
    this.copying = false;
    this.touchSelecting = false;
    this.selectionRange = null;
    this.copiedSelection = null;
    const view = {
      document: () => this.manifest,
      selection: () => this.selection,
      sameSelection: (left, right) => JSON.stringify(left) === JSON.stringify(right),
      editorServer: () => this.editorServer,
      editorAttachment: () => this.editorAttachment,
      enabled: (action) => !(action === "ask" ? this.saveButton : this.sourceButton).disabled,
      collapse: () => this.collapse(),
      releaseSelection: () => window.getSelection()?.removeAllRanges(),
      retain: (selected) => {
        this.selection = this.retainedSelection = selected;
      },
      announce: (text) => this.announce(text),
      changed: () => this.updateActions(),
      recordHighlightTiming: (timing) => this.recordHighlightTiming?.(timing),
    };
    const transport = (this.transport = new ReaderTransport());
    let storage;
    try {
      storage = globalThis.localStorage;
    } catch {
      /* Report unavailable storage on submission. */
    }
    this.intents = new HighlightIntents({
      storage,
      prefix: `flow-reader:highlight-intents:v1:${globalThis.location?.pathname || "/"}:`,
      transport,
      online: () => this.connected !== false && globalThis.navigator?.onLine !== false,
      changed: () => this.updateIntentStatus(),
    });
    this.source = new SourceHighlightController(
      view,
      transport,
      this.sourcePaint.highlights,
      this.intents,
    );
    this.chat = createChat(article, view, transport);
    const action = (button, perform) => {
      listen(button, "pointerdown", (event) => {
        this.press.begin(this.selection);
        event.preventDefault();
      });
      listen(button, "mousedown", (event) => event.preventDefault());
      for (const type of ["pointerup", "pointercancel"])
        listen(button, type, () => this.press.release());
      listen(button, "click", () => {
        const selected = this.press.consume(this.selection);
        perform(selected);
        this.updateActions();
      });
    };
    action(this.copyButton, (selected) => this.copySelection(selected));
    action(this.saveButton, (selected) => this.chat.submit(selected));
    action(this.sourceButton, (selected) => this.source.submit(selected));
    action(this.strikeButton, (selected) => {
      if (!selected || !this.review.add(selected)) return;
      this.collapse();
    });
    action(this.undoButton, () => {
      this.review.store.undo();
      this.review.repaint();
    });
    action(this.clearButton, () => {
      this.review.store.clear();
      this.review.repaint();
    });
    listen(document.querySelector("#reader-selection-cancel"), "click", () => {
      this.collapse();
    });
    listen(window, "resize", () => this.position());
    listen(window.visualViewport, "resize", () => this.position());
    listen(window.visualViewport, "scroll", () => this.position());
    listen(window, "storage", () => this.updateIntentStatus());
    listen(document.querySelector("#reader-highlight-results-clear"), "click", () => {
      this.intents.clearRejected(this.manifest?.documentID);
    });
    // Native sharing/copy reads the prefetched excerpts. Expand a formula only
    // inside the copied range so the visible selection keeps its handles.
    listen(this.article, "copy", () => this.noticeNativeCopy());
    const touchPoint = (clientX, clientY) =>
      mathSelectionUnit(document.elementFromPoint(clientX, clientY));
    listen(this.article, "pointerdown", (event) => {
      if (event.pointerType === "touch") this.touchSelecting = true;
    });
    listen(this.article, "pointerup", (event) => {
      if (event.pointerType !== "touch") return;
      this.touchSelecting = true;
      this.scheduleSnap(touchPoint(event.clientX, event.clientY) ? 180 : 320);
    });
    listen(this.article, "touchstart", () => {
      this.touchSelecting = true;
    });
    listen(this.article, "touchend", (event) => {
      this.touchSelecting = true;
      const touch = event.changedTouches?.[0];
      const point = touch && touchPoint(touch.clientX, touch.clientY);
      this.scheduleSnap(point ? 180 : 320);
    });
    listen(document, "selectionchange", () => {
      clearTimeout(this.selectionTimer);
      this.selectionTimer = setTimeout(() => this.capture(), 80);
      // A long-press selection settles after its last native change. Wait for
      // that pause instead of continuously fighting the selection handles.
      if (this.touchSelecting) this.scheduleSnap(500);
    });
  }

  cancelPendingExcerpts({ clearResolved = false } = {}) {
    let hadPending = false;
    if (clearResolved) {
      this.excerpts.clear();
    } else {
      for (const [key, entry] of this.excerpts) {
        if (entry.status === "pending") {
          this.excerpts.delete(key);
          hadPending = true;
        }
      }
    }
    const hadBatch = Boolean(this.excerptBatch);
    if (this.excerptBatch) {
      this.excerptBatch.queue.length = 0;
      this.excerptBatch = null;
    }
    const hadSelection = this.excerptSelectionKey !== null;
    this.excerptSelectionKey = null;
    if (clearResolved || hadPending || hadBatch || hadSelection) this.excerptGeneration++;
  }

  syncSourceMapStatus(status) {
    if (this.disposed || !this.manifest || this.sourceMapStatus === status) return;
    this.sourceMapStatus = status;
    if (status !== "verified" && status !== "partial") return;
    this.cancelPendingExcerpts();
    for (const [key, entry] of this.excerpts) {
      if (entry.status !== "located") this.excerpts.delete(key);
    }
    if (this.selection) this.prefetch(this.copiedSelection ?? this.selection);
    this.updateActions();
  }

  recordHighlightTiming(timing) {
    if (this.disposed || timing?.status !== "highlighted") return;
    this.pendingHighlightTiming = timing;
    globalThis.performance?.mark?.("flow-reader:highlight-ack");
  }

  completeHighlightRender(nextRevision) {
    if (
      this.disposed ||
      !this.pendingHighlightTiming ||
      this.pendingHighlightTiming.revision === nextRevision
    )
      return;
    const renderedAt = globalThis.performance?.now?.() ?? Date.now();
    const entry = {
      clickToAckMs: this.pendingHighlightTiming.clickToAckMs,
      ackToRenderMs: Math.max(
        0,
        Math.round((renderedAt - this.pendingHighlightTiming.acknowledgedAt) * 10) / 10,
      ),
      clickToRenderMs: Math.max(
        0,
        Math.round((renderedAt - this.pendingHighlightTiming.submittedAt) * 10) / 10,
      ),
      fromRevision: this.pendingHighlightTiming.revision,
      revision: nextRevision,
    };
    this.pendingHighlightTiming = null;
    globalThis.performance?.mark?.("flow-reader:highlight-render");
    const timings = (globalThis.__readerHighlightTimings ??= []);
    timings.push(entry);
    if (timings.length > 20) timings.shift();
  }

  isExcerptBatchCurrent(batch) {
    return (
      !this.disposed &&
      this.excerptBatch === batch &&
      batch.generation === this.excerptGeneration &&
      this.manifest === batch.document &&
      this.manifest?.revision === batch.revision
    );
  }

  drainExcerptBatch(batch) {
    while (batch.inFlight < MAX_PREFETCH_CONCURRENCY && batch.queue.length > 0) {
      if (!this.isExcerptBatchCurrent(batch)) {
        for (const item of batch.queue) {
          if (this.excerpts.get(item.key) === item.entry) this.excerpts.delete(item.key);
        }
        batch.queue.length = 0;
        return;
      }
      const item = batch.queue.shift();
      const { key, entry, fragment, segment } = item;
      if (this.excerpts.get(key) !== entry || entry.status !== "pending") continue;
      batch.inFlight++;
      entry.promise = this.transport
        .post(
          "api/source-text",
          {
            revision: fragment.revision ?? batch.revision,
            fragments: [
              {
                key: fragment.key,
                exact: segment.text,
                prefix: segment.prefix ?? "",
                suffix: segment.suffix ?? "",
              },
            ],
          },
          15000,
        )
        .then((result) => {
          if (!this.isExcerptBatchCurrent(batch) || this.excerpts.get(key) !== entry) return;
          entry.status = result?.status === "located" ? "located" : (result?.status ?? "unmapped");
          entry.text = entry.status === "located" ? result.text : null;
        })
        .catch(() => {
          if (!this.isExcerptBatchCurrent(batch) || this.excerpts.get(key) !== entry) return;
          entry.status = "error";
        })
        .finally(() => {
          batch.inFlight--;
          if (!this.isExcerptBatchCurrent(batch)) {
            if (this.excerpts.get(key) === entry && entry.status === "pending") {
              this.excerpts.delete(key);
            }
            for (const queued of batch.queue) {
              if (this.excerpts.get(queued.key) === queued.entry) {
                this.excerpts.delete(queued.key);
              }
            }
            batch.queue.length = 0;
            return;
          }
          this.drainExcerptBatch(batch);
          this.updateActions();
        });
    }
  }

  prefetch(fragments) {
    const document = this.manifest;
    if (!document || this.disposed) return;
    const revision = document.revision;
    if (this.excerptDocument !== document || this.excerptRevision !== revision) {
      this.cancelPendingExcerpts({ clearResolved: true });
      this.excerptDocument = document;
      this.excerptRevision = revision;
    }
    const items = [];
    const seen = new Set();
    for (const fragment of fragments ?? []) {
      for (const segment of fragment.segments ?? []) {
        if (!segment.math || !segment.complete) continue;
        const key = excerptKey(fragment, segment);
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ key, fragment, segment });
        if (items.length >= MAX_PREFETCH_FORMULAS) break;
      }
      if (items.length >= MAX_PREFETCH_FORMULAS) break;
    }
    const selectionKey = items.map((item) => item.key).join("\0");
    if (this.excerptSelectionKey !== selectionKey) {
      this.cancelPendingExcerpts();
      this.excerptSelectionKey = selectionKey;
    } else if (
      this.excerptBatch &&
      (this.excerptBatch.generation !== this.excerptGeneration ||
        this.excerptBatch.document !== document ||
        this.excerptBatch.revision !== revision)
    ) {
      this.excerptBatch.queue.length = 0;
      this.excerptBatch = null;
      for (const [key, entry] of this.excerpts) {
        if (entry.status === "pending") this.excerpts.delete(key);
      }
    }
    if (!items.length) return;
    const generation = this.excerptGeneration;
    let batch = this.excerptBatch;
    if (
      !batch ||
      batch.generation !== generation ||
      batch.document !== document ||
      batch.revision !== revision
    ) {
      batch = this.excerptBatch = { generation, document, revision, queue: [], inFlight: 0 };
    }
    for (const { key, fragment, segment } of items) {
      if (this.excerpts.has(key)) continue;
      const entry = { status: "pending", text: null, generation, document, revision };
      this.excerpts.set(key, entry);
      batch.queue.push({ key, entry, fragment, segment });
    }
    this.drainExcerptBatch(batch);
  }

  copyPending(fragments) {
    const document = this.manifest;
    if (!document || this.disposed) return false;
    const generation = this.excerptGeneration;
    const revision = document.revision;
    return Boolean(
      fragments?.some((fragment) =>
        (fragment.segments ?? []).some((segment) => {
          if (!segment.math || !segment.complete) return false;
          const entry = this.excerpts.get(excerptKey(fragment, segment));
          return (
            entry?.status === "pending" &&
            (entry.generation === undefined || entry.generation === generation) &&
            (entry.document === undefined || entry.document === document) &&
            (entry.revision === undefined || entry.revision === revision)
          );
        }),
      ),
    );
  }

  copyFragments(fragments) {
    if (!fragments?.length) return null;
    this.prefetch(fragments);
    let pending = 0;
    let unverified = 0;
    const text = composeCopyText(fragments, (fragment, segment) => {
      const entry = this.excerpts.get(excerptKey(fragment, segment));
      if (entry?.status === "located" && entry.text) return entry.text;
      if (entry?.status === "pending") pending++;
      else unverified++;
      return null;
    });
    return { text, pending, unverified, math: hasCompleteMath(fragments) };
  }

  copyTextFor(range) {
    if (!this.manifest || !range) return null;
    snapRangeToMath(range, this.article);
    const fragments = selectedReaderText(this.article, this.manifest, range);
    return fragments ? this.copyFragments(fragments) : null;
  }

  currentRange() {
    const selection = window.getSelection();
    if (
      selection?.rangeCount &&
      !selection.isCollapsed &&
      this.article.contains(selection.anchorNode) &&
      this.article.contains(selection.focusNode)
    )
      return selection.getRangeAt(0).cloneRange();
    // A native toolbar tap may collapse the selection before its click arrives.
    // The captured range still holds the intended mathematical boundaries.
    try {
      if (this.selectionRange && this.article.contains(this.selectionRange.commonAncestorContainer))
        return this.selectionRange.cloneRange();
    } catch {
      /* The captured nodes may have been replaced by an accepted update. */
    }
    return null;
  }

  copySelection(fragments) {
    if (!fragments) return;
    const range = this.currentRange();
    const expanded = range && this.copyTextFor(range);
    const result = expanded?.text
      ? expanded
      : this.copyFragments(this.copiedSelection ?? fragments);
    if (!result) return;
    if (result.pending) {
      this.announce("수식 원문을 확인하는 중입니다. 잠시 후 다시 복사해 주세요.");
      return;
    }
    this.copying = true;
    this.updateActions();
    void this.writeClipboard(result.text).then((copied) => {
      this.copying = false;
      this.updateActions();
      this.announce(
        !copied
          ? "복사하지 못했습니다. 선택한 구절을 다시 확인해 주세요."
          : result.unverified
            ? "수식 원문을 확인할 수 없어 화면에 표시된 글자로 복사했습니다."
            : result.math
              ? "수식을 Typst 원문으로 복사했습니다."
              : "선택한 구절을 복사했습니다.",
      );
    });
  }

  async writeClipboard(text) {
    try {
      if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      /* Fall back to the selection command below. */
    }
    let area;
    try {
      area = document.createElement("textarea");
      area.value = text;
      area.readOnly = true;
      area.setAttribute("aria-hidden", "true");
      Object.assign(area.style, {
        position: "fixed",
        top: "-1000px",
        opacity: "0",
      });
      this.article.append(area);
      area.select();
      area.setSelectionRange(0, text.length);
      return document.execCommand?.("copy") ?? false;
    } catch {
      return false;
    } finally {
      area?.remove();
    }
  }

  noticeNativeCopy() {
    const selection = window.getSelection();
    if (
      !this.manifest ||
      !selection?.rangeCount ||
      selection.isCollapsed ||
      !this.article.contains(selection.anchorNode) ||
      !this.article.contains(selection.focusNode)
    )
      return;
    const result = this.copyTextFor(selection.getRangeAt(0).cloneRange());
    if (!result?.math) return;
    if (result.pending)
      this.announce(
        "수식 원문을 확인하는 중입니다. 잠시 후 다시 복사하면 Typst 원문이 복사됩니다.",
      );
    else if (result.unverified)
      this.announce("수식 원문을 확인할 수 없어 화면에 표시된 글자로 복사했습니다.");
  }

  scheduleSnap(delay) {
    clearTimeout(this.snapTimer);
    this.snapTimer = setTimeout(() => {
      this.snapTimer = undefined;
      if (this.snapSelection()) this.capture();
    }, delay);
  }

  snapSelection() {
    if (this.press.active || !this.manifest) return false;
    const selection = window.getSelection();
    if (
      !selection?.rangeCount ||
      selection.isCollapsed ||
      !this.article.contains(selection.anchorNode) ||
      !this.article.contains(selection.focusNode)
    )
      return false;
    const current = selection.getRangeAt(0);
    const backward =
      selection.anchorNode === current.endContainer && selection.anchorOffset === current.endOffset;
    const range = current.cloneRange();
    if (!snapRangeToMath(range, this.article)) return false;
    if (
      range.startContainer === current.startContainer &&
      range.startOffset === current.startOffset &&
      range.endContainer === current.endContainer &&
      range.endOffset === current.endOffset
    )
      return false;
    try {
      selection.setBaseAndExtent(
        backward ? range.endContainer : range.startContainer,
        backward ? range.endOffset : range.startOffset,
        backward ? range.startContainer : range.endContainer,
        backward ? range.startOffset : range.endOffset,
      );
    } catch {
      return false;
    }
    return true;
  }

  announce(text) {
    if (this.disposed) return;
    clearTimeout(this.messageTimer);
    this.message.textContent = text;
    this.position();
    this.messageTimer = setTimeout(() => {
      this.message.textContent = "";
    }, 7000);
  }

  onDocument(manifest, section) {
    this.manifest = manifest;
    this.sourceMapStatus = manifest?.sourceMapStatus;
    this.section = section;
    this.selection = null;
    this.retainedSelection = null;
    this.selectionRange = null;
    this.copiedSelection = null;
    this.cancelPendingExcerpts({ clearResolved: true });
    this.excerptDocument = manifest;
    this.excerptRevision = manifest?.revision ?? null;
    this.copying = false;
    this.touchSelecting = false;
    clearTimeout(this.snapTimer);
    this.review.onDocument(manifest.documentID);
    this.chat.onDocument(manifest);
    this.updateActions();
    this.repaint();
    this.updateIntentStatus();
  }

  updateIntentStatus() {
    if (this.disposed) return;
    const status = document.querySelector("#reader-highlight-queue-status");
    const clear = document.querySelector("#reader-highlight-results-clear");
    if (!status || !clear) return;
    try {
      const records = this.intents.records(this.manifest?.documentID);
      const pending = records.filter((record) => record.state === "pending").length;
      const rejected = records.filter((record) => record.state === "rejected").length;
      status.dataset.pending = String(pending);
      status.textContent = `${pending ? `연결 후 확인할 하이라이트 ${pending}개. ` : ""}${
        rejected
          ? `확인이 필요한 요청 ${rejected}개. 최신 문서에서 저장 여부를 확인하고 다시 선택해 주세요.`
          : pending
            ? "아직 원본에 저장되지 않았습니다."
            : "대기 중인 하이라이트 요청이 없습니다."
      }`;
      clear.hidden = rejected === 0;
    } catch {
      status.textContent = "하이라이트 요청 저장 공간을 사용할 수 없습니다.";
    }
  }

  connectionChanged(online) {
    this.connected = online;
    if (online && this.manifest)
      void this.intents.flush(this.manifest.documentID).catch(() => this.updateIntentStatus());
  }

  repaint() {
    this.chat.onDocument(this.manifest);
    this.review.schedule();
    this.sourcePaint.highlights.repaint();
  }

  capture() {
    if (this.press.active) return;
    const selection = window.getSelection();
    if (
      !this.manifest ||
      !selection?.rangeCount ||
      selection.isCollapsed ||
      document.querySelector("dialog[open]") ||
      modalFlowOpen(document) ||
      !this.article.contains(selection.anchorNode) ||
      !this.article.contains(selection.focusNode)
    ) {
      if (
        !this.action.contains(document.activeElement) &&
        !this.source.pending &&
        !this.retainedSelection
      ) {
        this.selection = null;
        this.selectionRange = null;
        this.copiedSelection = null;
        this.cancelPendingExcerpts();
      }
      this.updateActions();
      return;
    }
    this.selection = selectedReaderText(this.article, this.manifest, selection.getRangeAt(0));
    if (this.selection) {
      try {
        this.selectionRange = selection.getRangeAt(0).cloneRange();
        const expanded = this.selectionRange.cloneRange();
        this.copiedSelection = snapRangeToMath(expanded, this.article)
          ? selectedReaderText(this.article, this.manifest, expanded)
          : this.selection;
      } catch {
        this.selectionRange = null;
        this.copiedSelection = this.selection;
      }
      this.prefetch(this.copiedSelection);
    } else {
      this.selectionRange = null;
      this.copiedSelection = null;
      this.cancelPendingExcerpts();
    }
    this.retainedSelection = null;
    this.updateActions();
  }

  updateActions() {
    if (this.disposed) return;
    if (this.manifest) this.sourcePaint.onDocument(this.manifest);
    if (this.manifest) this.chat.onDocument(this.manifest);
    const fragments = this.selection;
    const tooLarge =
      fragments &&
      (fragments.length > 32 ||
        fragments.reduce((size, part) => size + part.exact.length, 0) > 20000);
    const tooManyHighlightSegments = Boolean(
      fragments?.some((part) => (part.segments?.length ?? 0) > MAX_SELECTION_SEGMENTS),
    );
    const selected = Boolean(fragments);
    for (const button of [this.copyButton, this.saveButton, this.sourceButton, this.strikeButton])
      button.hidden = !selected;
    const pending = Boolean(this.source.pending || this.chat.pending);
    const codexTooLarge =
      fragments && [...fragments.map((part) => part.exact).join("\n")].length > 8000;
    this.copyButton.disabled = Boolean(
      tooLarge || this.copying || this.copyPending(this.copiedSelection ?? fragments),
    );
    this.sourceButton.disabled = Boolean(
      tooLarge || tooManyHighlightSegments || pending || !this.canHighlight(),
    );
    this.saveButton.disabled = Boolean(tooLarge || codexTooLarge || pending);
    this.strikeButton.disabled = Boolean(tooLarge);
    this.sourceButton.hidden = !selected && !this.source.pending;
    this.sourceButton.querySelector("span").textContent = this.source.pending
      ? "적용 중…"
      : "하이라이트";
    this.undoButton.hidden = this.clearButton.hidden = !this.review.store.marks.length;
    document.querySelector("#reader-review-actions").hidden = !this.review.store.marks.length;
    document.querySelector("#reader-selection-actions").hidden = !selected && !this.source.pending;
    document.querySelector("#reader-selection-cancel").hidden = !selected;
    this.action.hidden = !selected && !this.review.store.marks.length && !this.source.pending;
    this.action.setAttribute("aria-busy", String(pending));
    const hint = document.querySelector("#reader-selection-hint");
    hint.classList.toggle("reader-visually-hidden", !tooLarge && !codexTooLarge);
    hint.textContent = tooLarge
      ? "구절을 조금 짧게 선택해 주세요."
      : codexTooLarge
        ? "질문할 구절은 8000자까지 선택할 수 있습니다."
        : selected
          ? "선택한 구절"
          : "빨간 취소선";
    this.position();
  }

  position() {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const safe =
      parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue("--reader-safe-bottom"),
      ) || 0;
    const bottom = viewport.offsetTop + viewport.height - safe - 12;
    Object.assign(this.action.style, {
      left: `${viewport.offsetLeft + viewport.width / 2}px`,
      bottom: "auto",
      maxWidth: `${Math.max(0, viewport.width - 32)}px`,
    });
    const top = Math.max(
      viewport.offsetTop + 8,
      bottom - this.action.getBoundingClientRect().height,
    );
    this.action.style.top = `${top}px`;
    Object.assign(this.message.style, {
      top: `${Math.max(viewport.offsetTop + 8, (this.action.hidden ? bottom : top - 8) - this.message.getBoundingClientRect().height)}px`,
      bottom: "auto",
    });
  }

  collapse() {
    this.source.dismiss();
    this.chat.dismiss();
    this.selection = this.retainedSelection = this.selectionRange = this.copiedSelection = null;
    this.cancelPendingExcerpts();
    window.getSelection()?.removeAllRanges();
    this.updateActions();
  }
  dispose() {
    this.disposed = true;
    this.cancelPendingExcerpts({ clearResolved: true });
    this.excerptDocument = null;
    this.excerptRevision = null;
    this.source.dismiss();
    this.chat.dispose();
    this.transport.dispose();
    this.intents.dispose();
    this.press.dispose();
    this.review.dispose();
    this.sourcePaint.dispose();
    for (const remove of this.listeners) remove();
    for (const timer of [this.selectionTimer, this.messageTimer, this.snapTimer])
      clearTimeout(timer);
  }
}
