import { buildFlowIndex, FlowExpansionState, tokenizeFlowText, formatFlowFooter } from './model.js';

/** Bound a Flow request through body decoding and release its cancellation resources. */
export async function requestFlowJson(request, { signal, timeout, onHttpError }) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeout);
  try {
    const response = await request(controller.signal);
    let value;
    if (response.ok) {
      value = await response.json();
    } else {
      // Cancel unread bodies without waiting for the producer.
      void response.body?.cancel().catch(() => {});
      value = onHttpError(response.status);
    }
    if (controller.signal.aborted) throw new DOMException('Request aborted', 'AbortError');
    return value;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

/** Shared Flow Drawer interaction and rendering. */
export class FlowDrawer {
  constructor({ article, navigateAnchor, readingPosition, closeNavigation = () => {},
    revealToolbar = () => {}, observe, otherOverlayOpen = () => false,
    confirmNavigation = false, scrollTarget, doc = article.ownerDocument, view = doc.defaultView }) {
    Object.assign(this, { article, navigateAnchor, readingPosition, closeNavigation,
      revealToolbar, observe, otherOverlayOpen, confirmNavigation, doc, view });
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
    listen(scrollTarget ?? view, 'scroll', () => this.schedule(), { passive: true });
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

  present(payload) {
    this.sourceMapStatus = payload.sourceMapStatus;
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
  }

  suspend() {
    this.setOpen(false, { preserveIntent: true });
    this.opener.hidden = true;
    this.activeNodeId = null;
    this.pendingClick = null;
  }

  clear() {
    this.suspend();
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
      if (!this.modal && (event.defaultPrevented || this.otherOverlayOpen(this.doc))) return;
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
    if (!this.confirmNavigation) this.setActive(node.indexId);
    if (this.modal) this.setOpen(false, { restoreFocus: true });
    try {
      const arrived = await this.navigateAnchor(node.target, true, true);
      if (this.confirmNavigation && arrived && this.pendingClick === ticket) this.setActive(node.indexId);
    }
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
    if (this.opener.hidden || !this.index.sections.length || this.pendingClick) return;
    const { id, passage, sectionId } = this.observe(this.index);
    if (sectionId) this.selectSection(sectionId);
    this.setActive(id, passage);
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
    const footer = formatFlowFooter(active, beat, { sourceMapStatus: this.sourceMapStatus });
    this.footer.querySelector('.reader-flow-status-text').textContent = footer.statusText;
    this.footer.querySelector('.reader-flow-line').textContent = footer.lineText;
    this.footer.dataset.proof = String(footer.isProofStep);
  }

  dispose() {
    this.disposed = true;
    this.listeners.abort();
    this.observer.disconnect();
    this.resizeObserver.disconnect();
    if (this.frame !== null) this.view.cancelAnimationFrame(this.frame);
    this.clear();
    this.indicator.remove();
  }
}
