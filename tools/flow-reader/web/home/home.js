import {
  createArrowUpRightIcon,
  createPdfFolioIcon,
  createPencilIcon,
  createVernierSliderIcon,
  sanitizeProjectName,
  updateStatusGlyph,
} from "./icons.js";
import { pickDocumentVariants } from "./shared.js";
import { initPullToRefresh } from "./pull-refresh.js";
import { initSearchOverlay } from "./search.js";
import { initGraphView } from "./graph.js";

const $ = (id) => document.getElementById(id);
const node = (tag, text, className) => {
  const result = document.createElement(tag);
  if (text) result.textContent = text;
  if (className) result.className = className;
  return result;
};

let documents = [],
  inventoryKnown = false,
  projectSettingsEditable = false,
  csrf = "",
  projectSettingsCsrf = "",
  capability = "",
  management = false,
  oauthEligible = false,
  version = -1,
  instance = "",
  actionNotice = "",
  generation = 0,
  disposed = false,
  timer,
  busy = false,
  polling = false;

const controllers = new Set();
const channel =
  typeof BroadcastChannel === "function" ? new BroadcastChannel("lagrangian-home-account") : null;

async function request(path, body, headers = {}, { includeCapability = true } = {}) {
  const controller = new AbortController();
  controllers.add(controller);
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(`/api/home/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(includeCapability && capability ? { "X-Reader-Host-Capability": capability } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      signal: controller.signal,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "연결을 확인하지 못했습니다.");
    return result;
  } finally {
    clearTimeout(timeout);
    controllers.delete(controller);
  }
}

const documentCards = new Map();
let openPopoverRecord = null;

function resetCrossProjectReturn() {
  try {
    sessionStorage.removeItem("lagrangian:cross-project-return:v1");
    sessionStorage.removeItem("lagrangian:cross-project-pending:v1");
  } catch {
    /* Storage can be unavailable in private/embedded contexts. */
  }
}

function reconcileChildren(parent, children) {
  const retained = new Set(children);
  for (const child of [...parent.children]) {
    if (!retained.has(child)) child.remove();
  }
  let next = parent.firstElementChild;
  for (const child of children) {
    if (child === next) next = next.nextElementSibling;
    else parent.insertBefore(child, next);
  }
}

async function ensureProjectSettingsCsrf() {
  if (projectSettingsCsrf) return projectSettingsCsrf;
  const session = await request(
    "session",
    { purpose: "project-settings" },
    {},
    { includeCapability: false },
  );
  projectSettingsCsrf = session.csrf || "";
  return projectSettingsCsrf;
}

async function updateProjectSettings(docId, patch) {
  const token = await ensureProjectSettingsCsrf();
  try {
    const result = await request(
      `projects/${encodeURIComponent(docId)}`,
      patch,
      token ? { "X-Reader-CSRF": token } : {},
      { includeCapability: false },
    );
    if (result.csrf) projectSettingsCsrf = result.csrf;
    return result;
  } catch (err) {
    // Retry once if CSRF expired
    projectSettingsCsrf = "";
    const fresh = await ensureProjectSettingsCsrf();
    if (!fresh) throw err;
    const retry = await request(
      `projects/${encodeURIComponent(docId)}`,
      patch,
      { "X-Reader-CSRF": fresh },
      { includeCapability: false },
    );
    if (retry.csrf) projectSettingsCsrf = retry.csrf;
    return retry;
  }
}

function closeOpenPopover(restoreFocus = false) {
  if (!openPopoverRecord) return;
  const record = openPopoverRecord;
  openPopoverRecord = null;
  record.popover.hidden = true;
  record.trigger.setAttribute("aria-expanded", "false");
  record.exitRename();
  if (restoreFocus && record.trigger.isConnected) {
    record.trigger.focus({ preventScroll: true });
  }
}

function openPopoverFor(record) {
  if (openPopoverRecord === record) {
    closeOpenPopover(false);
    return;
  }
  closeOpenPopover(false);
  openPopoverRecord = record;
  record.popoverFeedback.textContent = "";
  record.popover.hidden = false;
  record.trigger.setAttribute("aria-expanded", "true");
}

function documentCard(doc) {
  let record = documentCards.get(doc.id);
  const cleanName = sanitizeProjectName(doc.name);
  if (!record) {
    const card = node("article", "", "document-card item");
    const info = node("div", "", "document-info");
    const titleRow = node("div", "", "document-title-row");
    const statusGlyph = node("span", "", "status-glyph");
    const title = node("h3");
    const primaryLink = node("a", "", "reader-link");
    primaryLink.addEventListener("click", resetCrossProjectReturn);
    const plainTitle = node("span");
    const noAddress = node("p", "공개 주소 없음", "feedback");

    titleRow.append(statusGlyph, title);
    info.append(titleRow, noAddress);

    // Bespoke 2-track Vernier Slider trigger + 3-Zone Borderless Project Settings Popover
    const anchor = node("div", "", "project-settings-anchor");
    const trigger = node("button", "", "project-settings-trigger");
    trigger.type = "button";
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.setAttribute("aria-expanded", "false");
    trigger.append(createVernierSliderIcon());

    const popover = node("div", "", "project-popover");
    popover.setAttribute("role", "dialog");
    popover.hidden = true;

    // Zone 1: Borderless Seamless Inline Title + Edit
    const zoneTitle = node("div", "", "popover-zone-title");
    const titleBtn = node("button", "", "popover-title-btn");
    titleBtn.type = "button";
    const titleBtnText = node("span", "", "popover-title-text");
    titleBtn.append(titleBtnText, createPencilIcon());

    const titleEdit = node("div", "", "popover-title-edit");
    titleEdit.hidden = true;
    const titleInput = node("input", "", "popover-title-input");
    titleInput.type = "text";
    titleInput.setAttribute("aria-label", "프로젝트 이름");
    const saveBadge = node("button", "↵", "popover-save-badge");
    saveBadge.type = "button";
    saveBadge.setAttribute("aria-label", "이름 저장");
    titleEdit.append(titleInput, saveBadge);
    zoneTitle.append(titleBtn, titleEdit);

    // Zone 2: Dedicated Full-Width [∫≡] PDF ↗ Launch Row
    const pdfRow = node("a", "", "popover-pdf-row");
    const pdfBadge = node("span", "", "popover-pdf-badge");
    pdfBadge.append(createPdfFolioIcon());
    const pdfLabel = node("span", "PDF", "popover-pdf-label");
    pdfRow.append(pdfBadge, pdfLabel, createArrowUpRightIcon());
    pdfRow.addEventListener("click", (event) => {
      if (pdfRow.getAttribute("aria-disabled") === "true") {
        event.preventDefault();
        return;
      }
      resetCrossProjectReturn();
      closeOpenPopover(false);
    });

    // Zone 3: Quiet Default Viewer Sliding Capsule [ Web | PDF ]
    const viewerRow = node("div", "", "popover-viewer-row");
    const viewerLabel = node("span", "기본 뷰어", "popover-viewer-label");
    const capsule = node("div", "", "viewer-capsule");
    capsule.setAttribute("role", "radiogroup");
    capsule.setAttribute("aria-label", "기본 뷰어");
    const webBtn = node("button", "Web", "viewer-capsule-btn");
    webBtn.type = "button";
    webBtn.setAttribute("role", "radio");
    const pdfBtn = node("button", "PDF", "viewer-capsule-btn");
    pdfBtn.type = "button";
    pdfBtn.setAttribute("role", "radio");
    capsule.append(webBtn, pdfBtn);
    viewerRow.append(viewerLabel, capsule);

    const popoverFeedback = node("p", "", "popover-feedback");
    popoverFeedback.setAttribute("role", "status");

    const webLink = node("a", "Web 열기", "popover-web-link");
    webLink.addEventListener("click", () => {
      resetCrossProjectReturn();
      closeOpenPopover(false);
    });
    popover.append(zoneTitle, pdfRow, viewerRow, popoverFeedback, webLink);
    anchor.append(trigger, popover);
    card.append(info, anchor);

    record = {
      id: doc.id,
      doc,
      card,
      title,
      primaryLink,
      plainTitle,
      statusGlyph,
      noAddress,
      anchor,
      trigger,
      popover,
      titleBtn,
      titleBtnText,
      titleEdit,
      titleInput,
      saveBadge,
      pdfRow,
      webLink,
      webBtn,
      pdfBtn,
      popoverFeedback,
      editing: false,
      saving: false,
      enterRename() {
        if (record.editing) return;
        record.editing = true;
        titleBtn.hidden = true;
        titleEdit.hidden = false;
        titleInput.value = sanitizeProjectName(record.doc.name);
        titleInput.focus?.({ preventScroll: true });
        titleInput.select?.();
      },
      exitRename() {
        if (!record.editing) return;
        record.editing = false;
        titleEdit.hidden = true;
        titleBtn.hidden = false;
      },
    };

    const commitRename = async () => {
      if (!record.editing || record.saving) return;
      const nextName = titleInput.value.trim();
      const currentName = sanitizeProjectName(record.doc.name);
      if (!nextName) {
        popoverFeedback.textContent = "이름을 입력해 주세요.";
        return;
      }
      if (nextName === currentName) {
        record.exitRename();
        return;
      }
      record.saving = true;
      popoverFeedback.textContent = "";
      try {
        await updateProjectSettings(record.id, { name: nextName });
        record.doc.name = nextName;
        record.exitRename();
        renderDocuments();
      } catch (err) {
        popoverFeedback.textContent = err.message || "이름을 변경하지 못했습니다.";
      } finally {
        record.saving = false;
      }
    };

    const selectViewer = async (viewer) => {
      if (record.saving) return;
      const currentViewer = record.doc.defaultViewer === "pdf" ? "pdf" : "html";
      if (currentViewer === viewer) return;
      record.saving = true;
      popoverFeedback.textContent = "";
      try {
        await updateProjectSettings(record.id, { defaultViewer: viewer });
        record.doc.defaultViewer = viewer;
        renderDocuments();
      } catch (err) {
        popoverFeedback.textContent = err.message || "기본 뷰어를 저장하지 못했습니다.";
      } finally {
        record.saving = false;
      }
    };

    trigger.addEventListener("click", (event) => {
      event.stopPropagation();
      openPopoverFor(record);
    });
    titleBtn.addEventListener("click", () => record.enterRename());
    saveBadge.addEventListener("click", commitRename);
    titleInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commitRename();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        record.exitRename();
        titleBtn.focus?.({ preventScroll: true });
      }
    });
    webBtn.addEventListener("click", () => selectViewer("html"));
    pdfBtn.addEventListener("click", () => selectViewer("pdf"));

    documentCards.set(doc.id, record);
  }

  record.doc = doc;
  const active = document.activeElement;
  const hadPrimaryFocus = active === record.primaryLink;

  updateStatusGlyph(record.statusGlyph, doc.state);

  const { primary, htmlVariant, pdfVariant } = pickDocumentVariants(doc);
  if (primary) {
    record.primaryLink.href = primary.url;
    record.primaryLink.dataset.kind = primary.kind;
    record.primaryLink.textContent = cleanName;
    record.primaryLink.setAttribute("aria-label", `${cleanName} · 열기`);
    reconcileChildren(record.title, [record.primaryLink]);
    record.noAddress.hidden = true;
  } else {
    record.plainTitle.textContent = cleanName;
    reconcileChildren(record.title, [record.plainTitle]);
    record.noAddress.hidden = false;
  }

  record.trigger.setAttribute("aria-label", `${cleanName} · 프로젝트 설정`);
  record.popover.setAttribute("aria-label", `${cleanName} 설정`);
  record.titleBtnText.textContent = cleanName;
  record.titleBtn.setAttribute("aria-label", `${cleanName} 이름 수정`);

  if (pdfVariant) {
    record.pdfRow.href = pdfVariant.url;
    record.pdfRow.removeAttribute("aria-disabled");
    record.pdfRow.setAttribute("aria-label", `${cleanName} · PDF 열기`);
  } else {
    record.pdfRow.removeAttribute("href");
    record.pdfRow.setAttribute("aria-disabled", "true");
    record.pdfRow.setAttribute("aria-label", `${cleanName} · PDF 준비 중`);
  }

  const isPdfDefault = doc.defaultViewer === "pdf";
  record.webLink.hidden = !htmlVariant || primary?.kind === "html";
  if (record.webLink.hidden) record.webLink.removeAttribute("href");
  else record.webLink.href = htmlVariant.url;
  record.titleBtn.disabled = !projectSettingsEditable;
  record.webBtn.disabled = !projectSettingsEditable;
  record.pdfBtn.disabled = !projectSettingsEditable;
  if (!projectSettingsEditable && record.editing) record.exitRename();
  record.webBtn.setAttribute("aria-checked", isPdfDefault ? "false" : "true");
  record.pdfBtn.setAttribute("aria-checked", isPdfDefault ? "true" : "false");

  if (hadPrimaryFocus && !primary) {
    $("documents").focus({ preventScroll: true });
  }

  return record.card;
}

function renderDocuments() {
  const list = $("document-list");
  const focused = document.activeElement;
  const hadFocus = list.contains(focused);
  reconcileChildren(list, documents.map(documentCard));
  const ids = new Set(documents.map((doc) => doc.id));
  for (const id of documentCards.keys()) {
    if (!ids.has(id)) {
      const record = documentCards.get(id);
      if (openPopoverRecord === record) openPopoverRecord = null;
      documentCards.delete(id);
    }
  }
  if (
    hadFocus &&
    document.activeElement !== focused &&
    !list.contains(document.activeElement) &&
    document.activeElement !== $("documents")
  ) {
    const target = focused.isConnected && list.contains(focused) ? focused : $("documents");
    target.focus({ preventScroll: true });
  }
  if (inventoryKnown && !documents.length && !$("inventory-message").dataset.error) {
    $("inventory-message").textContent =
      "아직 등록된 문서가 없습니다. 이 Mac의 Reader 설정에서 문서를 등록하세요.";
  } else if (documents.length && !$("inventory-message").dataset.error) {
    $("inventory-message").textContent = "";
  }
  searchController?.refresh?.();
}

function adopt(result) {
  if (instance === result.instance && result.version > version) {
    csrf = "";
    projectSettingsCsrf = "";
    actionNotice = "";
    $("account-notice").textContent = "";
  }
  if (instance && instance !== result.instance) {
    csrf = "";
    projectSettingsCsrf = "";
    capability = "";
    management = false;
    actionNotice = "";
    $("account-notice").textContent = "";
  }
  if (instance === result.instance && result.version < version) return false;
  instance = result.instance;
  version = result.version;
  return true;
}

function renderAccount(result) {
  if (!adopt(result)) return;
  oauthEligible = Boolean(result.eligible);
  management = Boolean(result.management && csrf);
  $("account-label").textContent = result.pending
    ? "로그인 대기 중"
    : result.signedIn
      ? "연결됨"
      : "연결되지 않음";
  $("account-label").dataset.state = result.signedIn ? "connected" : "unknown";
  $("plan-label").textContent = result.planEnabled
    ? "플랜 사용 권한이 부여되었습니다. 실제 모델 사용 여부는 별도 확인이 필요합니다."
    : result.signedIn
      ? "플랜 사용 권한은 확인되지 않았습니다."
      : "ChatGPT 연결 후 문서에서 대화를 시작할 수 있어요.";
  $("account-notice").textContent = actionNotice || result.notice || "";
  $("management-hint").textContent = result.eligible
    ? management
      ? "이 Mac에서 관리 중"
      : "이 Mac에서 바로 로그인하거나 로그아웃할 수 있어요."
    : "계정 관리는 이 Mac의 로컬 홈 화면에서 할 수 있어요. (Manage on this Mac)";
  $("unlock").hidden = !result.eligible || management;
  $("account-controls").hidden = !oauthEligible;
  $("account-picker-label").hidden = !management;
  $("account-picker").hidden = !management;
  $("cancel").hidden = !management || !result.pending;
  $("logout").hidden = !result.signedIn;
  $("login").hidden = Boolean(result.pending && management);
  if (!result.pending || !oauthEligible) {
    $("login-link").hidden = true;
    $("login-link").removeAttribute("href");
  }
  const picker = $("account-picker"),
    previous = picker.value;
  const choices = [{ id: "", label: "새 ChatGPT 계정" }, ...(result.accounts || [])];
  if (JSON.stringify(choices) !== picker.dataset.choices) {
    picker.replaceChildren(
      ...choices.map((a) => {
        const option = node("option", a.label);
        option.value = a.id;
        return option;
      }),
    );
    picker.dataset.choices = JSON.stringify(choices);
    picker.value = choices.some((a) => a.id === previous) ? previous : result.active || "";
  }
  $("models").hidden = !result.planEnabled;
  if (!result.signedIn) {
    $("model-list").replaceChildren();
    $("model-notice").textContent = "";
  }
}

function unavailable() {
  capability = "";
  csrf = "";
  projectSettingsCsrf = "";
  management = false;
  oauthEligible = false;
  $("account-label").textContent = "상태 미확인";
  $("account-label").dataset.state = "unknown";
  $("plan-label").textContent =
    "호스트 연결을 확인하세요. 이전 연결 상태를 현재 상태로 표시하지 않습니다.";
  $("account-controls").hidden = true;
  $("unlock").hidden = true;
  $("models").hidden = true;
  $("login-link").hidden = true;
  $("model-list").replaceChildren();
}

function schedule() {
  clearTimeout(timer);
  if (!disposed && !document.hidden) timer = setTimeout(refresh, 15000);
}

async function refresh() {
  if (disposed || document.hidden || polling || busy) return;
  polling = true;
  const current = generation;
  await Promise.allSettled([
    request("documents")
      .then((result) => {
        if (disposed || current !== generation) return;
        documents = result.documents;
        projectSettingsEditable = result.projectSettingsEditable === true;
        inventoryKnown = !result.loading;
        $("inventory-message").textContent =
          result.error || (result.loading ? "문서 목록을 확인하는 중…" : "");
        $("inventory-message").dataset.error = result.error || "";
        renderDocuments();
        $("host-state").textContent = "연결됨";
        const html = documents.filter((d) => d.variants.some((v) => v.kind === "html"));
        const ready = html.filter((d) => d.state === "ready").length;
        $("document-state").textContent = `${ready}개 준비 · ${html.length - ready}개 그 외 상태`;
        $("last-checked").textContent = result.checkedAt
          ? new Date(result.checkedAt * 1000).toLocaleTimeString("ko-KR", {
              hour: "2-digit",
              minute: "2-digit",
            })
          : "아직 확인하지 않음";
      })
      .catch(() => {
        if (disposed || current !== generation) return;
        $("host-state").textContent = "연결 확인 필요";
        documents = documents.map((d) => ({ ...d, state: "stale" }));
        $("inventory-message").textContent = documents.length
          ? "문서 목록을 갱신하지 못했습니다. 이전 목록입니다."
          : "문서 목록을 불러오지 못했습니다. 아래로 당겨 다시 확인해 주세요.";
        $("inventory-message").dataset.error = "stale";
        renderDocuments();
      }),
    request("account")
      .then((result) => {
        if (!disposed && current === generation) renderAccount(result);
      })
      .catch(() => {
        if (!disposed && current === generation) unavailable();
      }),
  ]);
  polling = false;
  schedule();
}

async function change(operation) {
  if (busy || disposed || !oauthEligible || (operation === "cancel" && !management)) return;
  busy = true;
  projectSettingsCsrf = "";
  actionNotice = "";
  $("account-notice").textContent = "";
  generation++;
  clearTimeout(timer);
  for (const controller of controllers) controller.abort();
  const current = generation;
  for (const button of $("account-controls").querySelectorAll("button")) button.disabled = true;
  try {
    if (!csrf && operation !== "cancel") {
      const session = await request("session", { purpose: "oauth" });
      if (disposed || current !== generation || !adopt(session)) return;
      csrf = session.csrf || "";
    }
    const result = await request(
      "account",
      { operation, registration: management ? $("account-picker").value || null : null },
      { "X-Reader-CSRF": csrf },
    );
    if (disposed || current !== generation) return;
    if (!adopt(result)) return;
    csrf = result.csrf || "";
    if (operation === "logout") capability = "";
    const status = await request("account");
    if (disposed || current !== generation) return;
    renderAccount(status);
    if (
      instance !== result.instance ||
      version !== result.version ||
      status.instance !== result.instance ||
      status.version !== result.version
    )
      return;
    if (result.authUrl) {
      const url = new URL(result.authUrl);
      if (url.origin !== "https://auth.openai.com")
        throw new Error("로그인 주소를 확인할 수 없습니다.");
      $("login-link").href = url.href;
      $("login-link").hidden = false;
      location.assign(url.href);
    }
    actionNotice = result.notice || "";
    $("account-notice").textContent =
      actionNotice ||
      status.notice ||
      (result.authUrl ? "이 Mac의 브라우저에서 로그인을 완료하세요." : "");
    channel?.postMessage("changed");
  } catch (error) {
    if (!disposed && current === generation) {
      unavailable();
      $("account-notice").textContent =
        `${error.message} 작업을 자동으로 다시 실행하지 않습니다. 상태를 새로고침하세요.`;
    }
  } finally {
    busy = false;
    for (const button of $("account-controls").querySelectorAll("button")) button.disabled = false;
    schedule();
  }
}

$("unlock").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;
  busy = true;
  projectSettingsCsrf = "";
  actionNotice = "";
  $("account-notice").textContent = "";
  generation++;
  const current = generation,
    proof = $("host-proof").value;
  $("host-proof").value = "";
  try {
    const result = await request("session", {}, { "X-Reader-Host-Capability": proof });
    if (disposed || current !== generation) return;
    if (!result.management) throw new Error("이 Mac의 확인값을 입력하세요.");
    adopt(result);
    capability = proof;
    csrf = result.csrf;
    const status = await request("account");
    if (!disposed && current === generation) renderAccount(status);
  } catch (error) {
    if (!disposed && current === generation) $("account-notice").textContent = error.message;
  } finally {
    busy = false;
    schedule();
  }
});

for (const operation of ["login", "cancel", "logout"]) {
  $(operation).addEventListener("click", () => change(operation));
}

$("models").addEventListener("click", async () => {
  const current = generation;
  $("models").disabled = true;
  try {
    const result = await request("models");
    if (disposed || current !== generation || !adopt(result)) return;
    $("model-notice").textContent = result.notice;
    $("model-list").replaceChildren(...result.models.map((m) => node("li", m.label)));
  } catch {
    if (!disposed && current === generation)
      $("model-notice").textContent = "모델 목록을 확인하지 못했습니다.";
  } finally {
    $("models").disabled = false;
  }
});

// Close project popover on outside click or Escape
document.addEventListener("pointerdown", (event) => {
  if (openPopoverRecord && !openPopoverRecord.anchor.contains(event.target)) {
    closeOpenPopover(false);
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && openPopoverRecord && !openPopoverRecord.editing) {
    event.preventDefault();
    closeOpenPopover(true);
  }
});

const settings = $("settings");
$("settings-open").addEventListener("click", () => {
  closeOpenPopover(false);
  settings.showModal();
});
$("settings-close").addEventListener("click", () => settings.close());

function openConnection() {
  if (location.hash !== "#connection") return;
  if (!settings.open) settings.showModal();
  $("connection").focus({ preventScroll: true });
  $("connection").scrollIntoView({ block: "start" });
}
window.addEventListener("hashchange", openConnection);
openConnection();

// Search Overlay
const searchController = initSearchOverlay({
  overlay: $("search-overlay"),
  openButton: $("search-open"),
  closeButton: $("search-close"),
  input: $("search-input"),
  resultsContainer: $("search-results"),
  statusEl: $("search-status"),
  elapsedEl: $("search-elapsed"),
  scopeButtons: [...($("search-overlay")?.querySelectorAll?.("button[data-scope]") || [])],
  getDocuments: () => documents,
  onNavigate: resetCrossProjectReturn,
});

// Constellation Graph View
const graphController = initGraphView({
  section: $("graph-view"),
  canvas: $("graph-canvas"),
  backButton: $("graph-back"),
  openButton: $("graph-open"),
  statsEl: $("graph-stats"),
  statusEl: $("graph-status"),
  inspectorEl: $("graph-inspector"),
  filterButtons: [...($("graph-view")?.querySelectorAll?.("button[data-filter]") || [])],
  zoomInBtn: $("graph-zoom-in"),
  zoomOutBtn: $("graph-zoom-out"),
  zoomResetBtn: $("graph-zoom-reset"),
  onEnter: () => {
    closeOpenPopover(false);
    $("documents").hidden = true;
    $("graph-open")?.setAttribute("aria-pressed", "true");
    document.body?.classList?.add("is-graph-mode");
  },
  onExit: () => {
    $("documents").hidden = false;
    $("graph-open")?.setAttribute("aria-pressed", "false");
    document.body?.classList?.remove("is-graph-mode");
  },
  onNavigate: resetCrossProjectReturn,
});

// Pull-to-Refresh + ⌘R
const disposePullRefresh = initPullToRefresh({
  indicator: $("pull-refresh"),
  onRefresh: refresh,
  isEnabled: () => !graphController.isOpen() && !searchController.isOpen() && !settings.open,
});

document.addEventListener("visibilitychange", () => {
  clearTimeout(timer);
  if (document.hidden) {
    generation++;
    for (const c of controllers) c.abort();
  } else refresh();
});

window.addEventListener("pagehide", () => {
  capability = "";
  csrf = "";
  projectSettingsCsrf = "";
  disposed = true;
  generation++;
  clearTimeout(timer);
  for (const c of controllers) c.abort();
  disposePullRefresh();
  searchController.dispose();
  graphController.dispose();
  channel?.close();
});

window.addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});

window.addEventListener("offline", () => {
  generation++;
  for (const c of controllers) c.abort();
  unavailable();
  $("host-state").textContent = "오프라인";
});

window.addEventListener("online", refresh);

if (channel) {
  channel.onmessage = () => {
    generation++;
    csrf = "";
    projectSettingsCsrf = "";
    actionNotice = "";
    $("account-notice").textContent = "";
    unavailable();
    refresh();
  };
}

refresh();
