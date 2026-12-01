import assert from "node:assert/strict";
import test from "node:test";

async function setupPopoverEnv(t, inventory) {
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
      this.classList = { add() {}, remove() {}, toggle() {} };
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

  const fetch = async (path) => {
    if (path.endsWith("documents")) return { ok: true, json: async () => ({ documents: inventory, loading: false }) };
    if (path.endsWith("account"))
      return { ok: true, json: async () => ({ instance: "i", version: 0, signedIn: false, eligible: true }) };
    if (path.endsWith("session")) return { ok: true, json: async () => ({ csrf: "tok", purpose: "project-settings" }) };
    return { ok: true, json: async () => ({ ok: true }) };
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
    location: { hash: "", pathname: "/", search: "", assign() {} },
    history: { pushState() {}, replaceState() {} },
    localStorage: { setItem() {} },
    sessionStorage: { removeItem() {}, setItem() {} },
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

  await import(`../web/home/home.js?lifecycle=${Math.random()}`);
  await new Promise(setImmediate);

  return { element, document, window };
}

test("opening a second card popover closes the first and Escape restores trigger focus", async (t) => {
  const inventory = [
    { id: "a", name: "Alpha", state: "ready", variants: [{ kind: "html", url: "https://example.test/a" }] },
    { id: "b", name: "Beta", state: "compiling", variants: [{ kind: "html", url: "https://example.test/b" }] },
  ];
  const { element, document } = await setupPopoverEnv(t, inventory);
  const [cardA, cardB] = element("document-list").children;
  const triggerA = cardA.children[1].children[0];
  const popoverA = cardA.children[1].children[1];
  const triggerB = cardB.children[1].children[0];
  const popoverB = cardB.children[1].children[1];

  triggerA.listeners.get("click")({ stopPropagation() {} });
  assert.equal(popoverA.hidden, false);
  assert.equal(popoverB.hidden, true);

  triggerB.listeners.get("click")({ stopPropagation() {} });
  assert.equal(popoverA.hidden, true);
  assert.equal(popoverB.hidden, false);

  document.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  assert.equal(popoverB.hidden, true);
  assert.equal(document.activeElement, triggerB);
});

test("Escape during inline rename exits edit mode without closing popover", async (t) => {
  const inventory = [
    { id: "a", name: "Alpha", state: "ready", variants: [{ kind: "html", url: "https://example.test/a" }] },
  ];
  const { element } = await setupPopoverEnv(t, inventory);
  const card = element("document-list").children[0];
  const trigger = card.children[1].children[0];
  const popover = card.children[1].children[1];
  const titleBtn = popover.children[0].children[0];
  const titleEdit = popover.children[0].children[1];
  const titleInput = titleEdit.children[0];

  trigger.listeners.get("click")({ stopPropagation() {} });
  titleBtn.listeners.get("click")();
  assert.equal(titleEdit.hidden, false);
  titleInput.value = "Unsaved Draft";

  titleInput.listeners.get("keydown")({
    key: "Escape",
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(titleEdit.hidden, true);
  assert.equal(titleBtn.hidden, false);
  assert.equal(popover.hidden, false);
});

test("outside pointerdown closes open project settings popover", async (t) => {
  const inventory = [
    { id: "a", name: "Alpha", state: "ready", variants: [{ kind: "html", url: "https://example.test/a" }] },
  ];
  const { element, document } = await setupPopoverEnv(t, inventory);
  const card = element("document-list").children[0];
  const trigger = card.children[1].children[0];
  const popover = card.children[1].children[1];

  trigger.listeners.get("click")({ stopPropagation() {} });
  assert.equal(popover.hidden, false);

  const outsideEvent = new Event("pointerdown");
  Object.defineProperty(outsideEvent, "target", { value: element("documents") });
  document.dispatchEvent(outsideEvent);
  assert.equal(popover.hidden, true);
  assert.equal(trigger["aria-expanded"], "false");
});
