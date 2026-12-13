/** Mount the same Flow controls in each browser Reader's shell. */
export function mountFlowView(doc, slot, before = null) {
  const template = doc.createElement('template');
  template.innerHTML = `<button id="reader-flow-open" type="button" hidden class="reader-toolbar-icon"
          aria-label="Open Flow" aria-controls="reader-flow" aria-expanded="false">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"
            stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M6 7v9a2 2 0 0 0 2 2h7M6 10h9" />
            <circle cx="6" cy="4" r="2" /><circle cx="18" cy="10" r="2" /><circle cx="18" cy="18" r="2" />
          </svg>
        </button>
<aside id="reader-flow" lang="en" aria-labelledby="reader-flow-title" hidden>
      <div class="reader-drawer-scrim" aria-hidden="true"></div>
      <div class="reader-drawer-panel reader-flow-panel">
        <header class="reader-drawer-heading reader-flow-heading">
          <h2 id="reader-flow-title">Flow</h2>
          <div class="reader-flow-section-switcher">
            <button id="reader-flow-section-toggle" type="button" aria-expanded="false"
              aria-controls="reader-flow-section-menu" aria-label="Choose Flow subsection">Subsection</button>
            <div id="reader-flow-section-menu" hidden></div>
          </div>
          <button id="reader-flow-close" type="button" class="reader-toolbar-icon" aria-label="Close Flow">×</button>
        </header>
        <nav id="reader-flow-list" class="reader-flow-list" aria-label="Document flow"></nav>
        <footer id="reader-flow-footer" role="status" aria-live="polite">
          <span class="reader-flow-status-dot" aria-hidden="true"></span>
          <span class="reader-flow-status-text">Follow the document</span>
          <span class="reader-flow-line"></span>
        </footer>
      </div>
    </aside>`;
  const [opener, drawer] = template.content.children;
  slot.insertBefore(opener, before);
  doc.body.append(drawer);
}
