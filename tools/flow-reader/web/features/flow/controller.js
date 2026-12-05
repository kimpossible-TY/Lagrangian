import { FlowDrawer } from '../../reader-common/flow/drawer.js';
import { requestReaderBody } from '../../reader-common/session/activity.js';
import { mountFlowView } from '../../reader-common/flow/view.js';
import { overlayOpen } from '../navigation/reading-navigation.js';

const headingSelector = 'h1[id],h2[id],h3[id],h4[id],h5[id],h6[id],[role="heading"][id]';

function observeHTML(article, view, doc, index) {
  const blocks = [...article.querySelectorAll('[data-reader-key]')]
    .map((element) => ({ element, rect: element.getBoundingClientRect() }))
    .filter(({ rect }) => rect.height > 0);
  const bottom = view.scrollY + view.innerHeight >= doc.documentElement.scrollHeight - 2;
  let passage = bottom ? blocks.at(-1) : blocks.find(({ rect }) => rect.top <= 140 && rect.bottom > 140);
  passage ??= blocks.find(({ rect }) => rect.bottom > 140);
  const id = index.keyToNodeId.get(passage?.element.dataset.readerKey);
  if (id) { return { id, passage: passage.element }; }
  let sectionId;
  for (const heading of article.querySelectorAll(headingSelector)) {
    const rect = heading.getBoundingClientRect();
    if (rect.height && rect.top <= (bottom ? view.innerHeight : 140)) {
      sectionId = index.headingToSectionId.get(heading.id) ?? sectionId;
    }
  }
  // Accepted section IDs keep fallback useful when a heading is virtualized away.
  if (!sectionId) {
    const accepted = passage?.element.closest('[data-reader-section]')?.dataset.readerSection;
    sectionId = index.sections.find((section) => section.section === accepted)?.indexId;
  }
  if (sectionId) {
    return { sectionId, id: index.sectionById.get(sectionId)?.nodes[0]?.indexId ?? null };
  }
  return { id: null };
}

/** Connect the Flow Drawer to the Web Viewer's accepted HTML snapshot. */
export class FlowController extends FlowDrawer {
  constructor({ article, fetchFlow, doc = article.ownerDocument, view = doc.defaultView, ...options }) {
    if (!doc.querySelector('#reader-flow')) {
      const appearance = doc.querySelector('.reader-appearance');
      mountFlowView(doc, appearance.parentElement, appearance);
    }
    super({ ...options, article, doc, view, otherOverlayOpen: overlayOpen,
      observe: (index) => observeHTML(article, view, doc, index),
    });
    this.fetchFlow = fetchFlow ?? ((url, options) => view.fetch(url, options));
  }

  async update(state) {
    const identity = JSON.stringify([state.documentID, state.service, state.revision,
      state.offline ? null : state.flowToken, state.sourceMapStatus]);
    if (this.disposed || identity === this.identity) return;
    const documentChanged = this.state?.documentID !== state.documentID;
    this.identity = identity;
    this.state = { ...state };
    this.sourceMapStatus = state.sourceMapStatus;
    this.request?.abort();
    if (documentChanged || !state.flowToken || state.offline) this.clear();
    if (!state.flowToken || state.offline || !state.revision) return;
    const request = this.request = new AbortController();
    try {
      const path = `api/flow?revision=${encodeURIComponent(state.revision)}`;
      const payload = await requestReaderBody(
        (signal) => this.fetchFlow(path, { signal, cache: 'no-cache' }), {
          signal: request.signal, timeout: 10000,
          onHttpError(status) {
            if (status === 404) return { available: false };
            throw new Error(`Reader HTTP ${status}`);
          },
        });
      if (this.disposed || request.signal.aborted || this.identity !== identity) return;
      if (payload.available === false) { this.clear(); return; }
      if (payload.available !== true || payload.revision !== state.revision ||
        payload.flowToken !== state.flowToken || payload.sourceMapStatus !== state.sourceMapStatus) {
        this.identity = null;
        return;
      }
      this.present(payload);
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

  dispose() {
    this.request?.abort();
    super.dispose();
  }
}
