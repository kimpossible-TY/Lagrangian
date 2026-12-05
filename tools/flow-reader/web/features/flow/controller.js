import { buildFlowIndex, FlowExpansionState, tokenizeFlowText, formatFlowFooter } from './model.js';
import { ReaderTransport } from '../session/transport.js';
import { overlayOpen } from '../navigation/reading-navigation.js';

const headingSelector = 'h1[id],h2[id],h3[id],h4[id],h5[id],h6[id],[role="heading"][id]';

/** Concrete HTML Flow adapter: transport, responsive modality and DOM geometry. */
export class FlowController {
  constructor({ article, navigateAnchor, readingPosition, closeNavigation = () => {},
    revealToolbar = () => {}, fetchFlow, doc = article.ownerDocument, view = doc.defaultView }) {
    Object.assign(this, { article, navigateAnchor, readingPosition, closeNavigation,
      revealToolbar, doc, view });
    this.fetchFlow = fetchFlow ?? ((url, options) => view.fetch(url, options));
    this.transport = new ReaderTransport(async (url, options) => {
      const response = await this.fetchFlow(url, options);
      if (!response.ok) {
        // Stop unread error bodies before ReaderTransport releases its abort listener.
        // Cancellation may wait on the producer; do not delay absence/error handling.
        void response.body?.cancel().catch(() => {});
      }
      // Graceful absence still passes through the shared timeout/cleanup owner.
      return response.status === 404 ? { ok: true, json: async () => ({ available: false }) } : response;
    });
    this.drawer = doc.querySelector('#reader-flow');
    this.panel = this.drawer.querySelector('.reader-flow-panel');
    this.opener = doc.querySelector('#reader-flow-open');
    this.closeButton = doc.querySelector('#reader-flow-close');
    this.list = doc.querySelector('#reader-flow-list');
    this.sectionToggle = doc.querySelector('#reader-flow-section-toggle');
    this.sectionMenu = doc.querySelector('#reader-flow-section-menu');
    this.footer = doc.querySelector('#reader-flow-footer');
    this.indicator = this.element('div', '', '');
    this.indicator.id = 'reader-flow-indicator';
    this.indicator.hidden = true;
    this.indicator.setAttribute('aria-hidden', 'true');
    doc.body.append(this.indicator);
    this.listeners = new AbortController();
    this.frame = null;
    this.index = buildFlowIndex(null);
    this.expansion = new FlowExpansionState();
    this.items = new Map();
    this.branches = new Map();
    this.wantOpen = false;
    this.inertElements = new Map();
    const listen = (target, name, callback, options = {}) =>
      target.addEventListener(name, callback, { ...options, signal: this.listeners.signal });
    // Sticky-toolbar native focus can scroll before click reaches the adapter.
    listen(this.opener, 'pointerdown', () => { this.openerAnchor = readingPosition.capture(); });
    listen(this.opener, 'pointercancel', () => { this.openerAnchor = null; });
    listen(this.opener, 'click', () => {
      if (this.openerAnchor) readingPosition.restore(this.openerAnchor);
      this.openerAnchor = null;
      this.setOpen(this.drawer.hidden, { restoreFocus: true });
    });
    listen(this.closeButton, 'click', () => this.setOpen(false, { restoreFocus: true }));
    listen(this.drawer.querySelector('.reader-drawer-scrim'), 'click', () => this.setOpen(false, { restoreFocus: true }));
    listen(this.sectionToggle, 'click', () => this.setMenu(this.sectionMenu.hidden));
    listen(doc, 'keydown', (event) => this.keydown(event));
    listen(doc, 'focusin', (event) => {
      if (this.modal && !this.drawer.contains(event.target)) this.closeButton.focus({ preventScroll: true });
    });
    listen(view, 'scroll', () => this.schedule(), { passive: true });
    listen(view, 'resize', () => { this.updateMode(); this.schedule(); });
    for (const name of ['wheel', 'touchmove', 'pointerdown']) listen(article, name, () => {
      this.pendingClick = null;
      this.schedule();
    }, { passive: true });
    this.observer = new view.MutationObserver(() => this.schedule());
    this.observer.observe(article, { childList: true, subtree: true });
    this.resizeObserver = new view.ResizeObserver(() => this.schedule());
    this.resizeObserver.observe(article);
    this.updateMode();
  }

  element(tag, className, text) {
    const element = this.doc.createElement(tag);
    if (className) element.className = className;
    if (text) element.append(this.doc.createTextNode(text));
    return element;
  }

  appendText(parent, text) {
    const append = (root, tokens) => {
      for (const token of tokens) {
        if (token.type === 'text') root.append(this.doc.createTextNode(token.value));
        else {
          const child = this.element(token.type);
          append(child, token.children);
          root.append(child);
        }
      }
    };
    append(parent, tokenizeFlowText(text));
  }

  async update(state) {
    const identity = JSON.stringify([state.documentID, state.service, state.revision,
      state.offline ? null : state.flowToken, state.sourceMapStatus]);
    if (this.disposed || identity === this.identity) return;
    const documentChanged = this.state?.documentID !== state.documentID;
    this.identity = identity;
    this.state = { ...state };
    this.request?.abort();
    if (documentChanged || !state.flowToken || state.offline) this.clear();
    if (!state.flowToken || state.offline || !state.revision) return;
    const request = this.request = new AbortController();
    try {
      const payload = await this.transport.fetch(`api/flow?revision=${encodeURIComponent(state.revision)}`,
        { signal: request.signal, cache: 'no-cache' }, 10000, 'json');
      if (this.disposed || request.signal.aborted || this.identity !== identity) return;
      if (payload.available === false) { this.clear(); return; }
      if (payload.available !== true || payload.revision !== state.revision ||
        payload.flowToken !== state.flowToken || payload.sourceMapStatus !== state.sourceMapStatus) {
        this.identity = null;
        return;
      }
      const focused = this.doc.activeElement;
      const hadFocus = this.drawer.contains(focused);
      // Index IDs describe positions within one extractor tree. A replacement
      // token can reorder those positions, so none of their state may carry over.
      const treeChanged = this.appliedFlowToken !== payload.flowToken;
      const focusedNode = !treeChanged && [...this.items].find(([, item]) => item.button === focused)?.[0];
      const focusedBranch = !treeChanged && [...this.branches].find(([, branch]) => branch.toggle === focused)?.[0];
      const focusedSection = treeChanged ? -1 : [...this.sectionMenu.children].indexOf(focused);
      const sectionId = treeChanged ? null : this.sectionId;
      if (treeChanged) {
        this.expansion = new FlowExpansionState();
        this.activeNodeId = null;
        this.pendingClick = null;
      }
      this.index = buildFlowIndex(payload);
      this.appliedFlowToken = payload.flowToken;
      this.opener.hidden = !this.index.sections.length;
      this.renderSections();
      this.sectionId = null;
      this.selectSection(this.index.sectionById.has(sectionId) ? sectionId : this.index.sections[0]?.indexId);
      if (hadFocus && !this.drawer.contains(focused)) {
        const replacement = this.items.get(focusedNode)?.button ?? this.branches.get(focusedBranch)?.toggle ??
          this.sectionMenu.children[focusedSection] ?? this.closeButton;
        const focusable = !replacement.disabled && !replacement.closest('[hidden]') && replacement.getClientRects().length > 0;
        if (focusable) replacement.focus({ preventScroll: true });
        if (!focusable || this.doc.activeElement !== replacement) this.closeButton.focus({ preventScroll: true });
      }
      if (this.wantOpen) this.setOpen(true);
      this.schedule();
    } catch {
      if (!this.disposed && this.request === request && this.identity === identity) {
        // A transient failure can retry at the next state poll; absence stays unobtrusive.
        this.identity = null;
      }
    } finally {
      request.abort();
      if (this.request === request) this.request = null;
    }
  }

  clear() {
    this.setOpen(false, { preserveIntent: true });
    this.opener.hidden = true;
    this.index = buildFlowIndex(null);
    this.appliedFlowToken = null;
    this.expansion = new FlowExpansionState();
    this.nodeListeners?.abort();
    this.sectionListeners?.abort();
    this.items.clear();
    this.branches.clear();
    this.list.replaceChildren();
    this.sectionMenu.replaceChildren();
    this.activeNodeId = null;
    this.pendingClick = null;
    this.indicator.hidden = true;
  }

  get modal() { return !this.drawer.hidden && this.drawer.dataset.mode === 'modal'; }

  preservePosition(change) {
    const anchor = this.readingPosition.capture();
    change();
    this.readingPosition.restore(anchor);
  }

  updateMode() {
    const mode = this.doc.documentElement.clientWidth >= 1024 ? 'docked' : 'modal';
    if (mode === this.drawer.dataset.mode) return;
    const wasModal = this.modal;
    this.preservePosition(() => { this.drawer.dataset.mode = mode; });
    this.applyModality();
    if (wasModal) this.drawer.dispatchEvent(new this.view.Event('close'));
  }

  applyModality() {
    for (const [element, inert] of this.inertElements) element.inert = inert;
    this.inertElements.clear();
    if (this.modal) {
      this.closeNavigation();
      this.drawer.setAttribute('role', 'dialog');
      this.drawer.setAttribute('aria-modal', 'true');
      for (const element of this.doc.body.children) {
        if (element === this.drawer) continue;
        this.inertElements.set(element, element.inert);
        element.inert = true;
      }
      this.closeButton.focus({ preventScroll: true });
    } else {
      this.drawer.removeAttribute('role');
      this.drawer.removeAttribute('aria-modal');
    }
  }

  setOpen(open, { restoreFocus = false, preserveIntent = false } = {}) {
    if (!preserveIntent) this.wantOpen = open;
    if (open && this.opener.hidden) return;
    if (open === !this.drawer.hidden) return;
    const wasModal = this.modal;
    const hadFocus = this.drawer.contains(this.doc.activeElement);
    this.preservePosition(() => { this.drawer.hidden = !open; });
    this.opener.setAttribute('aria-expanded', String(open));
    this.setMenu(false);
    this.applyModality();
    if (open) { this.revealToolbar(); this.schedule(); }
    else {
      this.indicator.hidden = true;
      if (restoreFocus && hadFocus && !this.opener.hidden) {
        this.revealToolbar();
        this.opener.focus({ preventScroll: true });
      }
    }
    if (wasModal && !open) this.drawer.dispatchEvent(new this.view.Event('close'));
  }

  setMenu(open) {
    this.sectionMenu.hidden = !open;
    this.sectionToggle.setAttribute('aria-expanded', String(open));
  }

  keydown(event) {
    if (this.drawer.hidden) return;
    if (event.key === 'Escape') {
      if (!this.modal && (event.defaultPrevented || overlayOpen(this.doc))) return;
      event.preventDefault();
      if (!this.sectionMenu.hidden) { this.setMenu(false); this.sectionToggle.focus({ preventScroll: true }); }
      else this.setOpen(false, { restoreFocus: true });
    } else if (event.key === 'Tab' && this.modal) {
      const controls = [...this.panel.querySelectorAll('button:not(:disabled),a[href]')]
        .filter((element) => !element.closest('[hidden]'));
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && this.doc.activeElement === first) {
        event.preventDefault(); last?.focus({ preventScroll: true });
      } else if (!event.shiftKey && this.doc.activeElement === last) {
        event.preventDefault(); first?.focus({ preventScroll: true });
      }
    }
  }

  renderSections() {
    this.sectionListeners?.abort();
    this.sectionListeners = new AbortController();
    this.sectionMenu.replaceChildren();
    for (const file of this.index.files) {
      this.sectionMenu.append(this.element('p', 'reader-flow-file', file.title));
      for (const section of file.sections) {
        const button = this.element('button', '', section.title);
        button.type = 'button';
        button.addEventListener('click', () => {
          this.selectSection(section.indexId);
          this.setMenu(false);
          this.sectionToggle.focus({ preventScroll: true });
        }, { signal: this.sectionListeners.signal });
        this.sectionMenu.append(button);
      }
    }
  }

  selectSection(id) {
    const section = this.index.sectionById.get(id);
    if (!section || this.sectionId === id && this.list.childElementCount) return;
    this.sectionId = id;
    this.sectionToggle.textContent = section.title;
    this.nodeListeners?.abort();
    this.nodeListeners = new AbortController();
    this.items.clear();
    this.branches.clear();
    this.list.replaceChildren();
    if (section.summary) this.list.append(this.element('p', 'reader-flow-summary', section.summary));
    const timeline = this.element('ol', 'reader-flow-timeline');
    for (const node of section.nodes) timeline.append(this.renderNode(node));
    this.list.append(timeline);
    this.paint();
  }

  renderNode(node) {
    const item = this.element('li', 'reader-flow-node');
    item.dataset.kind = node.kind;
    const row = this.element('div', 'reader-flow-row');
    const button = this.element('button', 'reader-flow-target');
    button.type = 'button';
    button.disabled = !node.target;
    button.append(this.element('span', 'reader-flow-role', node.role));
    button.firstChild.dataset.role = node.role;
    const title = this.element('span', 'reader-flow-node-title');
    this.appendText(title, node.title);
    button.append(title);
    if (node.gist) {
      const gist = this.element('span', 'reader-flow-gist');
      this.appendText(gist, node.gist);
      button.append(gist);
    }
    const here = this.element('span', 'reader-flow-here', 'You are here');
    here.hidden = true;
    button.append(here);
    button.addEventListener('click', () => void this.activate(node), { signal: this.nodeListeners.signal });
    row.append(button);
    item.append(row);
    this.items.set(node.indexId, { item, button, here });
    if (node.children?.length) {
      const toggle = this.element('button', 'reader-flow-proof-toggle', '›');
      toggle.type = 'button';
      toggle.setAttribute('aria-label', `Toggle proof: ${node.title}`);
      const children = this.element('ol', 'reader-flow-timeline reader-flow-proof');
      children.id = `reader-flow-branch-${this.branches.size}`;
      toggle.setAttribute('aria-controls', children.id);
      toggle.addEventListener('click', () => {
        this.expansion.toggle(node.indexId, this.index);
        this.paint();
      }, { signal: this.nodeListeners.signal });
      this.branches.set(node.indexId, { toggle, children });
      row.append(toggle);
      for (const child of node.children) children.append(this.renderNode(child));
      item.append(children);
    }
    return item;
  }

  async activate(node) {
    if (!node.target) return;
    const ticket = { id: node.indexId };
    this.pendingClick = ticket;
    this.setActive(node.indexId);
    if (this.modal) this.setOpen(false, { restoreFocus: true });
    try { await this.navigateAnchor(node.target, true, true); }
    catch { /* Navigation recovery remains owned by the reader. */ }
    finally {
      if (this.pendingClick === ticket) {
        this.pendingClick = null;
        // Keep the clicked item until a subsequent scroll/geometry observation.
        this.paint();
      }
    }
  }

  schedule() {
    if (this.disposed || this.frame !== null) return;
    this.frame = this.view.requestAnimationFrame(() => { this.frame = null; this.sync(); });
  }

  sync() {
    if (!this.index.sections.length || this.pendingClick) return;
    const blocks = [...this.article.querySelectorAll('[data-reader-key]')]
      .map((element) => ({ element, rect: element.getBoundingClientRect() }))
      .filter(({ rect }) => rect.height > 0);
    const bottom = this.view.scrollY + this.view.innerHeight >= this.doc.documentElement.scrollHeight - 2;
    let passage = bottom ? blocks.at(-1) : blocks.find(({ rect }) => rect.top <= 140 && rect.bottom > 140);
    passage ??= blocks.find(({ rect }) => rect.bottom > 140);
    const id = this.index.keyToNodeId.get(passage?.element.dataset.readerKey);
    if (id) { this.setActive(id, passage.element); return; }
    let sectionId;
    for (const heading of this.article.querySelectorAll(headingSelector)) {
      const rect = heading.getBoundingClientRect();
      if (rect.height && rect.top <= (bottom ? this.view.innerHeight : 140)) {
        sectionId = this.index.headingToSectionId.get(heading.id) ?? sectionId;
      }
    }
    // Accepted section IDs keep fallback useful when a heading is virtualized away.
    if (!sectionId) {
      const accepted = passage?.element.closest('[data-reader-section]')?.dataset.readerSection;
      sectionId = this.index.sections.find((section) => section.section === accepted)?.indexId;
    }
    if (sectionId) {
      this.selectSection(sectionId);
      this.setActive(this.index.sectionById.get(sectionId)?.nodes[0]?.indexId ?? null);
    } else this.setActive(null);
  }

  setActive(id, passage) {
    this.activeNodeId = id;
    this.expansion.syncActive(id, this.index);
    const sectionId = this.index.nodeById.get(id)?.sectionIndexId;
    if (sectionId) this.selectSection(sectionId);
    this.paint();
    const selected = this.items.get(id)?.button;
    if (selected && !this.drawer.hidden && !selected.closest('[hidden]')) {
      const rect = selected.getBoundingClientRect(), list = this.list.getBoundingClientRect();
      if (rect.top < list.top || rect.bottom > list.bottom) {
        const reduced = this.view.matchMedia('(prefers-reduced-motion: reduce)').matches;
        this.list.scrollTo({ top: this.list.scrollTop + rect.top - list.top - list.height / 3,
          behavior: reduced ? 'instant' : 'smooth' });
      }
    }
    this.indicator.hidden = this.drawer.hidden || !passage || !id;
    if (!this.indicator.hidden) {
      const rect = passage.getBoundingClientRect();
      this.indicator.style.top = `${Math.max(64, rect.top)}px`;
      this.indicator.style.left = `${Math.max(2, rect.left - 9)}px`;
      this.indicator.style.height = `${Math.max(0, Math.min(rect.bottom, this.view.innerHeight) - Math.max(64, rect.top))}px`;
    }
  }

  paint() {
    const active = this.index.nodeById.get(this.activeNodeId);
    const beat = this.index.nodeById.get(this.index.parentBeatById.get(this.activeNodeId));
    for (const [id, { toggle, children }] of this.branches) {
      const expanded = this.expansion.isExpanded(id);
      children.hidden = !expanded;
      toggle.setAttribute('aria-expanded', String(Boolean(expanded)));
    }
    for (const [id, { item, button, here }] of this.items) {
      const selected = id === this.activeNodeId;
      item.dataset.active = String(selected);
      if (selected) button.setAttribute('aria-current', 'location');
      else button.removeAttribute('aria-current');
      here.hidden = !selected || active?.kind !== 'proof_step';
    }
    const footer = formatFlowFooter(active, beat, { sourceMapStatus: this.state?.sourceMapStatus });
    this.footer.querySelector('.reader-flow-status-text').textContent = footer.statusText;
    this.footer.querySelector('.reader-flow-line').textContent = footer.lineText;
    this.footer.dataset.proof = String(footer.isProofStep);
  }

  dispose() {
    this.disposed = true;
    this.request?.abort();
    this.transport.dispose();
    this.listeners.abort();
    this.observer.disconnect();
    this.resizeObserver.disconnect();
    if (this.frame !== null) this.view.cancelAnimationFrame(this.frame);
    this.clear();
    this.indicator.remove();
  }
}
