import assert from "node:assert/strict";
import test from "node:test";

// Exercise the delivered Homepage with explicit events and a scoped transport.
// Credentials, real browser storage and provider requests are never involved.
async function homepage(
  t,
  {
    eligible = true,
    retainedManagementCookie = false,
    authUrl = "https://auth.openai.com/authorize?state=fixture",
    hash = "",
    inventory = [],
    documentsFail = false,
  } = {},
) {
  class Element extends EventTarget {
    constructor() {
      super();
      this.listeners = new Map();
      this.children = [];
      this.dataset = {};
      this.style = {};
      this.value = "";
      this.hidden = false;
      this.className = "";
      this.classList = {
        add: () => {},
        remove: () => {},
        toggle: () => {},
      };
    }
    addEventListener(name, listener, options) {
      this.listeners.set(name, listener);
      super.addEventListener(name, listener, options);
    }
    replaceChildren(...children) {
      this.children = [];
      this.append(...children);
    }
    append(...children) {
      for (const child of children) this.insertBefore(child, null);
    }
    insertBefore(child, before) {
      child.remove();
      const index = before ? this.children.indexOf(before) : this.children.length;
      this.children.splice(index, 0, child);
      child.parent = this;
    }
    remove() {
      if (this.parent) {
        if (this === document.activeElement || this.contains(document.activeElement))
          document.activeElement = null;
        const index = this.parent.children.indexOf(this);
        if (index >= 0) this.parent.children.splice(index, 1);
        this.parent = null;
      }
    }
    get parentElement() {
      return this.parent || null;
    }
    get firstElementChild() {
      return this.children[0] || null;
    }
    get nextElementSibling() {
      if (!this.parent) return null;
      return this.parent.children[this.parent.children.indexOf(this) + 1] || null;
    }
    setAttribute(name, value) {
      this[name] = value;
    }
    getAttribute(name) {
      return this[name] ?? null;
    }
    get isConnected() {
      return Boolean(this.parent);
    }
    removeAttribute(name) {
      delete this[name];
    }
    showModal() {
      this.open = true;
    }
    close() {
      this.open = false;
    }
    focus() {
      this.focused = true;
      document.activeElement = this;
    }
    select() {}
    scrollIntoView() {}
    contains(child) {
      return this === child || this.children.some((item) => item === child || item.contains(child));
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
  }
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      const el = new Element();
      el.parent = document;
      elements.set(id, el);
    }
    return elements.get(id);
  };
  const document = Object.assign(new Element(), {
    hidden: false,
    body: new Element(),
    documentElement: new Element(),
    getElementById: element,
    createElement: (tag) => Object.assign(new Element(), { localName: tag }),
    createElementNS: (_ns, tag) => Object.assign(new Element(), { localName: tag }),
    createTextNode: (text) => Object.assign(new Element(), { textContent: text }),
  });
  const window = new EventTarget();
  window.scrollY = 0;
  window.requestAnimationFrame = () => 1;
  window.cancelAnimationFrame = () => {};
  const state = {
    instance: "first-start",
    version: 0,
    signedIn: true,
    pending: false,
    notices: {},
    documentsFail,
  };
  let csrf = "",
    projectCsrf = "",
    managementSession = retainedManagementCookie;
  const calls = [],
    destinations = [];
  const fetch = async (path, options = {}) => {
    calls.push({ path, ...options });
    const capability = options.headers?.["X-Reader-Host-Capability"];
    let result = { instance: state.instance, version: state.version };
    if (path.endsWith("documents")) {
      if (state.documentsFail)
        return {
          ok: false,
          status: 503,
          json: async () => ({ error: "Synthetic documents failure" }),
        };
      result = { documents: inventory, loading: false, projectSettingsEditable: eligible };
    }
    if (path.endsWith("session")) {
      const body = JSON.parse(options.body || "{}");
      if (body.purpose === "project-settings") {
        projectCsrf = `proj-csrf-${state.version}`;
        result = { ...result, csrf: projectCsrf, purpose: "project-settings" };
        return { ok: true, json: async () => result };
      }
      assert.ok(eligible);
      const manage = capability === "private-proof";
      if (!manage) assert.equal(body.purpose, "oauth");
      managementSession ||= manage;
      csrf = `csrf-${state.version}`;
      result = { ...result, management: manage, csrf };
    }
    if (path.includes("/api/home/projects/") && options.method === "POST") {
      assert.equal(options.headers?.["X-Reader-CSRF"], projectCsrf);
      const id = decodeURIComponent(path.split("/api/home/projects/")[1]);
      const patch = JSON.parse(options.body || "{}");
      const doc = inventory.find((d) => d.id === id);
      if (doc) {
        if (patch.name) doc.name = patch.name;
        if (patch.defaultViewer) doc.defaultViewer = patch.defaultViewer;
      }
      result = { ok: true, id, ...patch, csrf: projectCsrf };
      return { ok: true, json: async () => result };
    }
    if (path.endsWith("account") && options.method === "POST") {
      assert.ok(eligible);
      assert.ok(csrf);
      assert.equal(options.headers["X-Reader-CSRF"], csrf);
      const operation = JSON.parse(options.body).operation;
      const manage = Boolean(capability && managementSession);
      if (operation === "cancel") {
        assert.equal(capability, "private-proof");
        assert.ok(managementSession);
      }
      if (operation === "login") state.pending = true;
      else state.pending = false;
      if (operation === "logout") {
        state.signedIn = false;
        managementSession = false;
      }
      csrf = operation === "logout" ? "" : `csrf-${++state.version}`;
      result = {
        ...result,
        version: state.version,
        csrf,
        management: manage && operation !== "logout",
        notice: state.notices[operation] || "",
        ...(operation === "login" ? { authUrl } : {}),
      };
    } else if (path.endsWith("account")) {
      result = {
        ...result,
        signedIn: state.signedIn,
        pending: state.pending,
        eligible,
        management: Boolean(capability && managementSession),
      };
    }
    return { ok: true, json: async () => result };
  };
  const globals = {
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    document,
    window,
    fetch,
    BroadcastChannel: undefined,
    location: { hash, pathname: "/", search: "", assign: (url) => destinations.push(url) },
    history: { pushState() {}, replaceState() {} },
    localStorage: { setItem: () => assert.fail("proof/CSRF must not enter storage") },
    sessionStorage: {
      removeItem() {},
      setItem: () => assert.fail("proof/CSRF must not enter storage"),
    },
  };
  const saved = new Map();
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  t.after(() => {
    window.dispatchEvent(new Event("pagehide"));
    for (const [key, descriptor] of saved.entries()) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  await import(`../web/home/home.js?account=${Math.random()}`);
  await new Promise(setImmediate);
  const click = (id) => element(id).listeners.get("click")({ stopPropagation() {}, preventDefault() {} });
  const triggerRefresh = async () => {
    window.dispatchEvent(new Event("online"));
    await new Promise(setImmediate);
    await new Promise(setImmediate);
  };
  const unlock = async () => {
    element("host-proof").value = "private-proof";
    await element("unlock").listeners.get("submit")({ preventDefault() {} });
    assert.equal(element("host-proof").value, "");
  };
  return {
    element,
    calls,
    destinations,
    click,
    triggerRefresh,
    unlock,
    state,
    window,
    document,
    location: globals.location,
  };
}

test("initial documents failure does not claim a retained list", async (t) => {
  const { element, calls } = await homepage(t, { documentsFail: true });
  assert.doesNotMatch(element("inventory-message").textContent, /이전 목록/);
  assert.match(element("inventory-message").textContent, /불러오지 못했습니다/);
  assert.equal(element("inventory-message").dataset.error, "stale");
  assert.equal(element("document-list").children.length, 0);
  assert.equal(element("host-state").textContent, "연결 확인 필요");
  assert.ok(
    calls.filter((call) => call.path.endsWith("documents")).every((call) => call.method === "GET"),
  );
});

test("documents failure retains actual stale entries, identity and focus", async (t) => {
  const inventory = [
    {
      id: "doc",
      name: "Typst always preview · 문서",
      state: "ready",
      variants: [{ kind: "html", url: "https://example.test/html" }],
    },
  ];
  const { element, state, triggerRefresh, document } = await homepage(t, { inventory });
  const card = element("document-list").children[0];
  const titleRow = card.children[0].children[0];
  const statusGlyph = titleRow.children[0];
  const title = titleRow.children[1];
  const link = title.children[0];
  assert.equal(link.textContent, "문서");
  assert.equal(statusGlyph.dataset.state, "ready");
  link.focus();
  state.documentsFail = true;
  await triggerRefresh();
  assert.equal(
    element("inventory-message").textContent,
    "문서 목록을 갱신하지 못했습니다. 이전 목록입니다.",
  );
  assert.equal(element("inventory-message").dataset.error, "stale");
  assert.equal(element("document-list").children[0], card);
  assert.equal(title.children[0], link);
  assert.equal(link.href, inventory[0].variants[0].url);
  assert.equal(statusGlyph.dataset.state, "stale");
  assert.equal(document.activeElement, link);
});

for (const initialFailure of [true, false])
  test(`documents refresh recovers message and status after ${initialFailure ? "initial" : "retained"} failure`, async (t) => {
    const inventory = [
      {
        id: "doc",
        name: "문서",
        state: "ready",
        variants: [{ kind: "html", url: "https://example.test/html" }],
      },
    ];
    const { element, state, triggerRefresh } = await homepage(t, {
      inventory,
      documentsFail: initialFailure,
    });
    const priorCard = element("document-list").children[0];
    if (!initialFailure) {
      state.documentsFail = true;
      await triggerRefresh();
      assert.equal(priorCard.children[0].children[0].children[0].dataset.state, "stale");
    }
    assert.equal(element("inventory-message").dataset.error, "stale");
    state.documentsFail = false;
    await triggerRefresh();
    assert.equal(element("inventory-message").textContent, "");
    assert.equal(element("inventory-message").dataset.error, "");
    assert.equal(element("document-list").children.length, 1);
    const card = element("document-list").children[0];
    assert.equal(card.children[0].children[0].children[0].dataset.state, "ready");
    assert.equal(element("host-state").textContent, "연결됨");
    if (priorCard) assert.equal(card, priorCard);
  });

test("local login/logout work before unlock with OAuth CSRF and direct OpenAI navigation", async (t) => {
  const { element, calls, destinations, click } = await homepage(t);
  assert.ok(calls.every((call) => call.method === "GET"));
  assert.equal(element("account-controls").hidden, false);
  assert.equal(element("account-picker").hidden, true);
  await click("login");
  assert.deepEqual(destinations, ["https://auth.openai.com/authorize?state=fixture"]);
  assert.equal(element("login").hidden, false, "local OAuth can be restarted without unlocking");
  assert.equal(element("logout").hidden, false);
  assert.equal(element("cancel").hidden, true);
  const before = calls.length;
  await click("cancel");
  assert.equal(calls.length, before, "OAuth permission cannot cancel login");
  await click("logout");
  assert.equal(
    element("account-controls").hidden,
    false,
    "local sign-in remains available after logout",
  );
  await click("login");
  assert.equal(calls.filter((call) => call.path.endsWith("session")).length, 2);
  assert.ok(calls.every((call) => !call.headers["X-Reader-Host-Capability"]));
  assert.equal(
    calls.filter((call) => call.path.endsWith("account") && call.method === "POST").length,
    3,
  );
});

test("management keeps proof in memory for cancel and survives explicit unlock after restart", async (t) => {
  const { element, calls, click, unlock, state } = await homepage(t);
  await unlock();
  assert.equal(element("account-picker").hidden, false);
  await click("login");
  assert.equal(element("cancel").hidden, false);
  await click("cancel");
  state.instance = "second-start";
  await unlock();
  await click("cancel");
  await click("logout");
  assert.equal(calls.at(-1).headers["X-Reader-Host-Capability"], undefined);
  assert.equal(element("account-picker").hidden, true);
  const mutations = calls.filter((call) => call.path.endsWith("account") && call.method === "POST");
  assert.equal(mutations.length, 4);
  assert.ok(
    mutations.every((call) => call.headers["X-Reader-Host-Capability"] === "private-proof"),
  );
});

test("a fresh page with a retained management cookie can log in and out using OAuth CSRF", async (t) => {
  const { element, calls, destinations, click } = await homepage(t, {
    retainedManagementCookie: true,
  });
  assert.equal(element("account-picker").hidden, true);
  await click("login");
  assert.equal(destinations.length, 1);
  assert.equal(element("cancel").hidden, true);
  await click("logout");
  assert.equal(element("account-controls").hidden, false);
  assert.ok(calls.every((call) => !call.headers["X-Reader-Host-Capability"]));
  assert.deepEqual(
    calls
      .filter((call) => call.path.endsWith("account") && call.method === "POST")
      .map((call) => JSON.parse(call.body).operation),
    ["login", "logout"],
  );
});

test("remote Homepage remains status-only and cannot trigger OAuth session or mutations", async (t) => {
  const { element, calls, click, destinations } = await homepage(t, { eligible: false });
  assert.equal(element("account-controls").hidden, true);
  assert.equal(element("unlock").hidden, true);
  const count = calls.length;
  for (const operation of ["login", "logout", "cancel"]) await click(operation);
  assert.equal(calls.length, count);
  assert.deepEqual(destinations, []);
});

test("credential changes require fresh OAuth CSRF on the next explicit action", async (t) => {
  const { click, calls, state, triggerRefresh } = await homepage(t);
  await click("login");
  state.version++;
  state.signedIn = true;
  state.pending = false;
  await triggerRefresh();
  await click("logout");
  assert.equal(calls.filter((call) => call.path.endsWith("session")).length, 2);
});

test("login never navigates to an untrusted provider URL", async (t) => {
  const { click, destinations, element, triggerRefresh } = await homepage(t, {
    authUrl: "https://attacker.invalid/authorize",
  });
  await click("login");
  assert.deepEqual(destinations, []);
  assert.equal(element("account-controls").hidden, true);
  assert.match(element("account-notice").textContent, /로그인 주소/);
  await triggerRefresh();
  assert.equal(element("account-notice").textContent, "");
});

test("settings opens for connection hashes and explicit controls", async (t) => {
  const { element, click, window, location } = await homepage(t, { hash: "#connection" });
  assert.equal(element("settings").open, true);
  assert.equal(element("connection").focused, true);
  click("settings-close");
  assert.equal(element("settings").open, false);
  click("settings-open");
  assert.equal(element("settings").open, true);
  click("settings-close");
  location.hash = "#connection";
  window.dispatchEvent(new Event("hashchange"));
  assert.equal(element("settings").open, true);
});

test("action notice survives polling and is replaced or cleared by later authority", async (t) => {
  const { element, click, state, calls, triggerRefresh } = await homepage(t);
  state.notices.logout = "Remote revocation was not confirmed.";
  state.notices.login = "New login notice";
  await click("logout");
  assert.equal(element("account-notice").textContent, state.notices.logout);
  await triggerRefresh();
  assert.equal(element("account-notice").textContent, state.notices.logout);
  await click("login");
  assert.equal(element("account-notice").textContent, state.notices.login);
  await triggerRefresh();
  assert.equal(element("account-notice").textContent, state.notices.login);
  state.version++;
  await triggerRefresh();
  assert.equal(element("account-notice").textContent, "");
  state.notices.logout = "Host-specific notice";
  await click("logout");
  assert.equal(element("account-notice").textContent, state.notices.logout);
  state.instance = "new-host";
  state.version = 0;
  await triggerRefresh();
  assert.equal(element("account-notice").textContent, "");
  assert.equal(calls.filter((c) => c.path.endsWith("account") && c.method === "POST").length, 3);
  assert.equal(calls.filter((c) => c.path.endsWith("models")).length, 0);
});

test("project settings popover supports inline rename, PDF launch, and defaultViewer toggle", async (t) => {
  const inventory = [
    {
      id: "pde",
      name: "Typst always preview · Partial Differential Equations",
      state: "ready",
      defaultViewer: "html",
      variants: [
        { kind: "html", url: "javascript:alert(1)" },
        { kind: "html", url: "https://example.test/d/pde/" },
        { kind: "paged", url: "https://example.test/p/pde/" },
      ],
    },
  ];
  const { element, calls } = await homepage(t, { inventory });
  const card = element("document-list").children[0];
  const link = card.children[0].children[0].children[1].children[0];
  const anchor = card.children[1];
  const trigger = anchor.children[0];
  const popover = anchor.children[1];

  assert.equal(link.textContent, "Partial Differential Equations");
  assert.equal(link.href, "https://example.test/d/pde/");
  assert.equal(popover.hidden, true);

  // Open popover
  trigger.listeners.get("click")({ stopPropagation() {} });
  assert.equal(popover.hidden, false);
  assert.equal(trigger["aria-expanded"], "true");

  // Zone 2: PDF row
  const pdfRow = popover.children[1];
  assert.equal(pdfRow.href, "https://example.test/p/pde/");
  assert.equal(pdfRow.children[1].textContent, "PDF");

  // Zone 1: Inline rename
  const zoneTitle = popover.children[0];
  const titleBtn = zoneTitle.children[0];
  const titleEdit = zoneTitle.children[1];
  const titleInput = titleEdit.children[0];
  const saveBadge = titleEdit.children[1];
  titleBtn.listeners.get("click")();
  assert.equal(titleEdit.hidden, false);
  titleInput.value = "PDE Notes";
  await saveBadge.listeners.get("click")();
  assert.equal(link.textContent, "PDE Notes");
  assert.equal(titleEdit.hidden, true);

  // Zone 3: Default viewer capsule -> PDF
  const viewerRow = popover.children[2];
  const capsule = viewerRow.children[1];
  const pdfBtn = capsule.children[1];
  await pdfBtn.listeners.get("click")();
  assert.equal(link.href, "https://example.test/p/pde/");
  assert.equal(pdfBtn["aria-checked"], "true");

  // Verify project-settings session & project mutation endpoints were called without capability
  const projSessionCalls = calls.filter(
    (c) => c.path.endsWith("session") && JSON.parse(c.body || "{}").purpose === "project-settings",
  );
  const projCalls = calls.filter((c) => c.path.includes("/api/home/projects/pde"));
  assert.equal(projSessionCalls.length, 1);
  assert.equal(projCalls.length, 2);
  assert.ok(projSessionCalls.every((c) => !c.headers["X-Reader-Host-Capability"]));
  assert.ok(projCalls.every((c) => !c.headers["X-Reader-Host-Capability"]));
});

test("project settings omits host capability after unlock and refreshes CSRF after session rotation", async (t) => {
  const inventory = [
    {
      id: "pde",
      name: "PDE",
      state: "ready",
      defaultViewer: "html",
      variants: [
        { kind: "html", url: "https://example.test/d/pde/" },
        { kind: "paged", url: "https://example.test/p/pde/" },
      ],
    },
  ];
  const { element, calls, unlock, state, triggerRefresh } = await homepage(t, { inventory });
  await unlock();

  const card = element("document-list").children[0];
  const popover = card.children[1].children[1];
  const pdfBtn = popover.children[2].children[1].children[1];
  const webBtn = popover.children[2].children[1].children[0];

  await pdfBtn.listeners.get("click")();
  // Session version bump must clear cached projectSettingsCsrf
  state.version++;
  await triggerRefresh();
  await webBtn.listeners.get("click")();

  const projSessions = calls.filter(
    (c) => c.path.endsWith("session") && JSON.parse(c.body || "{}").purpose === "project-settings",
  );
  const projMutations = calls.filter((c) => c.path.includes("/api/home/projects/pde"));
  assert.equal(projSessions.length, 2, "version bump must force fresh project-settings CSRF");
  assert.equal(projMutations.length, 2);
  assert.ok(projSessions.every((c) => !c.headers["X-Reader-Host-Capability"]));
  assert.ok(projMutations.every((c) => !c.headers["X-Reader-Host-Capability"]));
});
