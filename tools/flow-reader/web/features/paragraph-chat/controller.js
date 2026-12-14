import { ChatTranscript, ChatMathCoordinator, chatStatus } from "./content.js";
import {
  ConversationState,
  conversationSummary,
  sameChatSnapshot,
} from "../../reader-common/paragraph-chat/state.js";
import { panelPosition, sheetViewport } from "./geometry.js";
import { chatIcon } from "./icons.js";
import { readerLink } from "../../ui/reader-links.js";
import { DraftRecovery } from "./draft-recovery.js";

const chatIconURL = new URL("./chatgpt.ico", import.meta.url).href;

const element = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
};

const needsReselection = (record, snapshot) =>
  Boolean(snapshot && record.context?.revision !== snapshot.revision);

function resizeComposer(input) {
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
}

/** HTML and terminal share this adapter, transport and host-owned history. */
export class ParagraphChatController {
  constructor(article, view, transport) {
    Object.assign(this, { article, view, transport });
    this.state = new ConversationState();
    this.nodes = new Map();
    this.mathCoordinator = new ChatMathCoordinator();
    this.createAccountSettings();
    this.drafts = new Map();
    this.recovery = new DraftRecovery();
    this.volatileDrafts = new Set();
    this.warnDraftLoss = (event) => {
      event.preventDefault();
      event.returnValue = "";
    };
    this.queues = new Map();
    // Keep stale list snapshots out while an empty host row is being deleted.
    // Each entry records the newest reload sequence that existed when the
    // identity was discarded plus whether its host clear is still running.
    this.discarded = new Map();
    this.discardRequests = new Map();
    this.settledDiscards = new Set();
    this.historyReceivers = new Set();
    this.reloadSeq = 0;
    this.inFlightReloads = new Set();
    this.pendingDraftSaves = new Set();
    this.chosenModels = new Map();
    this.pending = false;
    this.account = { notice: "ChatGPT 연결 상태를 확인해 주세요." };
    this.models = [];
    this.modelsLoaded = false;
    this.article.classList.add("reader-paragraph-chat");
    this.unresolved = element("section", "", "reader-chat reader-chat-unresolved");
    this.unresolved.setAttribute("aria-label", "Unresolved paragraph conversations");
    this.unresolved.hidden = true;
    article.after(this.unresolved);
    this.overlay = element("div");
    this.overlay.id = "reader-chat-overlay-layer";
    this.overlay.dataset.flowSelectionIgnore = "paragraph-chat";
    article.ownerDocument.body.append(this.overlay);
    this.zCounter = 89;
    this.resize = new ResizeObserver(() => this.schedule());
    this.resize.observe(article);
    this.mutations = new MutationObserver((changes) => {
      if (changes.some((change) => !change.target.closest?.(".reader-chat"))) this.schedule();
    });
    this.mutations.observe(article, { childList: true, subtree: true });
    this.reflow = () => this.schedule();
    window.addEventListener("resize", this.reflow);
    window.addEventListener("scroll", this.reflow, { passive: true });
    window.visualViewport?.addEventListener("resize", this.reflow);
    window.visualViewport?.addEventListener("scroll", this.reflow);
    document.fonts?.addEventListener("loadingdone", this.reflow);
    this.exit = () => this.flushDrafts();
    window.addEventListener("pagehide", this.exit);
  }

  createAccountSettings() {
    const dialog = element("dialog", "", "reader-chat-settings");
    dialog.id = "reader-chat-settings";
    dialog.setAttribute("aria-labelledby", "reader-chat-settings-title");
    const heading = element("h2", "ChatGPT 연결 설정");
    heading.id = "reader-chat-settings-title";
    const close = element("button", "닫기");
    close.type = "button";
    close.setAttribute("aria-label", "Close ChatGPT settings");
    close.addEventListener("click", () => dialog.close());
    const account = element("div", "", "reader-chat-account");
    dialog.append(heading, account, close);
    this.article.ownerDocument.body.append(dialog);
    this.accountSettings = { dialog, account };
    dialog.addEventListener("close", () => {
      if (!this.disposed && this.settingsReturn?.isConnected) this.settingsReturn.focus();
    });
  }

  openAccountSettings(trigger) {
    this.settingsReturn = trigger;
    this.renderAccount(this.accountSettings);
    if (!this.accountSettings.dialog.open) this.accountSettings.dialog.showModal();
    this.loadAccount(true);
  }

  identity() {
    return this.state.snapshot && { ...this.state.snapshot };
  }

  rememberDraft(id, text, messageID) {
    if (this.recovery.set(this.state.snapshot.documentID, id, text, messageID))
      this.volatileDrafts.delete(id);
    else this.volatileDrafts.add(id);
    const node = this.nodes.get(id);
    if (node) this.updateDraftNotice(node);
    this.updateExitGuard();
  }

  updateDraftNotice(node) {
    const volatile = this.volatileDrafts.has(node.root.dataset.conversationId);
    node.storageNotice.hidden = !volatile;
    node.input.setAttribute(
      "aria-describedby",
      [node.status.id, node.recovered && node.recoveryNotice.id, volatile && node.storageNotice.id]
        .filter(Boolean)
        .join(" "),
    );
  }

  updateExitGuard() {
    const guarded = this.volatileDrafts.size > 0;
    if (guarded === Boolean(this.exitGuarded)) return;
    window[guarded ? "addEventListener" : "removeEventListener"](
      "beforeunload",
      this.warnDraftLoss,
    );
    this.exitGuarded = guarded;
  }

  getChosenModel(id) {
    if (!id) return "";
    if (this.chosenModels.has(id)) return this.chosenModels.get(id);
    try {
      const saved = globalThis.sessionStorage?.getItem(`reader_chat_model_${id}`);
      if (saved) {
        this.chosenModels.set(id, saved);
        return saved;
      }
    } catch {
      // Keep the in-memory fallback when storage is unavailable.
    }
    this.chosenModels.set(id, "gpt-6-luna");
    return "gpt-6-luna";
  }

  setChosenModel(id, modelId) {
    if (!id) return;
    const value = modelId || "";
    this.chosenModels.set(id, value);
    try {
      if (value) {
        globalThis.sessionStorage?.setItem(`reader_chat_model_${id}`, value);
      } else {
        globalThis.sessionStorage?.removeItem(`reader_chat_model_${id}`);
      }
    } catch {
      // The in-memory selection remains authoritative.
    }
  }

  onDocument(manifest) {
    if (!manifest || this.disposed) return;
    if (!this.state.document(manifest)) return this.schedule();
    this.stream?.abort();
    this.watching = false;
    this.ticket = null;
    this.clearNodes();
    this.reload();
  }

  // Keep pre-discard reloads filtered until they finish, including when a
  // newer reload completes after the host clear has already settled.
  isDiscarded(id, seq) {
    const entry = this.discarded.get(id);
    if (!entry) return false;
    return entry.deleting || (seq !== undefined && seq <= entry.discardSeq);
  }

  // Release tombstones whose host clear settled once no reload that started
  // before the discard can still deliver a pre-close list.
  releaseSettledDiscards() {
    for (const id of [...this.settledDiscards]) {
      const entry = this.discarded.get(id);
      if (!entry) {
        this.settledDiscards.delete(id);
        continue;
      }
      if (entry.deleting) continue;
      let waiting = false;
      for (const seq of this.inFlightReloads) {
        if (seq <= entry.discardSeq) {
          waiting = true;
          break;
        }
      }
      if (waiting) continue;
      this.settledDiscards.delete(id);
      this.discarded.delete(id);
    }
  }

  historyReceiver(generation, seq) {
    const discarded = new Set(this.discarded.keys());
    this.historyReceivers.add(discarded);
    return {
      receive: (result) => {
        // Each active receiver also remembers discards made after it started.
        // A newer reload may release the global tombstone, but cannot make an
        // older list or buffered stream snapshot authoritative again.
        const conversations = result.conversations.filter(({ conversation_id: id }) =>
          !this.discardRequests.has(id) && !discarded.has(id) && !this.isDiscarded(id, seq));
        if (!this.state.accept({ ...result, conversations }, generation)) return null;
        return conversations;
      },
      dispose: () => this.historyReceivers.delete(discarded),
    };
  }

  async reload() {
    const generation = this.state.generation;
    const seq = ++this.reloadSeq;
    this.inFlightReloads.add(seq);
    const receiver = this.historyReceiver(generation, seq);
    try {
      const result = await this.transport.post("api/chat/list", this.identity(), 15000);
      const conversations = receiver.receive(result);
      if (!conversations) return;
      this.render();
      if (conversations.some((record) => record.status === "streaming")) this.watch();
    } catch {
      if (generation === this.state.generation && this.nodes.size)
        this.view.announce("Chat history is unavailable. Your draft remains in this view.");
    } finally {
      receiver.dispose();
      this.inFlightReloads.delete(seq);
      this.releaseSettledDiscards();
    }
  }

  dismiss() {
    this.ticket = null;
  }

  // An explicit open is the only non-settlement path that re-admits a
  // previously discarded identity. Receivers that started before the discard
  // still hold it so pre-close list/stream snapshots cannot resurrect it, but
  // once the user re-opens the conversation their own progress frames must
  // flow again; otherwise a live stream would keep filtering this identity.
  admitDiscarded(id) {
    this.discarded.delete(id);
    this.settledDiscards.delete(id);
    for (const discarded of this.historyReceivers) discarded.delete(id);
  }

  async submit(selected) {
    if (!selected || !this.state.snapshot || this.pending || !this.view.enabled("ask")) return;
    const identity = this.identity();
    if (
      !sameChatSnapshot(identity, {
        ...identity,
        revision: selected[0].revision,
        service: selected[0].service,
      })
    ) {
      this.view.announce("문서나 Reader 연결이 변경되었습니다. 갱신 후 다시 선택해 주세요.");
      return;
    }
    const ticket = (this.ticket = {});
    this.pending = true;
    this.view.changed();
    try {
      const result = await this.transport.post(
        "api/chat/open",
        { ...identity, fragments: selected },
        15000,
      );
      if (
        !this.state.accept(result) ||
        this.ticket !== ticket ||
        !this.view.sameSelection(selected, this.view.selection())
      )
        return;
      const id = result.conversations[0].conversation_id;
      // An explicit open re-admits the identity for stale-snapshot filtering.
      this.admitDiscarded(id);
      const node = this.nodes.get(id);
      if (node) node.requestError = null;
      this.render();
      // Release only the selection that initiated this composer.
      this.view.collapse();
      this.open(id);
      this.loadAccount();
    } catch {
      if (this.ticket === ticket) this.view.retain(selected);
      this.view.announce(
        "Could not open chat. Wait for any running response or interrupt it before reselecting; otherwise refresh and select again.",
      );
    } finally {
      this.pending = false;
      this.view.changed();
    }
  }

  create(record) {
    const id = record.conversation_id;
    const root = element("section", "", "reader-chat");
    root.dataset.conversationId = id;
    root.dataset.flowSelectionIgnore = "paragraph-chat";
    root.setAttribute("aria-label", "Paragraph conversation");
    const summary = element("button", "", "reader-chat-summary");
    summary.type = "button";
    summary.setAttribute("aria-expanded", "false");
    const anchor = element("span", "", "reader-chat reader-chat-anchor");
    anchor.dataset.flowSelectionIgnore = "paragraph-chat";
    anchor.hidden = true;
    const marker = element("button", "", "reader-chat-marker");
    marker.type = "button";
    marker.setAttribute("aria-expanded", "false");
    marker.setAttribute("aria-label", "ChatGPT 대화 열기");
    marker.dataset.flowSelectionIgnore = "paragraph-chat";
    const orb = element("span", "", "reader-chat-marker-orb");
    orb.setAttribute("aria-hidden", "true");
    const icon = element("img", "", "reader-chat-marker-icon");
    Object.assign(icon, { src: chatIconURL, alt: "", width: 16, height: 16, decoding: "async" });
    icon.setAttribute("aria-hidden", "true");
    orb.append(icon);
    marker.append(orb);
    anchor.append(marker);
    const panel = element("div", "", "reader-chat-panel");
    panel.id = `reader-chat-${id}`;
    panel.tabIndex = -1;
    panel.hidden = true;
    summary.setAttribute("aria-controls", panel.id);
    marker.setAttribute("aria-controls", panel.id);
    panel.setAttribute("role", "region");
    const heading = element("div", "", "reader-chat-heading");
    const title = element("span", "ChatGPT", "reader-chat-visually-hidden");
    title.id = `reader-chat-title-${id}`;
    panel.setAttribute("aria-labelledby", title.id);
    const handle = element("div", "", "reader-chat-drag-handle");
    handle.setAttribute("aria-hidden", "true");
    heading.append(title);
    const contextLabel = element("p", "선택한 구절", "reader-chat-visually-hidden");
    const quote = element("button", record.quote, "reader-chat-quote reader-chat-quote-toggle");
    quote.type = "button";
    quote.setAttribute("aria-expanded", "false");
    quote.addEventListener("click", () => {
      const expanded = quote.getAttribute("aria-expanded") !== "true";
      quote.setAttribute("aria-expanded", String(expanded));
      quote.classList.toggle("is-expanded", expanded);
    });
    const source = element("button", "", "reader-chat-source");
    source.append(chatIcon("source"));
    source.setAttribute("aria-label", "원문으로 이동");
    source.dataset.tooltip = "원문으로 이동";
    source.type = "button";
    source.addEventListener("click", () => node.marker.scrollIntoView({ block: "center" }));
    const messages = element("div", "", "reader-chat-messages");
    messages.setAttribute("role", "log");
    messages.setAttribute("aria-live", "off");
    messages.setAttribute("aria-label", "Paragraph questions and answers");
    const body = element("div", "", "reader-chat-body");
    const scrollBottom = element("button", "", "reader-chat-scroll-bottom");
    scrollBottom.type = "button";
    scrollBottom.setAttribute("aria-label", "맨 아래로 이동");
    scrollBottom.hidden = true;
    scrollBottom.dataset.unread = "false";
    const scrollOrb = element("span", "", "reader-chat-scroll-bottom-orb");
    const dot = element("span", "", "reader-chat-scroll-bottom-dot");
    dot.setAttribute("aria-hidden", "true");
    scrollOrb.append(chatIcon("scrollBottom"), dot);
    scrollBottom.append(scrollOrb);
    body.append(messages, scrollBottom);
    scrollBottom.addEventListener("click", () => {
      node.pinned = true;
      node.following = true;
      this.scrollToBottom(node);
      this.hideScrollBottom(node);
    });
    messages.addEventListener("scroll", () => {
      // Layout/MathJax can dispatch scroll before ResizeObserver. Preserve the
      // existing follow intent when the viewport changed underneath the reader.
      this.updateScroll(node, messages.scrollHeight !== node.lastHeight || messages.clientHeight !== node.lastClientHeight);
    }, { passive: true });
    for (const type of ["wheel", "touchmove", "pointerdown"]) messages.addEventListener(type, () => {
      messages.scrollTo?.({ top: messages.scrollTop, behavior: "instant" });
      node.following = false;
      node.pinned = messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 24;
    }, { passive: true });
    const transcript = new ChatTranscript(messages, this.mathCoordinator);
    const status = element("p", "", "reader-chat-status");
    status.id = `reader-chat-status-${id}`;
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    const account = element("button", "", "reader-chat-settings-open");
    account.append(chatIcon("settings"));
    account.type = "button";
    account.setAttribute("aria-label", "ChatGPT 연결 설정");
    account.setAttribute("aria-haspopup", "dialog");
    account.setAttribute("aria-controls", this.accountSettings.dialog.id);
    account.addEventListener("click", () => this.openAccountSettings(account));
    const form = element("form", "", "reader-chat-composer");
    const inputLabel = element("label", "질문", "reader-chat-visually-hidden");
    inputLabel.htmlFor = `reader-chat-question-${id}`;
    const input = element("textarea");
    input.setAttribute("aria-label", "Question about this paragraph");
    input.setAttribute("aria-describedby", status.id);
    input.id = inputLabel.htmlFor;
    input.placeholder = "궁금한 점을 적어 주세요…";
    input.maxLength = 8000;
    input.rows = 1;
    const recovered = this.drafts.has(id)
      ? null
      : this.recovery.get(this.state.snapshot.documentID, id);
    if (recovered) this.drafts.set(id, recovered.text);
    input.value = this.drafts.get(id) ?? record.draft;
    const recovery = element("div", "", "reader-chat-draft-recovery");
    const recoveryNotice = element(
      "p",
      "이 탭에 남아 있던 미저장 초안을 복구했습니다. 내용을 확인한 뒤 저장하거나 보내세요.",
    );
    recoveryNotice.id = `reader-chat-recovery-${id}`;
    const savedDraftDetails = element("details");
    const savedDraft = element("pre");
    savedDraftDetails.append(element("summary", "서버에 저장된 초안 보기"), savedDraft);
    const saveRecovered = element("button", "복구한 초안 저장");
    saveRecovered.type = "button";
    saveRecovered.addEventListener("click", () => this.action(id, "draft", { draft: input.value }));
    recovery.append(recoveryNotice, savedDraftDetails, saveRecovered);
    recovery.hidden = !recovered;
    const storageNotice = element(
      "p",
      "임시 보관을 사용할 수 없습니다. 페이지를 나가기 전에 초안을 서버에 저장하거나 복사해 주세요.",
      "reader-chat-draft-warning",
    );
    storageNotice.id = `reader-chat-draft-warning-${id}`;
    storageNotice.setAttribute("role", "status");
    storageNotice.hidden = true;
    const send = element("button", "", "reader-chat-send");
    send.setAttribute("aria-label", "보내기");
    send.append(chatIcon("send"));
    send.type = "submit";
    const cancel = element("button", "", "reader-chat-interrupt");
    cancel.setAttribute("aria-label", "생성 중단");
    cancel.dataset.tooltip = "생성 중단";
    const cancelOrb = element("span", "", "reader-chat-interrupt-orb");
    cancelOrb.append(chatIcon("stop"));
    cancel.append(cancelOrb);
    cancel.hidden = true;
    cancel.type = "button";
    cancel.addEventListener("click", () => this.action(id, "cancel"));
    const close = element("button", "", "reader-chat-close");
    close.append(chatIcon("close"));
    close.setAttribute("aria-label", "대화 접기");
    close.type = "button";
    close.addEventListener("click", () => this.close(id));
    const model = element("select");
    model.setAttribute("aria-label", "ChatGPT model");
    model.className = "reader-chat-model";
    model.addEventListener("change", () => {
      this.setChosenModel(id, model.value);
      this.updateSend(node);
    });
    const actions = element("div", "", "reader-chat-composer-actions");
    const quick = [["explain", "자세히 설명", "이 구절과 수식의 의미와 전개 과정을 자세히 설명해 주세요."], ["omit", "삭제해도 되는지", "이 부분을 삭제하거나 생략해도 전체 논리와 전개에 문제가 없는지 검토해 주세요."]].map(([key, label, prompt]) => {
      const button = element("button", "", "reader-chat-quick-action");
      button.type = "button";
      button.dataset.quickPrompt = key;
      button.dataset.tooltip = label;
      button.setAttribute("aria-label", label);
      button.append(chatIcon(key));
      button.addEventListener("click", () => {
        this.updateSend(node);
        if (button.disabled) return;
        node.pinned = true; node.following = true;
        this.scrollToBottom(node, { instant: true });
        input.value = prompt;
        panel.focus({ preventScroll: true });
        this.send(id);
      });
      return button;
    });
    const divider = element("span", "", "reader-chat-actions-divider");
    actions.append(model, ...quick, divider, send, cancel);
    form.append(inputLabel, recovery, storageNotice, input, actions);
    const headingActions = element("div", "", "reader-chat-heading-actions");
    headingActions.append(source, account, close);
    heading.append(quote, headingActions);
    const responseStatus = element("div", "", "reader-chat-response-status");
    responseStatus.append(status);
    panel.append(handle, heading, contextLabel, body, responseStatus, form);
    root.append(summary, panel);
    summary.addEventListener("click", () => (panel.hidden ? this.open(id) : this.close(id)));
    marker.addEventListener("click", () => (panel.hidden ? this.open(id) : this.close(id)));
    const collapseOnEscape = (event) => {
      if (event.key === "Escape" && !panel.hidden) {
        event.stopPropagation();
        event.preventDefault();
        this.close(id);
      }
    };
    root.addEventListener("keydown", collapseOnEscape);
    anchor.addEventListener("keydown", collapseOnEscape);
    // Native button Enter/Space and click cover keyboard, pointer and touch.
    input.addEventListener("input", () => {
      resizeComposer(input);
      this.drafts.set(id, input.value);
      this.rememberDraft(id, input.value);
      this.updateSend(node);
      clearTimeout(node.draftTimer);
      if (!node.recovered) {
        if (input.value.trim()) this.pendingDraftSaves.add(id);
        node.draftTimer = setTimeout(() => this.action(id, "draft", { draft: input.value }), 250);
      }
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.isComposing) {
        event.preventDefault();
        form.requestSubmit();
      }
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!send.disabled) this.send(id);
    });
    const node = {
      root,
      summary,
      anchor,
      marker,
      panel,
      quote,
      messages,
      transcript,
      scrollBottom,
      pinned: true,
      lastHeight: 0,
      inputLabel,
      status,
      account,
      form,
      input,
      send,
      cancel,
      model,
      quick,
      recovery,
      recoveryNotice,
      storageNotice,
      recovered: Boolean(recovered),
      savedDraft,
      savedDraftDetails,
      pendingMessage: recovered?.messageID
        ? { question: recovered.text, id: recovered.messageID }
        : null,
    };
    panel.addEventListener("focusin", () => this.raise(node));
    handle.addEventListener("pointerdown", (event) => {
      if (window.innerWidth < 720 || event.button !== 0) return;
      const box = panel.getBoundingClientRect();
      const start = { x: event.clientX, y: event.clientY, left: box.left, top: box.top };
      handle.setPointerCapture?.(event.pointerId);
      panel.classList.add("is-dragging");
      const move = (e) => {
        node.dragged = { left: start.left + e.clientX - start.x, top: start.top + e.clientY - start.y };
        this.layout();
      };
      const end = () => { panel.classList.remove("is-dragging"); handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", end); handle.removeEventListener("pointercancel", end); };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", end);
      handle.addEventListener("pointercancel", end);
    });
    handle.addEventListener("dblclick", () => { node.dragged = null; this.schedule(); });
    node.contentResize = new ResizeObserver(() => {
      const record = this.state.records.get(id);
      if (record && !node.panel.hidden) node.transcript.update(record.thread, { visible: true, progress: record.progress });
      this.updateScroll(node, true);
    });
    node.contentResize.observe(messages);
    this.resize.observe(panel);
    this.nodes.set(id, node);
    return node;
  }

  open(id, focus = false) {
    const node = this.nodes.get(id);
    if (!node) return;
    if (window.innerWidth < 720) for (const [otherID, other] of this.nodes) {
      if (otherID !== id && !other.panel.hidden) this.close(otherID, false);
    }
    node.closed = false;
    node.panel.hidden = false;
    this.raise(node);
    resizeComposer(node.input);
    node.summary.setAttribute("aria-expanded", "true");
    node.marker.setAttribute("aria-expanded", "true");
    node.root.classList.remove("reader-chat-folded");
    if (focus) node.input.focus({ preventScroll: true });
    else node.panel.focus({ preventScroll: true });
    const record = this.state.records.get(id);
    node.transcript.update(record.thread, { visible: true, progress: record.progress });
    node.pinned = true; node.following = true;
    this.scrollToBottom(node, { instant: true });
    this.updateScroll(node, true);
    this.loadAccount();
    this.reload();
    this.schedule();
  }

  close(id, returnFocus = true) {
    const node = this.nodes.get(id);
    if (!node) return;
    const record = this.state.records.get(id);
    node.closed = true;
    if (this.isEmptyConversation(record, node)) {
      // A persisted draft that the user just cleared would otherwise leave a
      // host-owned row behind if close beats the debounce or acknowledgement.
      if ((record.draft || "").trim() || this.pendingDraftSaves.has(id) || node.draftRequest) {
        clearTimeout(node.draftTimer);
        const identity = this.identity();
        const generation = this.state.generation;
        const pendingDraft = node.draftRequest;
        const deletion = (async () => {
          let version = record.version;
          if (pendingDraft) {
            const result = await pendingDraft;
            const saved = result.conversations.find((r) => r.conversation_id === id);
            if (!sameChatSnapshot(result, identity) || !saved)
              throw new Error("Draft acknowledgment changed document");
            // The in-flight clearing save already deleted the row. Otherwise
            // clear after the earlier save, using its acknowledged version.
            if (saved.thread.length || saved.status === "streaming" || !(saved.draft || "").trim()) return;
            version = saved.version;
          }
          await this.transport.post(
            "api/chat/draft",
            { ...identity, conversationID: id, version, draft: "" },
            15000,
          );
        })();
        this.discardRequests.set(id, deletion);
        void deletion.catch(() => {
          if (!this.disposed && generation === this.state.generation)
            this.view.announce("저장된 초안을 지우지 못했습니다. 연결을 확인한 뒤 대화를 다시 열어 주세요.");
        }).finally(() => {
          if (this.discardRequests.get(id) === deletion) {
            this.discardRequests.delete(id);
            this.pendingDraftSaves.delete(id);
            const entry = this.discarded.get(id);
            if (entry) entry.deleting = false;
            this.settledDiscards.add(id);
            this.releaseSettledDiscards();
          }
        });
      }
      this.discardConversation(id, returnFocus);
      this.schedule();
      return;
    }
    node.panel.hidden = true;
    node.transcript.hide();
    this.hideScrollBottom(node);
    node.summary.setAttribute("aria-expanded", "false");
    node.marker.setAttribute("aria-expanded", "false");
    node.root.classList.remove("reader-chat-side");
    node.dragged = null;
    node.panel.classList.remove("is-dragging");
    if (node.host) node.root.classList.add("reader-chat-folded");
    if (returnFocus) (node.host ? node.marker : node.summary).focus({ preventScroll: true });
    this.schedule();
  }

  isEmptyConversation(record, node) {
    return Boolean(
      record &&
        !(record.thread || []).length &&
        record.status !== "streaming" &&
        !node?.recovered &&
        !((node ? node.input.value : record.draft) || "").trim(),
    );
  }

  discardConversation(id, returnFocus = false) {
    const node = this.nodes.get(id);
    if (!node) return;
    this.discarded.set(id, {
      discardSeq: this.reloadSeq,
      deleting: this.discardRequests.has(id),
    });
    // A settled host clear releases its tombstone once no older reload is in
    // flight; an untouched discard has nothing to clear and stays hidden
    // until submit() explicitly re-admits the identity.
    for (const discarded of this.historyReceivers) discarded.add(id);
    clearTimeout(node.draftTimer);
    node.panel.hidden = true;
    node.contentResize?.disconnect();
    node.transcript?.dispose?.();
    this.resize.unobserve(node.panel);
    this.state.records.delete(id);
    this.nodes.delete(id);
    this.drafts?.delete(id);
    this.queues?.delete(id);
    this.volatileDrafts?.delete(id);
    this.updateExitGuard?.();
    this.removeAnchor(node);
    node.root?.remove();
    this.unresolved.hidden = ![...this.state.records.values()]
      .some((record) => record.attachment?.state === "unresolved");
    if (returnFocus) this.focusAfterDiscard();
  }

  removeAnchor(node) {
    const group = node.anchor?.parentNode;
    node.anchor?.remove();
    if (group?.classList?.contains("reader-chat-anchor-group") && !group.children.length)
      group.remove();
  }

  focusAfterDiscard() {
    const doc = this.article.ownerDocument;
    for (const target of [doc.querySelector("#reader-menu"), doc.querySelector(".reader-skip"), doc.body]) {
      if (!target?.isConnected || target.disabled || target.hidden) continue;
      if (target === doc.body && !target.hasAttribute?.("tabindex"))
        target.setAttribute("tabindex", "-1");
      target.focus?.({ preventScroll: true });
      if (doc.activeElement === target) return;
    }
  }

  render() {
    if (this.disposed) return;
    let unresolved = false;
    for (const record of this.state.records.values()) {
      const id = record.conversation_id;
      const acknowledged = this.recovery?.acknowledge(this.state.snapshot.documentID, record);
      if (acknowledged) this.volatileDrafts?.delete(id);
      if (acknowledged && this.drafts.get(id) === acknowledged.text) this.drafts.delete(id);
      let node = this.nodes.get(id);
      if (!node) node = this.create(record);
      if (acknowledged) node.recovered = false;
      // A close can land before the composer's debounce or acknowledgment;
      // discard as soon as both the host thread and local draft are empty.
      if (node.closed && this.isEmptyConversation(record, node)) {
        const focused = node.root.contains(document.activeElement) || node.anchor.contains(document.activeElement);
        this.discardConversation(id, focused);
        continue;
      }
      if (node.recovery) {
        node.recovery.hidden = !node.recovered;
        node.savedDraft.textContent = record.draft;
        node.savedDraftDetails.hidden = !record.draft || record.draft === node.input.value;
        this.updateDraftNotice(node);
      }
      const attachment = record.attachment;
      const host =
        attachment.state === "attached" &&
        this.article.querySelector(`[data-reader-key="${CSS.escape(attachment.key)}"]`);
      if (attachment.state === "unresolved") {
        unresolved = true;
        if (node.root.parentNode !== this.unresolved) this.unresolved.append(node.root);
        delete node.panel.dataset.layout;
        Object.assign(node.panel.style, { left: "", top: "", width: "" });
        node.panel.style.removeProperty?.("--reader-chat-vvh");
        node.panel.style.removeProperty?.("--reader-chat-kb-inset");
      } else {
        if (node.root.parentNode !== this.overlay) this.overlay.append(node.root);
      }
      node.host = host;
      node.summary.hidden = Boolean(host) || attachment.state === "attached";
      if (!host && node.anchor) {
        this.removeAnchor(node);
        node.anchor.hidden = true;
      }
      if (node.panel.dataset) node.panel.dataset.stage = record.thread.length || record.status === "streaming" ? "expanded" : "compact";
      if (node.quote.textContent !== record.quote) node.quote.textContent = record.quote;
      const title = (node.recovered ? "복구한 초안 · " : "") + conversationSummary(record);
      if (node.summary.textContent !== title) node.summary.textContent = title;
      node.summary.title = title;
      if (node.marker) {
        node.marker.setAttribute("aria-label", `ChatGPT 대화: ${title}`);
        node.marker.dataset.state = record.status;
        node.marker.setAttribute("aria-busy", String(record.status === "streaming"));
      }
      const streamText = record.thread.findLast((message) => message.role === "assistant")?.text || "";
      const contentChanged = node.streamText !== undefined && node.streamText !== streamText;
      node.streamText = streamText;
      node.transcript.update(record.thread, { visible: !node.panel.hidden, progress: record.progress });
      node.contentResize?.disconnect();
      node.contentResize?.observe(node.messages);
      for (const item of node.transcript.nodes?.values() || []) node.contentResize?.observe(item.root);
      this.updateScroll(node, true, contentChanged);
      const reselect =
        attachment.state === "attached" && needsReselection(record, this.state.snapshot);
      const status = reselect
        ? "문서가 업데이트되었습니다. 이 문단을 다시 선택하고 질문하기를 누르면 초안을 이어서 보낼 수 있습니다."
        : node.requestError?.message || chatStatus(record);
      node.status.dataset.state = reselect
        ? "needs-selection"
        : node.requestError
          ? "request-failed"
          : record.status;
      node.status.dataset.unresolved = String(record.attachment.state === "unresolved");
      if (node.status.textContent !== status) node.status.textContent = status;
      const submitted = record.thread.findLast((message) => message.role === "user");
      if (record.status === "streaming" && submitted && node.hiddenMessageId !== submitted.id) {
        node.hiddenMessageId = submitted.id;
        if (node.input.value === submitted.text) {
          node.input.value = "";
          resizeComposer(node.input);
          node.hiddenSubmitted = submitted.text;
        }
      } else if (record.status !== "streaming" && node.hiddenSubmitted) {
        const draft = this.drafts.get(id) ?? record.draft;
        if (record.status !== "completed" && !node.input.value && draft === node.hiddenSubmitted) {
          node.input.value = draft;
          resizeComposer(node.input);
        }
        node.hiddenSubmitted = null;
      }
      if (
        !this.drafts.has(id) &&
        document.activeElement !== node.input &&
        !(record.status === "streaming" && node.hiddenSubmitted === record.draft) &&
        node.input.value !== record.draft
      ) {
        node.input.value = record.draft;
        resizeComposer(node.input);
      }
      const streaming = record.status === "streaming";
      const previousControl = streaming ? node.send : node.cancel;
      const transferFocus = document.activeElement === previousControl;
      node.cancel.hidden = !streaming;
      node.send.hidden = streaming;
      if (transferFocus) node.panel.focus({ preventScroll: true });
      this.renderModels(node);
      this.updateSend(node);
    }
    this.renderAccount(this.accountSettings);
    this.updateExitGuard?.();
    this.unresolved.hidden = !unresolved;
    this.schedule();
  }

  hideScrollBottom(node) {
    if (document.activeElement === node.scrollBottom && !node.panel.hidden)
      node.panel.focus({ preventScroll: true });
    node.scrollBottom.hidden = true;
    node.scrollBottom.dataset.unread = "false";
  }

  scrollToBottom(node, { instant = false } = {}) {
    const behavior = instant || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? "auto" : "smooth";
    if (node.messages.scrollTo) node.messages.scrollTo({ top: node.messages.scrollHeight, behavior });
    else node.messages.scrollTop = node.messages.scrollHeight;
  }

  updateScroll(node, layoutChanged = false, contentChanged = false) {
    const messages = node.messages;
    const height = messages.scrollHeight;
    const grew = height > node.lastHeight;
    if (layoutChanged) { node.lastHeight = height; node.lastClientHeight = messages.clientHeight; }
    if (node.panel.hidden || node.panel.dataset.stage !== "expanded") {
      this.hideScrollBottom(node);
      return;
    }
    let gap = height - messages.scrollTop - messages.clientHeight;
    if (layoutChanged && (grew || contentChanged) && node.pinned) {
      node.following = true;
      this.scrollToBottom(node, { instant: true });
      gap = height - messages.scrollTop - messages.clientHeight;
    }
    if (gap <= 24) {
      node.pinned = true;
      node.following = false;
      this.hideScrollBottom(node);
    } else if (node.following) {
      this.hideScrollBottom(node);
    } else {
      node.pinned = false;
      node.scrollBottom.hidden = false;
      if (layoutChanged && (grew || contentChanged) && !node.pinned &&
          this.state.records.get(node.root.dataset.conversationId)?.status === "streaming")
        node.scrollBottom.dataset.unread = "true";
    }
  }

  renderAccount(node) {
    const signature = JSON.stringify(this.account);
    if (node.accountSignature === signature) return;
    node.accountSignature = signature;
    const notice = element(
      "p",
      this.account.notice || (this.account.signedIn ? "Signed in with ChatGPT" : ""),
    );
    const manage = element("a", "Manage ChatGPT on the Homepage ↗");
    const url = readerLink(this.account.homepageURL);
    if (url) {
      manage.href = url + "#connection";
      manage.target = "_blank";
      manage.rel = "noopener noreferrer";
    } else {
      manage.removeAttribute("href");
      manage.textContent = "Configure the Homepage address on this Mac to manage ChatGPT.";
    }
    const refresh = element("button", "Check sign-in / models");
    refresh.type = "button";
    refresh.addEventListener("click", () => this.loadAccount(true));
    node.account.replaceChildren(notice, manage, refresh);
  }

  updateSend(node) {
    const record = this.state.records.get(node.root.dataset.conversationId);
    if (!record) {
      node.send.disabled = true;
      return;
    }
    const blocked = Boolean(
      node.sending ||
        record.status === "streaming" ||
        record.attachment.state !== "attached" ||
        needsReselection(record, this.state.snapshot) ||
        !node.model.value,
    );
    node.send.disabled = blocked || !node.input.value.trim();
    for (const button of node.quick || []) button.disabled = blocked || Boolean(node.input.value);
  }

  renderModels(node) {
    const id = node.root?.dataset?.conversationId;
    const signature = JSON.stringify(this.models);
    const signatureChanged = node.modelsSignature !== signature;
    if (signatureChanged) {
      node.modelsSignature = signature;
      const placeholder = element("option", this.modelsLoaded ? "모델을 사용할 수 없음" : "모델 불러오는 중…");
      placeholder.value = "";
      node.model.replaceChildren(
        placeholder,
        ...this.models.map((model) => {
          const option = element("option", model.id === "gpt-6-luna" ? `${model.label} · xhigh` : model.label);
          option.value = model.id;
          return option;
        }),
      );
    }
    const preferred = id && this.getChosenModel ? this.getChosenModel(id) : node.model.value;
    const catalogLoaded = this.modelsLoaded !== undefined ? Boolean(this.modelsLoaded) : true;
    const valid = this.models.some((model) => model.id === preferred);
    const next = valid ? preferred : "";
    if (node.model.value !== next) {
      node.model.value = next;
    }
    if (id && this.setChosenModel && catalogLoaded && (!valid || preferred !== next)) {
      this.setChosenModel(id, next);
    }
    node.model.onchange = () => {
      if (id && this.setChosenModel) this.setChosenModel(id, node.model.value);
      this.updateSend(node);
    };
  }

  async auth(operation, extra = {}) {
    if (!["status", "models"].includes(operation))
      throw new Error("Manage ChatGPT on the Homepage");
    const headers = { "Content-Type": "application/json" };
    const response = await fetch("api/chat/auth", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...this.identity(), operation, ...extra }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Account action failed");
    return result;
  }

  async loadAccount(models = false) {
    if (this.loadingAccount || !this.state.snapshot) return;
    this.loadingAccount = true;
    const generation = this.state.generation;
    try {
      const status = await this.auth("status");
      if (generation !== this.state.generation) return;
      this.account = status;
      if ((models || !this.modelsLoaded) && status.planEnabled) {
        const result = await this.auth("models");
        if (generation !== this.state.generation) return;
        this.models = Array.isArray(result?.models) ? result.models : [];
        this.modelsLoaded = true;
      }
      this.render();
    } catch (error) {
      if (generation === this.state.generation) {
        this.account = { ...this.account, notice: error.message };
        this.render();
      }
    } finally {
      this.loadingAccount = false;
    }
  }

  action(id, operation, extra = {}) {
    const identity = this.identity();
    const generation = this.state.generation;
    const origin = this.nodes.get(id);
    if (operation === "draft" && extra.draft?.trim()) this.pendingDraftSaves?.add(id);
    const previous = this.queues.get(id) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(async () => {
        if (this.disposed || generation !== this.state.generation) return false;
        const record = this.state.records.get(id);
        if (!record || this.nodes.get(id) !== origin) return false;
        const request = this.transport.post(
          `api/chat/${operation}`,
          { ...identity, conversationID: id, version: record.version, ...extra },
          15000,
        );
        if (operation === "draft" && origin) origin.draftRequest = request;
        let result;
        try {
          result = await request;
        } finally {
          if (origin?.draftRequest === request) origin.draftRequest = null;
        }
        // A late acknowledgment must not recreate a conversation the user discarded.
        if (!this.state.records.has(id) || this.nodes.get(id) !== origin) return false;
        if (!this.state.accept(result, generation)) return false;
        if (operation === "draft" && this.drafts.get(id) === extra.draft) this.drafts.delete(id);
        const node = this.nodes.get(id);
        if (node && (operation === "send" || node.requestError?.operation === operation))
          node.requestError = null;
        this.render();
        return true;
      })
      .catch(async () => {
        if (!this.disposed && generation === this.state.generation &&
            this.state.records.has(id) && this.nodes.get(id) === origin) {
          await this.reload();
          if (this.disposed || generation !== this.state.generation || this.nodes.get(id) !== origin)
            return false;
          if (operation === "send") {
            const record = this.state.records.get(id);
            const index = record?.thread.findIndex((message) => message.id === extra.messageID);
            if (index >= 0 && record.thread[index].text === extra.question) {
              const node = this.nodes.get(id);
              if (node) node.requestError = null;
              if (record.thread[index + 1]?.status === "completed") {
                if (this.drafts.get(id) === extra.question) this.drafts.delete(id);
                const node = this.nodes.get(id);
                if (node?.input.value === extra.question) {
                  node.input.value = "";
                  resizeComposer(node.input);
                }
              }
              return true; // Recover the accepted message, never automatically resend it.
            }
          }
          const node = this.nodes.get(id);
          if (node) {
            node.requestError = {
              operation,
              message:
                operation === "draft"
                  ? "초안을 저장하지 못했습니다. 이 화면에 보존되어 있으니 연결을 확인해 주세요."
                  : operation === "cancel"
                    ? "중단을 확인하지 못했습니다. 연결을 확인한 뒤 다시 시도해 주세요."
                    : "질문을 전송하지 못했습니다. 초안은 보존되어 있으니 연결을 확인한 뒤 다시 보내세요.",
            };
            this.render();
          }
        }
        return false;
      })
      .finally(() => {
        if (this.queues.get(id) !== next) return;
        this.queues.delete(id);
        if (operation === "draft" || operation === "send") this.pendingDraftSaves?.delete(id);
        if (!this.disposed && generation === this.state.generation &&
            this.nodes.get(id) === origin && origin?.closed) this.render();
      });
    this.queues.set(id, next);
    return next;
  }

  async send(id) {
    const node = this.nodes.get(id);
    clearTimeout(node.draftTimer);
    const question = node.input.value;
    if (!question.trim()) return;
    this.pendingDraftSaves?.add(id);
    node.pinned = true; node.following = true;
    this.scrollToBottom?.(node, { instant: true });
    this.hideScrollBottom?.(node);
    if (!node.pendingMessage || node.pendingMessage.question !== question)
      node.pendingMessage = { question, id: crypto.randomUUID() };
    this.drafts.set(id, question);
    this.rememberDraft?.(id, question, node.pendingMessage.id);
    if (this.setChosenModel) this.setChosenModel(id, node.model.value);
    node.sending = true;
    this.updateSend(node);
    const ok = await this.action(id, "send", {
      question,
      model: node.model.value,
      messageID: node.pendingMessage.id,
    });
    node.sending = false;
    this.updateSend(node);
    if (ok) {
      node.pendingMessage = null;
      this.watch();
    } else this.render();
  }

  async watch() {
    if (this.watching || this.disposed) return;
    this.watching = true;
    const generation = this.state.generation;
    const controller = (this.stream = new AbortController());
    const receiver = this.historyReceiver(generation);
    try {
      do {
        const response = await fetch("api/chat/events", {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(this.identity()),
        });
        if (!response.ok) throw new Error();
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          let end;
          while ((end = pending.indexOf("\n\n")) >= 0) {
            const frame = pending.slice(0, end);
            pending = pending.slice(end + 2);
            if (frame.startsWith("event: stale")) throw new Error();
            if (frame.startsWith("data: ")) {
              const result = JSON.parse(frame.slice(6));
              const conversations = receiver.receive(result);
              if (!conversations) return;
              for (const record of conversations) {
                if (
                  record.status === "completed" &&
                  this.drafts.get(record.conversation_id) ===
                    record.thread.findLast((message) => message.role === "user")?.text
                ) {
                  this.drafts.delete(record.conversation_id);
                  const node = this.nodes.get(record.conversation_id);
                  if (
                    node &&
                    node.input.value === record.thread.findLast((m) => m.role === "user")?.text &&
                    !record.draft
                  ) {
                    node.input.value = "";
                    resizeComposer(node.input);
                  }
                }
              }
              this.render();
            }
          }
        }
      } while (
        !controller.signal.aborted &&
        [...this.state.records.values()].some((record) => record.status === "streaming")
      );
    } catch {
      if (!controller.signal.aborted && generation === this.state.generation)
        this.view.announce(
          "Chat stream disconnected. History and drafts are saved; reopen to retry.",
        );
    } finally {
      receiver.dispose();
      if (this.stream === controller) this.watching = false;
    }
  }

  schedule() {
    if (this.frame || this.disposed) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.layout();
    });
  }

  raise(node) {
    if (this.zCounter >= 115) {
      const open = [...this.nodes.values()].filter((item) => !item.panel.hidden && item !== node)
        .sort((a, b) => (a.z || 90) - (b.z || 90));
      open.forEach((item, index) => {
        item.z = Math.min(114, 90 + index);
        item.panel.style.zIndex = item.z;
        if (item.root?.style) item.root.style.zIndex = item.z;
      });
      this.zCounter = Math.min(114, 89 + open.length);
    }
    node.z = ++this.zCounter;
    node.panel.style.zIndex = node.z;
    if (node.root?.style) node.root.style.zIndex = node.z;
  }

  layout() {
    const open = [];
    for (const record of this.state.records.values()) {
      const node = this.nodes.get(record.conversation_id);
      if (!node || record.attachment.state !== "attached") continue;
      const host = this.article.querySelector(`[data-reader-key="${CSS.escape(record.attachment.key)}"]`);
      node.host = host;
      if (host) {
        let group = [...host.children].find((child) => child.dataset.chatAnchorGroup === "true");
        if (!group) {
          group = element("span", "", "reader-chat-anchor-group");
          group.dataset.chatAnchorGroup = "true";
          group.dataset.flowSelectionIgnore = "paragraph-chat";
          host.append(group);
        }
        if (node.anchor.parentNode !== group) {
          this.removeAnchor(node);
          group.append(node.anchor);
        }
        node.anchor.hidden = false;
      } else { this.removeAnchor(node); node.anchor.hidden = true; }
      if (!node.panel.hidden) open.push(node);
    }
    if (window.innerWidth < 720 && open.length > 1) {
      open.sort((a, b) => (b.z || 90) - (a.z || 90));
      const transfer = open.slice(1).some((node) => node.panel.contains(document.activeElement));
      for (const node of open.slice(1)) this.close(node.root.dataset.conversationId, false);
      if (transfer) open[0].quote.focus({ preventScroll: true });
      open.splice(1);
    }
    const obstacles = [];
    for (const node of open) {
      const panel = node.panel;
      if (window.innerWidth < 720) {
        panel.dataset.layout = "sheet";
        const viewport = sheetViewport(window.innerHeight, window.visualViewport);
        panel.style.setProperty("--reader-chat-vvh", viewport.height);
        panel.style.setProperty("--reader-chat-kb-inset", `${viewport.inset}px`);
        Object.assign(panel.style, { left: "", top: "", width: "" });
      } else {
        panel.dataset.layout = "floating";
        panel.style.removeProperty("--reader-chat-vvh");
        panel.style.removeProperty("--reader-chat-kb-inset");
        panel.style.width = `${Math.min(panel.dataset.stage === "expanded" ? 420 : 400, window.innerWidth - 24)}px`;
        const rect = panel.getBoundingClientRect();
        const anchor = node.host ? node.marker.getBoundingClientRect() : { right: window.innerWidth, top: 12, bottom: 12 };
        const box = panelPosition({ anchor, viewport: { width: window.innerWidth, height: window.innerHeight }, height: rect.height, expanded: panel.dataset.stage === "expanded", obstacles, previous: node.dragged });
        if (node.dragged) node.dragged = { left: box.left, top: box.top };
        panel.style.left = `${box.left}px`;
        panel.style.top = `${box.top}px`;
        obstacles.push(box);
      }
    }
  }

  flushDrafts() {
    for (const [id, draft] of this.drafts) {
      const record = this.state.records.get(id);
      const node = this.nodes.get(id);
      if (!record || node?.recovered || node?.pendingMessage?.question === draft) continue;
      // An empty draft for a conversation with no history must not resurrect it.
      if (!draft.trim() && !(record.thread || []).length && !(record.draft || "").trim()) continue;
      void fetch("api/chat/draft", {
        method: "POST",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...this.identity(),
          conversationID: id,
          version: record.version,
          draft,
        }),
      }).catch(() => {});
    }
  }

  clearNodes() {
    for (const node of this.nodes.values()) {
      clearTimeout(node.draftTimer);
      node.contentResize?.disconnect();
      node.transcript.dispose();
      this.resize.unobserve(node.panel);
      this.removeAnchor(node);
      node.root.remove();
    }
    this.nodes.clear();
    this.discarded.clear();
    this.discardRequests.clear();
    this.settledDiscards.clear();
    this.historyReceivers.clear();
    this.pendingDraftSaves.clear();
    this.unresolved.hidden = true;
  }

  dispose() {
    this.dismiss();
    this.flushDrafts();
    this.disposed = true;
    this.stream?.abort();
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    this.mutations.disconnect();
    window.removeEventListener("resize", this.reflow);
    window.removeEventListener("scroll", this.reflow);
    window.visualViewport?.removeEventListener("resize", this.reflow);
    window.visualViewport?.removeEventListener("scroll", this.reflow);
    window.removeEventListener("pagehide", this.exit);
    window.removeEventListener("beforeunload", this.warnDraftLoss);
    document.fonts?.removeEventListener("loadingdone", this.reflow);
    this.clearNodes();
    this.mathCoordinator.dispose();
    this.unresolved.remove();
    this.overlay.remove();
    this.accountSettings.dialog.remove();
  }
}
