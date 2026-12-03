import { readingSettings } from "./features/appearance/reading-settings.js";
import { createOutline } from "./features/navigation/outline.js";
import { createFontSize } from "./features/appearance/font-size.js";
import { DocumentStorage } from "./features/session/document-storage.js";
import { StatusLogo } from "./features/session/status-logo.js";
import { ReaderActivity } from "./features/session/activity.js";
import { ReaderRecovery, sameSnapshot, sameSession } from "./features/session/recovery.js";
import { ReaderTransport, mapConcurrent } from "./features/session/transport.js";
import { OfflineReader } from "./features/session/offline.js";
import { BrowserCompilerClient } from "./compiler/client.js";
import { compilerDiagnostics } from "./compiler/diagnostics.js";
import { createReadingPosition } from "./features/navigation/reading-position.js";
import { MathDecorations } from "./rendering/math/decorations.js";
import { GraphicalAnnotations } from "./rendering/graphics/annotations.js";
import { TextAnnotations } from "./rendering/annotations.js";
import { AdaptiveCanvases } from "./rendering/graphics/canvases.js";
import {
  ContinuousSections,
  sectionCacheKey,
  cacheSection,
  reusableSectionSlice,
} from "./features/session/continuous-sections.js";
import { logicalTextIndex } from "./rendering/math/identity.js";
import { ResponsiveMath } from "./rendering/math/renderer.js";
import { prepareResponsiveTables } from "./rendering/tables.js";
import { languageOf, setLanguage, uiLanguage } from "./ui/language.js";
import { DrawingTheme } from "./features/appearance/drawing-theme.js";
import {
  TerminalEditorConnection,
  installTerminalBridge,
} from "./features/editor-sync/terminal-bridge.js";
import { ReaderChangeNavigation } from "./features/navigation/change-navigation.js";
import { ReferenceReturn } from "./reader-common/navigation/reference-return.js";
import { CrossProjectReturnStack } from "./reader-common/navigation/cross-project-return.js";
import {
  CrossProjectPreview,
  createCrossProjectPosition,
} from "./features/navigation/cross-project-preview.js";
import { OutlineDrawer, ReaderGestures } from "./features/navigation/reading-navigation.js";
import { createToolbarVisibility } from "./features/navigation/toolbar-visibility.js";

const article = document.querySelector("#reader-document");
const headingSelector = 'h1,h2,h3,h4,h5,h6,[role="heading"][aria-level]';
new DrawingTheme(article);
const status = document.querySelector("#reader-status");
const outline = document.querySelector("#reader-outline");
const menu = document.querySelector("#reader-menu");
let toolbarVisibility = null;
const drawer = new OutlineDrawer(document.querySelector("#reader-navigation"), menu, {
  beforeOpen: () => outlineNavigation.updateLocation(),
  // The drawer's scrim covers the reading surface; keep its trigger visible.
  onVisible: () => toolbarVisibility?.reveal(),
});
readingSettings(
  document.querySelector("#reader-appearance-panel"),
  document.querySelector("#reader-appearance-open"),
);
let gestures = null;
const preferences = new DocumentStorage(`flow-reader:${location.pathname}`);
const compilerPreferences = new DocumentStorage(preferences.key);
let revision = null;
let pending = null;
let pendingNavigation = null;
let blocks = [];
let manifest = null;
let currentSection = null;
const terminalParameters = new URL(location.href).searchParams;
const terminalEditor = new TerminalEditorConnection(
  terminalParameters.get("terminalEditorServer"),
  terminalParameters.get("terminalEditorAttachment"),
);
let loadSequence = 0;
let shellRevision = null;
let serverState = null;
let disposed = false;
let awaitingEntryChange = false;
const transport = new ReaderTransport();
const compilerLevel = document.querySelector("#reader-compute-level");
const showCompilerLevel = () => {
  const high = compilerLevel.value === "1";
  const name = high ? "High" : "Low";
  document.querySelector("#reader-compute-value").value = name;
  compilerLevel.setAttribute("aria-valuetext", name);
  document.querySelector("#reader-compute-description").textContent = compilerLevel.disabled
    ? "이 뷰어에서는 서버가 문서를 계산합니다."
    : high
      ? "이 기기의 로컬 컴파일러로 문서 계산을 돕습니다. 큰 문서는 메모리와 배터리를 많이 사용할 수 있습니다."
      : "문서 컴파일은 서버에 맡기고, 이 기기에서는 수식·그림을 화면에 맞춥니다.";
};
const browserCompiler = new BrowserCompilerClient({
  changed(state) {
    document.querySelector("#reader-compiler-status").textContent = !browserCompiler.enabled
      ? "Low · 이 기기의 로컬 컴파일러를 사용하지 않습니다."
      : {
          loading: "이 기기의 문서 계산을 준비하고 있습니다.",
          ready: "이 화면이 열려 있는 동안 문서 계산을 도울 수 있습니다.",
          working: "이 기기에서 문서를 계산하고 있습니다.",
          retrying: "문서 계산 연결을 다시 시도합니다.",
          unavailable: "서버에서 기기 계산을 사용하도록 설정하지 않았습니다.",
          idle: "이 기기의 문서 계산이 쉬고 있습니다.",
        }[state];
  },
});
function restoreCompilerLevel() {
  compilerLevel.value =
    !compilerLevel.disabled && compilerPreferences.read("compiler-enabled", false) === true
      ? "1"
      : "0";
  showCompilerLevel();
}

function updateCompilerAvailability(enabled) {
  compilerLevel.disabled = !enabled;
  document.querySelector("#reader-compiler-diagnostics").hidden = !enabled;
  restoreCompilerLevel();
  browserCompiler.setEnabled(compilerLevel.value === "1");
}

restoreCompilerLevel();
const diagnostics = compilerDiagnostics(browserCompiler, compilerPreferences);
compilerLevel.addEventListener("input", () => {
  showCompilerLevel();
  const high = compilerLevel.value === "1";
  compilerPreferences.write("compiler-enabled", high);
  browserCompiler.setEnabled(high);
});
let activity;
const updateButton = document.querySelector("#reader-apply-update");
const offline = new OfflineReader({
  updateAvailable(available) {
    updateButton.hidden = !available;
    activity?.logo?.setUpdateWaiting?.(available);
  },
  changed(state) {
    document.querySelector("#reader-offline-status").textContent = {
      saving: "오프라인 문서를 저장하고 있습니다.",
      saved: "이 문서는 오프라인에서도 읽을 수 있습니다.",
      failed: "문서를 저장하지 못했습니다. 연결과 저장 공간을 확인해 주세요.",
      unavailable: "현재 연결에서는 오프라인 저장을 사용할 수 없습니다.",
    }[state];
  },
});
updateButton.addEventListener("click", async () => {
  updateButton.disabled = true;
  updateButton.textContent = "업데이트를 적용하고 있습니다.";
  if (await offline.applyUpdate()) location.reload();
  else {
    updateButton.disabled = false;
    updateButton.textContent = "업데이트 다시 적용";
  }
});
const outlineNavigation = createOutline(article, outline, () => manifest);
const readingPosition = createReadingPosition(article, {
  readBlocks: () => blocks,
  readSection: () => currentSection,
});
const readingAnchor = () => readingPosition.capture();
const restoreAnchor = (anchor) => readingPosition.restore(anchor);
const crossProjects = new CrossProjectPreview(article, {
  stack: new CrossProjectReturnStack({
    storage: {
      getItem: (key) => sessionStorage.getItem(key),
      setItem: (key, value) => sessionStorage.setItem(key, value),
      removeItem: (key) => sessionStorage.removeItem(key),
    },
  }),
  returnButton: document.querySelector("#reader-cross-project-return"),
  enabled: () => serverState?.viewer?.crossProject === true,
  identity: () =>
    JSON.stringify([serverState?.documentID, serverState?.service, serverState?.revision]),
  request: (url, options) => transport.get(url, options),
  ...createCrossProjectPosition(article, {
    ready: () => manifest && sameSession(manifest, serverState),
    readSection: () => currentSection,
    captureAnchor: readingAnchor,
    release: () => readingPosition.release(),
    holdAnchor: () => readingPosition.hold(readingAnchor()),
  }),
});
let crossProjectRestoration = null;
let crossProjectRestoreFrame = null;
function retryCrossProjectReturn() {
  const attempt = crossProjectRestoration;
  if (!attempt) return;
  if (
    disposed ||
    attempt.sequence !== loadSequence ||
    !sameSession(attempt.snapshot, serverState) ||
    crossProjects.pendingReturn()?.transitionId !== attempt.record.transitionId
  ) {
    crossProjectRestoration = null;
    return;
  }
  if (crossProjects.restorePending(attempt.record)) crossProjectRestoration = null;
  else sections.schedule(0);
}
function scheduleCrossProjectReturn() {
  if (!crossProjectRestoration || crossProjectRestoreFrame !== null) return;
  crossProjectRestoreFrame = requestAnimationFrame(() => {
    crossProjectRestoreFrame = null;
    retryCrossProjectReturn();
  });
}
const crossProjectResize = new ResizeObserver(scheduleCrossProjectReturn);
crossProjectResize.observe(article);
const references = new ReferenceReturn(
  document.querySelector("#reader-reference-back"),
  (anchor) => {
    if (!manifest) return;
    pendingNavigation = null;
    if (readingPosition.hold(anchor)) {
      // Keep mounted mathematics and annotations instead of resetting the section.
      activity.state.cancel(loadSequence);
      loadSequence++;
      article.setAttribute("aria-busy", "false");
      activity.refresh();
      finishReferenceReturn(anchor, true);
      sections.schedule();
    } else {
      loadSection(manifest, sectionFor(manifest, anchor), { anchor, referenceReturn: anchor });
    }
  },
);

function finishReferenceReturn(anchor, restored) {
  if (restored) {
    history.replaceState(
      { readerAnchor: anchor, readerDocumentID: manifest.documentID },
      "",
      anchor.url,
    );
    article.focus({ preventScroll: true });
  }
  references.consume(anchor);
}
const changes = new ReaderChangeNavigation(document.querySelector("#reader-change-jump"), {
  manifest: () => manifest,
  revision: () => revision,
  selectionActive,
  navigate: jumpToChange,
});
const sectionCache = new Map();
const footnoteSections = new Map();
const graphics = new GraphicalAnnotations(
  article,
  () => revision,
  (change) => {
    const anchor = readingAnchor();
    change();
    restoreAnchor(anchor);
  },
  textSelectionActive,
  { getRttMs: () => transport.rttMs },
);
const canvases = new AdaptiveCanvases(
  article,
  () => revision,
  (change) => {
    const anchor = readingAnchor();
    change();
    restoreAnchor(anchor);
  },
  selectionActive,
);
const decorations = new MathDecorations(
  article,
  () => revision,
  () => graphics.schedule(),
  (change) => {
    const anchor = readingAnchor();
    change();
    restoreAnchor(anchor);
  },
  textSelectionActive,
  { getRttMs: () => transport.rttMs },
);
const sections = new ContinuousSections(article, {
  fetchSection,
  getRttMs: () => transport.rttMs,
  prepare: prepareSection,
  changed: mountedSectionsChanged,
  anchor: readingAnchor,
  restore: restoreAnchor,
});
const mathematics = new ResponsiveMath(article, {
  preserve(change) {
    const anchor = readingAnchor();
    change();
    restoreAnchor(anchor);
  },
  changed() {
    decorations.sync();
    graphics.schedule();
    canvases.schedule();
    selectionActions?.repaint();
    sections.schedule();
    annotations.schedule();
  },
  selectionActive: textSelectionActive,
  copyText: (range) => selectionActions?.copyTextFor(range) ?? null,
});
const annotations = new TextAnnotations(article, {
  async loadFootnote(target) {
    const document = manifest;
    const section = document?.anchors[target];
    if (!section) return null;
    const key = `${document.documentID}:${document.revision}:${section}`;
    if (!footnoteSections.has(key)) {
      const request = fetchSection(document, section)
        .then(parseDocument)
        .catch((error) => {
          footnoteSections.delete(key);
          throw error;
        });
      footnoteSections.set(key, request);
      while (footnoteSections.size > 6)
        footnoteSections.delete(footnoteSections.keys().next().value);
    }
    const parsed = await footnoteSections.get(key);
    if (manifest !== document) return null;
    const note = parsed.getElementById(target);
    if (!note?.closest('[role="doc-endnotes"]')) return null;
    (annotations.loadedFootnoteSections ??= new Set()).add(section);
    const copy = note.cloneNode(true);
    setLanguage(copy, languageOf(note) ?? "");
    return copy;
  },
  prepareNote(note) {
    prepareNotes(note, note.id);
    prepareResponsiveTables(note);
    containWideMathematics(note);
    mathematics.prepare(note);
    mathematics.sync();
  },
  preserve(change) {
    const anchor = readingAnchor();
    change();
    restoreAnchor(anchor);
  },
  changed() {
    mathematics.schedule();
    decorations.schedule();
    sections.schedule();
  },
});
let selectionActions;
import("./features/selection/controller.js")
  .then(({ ReaderSelectionActions }) => {
    selectionActions = new ReaderSelectionActions(article, {
      canHighlight: () => terminalEditor.canHighlight(),
      editorServer: terminalEditor.expected,
      editorAttachment: terminalEditor.attachment,
    });
    if (manifest && currentSection) selectionActions.onDocument(manifest, currentSection);
    if (serverState) selectionActions.connectionChanged(!serverState.offline);
  })
  .catch(() => {
    // Keep reading available during a mixed-version development update.
    document.querySelector("#reader-selection").hidden = true;
  });

function fingerprint(text) {
  let hash = 2166136261;
  for (const char of text) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}
function textOf(node) {
  return logicalTextIndex(node).text;
}

function noteGroup(after) {
  let group = after.nextElementSibling;
  if (!group?.classList.contains("flow-notes")) {
    group = document.createElement("aside");
    group.className = "flow-notes";
    setLanguage(group, uiLanguage());
    group.setAttribute("aria-label", "수식 해설");
    after.after(group);
  }
  return group;
}

function prepareNotes(root, section) {
  const marks = new Map();
  let noteNumber = 0;
  // Traverse in document order: a repeated tag resolves to its preceding mark.
  const nodes = [...root.querySelectorAll("[data-flow-mark], [data-flow-targets]")];
  for (const node of nodes) {
    if (node.hasAttribute("data-flow-mark")) {
      marks.set(node.dataset.flowMark, node);
      continue;
    }
    const targets = JSON.parse(node.dataset.flowTargets);
    const targetNodes = targets.map((tag) => marks.get(tag));
    const destination =
      node.closest(".flow-equation") ?? node.closest("p") ?? node.closest("math") ?? node;
    const group = noteGroup(destination);
    const note = document.createElement("div");
    note.className = "flow-note";
    setLanguage(note, languageOf(node) ?? "");
    note.id = `reader-note-${section}-${++noteNumber}`;
    if (node.dataset.flowGraphic) {
      const id = node.dataset.flowGraphic;
      graphics.register(id, targets, targetNodes, note);
    } else {
      note.append(...node.childNodes);
      annotations.register(targetNodes, note);
    }
    if (node.dataset.flowDiagnostic) {
      note.classList.add("flow-unresolved");
      note.dataset.flowDiagnostic = node.dataset.flowDiagnostic;
    }
    group.append(note);
    for (const target of targets) {
      const mark = marks.get(target);
      if (!mark) continue;
      const ids = (mark.dataset.readerNote ?? "").split(" ").filter(Boolean);
      ids.push(note.id);
      mark.dataset.readerNote = ids.join(" ");
      mark.setAttribute("aria-details", ids.join(" "));
    }
    // Empty MathML token containers would otherwise retain unwanted spacing.
    const parent = node.parentElement;
    node.remove();
    if (parent?.localName === "mtext" && !parent.childNodes.length) parent.remove();
  }
}

function indexDocument() {
  let heading = "document";
  const counts = new Map();
  const blockSelector = `${headingSelector},p,li,.flow-equation,figcaption,div[id],td,th`;
  blocks = [...article.querySelectorAll(blockSelector)].filter(
    (node) =>
      !node.closest(
        'svg,math,.flow-math-view,.flow-math-stage,.flow-notes,nav,[role="doc-endnotes"]',
      ) &&
      !(node.matches("td,th") && node.querySelector("[data-reader-key]")) &&
      !(node.matches("li") && node.querySelector(`[data-reader-key],${blockSelector}`)) &&
      !(
        node.tagName === "DIV" &&
        !node.classList.contains("flow-equation") &&
        node.querySelector(blockSelector)
      ),
  );
  for (const node of blocks) {
    if (node.matches(headingSelector)) heading = node.id || fingerprint(textOf(node));
    if (node.dataset.readerKey) continue;
    const base = node.id || `${heading}-${fingerprint(textOf(node))}`;
    const count = (counts.get(base) ?? 0) + 1;
    counts.set(base, count);
    node.dataset.readerKey = `${base}:${count}`;
    if (!node.id) node.id = `reader-block-${base}-${count}`;
  }
}

function containWideMathematics(root) {
  for (const math of root.querySelectorAll("math")) {
    if (math.closest("svg,.flow-equation") || math.parentElement.closest("math")) continue;
    const container = document.createElement("span");
    container.className = "flow-inline-equation";
    math.replaceWith(container);
    container.append(math);
  }
}

function textSelectionActive() {
  return (
    Boolean(gestures?.active) ||
    !window.getSelection()?.isCollapsed ||
    Boolean(document.querySelector("dialog[open]"))
  );
}

function selectionActive() {
  return Boolean(annotations.active) || textSelectionActive();
}

function parseDocument(html) {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  // Typst output is document content; it does not control the reader shell.
  parsed.querySelectorAll("script,iframe,object,embed,form,base").forEach((node) => node.remove());
  for (const node of parsed.querySelectorAll("*")) {
    for (const attribute of [...node.attributes]) {
      if (
        /^on/i.test(attribute.name) ||
        (/^(href|src|xlink:href)$/i.test(attribute.name) &&
          /^\s*javascript:/i.test(attribute.value))
      ) {
        node.removeAttribute(attribute.name);
      }
    }
  }
  return parsed;
}

const blockFingerprints = new WeakMap();
const noteMarkup =
  '[data-flow-mark],[data-flow-targets],[role="doc-noteref"],[role="doc-endnotes"],.flow-notes';

function prepareSection(html, section) {
  const parsed = parseDocument(html);
  const shellIdentity = `${manifest.documentID}:${revision}`;
  if (shellRevision !== shellIdentity) {
    setLanguage(article, languageOf(parsed.body) ?? "");
    document
      .querySelector("#reader-document-styles")
      .replaceChildren(...parsed.head.querySelectorAll("style"));
    // prettier-ignore
    document.title = parsed.title ? `${parsed.title} · Lagrangian Web Viewer` : "Lagrangian Web Viewer";
    shellRevision = shellIdentity;
  }
  const originalBlocks = new Map(
    [...parsed.body.children]
      .filter(
        (node) =>
          node.dataset.readerKey && !node.matches(noteMarkup) && !node.querySelector(noteMarkup),
      )
      .map((node) => [node, node.outerHTML]),
  );
  prepareNotes(parsed.body, section);
  annotations.prepareFootnotes(parsed.body, section);
  prepareResponsiveTables(parsed.body);
  containWideMathematics(parsed.body);
  for (const [node, source] of originalBlocks) {
    if (node.parentElement === parsed.body && !node.querySelector(noteMarkup))
      blockFingerprints.set(node, source + "\0" + node.outerHTML);
  }
  graphics.prepare(parsed.body);
  mathematics.prepare(parsed.body);
  const content = document.createDocumentFragment();
  content.append(...parsed.body.childNodes);
  return content;
}

function mountedSectionsChanged() {
  indexDocument();
  mathematics.sync();
  graphics.sync();
  canvases.sync();
  decorations.sync();
  annotations.sync();
  selectionActions?.repaint();
  // Run after ContinuousSections restores its own mutation anchor. A return
  // near a section boundary may need the new neighbor's height before scrolling.
  scheduleCrossProjectReturn();
}

function renderDocument(html, nextManifest, section, options) {
  crossProjectRestoration = null;
  readingPosition.release();
  const sequence = loadSequence;
  const gestureAtMount = changes.lastGesture;
  activity.state.mounting(sequence);
  activity.refresh();
  annotations.clear();
  annotations.loadedFootnoteSections?.clear();
  mathematics.clear();
  graphics.clear();
  decorations.clear();
  revision = nextManifest.revision;
  manifest = nextManifest;
  currentSection = section;
  const documentStorageKey = manifest.documentID
    ? `flow-reader:${manifest.documentID}`
    : preferences.key;
  if (documentStorageKey !== preferences.key) {
    preferences.key = documentStorageKey;
    appearance.restore();
  }
  // Older builds wrote this choice under the document key after mounting.
  // Restore it before offering capacity; newer explicit viewer choices win.
  const legacyCompilerChoice = preferences.read("compiler-enabled");
  if (
    compilerPreferences.read("compiler-enabled") === undefined &&
    typeof legacyCompilerChoice === "boolean"
  )
    compilerPreferences.write("compiler-enabled", legacyCompilerChoice);
  restoreCompilerLevel();
  browserCompiler.setEnabled(compilerLevel.value === "1");
  sections.reset(manifest, section, html);
  indexDocument();
  mathematics.sync();
  const restorePosition = () => {
    if (options.crossProjectReturn) {
      retryCrossProjectReturn();
    } else if (options.target) {
      const target = document.getElementById(options.target);
      if (Number.isFinite(options.referenceViewportY) && target) {
        scrollTargetTo(target, options.referenceViewportY);
        const anchor = readingPosition.capture(options.referenceViewportY);
        if (anchor) readingPosition.hold(anchor);
      } else {
        target?.scrollIntoView();
      }
      if (options.changeToken) readingPosition.hold(readingAnchor());
    } else if (options.anchor) {
      let restored = options.referenceReturn
        ? readingPosition.hold(options.anchor)
        : restoreAnchor(options.anchor);
      if (!restored && options.update && Number.isFinite(options.anchor.sectionFraction)) {
        restored = restoreAnchor({ ...options.anchor, fraction: options.anchor.sectionFraction });
      }
      if (options.referenceReturn) finishReferenceReturn(options.referenceReturn, restored);
    } else window.scrollTo(0, 0);
  };
  if (options.crossProjectReturn) {
    crossProjectRestoration = {
      record: options.crossProjectReturn,
      snapshot: nextManifest,
      sequence,
    };
  }
  // reset() can collapse the scroll range. Restore before yielding to layout or input.
  restorePosition();
  article.setAttribute("aria-busy", "false");
  canvases.onDocument();
  decorations.sync();
  graphics.sync();
  selectionActions?.onDocument(manifest, currentSection);
  outlineNavigation.index(manifest);
  pending = null;
  if (options.navigation && pendingNavigation === options.navigation) pendingNavigation = null;
  references.remember(options.referenceOrigin);
  requestAnimationFrame(() => {
    if (disposed || !sameSnapshot(manifest, nextManifest) || sequence !== loadSequence) return;
    if (changes.lastGesture === gestureAtMount) restorePosition();
    sections.schedule();
    activity.state.rendered(sequence);
    activity.refresh();
    changes.afterRender();
    selectionActions?.completeHighlightRender?.(manifest.revision);
  });
}

async function jumpToChange(change, automatic = false) {
  pendingNavigation = null;
  readingPosition.release();
  const local = document.getElementById(change.target);
  if (local && article.contains(local)) {
    activity.state.cancel(loadSequence);
    loadSequence++;
    activity.refresh();
    local.scrollIntoView({ behavior: "instant" });
    readingPosition.hold(readingAnchor());
    sections.schedule();
    changes.hide();
  } else {
    await loadSection(manifest, change.section, {
      target: change.target,
      changeToken: change.token,
      automaticChange: automatic,
    });
  }
}

function fragment() {
  try {
    return decodeURIComponent(location.hash.slice(1));
  } catch {
    return "";
  }
}

async function fetchSection(nextManifest, section, signal) {
  const key = sectionCacheKey(nextManifest, section);
  let html = sectionCache.get(key);
  if (html === undefined) {
    html = await transport.get(
      `api/sections/${encodeURIComponent(section)}?revision=${nextManifest.revision}`,
      { signal, format: "text" },
    );
  }
  if (signal?.aborted || !sameSnapshot(nextManifest, serverState))
    throw new DOMException("Document changed", "AbortError");
  cacheSection(sectionCache, key, html, transport.rttMs);
  return html;
}

function navigationHistory(section, target) {
  history.replaceState(
    { readerAnchor: readingAnchor(), readerDocumentID: manifest.documentID },
    "",
    location.href,
  );
  const url = new URL(location.href);
  url.searchParams.set("section", section);
  url.hash = target ? encodeURIComponent(target) : "";
  history.pushState(null, "", url);
}

async function loadSection(nextManifest, section, options = {}) {
  const sequence = ++loadSequence;
  const session = serverState;
  activity.state.begin(sequence, nextManifest.revision);
  activity.refresh();
  article.setAttribute("aria-busy", "true");
  try {
    const canReuse =
      options.update &&
      !options.crossProjectReturn &&
      !options.target &&
      !options.history &&
      !options.referenceReturn &&
      section === currentSection;
    const reuse =
      canReuse &&
      reusableSectionSlice(
        manifest,
        nextManifest,
        [...sections.entries.values()],
        annotations.loadedFootnoteSections,
      );
    const patchIDs =
      canReuse && !reuse
        ? sections.revisionPlan?.(nextManifest, annotations.loadedFootnoteSections)
        : null;
    const patch = patchIDs?.length
      ? new Map(
          await mapConcurrent(patchIDs, sections.concurrency, async (id) => [
            id,
            await fetchSection(nextManifest, id, options.signal),
          ]),
        )
      : null;
    // A section can finish mounting or be parked while the new bodies download.
    // Recheck the actual slice before applying the fetched revision.
    const currentPatch = patch
      ? sections.revisionPlan(nextManifest, annotations.loadedFootnoteSections)
      : null;
    const canPatch = currentPatch && currentPatch.every((id) => patch.has(id));
    const html =
      reuse || canPatch
        ? null
        : (patch?.get(section) ?? (await fetchSection(nextManifest, section, options.signal)));
    if (
      disposed ||
      options.signal?.aborted ||
      sequence !== loadSequence ||
      !sameSession(session, serverState) ||
      !sameSnapshot(nextManifest, serverState)
    )
      return;
    if (options.changeToken && !changes.allowPublication(nextManifest, options)) {
      activity.state.cancel(sequence);
      return;
    }
    // A source update must not dismiss a note or disturb a selection made while
    // its network request was in flight. Explicit navigation is the user's choice.
    if (options.update && selectionActive()) {
      pending = nextManifest;
      activity.state.cancel(sequence);
      return;
    }
    if (
      options.terminalFollow &&
      (nextManifest.revision !== revision || selectionActive() || changes.recentGesture())
    ) {
      activity.state.cancel(sequence);
      return;
    }
    if (
      options.update &&
      !options.crossProjectReturn &&
      manifest?.documentID === nextManifest.documentID
    ) {
      options.anchor = readingAnchor();
      const destination = sectionFor(nextManifest, options.anchor, options.target);
      if (destination !== section) return loadSection(nextManifest, destination, options);
    }
    if (options.history) navigationHistory(section, options.target);
    if (reuse || canPatch) {
      activity.state.mounting(sequence);
      manifest = nextManifest;
      revision = nextManifest.revision;
      pending = null;
      if (canPatch) {
        sections.patchRevision(manifest, patch, blockFingerprints);
      } else {
        shellRevision = `${manifest.documentID}:${revision}`;
        sections.adoptManifest(manifest);
      }
      outlineNavigation.index(manifest);
      selectionActions?.onDocument(manifest, currentSection);
      decorations.schedule();
      graphics.schedule();
      canvases.schedule();
      activity.state.rendered(sequence);
      changes.afterRender();
      selectionActions?.completeHighlightRender?.(manifest.revision);
      sections.schedule();
    } else renderDocument(html, nextManifest, section, options);
  } catch (error) {
    if (disposed || sequence !== loadSequence) return;
    if (error.name === "AbortError") {
      activity.state.cancel(sequence);
      return;
    }
    if (options.changeToken) changes.show();
    activity.state.error(sequence);
  } finally {
    if (sequence === loadSequence) article.setAttribute("aria-busy", "false");
    activity.refresh();
  }
}

function sectionFor(nextManifest, anchor, target) {
  return (
    nextManifest.anchors[target] ??
    nextManifest.blocks[anchor?.key] ??
    nextManifest.canvasIdentities?.[anchor?.canvasIdentity] ??
    (anchor?.id && !/^loc-\d+$/.test(anchor.id) ? nextManifest.anchors[anchor.id] : undefined) ??
    nextManifest.sections.find((section) => section.id === anchor?.section)?.id ??
    nextManifest.sections[0].id
  );
}

function scrollTargetTo(target, viewportY) {
  const rect = target.getBoundingClientRect();
  window.scrollBy({ top: rect.top - viewportY, behavior: "instant" });
}

function resolveNavigation(nextManifest, navigation) {
  const { target, outline } = navigation;
  if (nextManifest.anchors[target] && !/^loc-\d+$/.test(target)) return target;
  if (outline) {
    const match = nextManifest.outline.filter(
      (node) => node.title === outline.title && node.level === outline.level,
    )[outline.occurrence];
    return match?.id ?? null;
  }
  return nextManifest.anchors[target] ? target : null;
}

async function loadNavigation(nextManifest, navigation, signal) {
  const target = resolveNavigation(nextManifest, navigation);
  if (!target) {
    if (pendingNavigation === navigation) pendingNavigation = null;
    return;
  }
  changes.queue(nextManifest, true);
  // Track only the currently owned request. A restart invalidates its sequence;
  // an ordinary refresh must leave that same request running without duplication.
  const sequence = loadSequence + 1;
  navigation.sequence = sequence;
  try {
    await loadSection(nextManifest, nextManifest.anchors[target], {
      target,
      navigation,
      history: navigation.push,
      referenceOrigin: navigation.origin,
      referenceViewportY: navigation.reference ? navigation.viewportY : undefined,
      signal,
    });
  } finally {
    if (navigation.sequence === sequence) navigation.sequence = null;
  }
}

async function navigateAnchor(
  target,
  push = true,
  reference = false,
  source = null,
  outline = null,
) {
  if (!manifest) return;
  readingPosition.release();
  const section = manifest.anchors[target];
  const local = annotations.footnote(target) ?? document.getElementById(target);
  const sourceY = source?.getBoundingClientRect().top;
  const viewportY = Number.isFinite(sourceY) ? sourceY : 90;
  const origin = reference ? readingPosition.capture(viewportY) : null;
  const navigation = {
    documentID: manifest.documentID,
    target,
    outline,
    push,
    reference,
    viewportY,
    origin,
  };
  pendingNavigation = navigation;
  if (pending?.documentID === manifest.documentID && sameSnapshot(pending, serverState)) {
    await loadNavigation(pending, navigation);
  } else if (!sameSnapshot(manifest, serverState)) {
    requestRefresh();
    return;
  } else if (local && article.contains(local)) {
    // A newer local jump must supersede an earlier remote jump still fetching.
    activity.state.cancel(loadSequence);
    loadSequence++;
    activity.refresh();
    article.setAttribute("aria-busy", "false");
    if (push) navigationHistory(section ?? currentSection, target);
    if (reference) {
      scrollTargetTo(local, viewportY);
      const anchor = readingPosition.capture(viewportY);
      if (anchor) readingPosition.hold(anchor);
    } else {
      local.scrollIntoView();
    }
    references.remember(origin);
    pendingNavigation = null;
    if (local.dataset.noteKind === "footnote") local.focus({ preventScroll: true });
  } else if (section) {
    await loadNavigation(manifest, navigation);
  } else pendingNavigation = null;
  // A failed explicit request also needs recovery when SSE is otherwise healthy.
  if (pendingNavigation === navigation && navigation.sequence !== loadSequence) requestRefresh();
}

window.addEventListener("popstate", (event) => {
  pendingNavigation = null;
  if (!manifest) return;
  readingPosition.release();
  const anchor =
    !event.state?.readerDocumentID || event.state.readerDocumentID === manifest.documentID
      ? event.state?.readerAnchor
      : null;
  if (anchor) loadSection(manifest, sectionFor(manifest, anchor), { anchor });
  else if (fragment()) navigateAnchor(fragment(), false);
  else {
    const id = new URL(location.href).searchParams.get("section") ?? manifest.sections[0].id;
    if (manifest.sections.some((section) => section.id === id)) loadSection(manifest, id);
  }
});

article.addEventListener("click", (event) => {
  const link = event.target.closest('a[href^="#"]');
  if (
    link &&
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  ) {
    event.preventDefault();
    navigateAnchor(decodeURIComponent(link.getAttribute("href").slice(1)), true, true, link);
    return;
  }
});
outline.addEventListener("click", async (event) => {
  const link = event.target.closest("a");
  if (link) {
    event.preventDefault();
    drawer.close();
    await navigateAnchor(decodeURIComponent(link.hash.slice(1)), true, true, null, {
      title: link.dataset.outlineTitle,
      level: Number(link.dataset.level),
      occurrence: Number(link.dataset.outlineOccurrence),
    });
    article.focus({ preventScroll: true });
  }
});
function scheduleFontLayout() {
  if (disposed) return;
  mathematics.schedule();
  annotations.schedule();
  canvases.schedule();
  decorations.schedule();
  graphics.schedule();
}
const appearance = createFontSize({
  preferences,
  capture: readingAnchor,
  restore: restoreAnchor,
  changed: scheduleFontLayout,
});
gestures = new ReaderGestures(article, drawer, {
  getFont: () => appearance.size,
  setFont: appearance.set,
  previewFont: appearance.preview,
  cancelFont: appearance.cancelPreview,
  preview: document.querySelector("#reader-font-preview"),
  announce: document.querySelector("#reader-gesture-message"),
});
toolbarVisibility = createToolbarVisibility({
  toolbar: document.querySelector(".reader-toolbar"),
  readingSurface: article,
});
let saveTimer;
history.scrollRestoration = "manual";
function savePosition() {
  const anchor = readingAnchor();
  if (!anchor || !manifest) return;
  preferences.write("position", anchor);
  history.replaceState(
    { readerAnchor: anchor, readerDocumentID: manifest.documentID },
    "",
    location.href,
  );
}
window.addEventListener(
  "scroll",
  () => {
    readingPosition.remember();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(savePosition, 300);
  },
  { passive: true },
);
window.addEventListener("pagehide", (event) => {
  savePosition();
  if (!event.persisted) {
    disposed = true;
    browserCompiler.dispose();
    offline.dispose();
    diagnostics.dispose();
    gestures.dispose();
    toolbarVisibility.dispose();
    clearTimeout(saveTimer);
    recovery.dispose();
    transport.dispose();
    sections.dispose();
    activity.dispose();
    disposeTerminalBridge();
    selectionActions?.dispose();
    readingPosition.dispose();
    appearance.dispose();
    changes.dispose();
    references.dispose();
    crossProjects.dispose();
    crossProjectRestoration = null;
    crossProjectResize.disconnect();
    if (crossProjectRestoreFrame !== null) cancelAnimationFrame(crossProjectRestoreFrame);
    mathematics.dispose();
    canvases.dispose();
  }
});
appearance.restore();

function articleSelection() {
  const selection = window.getSelection();
  return Boolean(
    selection &&
      !selection.isCollapsed &&
      article.contains(selection.anchorNode) &&
      article.contains(selection.focusNode),
  );
}

activity = new ReaderActivity(document.querySelector("#reader-activity"), {
  logo: new StatusLogo(document.querySelector("#reader-logo"), { offline }),
  held: () =>
    !window.getSelection()?.isCollapsed
      ? "selection-held"
      : selectionActive()
        ? "interaction-held"
        : null,
  hasSelection: articleSelection,
  releaseSelection() {
    if (articleSelection()) window.getSelection().removeAllRanges();
  },
  resume() {
    if (pending || pendingNavigation) requestRefresh();
    if (!textSelectionActive()) scheduleFontLayout();
  },
});
window.__readerLogo = activity.logo;

function requestRefresh() {
  recovery.request();
}

async function fetchManifest(state, signal, bypass = false) {
  const path = `api/manifest?revision=${encodeURIComponent(state.revision)}`;
  const options = { signal, headers: { "X-Flow-Cache": "bypass" } };
  let candidate = await transport.get(path, bypass ? options : { signal });
  if (
    !bypass &&
    !state.offline &&
    (!sameSession(candidate, state) ||
      (state.changeToken !== undefined &&
        state.changeToken !== (candidate.lastChange?.token ?? null)))
  )
    candidate = await transport.get(path, options);
  if (!sameSession(candidate, state)) throw new Error("Reader session changed");
  // A bypass can still return the offline cache on network failure. Reject stale
  // online metadata so Recovery retries even when the SSE stream was healthy.
  if (
    !state.offline &&
    state.changeToken !== undefined &&
    state.changeToken !== (candidate.lastChange?.token ?? null)
  )
    throw new Error("Reader change token changed");
  return candidate;
}

// Keep only the latest request while OfflineReader owns snapshot deduplication.
let savingOffline = null;
let queuedOfflineSnapshot = null;
function saveOfflineSnapshot(snapshot) {
  queuedOfflineSnapshot = {
    documentID: snapshot.documentID,
    revision: snapshot.revision,
    service: [snapshot.service, snapshot.lastChange?.token ?? null],
  };
  if (!savingOffline) {
    savingOffline = Promise.resolve().then(async () => {
      try {
        while (queuedOfflineSnapshot) {
          const next = queuedOfflineSnapshot;
          queuedOfflineSnapshot = null;
          await offline.save(next);
        }
      } finally {
        savingOffline = null;
      }
    });
  }
  return savingOffline;
}

async function refresh(signal, current, pushedState) {
  const state = pushedState ?? (await transport.get("api/state", { signal }));
  if (!current()) return;
  if (pendingNavigation?.documentID !== state.documentID) pendingNavigation = null;
  if (!sameSession(serverState, state)) {
    activity.state.cancel(loadSequence);
    loadSequence++;
    if (!sameSnapshot(serverState, state)) {
      if (serverState?.documentID !== state.documentID) sectionCache.clear();
      footnoteSections.clear();
    }
    if (pending && !sameSession(pending, state)) pending = null;
  }
  if (
    typeof state.browserCompilerEnabled === "boolean" &&
    state.browserCompilerEnabled !== serverState?.browserCompilerEnabled
  )
    updateCompilerAvailability(state.browserCompilerEnabled);
  serverState = state;
  crossProjects.update();
  activity.state.update(state);
  activity.refresh();
  // An identical revision can survive a service restart. New selections use
  // its new identity; already captured selections retain the old identity.
  if (sameSnapshot(manifest, state)) {
    manifest.service = state.service;
    if (manifest.sourceMapStatus !== state.sourceMapStatus) {
      manifest.sourceMapStatus = state.sourceMapStatus;
      selectionActions?.syncSourceMapStatus(state.sourceMapStatus);
    }
  }
  terminalEditor.update(state.editorServer, state.editorAttachments);
  selectionActions?.updateActions();
  if (
    sameSnapshot(state, manifest) &&
    state.changeToken !== undefined &&
    state.changeToken !== (manifest.lastChange?.token ?? null)
  ) {
    const candidate = await fetchManifest(state, signal, !state.offline);
    if (!current()) return;
    manifest.lastChange = candidate.lastChange;
    changes.queue(manifest, awaitingEntryChange);
    if (candidate.lastChange) awaitingEntryChange = false;
    changes.afterRender();
  }
  activity.state.connected = !state.offline;
  if (state.offline)
    document.querySelector("#reader-offline-status").textContent = "저장된 문서를 읽고 있습니다.";
  status.dataset.state = state.offline ? "offline" : state.development ? "incomplete" : "ready";
  status.textContent = state.offline
    ? "오프라인으로 저장된 문서를 읽고 있습니다. 연결되면 최신 문서를 확인합니다."
    : state.development
      ? "개발 중인 읽기 화면입니다. 일부 그림·주석은 원본 확인이 필요합니다."
      : "";
  if (
    state.revision &&
    !sameSnapshot(state, manifest) &&
    (!sameSession(state, pending) ||
      (state.changeToken !== undefined &&
        state.changeToken !== (pending.lastChange?.token ?? null)))
  ) {
    const candidate = await fetchManifest(
      state,
      signal,
      sameSnapshot(state, pending) && !state.offline,
    );
    if (!current()) return;
    pending = candidate;
  }
  if (!selectionActive()) {
    if (
      pendingNavigation &&
      sameSnapshot(pending ?? manifest, state) &&
      pendingNavigation.sequence !== loadSequence
    ) {
      await loadNavigation(pending ?? manifest, pendingNavigation, signal);
      if (
        current() &&
        pendingNavigation &&
        pendingNavigation.sequence !== loadSequence &&
        !selectionActive()
      )
        return { retry: true };
    }
    if (pending && !pendingNavigation) {
      const crossProjectReturn = !revision ? crossProjects.pendingReturn() : null;
      const entryAnchor =
        !revision &&
        (!history.state?.readerDocumentID || history.state.readerDocumentID === pending.documentID)
          ? history.state?.readerAnchor
          : null;
      const sameDocument = manifest?.documentID === pending.documentID;
      const storedPosition = pending.documentID
        ? new DocumentStorage(`flow-reader:${pending.documentID}`).read("position", null)
        : preferences.read("position", null);
      const anchor = revision && sameDocument ? readingAnchor() : (entryAnchor ?? storedPosition);
      const navigationType = performance.getEntriesByType("navigation")[0]?.type;
      const resuming =
        !revision &&
        anchor?.url === location.href &&
        (Boolean(entryAnchor) || ["reload", "back_forward"].includes(navigationType));
      const target = !revision && !resuming ? fragment() : null;
      // New named links take precedence over a previous session's position.
      // Reload/history navigation restores its entry; section queries are entry hints.
      const sectionHint =
        !revision && !resuming && new URL(location.href).searchParams.get("section");
      const explicit =
        !revision &&
        (Boolean(crossProjectReturn) ||
          Boolean(target) ||
          Boolean(sectionHint) ||
          navigationType === "back_forward");
      if (!revision) awaitingEntryChange = explicit && !pending.lastChange;
      changes.queue(pending, explicit);
      const returnSection = crossProjectReturn?.entry.sectionId;
      const section =
        returnSection && pending.sections.some((item) => item.id === returnSection)
          ? returnSection
          : sectionHint && pending.sections.some((item) => item.id === sectionHint)
            ? (pending.anchors[target] ?? sectionHint)
            : sectionFor(pending, anchor, target);
      await loadSection(pending, section, {
        anchor,
        target,
        crossProjectReturn,
        update: true,
        signal,
      });
      if (current() && pending && !selectionActive()) return { retry: true };
    }
  }
  if (manifest && !state.offline) void saveOfflineSnapshot(manifest);
  selectionActions?.connectionChanged(!state.offline);
  activity.refresh();
}
const recovery = new ReaderRecovery({
  refresh,
  eventsPath: "api/events",
  disconnected() {
    activity.state.connected = false;
    activity.refresh();
  },
  resumed() {
    sections.resume();
    if (!textSelectionActive()) scheduleFontLayout();
  },
});
const disposeTerminalBridge = installTerminalBridge({
  enabled: terminalParameters.get("terminal") === "1",
  article,
  revision: () => revision,
  manifest: () => manifest,
  actions: () => selectionActions,
  // Explicit destinations retain priority over automatic editor following,
  // including mounted targets that the bridge reaches without loadSection().
  selectionActive: () => selectionActive() || Boolean(pendingNavigation),
  recentGesture: () => changes.recentGesture(),
  textOf,
  loadSection: (document, section) => loadSection(document, section, { terminalFollow: true }),
});
recovery.request();
// Polling is deliberately suspended offline; one cache-backed load restores the app.
if (navigator.onLine === false) {
  refresh(undefined, () => !disposed).catch(() => {
    status.textContent = "저장된 문서가 없습니다. 연결 후 문서를 열어 주세요.";
  });
}
