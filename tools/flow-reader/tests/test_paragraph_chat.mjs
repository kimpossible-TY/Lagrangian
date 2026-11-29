import assert from "node:assert/strict";
import test from "node:test";
import { panelPosition, clampPosition, sheetViewport } from "../web/features/paragraph-chat/geometry.js";
import { chatIcon } from "../web/features/paragraph-chat/icons.js";
import { ParagraphChatController } from "../web/features/paragraph-chat/controller.js";
import { stripMathDelimiters } from "../web/features/paragraph-chat/content.js";
import { conversationSummary } from "../../reader-common/paragraph-chat/state.js";

test("document account entry uses configured Homepage and never includes host proof", (t) => {
  const createElement = (tagName) =>
    Object.assign(new EventTarget(), {
      tagName,
      children: [],
      attributes: {},
      setAttribute(name, value) {
        this.attributes[name] = value;
      },
      removeAttribute(name) {
        delete this.attributes[name];
      },
      append(...children) {
        this.children.push(...children);
        this.firstChild = this.children[0];
      },
      replaceChildren(...children) {
        this.children = children;
        this.firstChild = this.children[0];
      },
    });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { createElement },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else delete globalThis.document;
  });
  const controller = { account: {}, models: [] };
  const node = { account: createElement("section"), model: createElement("select") };
  const render = () => ParagraphChatController.prototype.renderAccount.call(controller, node);
  controller.account = { homepageURL: "https://home.example/" };
  render();
  const link = node.account.children.find((child) => child.tagName === "a");
  assert.equal(link.href, "https://home.example/#connection");
  assert.equal(link.target, "_blank");
  assert.equal(link.rel, "noopener noreferrer");
  assert.equal(
    node.account.children.some((child) => child.tagName === "input"),
    false,
  );
  controller.account = { homepageURL: "http://127.0.0.1:8769/" };
  render();
  assert.equal(
    node.account.children.find((child) => child.tagName === "a").href,
    "http://127.0.0.1:8769/#connection",
  );
  controller.account = { homepageURL: null };
  render();
  assert.equal(node.account.children.find((child) => child.tagName === "a").href, undefined);
  controller.account = { homepageURL: "javascript:alert(1)" };
  render();
  assert.equal(node.account.children.find((child) => child.tagName === "a").href, undefined);
});

test("document account transport never sends credential mutations or host proof", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (path, options) => {
    requests.push({ path, ...options });
    return { ok: true, json: async () => ({ signedIn: true }) };
  });
  const controller = { identity: () => ({ revision: "r1" }) };
  for (const operation of ["login", "logout", "cancel"])
    await assert.rejects(
      ParagraphChatController.prototype.auth.call(controller, operation),
      /Homepage/,
    );
  assert.equal(requests.length, 0);
  for (const operation of ["status", "models"])
    await ParagraphChatController.prototype.auth.call(controller, operation);
  assert.deepEqual(
    requests.map((request) => request.headers["X-Reader-Host-Capability"]),
    [undefined, undefined],
  );
  assert.ok(requests.every((request) => !request.body.includes("capability")));
});

test("late send completion disables a composer removed by document replacement", () => {
  const node = {
    root: { dataset: { conversationId: "old" } },
    send: {},
    model: { value: "model" },
    input: { value: "draft" },
  };
  ParagraphChatController.prototype.updateSend.call({ state: { records: new Map() } }, node);
  assert.equal(node.send.disabled, true);
});

function setupDocument(t) {
  const createElement = (tagName) =>
    Object.assign(new EventTarget(), {
      tagName,
      children: [],
      attributes: {},
      value: "",
      setAttribute(name, value) {
        this.attributes[name] = value;
      },
      removeAttribute(name) {
        delete this.attributes[name];
      },
      append(...children) {
        this.children.push(...children);
        this.firstChild = this.children[0];
      },
      replaceChildren(...children) {
        this.children = children;
        this.firstChild = this.children[0];
      },
    });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { createElement },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else delete globalThis.document;
  });
  return { createElement };
}

function createMockNode(id, initialModel = "") {
  return {
    root: { dataset: { conversationId: id } },
    send: { disabled: false },
    input: { value: "" },
    model: Object.assign(new EventTarget(), {
      value: initialModel,
      children: [],
      replaceChildren(...children) {
        this.children = children;
      },
    }),
    summary: { textContent: "", title: "" },
  };
}

test("collapsed summary converts raw LaTeX math delimiters to plain text without raw HTML", () => {
  assert.equal(stripMathDelimiters("What is \\(e_1,e_2\\)?"), "What is e_1,e_2?");
  assert.equal(stripMathDelimiters("Solve \\[ X=3e_1+2e_2 \\] now"), "Solve X=3e_1+2e_2 now");
  assert.equal(
    stripMathDelimiters("Formula \\(e_1,e_2\\) and \\[ X=3e_1+2e_2 \\] · Ask"),
    "Formula e_1,e_2 and X=3e_1+2e_2 · Ask",
  );
  assert.equal(
    stripMathDelimiters("<img src=x> with \\(e_1,e_2\\)"),
    "<img src=x> with e_1,e_2",
  );
});

test("conversation switch preserves chosen model per conversation", (t) => {
  setupDocument(t);
  const controller = {
    chosenModels: new Map(),
    models: [
      { id: "gpt-4o", label: "GPT-4o" },
      { id: "o1-mini", label: "o1-mini" },
    ],
    getChosenModel: ParagraphChatController.prototype.getChosenModel,
    setChosenModel: ParagraphChatController.prototype.setChosenModel,
    renderModels: ParagraphChatController.prototype.renderModels,
    updateSend: ParagraphChatController.prototype.updateSend,
    state: {
      records: new Map([
        ["conv-1", { status: "idle", attachment: { state: "attached" } }],
        ["conv-2", { status: "idle", attachment: { state: "attached" } }],
      ]),
    },
  };
  const node1 = createMockNode("conv-1");
  const node2 = createMockNode("conv-2");

  controller.renderModels(node1);
  controller.renderModels(node2);

  // User selects "gpt-4o" in conversation 1
  node1.model.value = "gpt-4o";
  node1.model.onchange();

  // User selects "o1-mini" in conversation 2
  node2.model.value = "o1-mini";
  node2.model.onchange();

  assert.equal(controller.getChosenModel("conv-1"), "gpt-4o");
  assert.equal(controller.getChosenModel("conv-2"), "o1-mini");

  // Re-render conversation 1 (simulating returning / switching to conv-1)
  controller.renderModels(node1);
  assert.equal(node1.model.value, "gpt-4o");

  // Re-render conversation 2
  controller.renderModels(node2);
  assert.equal(node2.model.value, "o1-mini");
});

test("resend and follow-up keeps chosen model and enables send with input text", async (t) => {
  setupDocument(t);
  const controller = {
    chosenModels: new Map(),
    drafts: new Map(),
    models: [{ id: "gpt-4o", label: "GPT-4o" }],
    getChosenModel: ParagraphChatController.prototype.getChosenModel,
    setChosenModel: ParagraphChatController.prototype.setChosenModel,
    renderModels: ParagraphChatController.prototype.renderModels,
    updateSend: ParagraphChatController.prototype.updateSend,
    send: ParagraphChatController.prototype.send,
    action: async () => true,
    watch: () => {},
    state: {
      records: new Map([
        ["conv-1", { status: "idle", attachment: { state: "attached" } }],
      ]),
    },
  };
  const node = createMockNode("conv-1");
  controller.nodes = new Map([["conv-1", node]]);
  controller.renderModels(node);

  // User chooses model and types question
  node.model.value = "gpt-4o";
  node.model.onchange();
  node.input.value = "First question";
  controller.updateSend(node);
  assert.equal(node.send.disabled, false);

  // Send question
  await controller.send("conv-1");

  // Follow-up: model is preserved
  assert.equal(node.model.value, "gpt-4o");
  assert.equal(controller.getChosenModel("conv-1"), "gpt-4o");

  // Re-render simulates stream completion
  controller.renderModels(node);
  assert.equal(node.model.value, "gpt-4o");

  // User types follow-up
  node.input.value = "Follow up question";
  controller.updateSend(node);
  assert.equal(node.send.disabled, false);
});

test("model list refresh with chosen model removed falls back to empty and disables send", (t) => {
  setupDocument(t);
  const controller = {
    chosenModels: new Map(),
    models: [
      { id: "model-a", label: "Model A" },
      { id: "model-b", label: "Model B" },
    ],
    getChosenModel: ParagraphChatController.prototype.getChosenModel,
    setChosenModel: ParagraphChatController.prototype.setChosenModel,
    renderModels: ParagraphChatController.prototype.renderModels,
    updateSend: ParagraphChatController.prototype.updateSend,
    state: {
      records: new Map([
        ["conv-1", { status: "idle", attachment: { state: "attached" } }],
      ]),
    },
  };
  const node = createMockNode("conv-1");
  controller.renderModels(node);

  // Select Model A
  node.model.value = "model-a";
  node.model.onchange();
  node.input.value = "Hello";
  controller.updateSend(node);
  assert.equal(node.send.disabled, false);

  // Model list refreshes: Model A is removed, only Model B remains
  controller.models = [{ id: "model-b", label: "Model B" }];
  controller.renderModels(node);

  // Falls back to empty
  assert.equal(node.model.value, "");
  assert.equal(controller.getChosenModel("conv-1"), "");

  // Send is disabled correctly because no model is selected
  controller.updateSend(node);
  assert.equal(node.send.disabled, true);
});

test("initial empty model catalog does not delete persisted model across catalog arrival and reload", (t) => {
  setupDocument(t);
  const storage = new Map([["reader_chat_model_conv-1", "gpt-4o"]]);
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem(key) {
        return storage.get(key) ?? null;
      },
      setItem(key, val) {
        storage.set(key, String(val));
      },
      removeItem(key) {
        storage.delete(key);
      },
    },
  });
  t.after(() => {
    if (previousStorage) Object.defineProperty(globalThis, "sessionStorage", previousStorage);
    else delete globalThis.sessionStorage;
  });

  const controller = {
    chosenModels: new Map(),
    models: [],
    modelsLoaded: false,
    getChosenModel: ParagraphChatController.prototype.getChosenModel,
    setChosenModel: ParagraphChatController.prototype.setChosenModel,
    renderModels: ParagraphChatController.prototype.renderModels,
    updateSend: ParagraphChatController.prototype.updateSend,
    state: {
      records: new Map([
        ["conv-1", { status: "idle", attachment: { state: "attached" } }],
      ]),
    },
  };
  const node = createMockNode("conv-1");

  // 1. Initial render with models = [] before catalog arrives
  controller.renderModels(node);
  assert.equal(node.model.value, "");
  // Stored model must NOT be wiped out
  assert.equal(controller.getChosenModel("conv-1"), "gpt-4o");
  assert.equal(storage.get("reader_chat_model_conv-1"), "gpt-4o");

  // 2. Catalog arrives with gpt-4o
  controller.models = [
    { id: "gpt-4o", label: "GPT-4o" },
    { id: "o1-mini", label: "o1-mini" },
  ];
  controller.modelsLoaded = true;
  controller.renderModels(node);
  assert.equal(node.model.value, "gpt-4o");
  assert.equal(controller.getChosenModel("conv-1"), "gpt-4o");
  assert.equal(storage.get("reader_chat_model_conv-1"), "gpt-4o");

  // 3. Conversation reload keeps the model
  const reloadedNode = createMockNode("conv-1");
  controller.renderModels(reloadedNode);
  assert.equal(reloadedNode.model.value, "gpt-4o");
  assert.equal(controller.getChosenModel("conv-1"), "gpt-4o");

  // 4. Successful empty catalog receipt legitimately clears model
  controller.models = [];
  controller.modelsLoaded = true;
  controller.renderModels(reloadedNode);
  assert.equal(reloadedNode.model.value, "");
  assert.equal(controller.getChosenModel("conv-1"), "");
});

test("sessionStorage delete failure preserves authoritative empty memory tombstone and prevents resurrection", (t) => {
  setupDocument(t);
  let removeItemThrew = false;
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem(key) {
        return key === "reader_chat_model_conv-1" ? "gpt-4o" : null;
      },
      setItem() {},
      removeItem() {
        removeItemThrew = true;
        throw new Error("SecurityError: Storage access is denied");
      },
    },
  });
  t.after(() => {
    if (previousStorage) Object.defineProperty(globalThis, "sessionStorage", previousStorage);
    else delete globalThis.sessionStorage;
  });

  const controller = {
    chosenModels: new Map(),
    models: [{ id: "gpt-4o", label: "GPT-4o" }],
    modelsLoaded: true,
    getChosenModel: ParagraphChatController.prototype.getChosenModel,
    setChosenModel: ParagraphChatController.prototype.setChosenModel,
    renderModels: ParagraphChatController.prototype.renderModels,
    updateSend: ParagraphChatController.prototype.updateSend,
    state: {
      records: new Map([
        ["conv-1", { status: "idle", attachment: { state: "attached" } }],
      ]),
    },
  };
  const node = createMockNode("conv-1");

  // Initial read gets gpt-4o from storage
  assert.equal(controller.getChosenModel("conv-1"), "gpt-4o");

  // User or fallback clears the model (removeItem throws)
  controller.setChosenModel("conv-1", "");
  assert.equal(removeItemThrew, true);

  // Authoritative memory tombstone keeps empty
  assert.equal(controller.getChosenModel("conv-1"), "");

  // Re-render stays empty
  controller.renderModels(node);
  assert.equal(node.model.value, "");
  controller.updateSend(node);
  assert.equal(node.send.disabled, true);

  // Model removed from catalog
  controller.models = [{ id: "other", label: "Other" }];
  controller.renderModels(node);
  assert.equal(node.model.value, "");

  // Model reappears in catalog later: must NOT resurrect old gpt-4o
  controller.models = [{ id: "gpt-4o", label: "GPT-4o" }];
  controller.renderModels(node);
  assert.equal(node.model.value, "");
  assert.equal(controller.getChosenModel("conv-1"), "");
  controller.updateSend(node);
  assert.equal(node.send.disabled, true);
});

test("conversationSummary strips math on full question/answer before 65/90 truncation and preserves literal dollars", () => {
  // Single-dollar math expression longer than 65 chars
  const longMathQ = "$" + "x+".repeat(40) + "y$";
  const rec1 = {
    quote: "quote",
    status: "idle",
    thread: [{ role: "user", text: longMathQ, status: "completed" }],
  };
  const summary1 = conversationSummary(rec1);
  assert.equal(summary1.includes("$"), false);
  assert.equal(
    summary1,
    "x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+… · Ask",
  );

  // Display math \\[...\\] longer than 65 chars
  const longLatexQ = "\\[" + "a+".repeat(40) + "b\\]";
  const rec2 = {
    quote: "quote",
    status: "idle",
    thread: [{ role: "user", text: longLatexQ, status: "completed" }],
  };
  const summary2 = conversationSummary(rec2);
  assert.equal(summary2.includes("\\["), false);
  assert.equal(summary2.includes("\\]"), false);

  // Block math $$...$$ in assistant answer longer than 90 chars
  const longAnswer = "$$" + "c+".repeat(50) + "d$$";
  const rec3 = {
    quote: "quote",
    status: "idle",
    thread: [
      { role: "user", text: "Question?", status: "completed" },
      { role: "assistant", text: longAnswer, status: "completed" },
    ],
  };
  const summary3 = conversationSummary(rec3);
  assert.equal(summary3.includes("$$"), false);

  // Literal and currency dollars preserved through conversationSummary
  const currencyRec = {
    quote: "quote",
    status: "idle",
    thread: [{ role: "user", text: "Lunch costs $5 and $10", status: "completed" }],
  };
  assert.equal(conversationSummary(currencyRec), "Lunch costs $5 and $10 · Ask");

  // Escaped dollars preserved
  const escapedRec = {
    quote: "quote",
    status: "idle",
    thread: [{ role: "user", text: "Price is \\$5 and \\$10", status: "completed" }],
  };
  assert.equal(conversationSummary(escapedRec), "Price is \\$5 and \\$10 · Ask");

  // Single dollar literal preserved
  const singleDollarRec = {
    quote: "quote",
    status: "idle",
    thread: [{ role: "user", text: "Symbol \\$ alone", status: "completed" }],
  };
  assert.equal(conversationSummary(singleDollarRec), "Symbol \\$ alone · Ask");

  // Currency ranges preserved verbatim through conversationSummary
  assert.equal(
    conversationSummary({
      quote: "quote",
      status: "idle",
      thread: [{ role: "user", text: "Budget is $5-$10", status: "completed" }],
    }),
    "Budget is $5-$10 · Ask",
  );
  assert.equal(
    conversationSummary({
      quote: "quote",
      status: "idle",
      thread: [{ role: "user", text: "$5–$10", status: "completed" }],
    }),
    "$5–$10 · Ask",
  );
  assert.equal(
    conversationSummary({
      quote: "quote",
      status: "idle",
      thread: [{ role: "user", text: "US$5–US$10", status: "completed" }],
    }),
    "US$5–US$10 · Ask",
  );
});

test("controller summary UI renders plain-text title preserving currency ranges verbatim while stripping math", (t) => {
  setupDocument(t);
  const testCases = [
    { text: "**Bold $x^2$** and __clear__", expected: "Bold x^2 and clear · Ask" },
    { text: "Unmatched **bold", expected: "Unmatched **bold · Ask" },
    { text: "Escaped \\*\\*literal\\*\\*", expected: "Escaped \\*\\*literal\\*\\* · Ask" },
    { text: "Budget is $5-$10", expected: "Budget is $5-$10 · Ask" },
    { text: "$5–$10", expected: "$5–$10 · Ask" },
    { text: "US$5–US$10", expected: "US$5–US$10 · Ask" },
    { text: "Numeric math $x^2$", expected: "Numeric math x^2 · Ask" },
    { text: "Formula $2+3$", expected: "Formula 2+3 · Ask" },
    { text: "Price is \\$5 and \\$10", expected: "Price is \\$5 and \\$10 · Ask" },
    { text: "Lunch costs $5 and $10", expected: "Lunch costs $5 and $10 · Ask" },
    {
      text: "$" + "x+".repeat(40) + "y$",
      expected: "x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+… · Ask",
    },
  ];

  for (let i = 0; i < testCases.length; i++) {
    const { text, expected } = testCases[i];
    const convId = `conv-curr-${i}`;
    const record = {
      conversation_id: convId,
      quote: "quote",
      status: "idle",
      thread: [{ role: "user", text, status: "completed" }],
      attachment: { state: "unresolved" },
    };

    // 1. Direct conversationSummary check
    const summary = conversationSummary(record);
    assert.equal(summary, expected);

    // 2. Real controller summary UI path: render() -> node.summary.textContent & node.summary.title
    const node = {
      root: { parentNode: null, style: {}, remove() {} },
      quote: { textContent: "" },
      summary: { textContent: "", title: "", set innerHTML(_value) { throw new Error("Summary must remain plain text"); } },
      panel: { hidden: true, style: {}, dataset: {} },
      transcript: { update() {} },
      status: { dataset: {}, textContent: "" },
      inputLabel: { textContent: "" },
      input: { value: "", style: {}, scrollHeight: 44 },
      cancel: { hidden: true },
      model: { value: "" },
      send: { disabled: false },
    };
    const controller = {
      render: ParagraphChatController.prototype.render,
      renderModels() {},
      updateSend() {},
      renderAccount() {},
      schedule() {},
      nodes: new Map([[convId, node]]),
      state: { records: new Map([[convId, record]]) },
      unresolved: { append() {}, hidden: false },
      article: { querySelector() { return null; } },
      drafts: new Map(),
      accountSettings: {},
    };

    controller.render();

    assert.equal(node.summary.textContent, expected);
    assert.equal(node.summary.title, expected);
  }
});


test("floating placement clamps, offsets collisions and retains drag coordinates", () => {
  const base = { anchor: { left: 800, right: 820, top: 100, bottom: 120 }, viewport: { width: 1000, height: 800 }, height: 200 };
  assert.deepEqual(panelPosition(base), { left: 420, top: 132, width: 400, height: 200 });
  assert.equal(panelPosition({ ...base, obstacles: [panelPosition(base)] }).top, 356);
  assert.deepEqual(panelPosition({ ...base, anchor: { right: 200, top: 100, bottom: 120 } }), { left: 216, top: 88, width: 400, height: 200 });
  assert.equal(panelPosition({ ...base, previous: { left: 2000, top: -10 } }).left, 588);
  assert.equal(clampPosition({ left: -1, top: 999, width: 400, height: 200, viewport: base.viewport }).top, 588);
});

test("sheet viewport accounts for keyboard and visual offset", () => {
  assert.deepEqual(sheetViewport(800, { height: 500, offsetTop: 30 }), { height: "500px", inset: 270 });
  assert.deepEqual(sheetViewport(800, null), { height: "100dvh", inset: 0 });
});

test("quick actions guard drafts, context, model and streaming", () => {
  const record = { status: "idle", attachment: { state: "attached" }, context: { revision: "r" } };
  const node = { root: { dataset: { conversationId: "id" } }, send: {}, quick: [{}, {}], input: { value: "" }, model: { value: "gpt-6-luna" } };
  const controller = { state: { records: new Map([["id", record]]), snapshot: { revision: "r" } } };
  const update = () => ParagraphChatController.prototype.updateSend.call(controller, node);
  update();
  assert.ok(node.quick.every((button) => !button.disabled));
  for (const change of [() => { node.input.value = " "; }, () => { record.status = "streaming"; }, () => { record.attachment.state = "unresolved"; }, () => { record.context.revision = "old"; }, () => { node.model.value = ""; }]) {
    node.input.value = ""; record.status = "idle"; record.attachment.state = "attached"; record.context.revision = "r"; node.model.value = "model";
    change(); update(); assert.ok(node.quick.every((button) => button.disabled));
  }
});

test("stacking remains bounded and puts the latest panel on top", () => {
  const nodes = Array.from({ length: 5 }, () => ({ panel: { hidden: false, style: {} } }));
  const controller = { nodes: new Map(nodes.map((node, i) => [i, node])), zCounter: 89 };
  for (let i = 0; i < 100; i++) ParagraphChatController.prototype.raise.call(controller, nodes[i % nodes.length]);
  assert.ok(nodes.every((node) => node.z >= 90 && node.z <= 115));
  assert.equal(nodes[4].z, Math.max(...nodes.map((node) => node.z)));
});

test("study and control icons use static rounded monoline SVGs", (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  t.after(() => { if (previous) Object.defineProperty(globalThis, "document", previous); else delete globalThis.document; });
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    createElementNS(_namespace, tag) { return { tag, attributes: {}, children: [], setAttribute(key, value) { this.attributes[key] = value; }, append(child) { this.children.push(child); } }; },
  } });
  for (const name of ["explain", "omit", "source", "settings", "close", "send"]) {
    const svg = chatIcon(name);
    assert.equal(svg.attributes.viewBox, "0 0 24 24");
    assert.equal(svg.attributes["stroke-width"], "1.6");
    assert.equal(svg.attributes["stroke-linecap"], "round");
    assert.equal(svg.attributes["aria-hidden"], "true");
    assert.ok(svg.children.length);
  }
});

function mountedFixture(t) {
  const saved = new Map();
  const install = (key, value) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  let controller;
  t.after(() => { controller?.dispose(); for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  } });
  let doc;
  class Node extends EventTarget {
    constructor(tag) {
      super(); this.tagName = tag; this.children = []; this.dataset = {}; this.attributes = {};
      this.style = { setProperty(key, value) { this[key] = value; }, removeProperty(key) { delete this[key]; } };
      this.className = ""; this.value = ""; this.hidden = false; this.ownerDocument = doc;
      this.classList = {
        add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/u), ...names])].join(" "); },
        remove: (...names) => { this.className = this.className.split(/\s+/u).filter((name) => !names.includes(name)).join(" "); },
        contains: (name) => this.className.split(/\s+/u).includes(name),
        toggle: (name, force) => { if (force ?? !this.classList.contains(name)) this.classList.add(name); else this.classList.remove(name); },
      };
    }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key] ?? null; }
    removeAttribute(key) { delete this.attributes[key]; }
    append(...nodes) { for (const node of nodes) { node.remove(); node.parentNode = this; this.children.push(node); } }
    after(node) { const parent = this.parentNode; node.remove(); node.parentNode = parent; parent.children.splice(parent.children.indexOf(this) + 1, 0, node); }
    remove() { if (this.parentNode) { const children = this.parentNode.children; children.splice(children.indexOf(this), 1); this.parentNode = null; } }
    replaceChildren(...nodes) { for (const node of this.children) node.parentNode = null; this.children = []; this.append(...nodes); }
    contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
    querySelector(selector) {
      const match = (node) => selector.startsWith(".") ? node.classList.contains(selector.slice(1)) : selector.startsWith("[data-reader-key=") ? node.dataset.readerKey === selector.slice(18, -2) : node.tagName === selector;
      for (const child of this.children) { if (match(child)) return child; const found = child.querySelector(selector); if (found) return found; }
      return null;
    }
    focus() { doc.activeElement = this; }
    scrollIntoView() { this.scrolled = true; }
    getBoundingClientRect() { return this.rect || { left: Number.parseFloat(this.style.left) || 0, top: Number.parseFloat(this.style.top) || 0, right: 200, bottom: 120, width: 400, height: 200 }; }
  }
  doc = { createElement: (tag) => new Node(tag), createElementNS: (_ns, tag) => new Node(tag), activeElement: null };
  doc.body = new Node("body");
  const win = new EventTarget(); Object.assign(win, { innerWidth: 1000, innerHeight: 800, visualViewport: Object.assign(new EventTarget(), { height: 500, offsetTop: 30 }) });
  install("document", doc); install("window", win); install("CSS", { escape: (s) => s });
  install("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  install("MutationObserver", class { observe() {} disconnect() {} });
  install("requestAnimationFrame", () => 1); install("cancelAnimationFrame", () => {});
  const article = doc.createElement("article"); const paragraph = doc.createElement("p"); paragraph.dataset.readerKey = "p1"; article.append(paragraph); doc.body.append(article);
  controller = new ParagraphChatController(article, { announce() {} }, {});
  controller.state.snapshot = { documentID: "doc", revision: "r" };
  controller.models = [{ id: "model", label: "Model" }]; controller.modelsLoaded = true;
  controller.loadAccount = () => {}; controller.reload = () => {}; controller.schedule = () => {};
  const record = (id) => ({ conversation_id: id, quote: "A passage", draft: "", status: "idle", thread: [], context: { revision: "r" }, attachment: { state: "attached", key: "p1" } });
  const a = record("a"), b = record("b"); controller.state.records = new Map([["a", a], ["b", b]]);
  controller.render(); controller.layout();
  return { controller, article, paragraph, doc, win, a, b };
}

function fire(node, type, properties = {}) {
  const event = new Event(type, { cancelable: true });
  Object.assign(event, properties); node.dispatchEvent(event);
}

test("mounted overlay retains compact header, draft, focus, model and source through expansion", (t) => {
  const { controller: c, article, paragraph, doc, a } = mountedFixture(t);
  const n = c.nodes.get("a");
  assert.equal(c.unresolved.parentNode, article.parentNode);
  assert.equal(c.overlay.parentNode, doc.body);
  assert.equal(article.contains(c.overlay), false);
  assert.equal(paragraph.children[0].children.length, 2);
  const heading = n.panel.querySelector(".reader-chat-heading");
  assert.equal(heading.querySelector(".reader-chat-visually-hidden").textContent, "ChatGPT");
  const source = heading.querySelector(".reader-chat-source");
  assert.equal(source.getAttribute("aria-label"), "원문으로 이동");
  fire(n.quote, "click"); assert.equal(n.quote.getAttribute("aria-expanded"), "true"); assert.ok(n.quote.classList.contains("is-expanded"));
  fire(source, "click"); assert.ok(n.marker.scrolled);
  fire(n.quote, "click"); assert.equal(n.quote.getAttribute("aria-expanded"), "false"); fire(source, "click");
  c.setChosenModel("a", "model"); c.render(); c.open("a"); n.input.value = "draft"; n.input.focus();
  a.thread.push({ id: "m", role: "user", text: "question", status: "completed" }); c.render();
  assert.equal(n.panel.dataset.stage, "expanded"); assert.equal(c.nodes.get("a"), n); assert.equal(doc.activeElement, n.input); assert.equal(n.input.value, "draft"); assert.equal(n.model.value, "model");
  a.attachment.state = "unresolved"; c.render(); assert.equal(n.root.parentNode, c.unresolved); assert.equal(n.panel.style.left, "");
});

test("mounted drag, stacking, sheet switching and Escape preserve expected state", (t) => {
  const { controller: c, win, doc } = mountedFixture(t); const a = c.nodes.get("a"), b = c.nodes.get("b");
  c.open("a"); c.open("b"); c.layout(); const handle = a.panel.querySelector(".reader-chat-drag-handle");
  fire(handle, "pointerdown", { button: 0, pointerId: 1, clientX: 0, clientY: 0 }); assert.ok(a.panel.classList.contains("is-dragging"));
  fire(handle, "pointermove", { clientX: 5000, clientY: 5000 }); assert.deepEqual(a.dragged, { left: 588, top: 588 });
  fire(handle, "pointerup"); assert.equal(a.panel.classList.contains("is-dragging"), false);
  for (let i = 0; i < 40; i++) c.raise(i % 2 ? a : b);
  assert.ok([a.z, b.z].every((z) => z >= 90 && z <= 115));
  c.raise(a); win.innerWidth = 700; c.layout(); assert.equal(b.panel.hidden, true); assert.equal(a.panel.dataset.layout, "sheet");
  assert.equal(a.panel.style["--reader-chat-vvh"], "500px"); assert.equal(a.panel.style["--reader-chat-kb-inset"], "270px"); assert.equal(a.panel.style.left, "");
  win.innerWidth = 1000; c.layout(); assert.deepEqual(a.dragged, { left: 588, top: 588 }); assert.equal(a.panel.style["--reader-chat-vvh"], undefined);
  fire(handle, "dblclick"); assert.equal(a.dragged, null);
  fire(handle, "pointerdown", { button: 0, pointerId: 1, clientX: 0, clientY: 0 }); fire(handle, "pointermove", { clientX: 30, clientY: 30 }); fire(handle, "pointerup");
  fire(a.root, "keydown", { key: "Escape" }); assert.equal(a.dragged, null); assert.equal(doc.activeElement, a.marker);
});

test("mounted quick study actions dispatch prompts and enforce guards", (t) => {
  const { controller: c, a } = mountedFixture(t); const n = c.nodes.get("a"); const sent = [];
  c.setChosenModel("a", "model"); c.render(); c.send = () => sent.push(n.input.value);
  fire(n.quick[0], "click"); assert.match(sent[0], /자세히 설명/); n.input.value = "";
  fire(n.quick[1], "click"); assert.match(sent[1], /삭제하거나 생략/);
  for (const change of [() => { n.input.value = "draft"; }, () => { a.status = "streaming"; }, () => { a.attachment.state = "unresolved"; }, () => { a.context.revision = "old"; }, () => { n.model.value = ""; }]) {
    n.input.value = ""; a.status = "idle"; a.attachment.state = "attached"; a.context.revision = "r"; n.model.value = "model";
    change(); fire(n.quick[0], "click"); assert.equal(sent.length, 2); assert.ok(n.quick[0].disabled);
  }
});
