import assert from "node:assert/strict";
import test from "node:test";
import { panelPosition, clampPosition, sheetViewport } from "../web/features/paragraph-chat/geometry.js";
import { chatIcon } from "../web/features/paragraph-chat/icons.js";
import { ParagraphChatController } from "../web/features/paragraph-chat/controller.js";
import { stripMathDelimiters, renderChatContent, ChatMathCoordinator, ChatTranscript, chatProgressStage, chatStatus } from "../web/features/paragraph-chat/content.js";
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
      updateScroll() {},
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
  for (const name of ["explain", "omit", "source", "settings", "close", "send", "scrollBottom", "stop"]) {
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
      this.scrollHeight = 0; this.clientHeight = 0; this.scrollTop = 0;
      this.classList = {
        add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/u), ...names])].join(" "); },
        remove: (...names) => { this.className = this.className.split(/\s+/u).filter((name) => !names.includes(name)).join(" "); },
        contains: (name) => this.className.split(/\s+/u).includes(name),
        toggle: (name, force) => { if (force ?? !this.classList.contains(name)) this.classList.add(name); else this.classList.remove(name); },
      };
    }
    get nodeType() { return this.tagName === "#text" ? 3 : 1; }
    get nodeName() { return this.tagName; }
    get childNodes() { return this.children; }
    get outerHTML() {
      if (this.nodeType === 3) return undefined;
      const attributes = { ...this.attributes, class: this.className, ...Object.fromEntries(Object.entries(this.dataset).map(([key, value]) => ["data-" + key, value])), href: this.href };
      return `<${this.tagName}${Object.entries(attributes).filter(([, value]) => value).map(([key, value]) => ` ${key}="${value}"`).join("")}>${this._text || ""}${this.children.map((child) => child.outerHTML ?? child.textContent).join("")}</${this.tagName}>`;
    }
    insertBefore(node, target) { node.remove(); node.parentNode = this; this.children.splice(target ? this.children.indexOf(target) : this.children.length, 0, node); }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key] ?? null; }
    hasAttribute(key) { return key in this.attributes; }
    removeAttribute(key) { delete this.attributes[key]; }
    append(...nodes) { for (const node of nodes) { node.remove(); node.parentNode = this; this.children.push(node); } }
    after(node) { const parent = this.parentNode; node.remove(); node.parentNode = parent; parent.children.splice(parent.children.indexOf(this) + 1, 0, node); }
    remove() { if (this.parentNode) { const children = this.parentNode.children; children.splice(children.indexOf(this), 1); this.parentNode = null; } }
    replaceChildren(...nodes) { this._text = ""; for (const node of this.children) node.parentNode = null; this.children = []; this.append(...nodes); }
    contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
    querySelector(selector) {
      const match = (node) => selector.split(",").some((part) => part.startsWith("#") ? node.id === part.slice(1) : part.startsWith(".") ? node.classList.contains(part.slice(1)) : part.startsWith("[data-reader-key=") ? node.dataset.readerKey === part.slice(18, -2) : node.tagName === part);
      for (const child of this.children) { if (match(child)) return child; const found = child.querySelector(selector); if (found) return found; }
      return null;
    }
    get textContent() { return (this._text || "") + this.children.map((node) => node.textContent).join(""); }
    set textContent(value) {
      this.replaceChildren();
      if (this.nodeType === 3) this._text = String(value);
      else if (String(value)) { const text = new Node("#text"); text._text = String(value); this.append(text); }
    }
    get isConnected() { return this === doc.body || Boolean(this.parentNode?.isConnected); }
    querySelectorAll(selector) {
      const found = [];
      const visit = (node) => { for (const child of node.children) {
        if (selector.split(",").some((part) => part === "*" ? child.nodeType === 1 : part.startsWith(".") ? child.classList.contains(part.slice(1)) : child.tagName === part)) found.push(child);
        visit(child);
      } };
      visit(this); return found;
    }
    cloneNode(deep) {
      const clone = new Node(this.tagName);
      clone.attributes = { ...this.attributes }; clone.href = this.href;
      clone.className = this.className; clone.dataset = { ...this.dataset }; clone._text = this._text;
      if (deep) clone.append(...this.children.map((node) => node.cloneNode(true)));
      return clone;
    }
    focus(options) { if (!this.disabled && !this.hidden) { doc.activeElement = this; this.focusOptions = options; } }
    scrollIntoView() { this.scrolled = true; }
    getBoundingClientRect() { return this.rect || { left: Number.parseFloat(this.style.left) || 0, top: Number.parseFloat(this.style.top) || 0, right: 200, bottom: 120, width: 400, height: 200 }; }
  }
  doc = { createElement: (tag) => new Node(tag), createElementNS: (_ns, tag) => new Node(tag), createTextNode: (text) => { const node = new Node("#text"); node.textContent = text; return node; }, activeElement: null, querySelector: (selector) => doc.body.querySelector(selector) || null };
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
  c.state.records.get("a").thread.push({ id: "kept", role: "user", text: "question", status: "completed" }); c.render();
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


test("opening and quick study focus the panel, preserve intentional typing and discard untouched chats on Escape", (t) => {
  const { controller: c, doc, a } = mountedFixture(t);
  let n = c.nodes.get("a");
  c.open("a");
  assert.equal(n.panel.tabIndex, -1);
  assert.equal(doc.activeElement, n.panel);
  n.input.focus(); c.render(); assert.equal(doc.activeElement, n.input);
  // Close before typing discards the conversation instead of leaving an empty orb.
  fire(n.root, "keydown", { key: "Escape" });
  assert.equal(n.panel.hidden, true);
  assert.equal(c.state.records.has("a"), false);
  assert.equal(c.nodes.has("a"), false);
  assert.equal(n.root.parentNode, null);
  assert.equal(n.anchor.parentNode, null);
  assert.equal(doc.activeElement, doc.body);
  // Reopen through the real render path to exercise quick study and close.
  c.state.records.set("a", { ...a, thread: [], draft: "", status: "idle" });
  c.render(); c.layout();
  n = c.nodes.get("a");
  c.open("a");
  c.setChosenModel("a", "model"); c.render();
  c.send = () => { n.quick[0].disabled = true; };
  fire(n.quick[0], "click"); assert.equal(doc.activeElement, n.panel);
  // A typed prompt keeps the conversation, so Escape collapses to its orb.
  fire(n.root, "keydown", { key: "Escape" }); assert.equal(doc.activeElement, n.marker);
  const icon = n.marker.querySelector(".reader-chat-marker-orb").querySelector(".reader-chat-marker-icon");
  assert.match(icon.src, /chatgpt\.ico$/u); assert.equal(icon.alt, "");
  assert.equal(icon.getAttribute("aria-hidden"), "true");
  // Clearing the prompt and closing discards the now-empty conversation.
  n.input.value = "";
  fire(n.marker, "click"); assert.equal(doc.activeElement, n.panel);
  fire(n.root, "keydown", { key: "Escape" });
  assert.equal(c.state.records.has("a"), false);
  assert.equal(c.nodes.has("a"), false);
  assert.equal(n.anchor.parentNode, null);
  assert.equal(doc.activeElement, doc.body);
});

test("closing an untouched conversation removes its orb and empty anchor group and returns focus", (t) => {
  const { controller: c, paragraph, doc } = mountedFixture(t);
  const a = c.nodes.get("a"), b = c.nodes.get("b");
  const skip = doc.createElement("a");
  skip.className = "reader-skip";
  doc.body.append(skip);
  const group = paragraph.querySelector(".reader-chat-anchor-group");
  assert.ok(group);
  assert.equal(group.children.length, 2);
  c.close("a");
  assert.equal(c.state.records.has("a"), false);
  assert.equal(c.nodes.has("a"), false);
  assert.equal(a.root.parentNode, null);
  assert.equal(a.anchor.parentNode, null);
  assert.equal(doc.activeElement, skip);
  assert.equal(paragraph.querySelector(".reader-chat-anchor-group"), group);
  c.close("b");
  assert.equal(c.state.records.has("b"), false);
  assert.equal(c.nodes.has("b"), false);
  assert.equal(b.anchor.parentNode, null);
  assert.equal(paragraph.querySelector(".reader-chat-anchor-group"), null);
  assert.equal(doc.activeElement, skip);
});

test("discard focus tries menu, skip and focusable body without scrolling", (t) => {
  const { controller: c, doc } = mountedFixture(t);
  const menu = doc.createElement("button"), skip = doc.createElement("a");
  menu.id = "reader-menu"; skip.className = "reader-skip";
  doc.body.append(menu, skip);
  c.close("a");
  assert.equal(doc.activeElement, menu);
  assert.deepEqual(menu.focusOptions, { preventScroll: true });
  menu.disabled = true;
  c.close("b");
  assert.equal(doc.activeElement, skip);
  assert.deepEqual(skip.focusOptions, { preventScroll: true });
  skip.remove();
  c.focusAfterDiscard();
  assert.equal(doc.activeElement, doc.body);
  assert.equal(doc.body.getAttribute("tabindex"), "-1");
  assert.deepEqual(doc.body.focusOptions, { preventScroll: true });
});

test("flushDrafts skips empty drafts without messages or a saved draft", (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", (path, options) => {
    requests.push({ path, body: options.body });
    return Promise.resolve({ ok: true });
  });
  const controller = {
    identity: () => ({ documentID: "doc", revision: "r", service: {} }),
    drafts: new Map([["empty", ""], ["saved", ""], ["thread", ""]]),
    nodes: new Map(),
    state: {
      records: new Map([
        ["empty", { version: 1, draft: "", thread: [] }],
        ["saved", { version: 1, draft: "server draft", thread: [] }],
        ["thread", { version: 1, draft: "", thread: [{ id: "m" }] }],
      ]),
    },
  };
  ParagraphChatController.prototype.flushDrafts.call(controller);
  assert.deepEqual(
    requests.map((request) => JSON.parse(request.body).conversationID),
    ["saved", "thread"],
  );
});

for (const timing of ["debounce", "acknowledgment"]) {
  test(`clearing a persisted draft then closing during ${timing} deletes it without resurrection`, async (t) => {
    const { controller: c, a, paragraph, doc } = mountedFixture(t);
    c.close("b", false);
    a.version = 1; a.draft = "saved draft";
    c.render(); c.open("a");
    const n = c.nodes.get("a");
    const requests = [], resolvers = [];
    c.transport.post = (path, body) => {
      requests.push({ path, body });
      return new Promise((resolve) => {
        resolvers.push(() => resolve({ ...c.identity(), conversations: [{ ...a, version: body.version + 1, draft: "", thread: [] }] }));
      });
    };
    n.input.value = "";
    fire(n.input, "input");
    if (timing === "acknowledgment") {
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(requests.length, 1, "the debounced empty-draft save is already in flight");
    }
    fire(n.root, "keydown", { key: "Escape" });
    // The marker leaves immediately, before any acknowledgment.
    assert.equal(n.panel.hidden, true);
    assert.equal(c.state.records.has("a"), false);
    assert.equal(c.nodes.has("a"), false);
    assert.equal(c.discarded.has("a"), true);
    assert.equal(c.drafts.has("a"), false);
    assert.equal(c.queues.has("a"), false);
    assert.equal(paragraph.querySelector(".reader-chat-marker"), null);
    assert.equal(paragraph.querySelector(".reader-chat-anchor-group"), null);
    assert.equal(doc.activeElement, doc.body);
    // The server is told to delete the persisted row.
    assert.ok(requests.length >= 1);
    assert.ok(requests.every(({ path, body }) => path === "api/chat/draft" && body.draft === ""));
    // Late acknowledgments cannot recreate the discarded marker.
    for (const release of resolvers) release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(c.state.records.has("a"), false);
    assert.equal(c.nodes.has("a"), false);
    assert.equal(paragraph.querySelector(".reader-chat-marker"), null);
    assert.equal(paragraph.querySelector(".reader-chat-anchor-group"), null);
    assert.equal(doc.activeElement, doc.body);
  });
}

test("discard clears volatile draft warnings and the last unresolved section", (t) => {
  const { controller: c, a, doc, win } = mountedFixture(t);
  c.close("b", false);
  a.attachment = { state: "unresolved" };
  c.render(); c.open("a");
  c.volatileDrafts.add("a"); c.updateExitGuard();
  const before = new Event("beforeunload", { cancelable: true });
  win.dispatchEvent(before); assert.equal(before.defaultPrevented, true);
  c.close("a");
  const after = new Event("beforeunload", { cancelable: true });
  win.dispatchEvent(after);
  assert.equal(after.defaultPrevented, false);
  assert.equal(c.volatileDrafts.has("a"), false);
  assert.equal(c.unresolved.hidden, true);
  assert.equal(c.unresolved.children.length, 0);
  assert.equal(doc.activeElement, doc.body);
});

test("closing with a non-empty local draft keeps the conversation and sends no delete", (t) => {
  const { controller: c, paragraph } = mountedFixture(t);
  c.close("b", false); c.open("a");
  const requests = [];
  c.transport.post = (path, body) => {
    requests.push({ path, body });
    return Promise.resolve({ ...c.identity(), conversations: [] });
  };
  const n = c.nodes.get("a");
  n.input.value = "still typing";
  fire(n.root, "keydown", { key: "Escape" });
  assert.equal(n.panel.hidden, true);
  assert.equal(c.state.records.has("a"), true);
  assert.equal(c.nodes.has("a"), true);
  assert.equal(c.discarded.has("a"), false);
  assert.deepEqual(requests, []);
  assert.ok(paragraph.querySelector(".reader-chat-marker"));
});

test("reload keeps a discarded identity filtered until its clear request settles", async (t) => {
  const { controller: c, a } = mountedFixture(t);
  a.version = 1; a.draft = "saved draft";
  c.render(); c.open("a");
  let releaseList, releaseDelete;
  c.transport.post = (path) => new Promise((resolve) => {
    if (path === "api/chat/list")
      releaseList = () => resolve({ ...c.identity(), conversations: [{ ...a, draft: "stale list" }] });
    else releaseDelete = () => resolve({ ...c.identity(), conversations: [{ ...a, version: 2, draft: "" }] });
  });
  c.nodes.get("a").input.value = "";
  c.close("a");
  const racing = ParagraphChatController.prototype.reload.call(c);
  releaseList();
  await racing;
  assert.equal(c.state.records.has("a"), false);
  assert.equal(c.nodes.has("a"), false);
  assert.equal(c.discarded.has("a"), true);
  releaseDelete();
  await new Promise((resolve) => setImmediate(resolve));
  // A reload requested after the clear settled may restore content saved elsewhere.
  c.transport.post = async () => ({ ...c.identity(), conversations: [
    { ...a, version: 2, draft: "saved in another view" },
  ] });
  await ParagraphChatController.prototype.reload.call(c);
  assert.equal(c.discarded.has("a"), false);
  assert.equal(c.state.records.get("a").draft, "saved in another view");
  assert.equal(c.nodes.has("a"), true);
});

for (const [requested, received] of [
  ["before close", "before deletion"], ["before close", "after deletion"],
  ["during deletion", "before deletion"], ["during deletion", "after deletion"],
]) {
  test(`list requested ${requested} and received ${received} cannot restore a discarded draft`, async (t) => {
    const { controller: c, a, b } = mountedFixture(t);
    a.version = 1; a.draft = "saved draft";
    c.render(); c.open("a");
    let releaseList, releaseDelete;
    c.transport.post = (path) => new Promise((resolve) => {
      if (path === "api/chat/list") releaseList = () => resolve({ ...c.identity(), conversations: [{ ...a }, { ...b, version: 1, draft: "other conversation" }] });
      else releaseDelete = () => resolve({ ...c.identity(), conversations: [{ ...a, version: 2, draft: "" }] });
    });
    let reload;
    if (requested === "before close") reload = ParagraphChatController.prototype.reload.call(c);
    c.nodes.get("a").input.value = "";
    c.close("a");
    if (requested !== "before close") reload = ParagraphChatController.prototype.reload.call(c);
    if (received === "after deletion") {
      releaseDelete();
      await new Promise((resolve) => setImmediate(resolve));
    }
    releaseList(); await reload;
    assert.equal(c.state.records.has("a"), false);
    assert.equal(c.nodes.has("a"), false);
    assert.equal(c.state.records.get("b").draft, "other conversation");
    if (received !== "after deletion") releaseDelete();
    await new Promise((resolve) => setImmediate(resolve));
    // A fresh list after deletion can restore content saved by another view.
    const fresh = ParagraphChatController.prototype.reload.call(c);
    releaseList(); await fresh;
    assert.equal(c.nodes.has("a"), true);
    assert.equal(c.discarded.has("a"), false);
  });
}

for (const source of ["list", "stream"]) {
  for (const requested of ["before close", "during deletion"]) {
    for (const outcome of ["success", "failure"]) {
      test(`${source} requested ${requested} stays discarded after a newer reload and clear ${outcome}`, async (t) => {
        const { controller: c, a, b, paragraph } = mountedFixture(t);
        a.version = 1; a.draft = "saved draft";
        c.render(); c.open("a");
        const snapshot = c.identity();
        const stale = { ...snapshot, conversations: [{ ...a }, { ...b, version: 1, draft: "other view" }] };
        let releaseList, finishDelete, stream;
        c.transport.post = (path) => new Promise((resolve, reject) => {
          if (path === "api/chat/list") releaseList = resolve;
          else finishDelete = () => outcome === "success"
            ? resolve({ ...snapshot, conversations: [{ ...a, version: 2, draft: "" }] })
            : reject(new Error("offline"));
        });
        t.mock.method(globalThis, "fetch", async () => ({
          ok: true, body: new ReadableStream({ start(s) { stream = s; } }),
        }));
        const start = () => source === "list" ? ParagraphChatController.prototype.reload.call(c) : c.watch();
        let racing;
        if (requested === "before close") racing = start();
        c.nodes.get("a").input.value = ""; c.close("a");
        if (requested === "during deletion") racing = start();
        finishDelete();
        await new Promise((resolve) => setImmediate(resolve));
        // A pre-close list keeps the global tombstone; other older receivers
        // retain their own discard snapshot after the clear settles.
        c.transport.post = async () => ({ ...snapshot, conversations: [] });
        await ParagraphChatController.prototype.reload.call(c);
        if (source === "list" && requested === "before close")
          assert.equal(c.discarded.has("a"), true,
            "the older in-flight list still owns the tombstone");
        else assert.equal(c.discarded.has("a"), false);
        assert.equal(c.historyReceivers.size, 1, "only the older request remains registered");
        if (source === "list") releaseList(stale);
        else {
          stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(stale)}\n\n`));
          stream.close();
        }
        await racing;
        assert.equal(c.state.records.has("a"), false);
        assert.equal(c.nodes.has("a"), false);
        assert.equal(paragraph.querySelectorAll(".reader-chat-marker").length, 1);
        assert.equal(c.state.records.get("b").draft, "other view");
        assert.equal(c.discarded.has("a"), false, "the settled older request releases the tombstone");
        assert.equal(c.historyReceivers.size, 0, "settled requests release their discard snapshots");
      });
    }
  }
}

for (const [clearOutcome, reloadOutcome] of [
  ["success", "stale list"], ["success", "failure"],
  ["failure", "stale list"], ["failure", "failure"],
]) {
  test(`pre-close reloadA finishing with ${reloadOutcome} after reloadB and clear ${clearOutcome} cannot resurrect a row`, async (t) => {
    const { controller: c, a, paragraph } = mountedFixture(t);
    c.close("b", false);
    a.version = 1; a.draft = "saved draft";
    c.render(); c.open("a");
    const n = c.nodes.get("a");
    const stale = { ...a, version: 1, draft: "saved draft" };
    let releaseList, releaseDelete;
    c.transport.post = (path) => new Promise((resolve, reject) => {
      if (path === "api/chat/list")
        releaseList = () => reloadOutcome === "stale list"
          ? resolve({ ...c.identity(), conversations: [stale] })
          : reject(new Error("list unavailable"));
      else releaseDelete = () => clearOutcome === "success"
        ? resolve({ ...c.identity(), conversations: [{ ...a, version: 2, draft: "" }] })
        : reject(new Error("clear unavailable"));
    });
    // 1. reloadA is requested before the user clears the persisted draft.
    const reloadA = ParagraphChatController.prototype.reload.call(c);
    assert.equal(c.inFlightReloads.has(1), true);
    n.input.value = "";
    fire(n.input, "input");
    fire(n.root, "keydown", { key: "Escape" });
    assert.deepEqual(c.discarded.get("a"), { discardSeq: 1, deleting: true });
    assert.equal(c.state.records.has("a"), false);
    assert.equal(paragraph.querySelector(".reader-chat-marker"), null);
    // 2. The clear settles, but reloadA still carries the pre-close window.
    releaseDelete();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(c.discarded.get("a"), { discardSeq: 1, deleting: false },
      "the pre-close list keeps the tombstone after either clear outcome");
    // 3. A later reload runs and completes; it cannot release the tombstone yet.
    c.transport.post = async () => ({ ...c.identity(), conversations: [] });
    await ParagraphChatController.prototype.reload.call(c);
    assert.equal(c.reloadSeq, 2);
    assert.deepEqual([...c.inFlightReloads], [1]);
    assert.equal(c.nodes.has("a"), false);
    assert.equal(c.discarded.has("a"), true, "the older list still owns the tombstone");
    // 4. reloadA finally resolves with the stale pre-close record or fails.
    releaseList();
    await reloadA;
    assert.equal(c.state.records.has("a"), false);
    assert.equal(c.nodes.has("a"), false);
    assert.equal(paragraph.querySelector(".reader-chat-marker"), null);
    assert.equal(paragraph.querySelector(".reader-chat-anchor-group"), null);
    assert.equal(c.discarded.has("a"), false, "completing the older list releases the tombstone");
    assert.equal(c.inFlightReloads.size, 0);
    assert.equal(c.settledDiscards.size, 0);
    assert.equal(c.historyReceivers.size, 0);
  });
}

test("failed list and stream requests release their discard receivers", async (t) => {
  const { controller: c } = mountedFixture(t);
  c.transport.post = async () => { throw new Error("offline"); };
  await ParagraphChatController.prototype.reload.call(c);
  assert.equal(c.historyReceivers.size, 0);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  await c.watch();
  assert.equal(c.historyReceivers.size, 0);
});

test("an untouched discard stays hidden until submit explicitly reopens the pending identity", async (t) => {
  const { controller: c, a } = mountedFixture(t);
  c.close("a");
  assert.equal(c.discardRequests.has("a"), false, "an untouched open needs no host clear");
  const saved = { ...a, version: 1, draft: "saved by another view" };
  c.transport.post = async () => ({ ...c.identity(), conversations: [saved] });
  await ParagraphChatController.prototype.reload.call(c);
  assert.equal(c.discarded.has("a"), true);
  assert.equal(c.nodes.has("a"), false);
  const selection = [{ revision: "r" }];
  Object.assign(c.view, { enabled: () => true, changed() {}, sameSelection: () => true,
    selection: () => selection, collapse() {} });
  await c.submit(selection);
  assert.equal(c.discarded.has("a"), false);
  assert.equal(c.nodes.get("a").input.value, saved.draft);
  assert.equal(c.nodes.get("a").panel.hidden, false);
});

test("an explicit open clears receiver snapshots so a live stream resumes the re-admitted conversation", async (t) => {
  const { controller: c, a, b } = mountedFixture(t);
  a.status = "streaming";
  let stream, fetches = 0;
  t.mock.method(globalThis, "fetch", async () => {
    fetches++;
    return { ok: true, body: new ReadableStream({ start(s) { stream = s; } }) };
  });
  const watching = c.watch();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetches, 1);
  // Paragraph A streams while an empty conversation B is discarded.
  c.close("b");
  assert.equal(c.discarded.has("b"), true);
  assert.equal(c.historyReceivers.size, 1);
  assert.equal([...c.historyReceivers].every((discarded) => discarded.has("b")), true);
  const saved = { ...b, version: 1, status: "idle", thread: [], draft: "" };
  c.transport.post = async (path) => path === "api/chat/open"
    ? { ...c.identity(), conversations: [saved] }
    : { ...c.identity(), conversations: [] };
  const selection = [{ revision: "r" }];
  Object.assign(c.view, {
    enabled: () => true, changed() {}, sameSelection: () => true,
    selection: () => selection, collapse() {},
  });
  await c.submit(selection);
  const reopened = c.state.records.get("b");
  assert.ok(reopened);
  assert.equal(c.discarded.has("b"), false);
  assert.equal([...c.historyReceivers].every((discarded) => !discarded.has("b")), true);
  // Sending starts streaming locally; the same live stream must deliver its
  // completion instead of filtering the explicitly re-admitted identity.
  reopened.status = "streaming";
  const completedB = {
    ...saved, version: 2, status: "completed",
    progress: "",
    thread: [{ id: "answer", role: "assistant", text: "accepted answer", status: "completed" }],
  };
  const completedA = {
    ...a, version: 1, status: "completed",
    thread: [{ id: "a-answer", role: "assistant", text: "paragraph answer", status: "completed" }],
  };
  stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ ...c.identity(), conversations: [completedA, completedB] })}\n\n`));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(c.state.records.get("b").status, "completed");
  assert.equal(c.state.records.get("b").thread.at(-1).text, "accepted answer");
  assert.equal(c.state.records.get("a").status, "completed");
  stream.close();
  await watching;
  assert.equal(fetches, 1, "a completed re-admitted conversation does not force a reconnect");
});

test("direct non-empty draft actions track pending saves through settlement", async (t) => {
  const { controller: c, a } = mountedFixture(t);
  let acknowledge;
  c.transport.post = () => new Promise((resolve) => {
    acknowledge = () => resolve({ ...c.identity(), conversations: [{ ...a, version: 1, draft: "saved" }] });
  });
  const saving = c.action("a", "draft", { draft: "saved" });
  assert.equal(c.pendingDraftSaves.has("a"), true);
  await new Promise((resolve) => setImmediate(resolve));
  acknowledge(); await saving;
  assert.equal(c.pendingDraftSaves.has("a"), false);
});

test("closing while the first non-empty draft save is in flight clears the acknowledged server version", async (t) => {
  const { controller: c, a, paragraph } = mountedFixture(t);
  c.close("b", false); a.version = 0;
  c.open("a");
  const n = c.nodes.get("a"), requests = [];
  let acknowledge;
  c.transport.post = (path, body) => {
    requests.push({ path, body });
    if (body.draft) return new Promise((resolve) => {
      acknowledge = () => resolve({ ...c.identity(), conversations: [{ ...a, version: 1, draft: body.draft }] });
    });
    assert.equal(body.version, 1, "delete follows the in-flight save's version");
    return Promise.resolve({ ...c.identity(), conversations: [{ ...a, version: 2, draft: "" }] });
  };
  n.input.value = "first draft";
  fire(n.input, "input");
  clearTimeout(n.draftTimer);
  const save = c.action("a", "draft", { draft: n.input.value });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(c.pendingDraftSaves.has("a"), true, "the non-empty save is still in flight");
  n.input.value = ""; fire(n.input, "input");
  c.close("a");
  assert.equal(c.nodes.has("a"), false);
  assert.equal(paragraph.querySelector(".reader-chat-marker"), null);
  acknowledge(); await save;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests.map(({ body }) => body.draft), ["first draft", ""]);
  assert.equal(requests[1].body.version, 1);
  assert.equal(c.nodes.has("a"), false);
  assert.equal(c.state.records.has("a"), false);
});

test("closing with a scheduled non-empty draft cancels the debounce and sends an empty clear", async (t) => {
  const { controller: c, a, paragraph } = mountedFixture(t);
  c.close("b", false); a.version = 0;
  c.open("a");
  const n = c.nodes.get("a"), requests = [];
  c.transport.post = (path, body) => {
    requests.push({ path, body });
    return Promise.resolve({ ...c.identity(), conversations: [{ ...a, version: 1, draft: "" }] });
  };
  n.input.value = "scheduled draft";
  fire(n.input, "input");
  assert.equal(c.pendingDraftSaves.has("a"), true, "the debounce is scheduled");
  n.input.value = ""; fire(n.input, "input");
  c.close("a");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests.map(({ body }) => body.draft), [""]);
  assert.equal(requests[0].body.version, 0);
  assert.equal(c.nodes.has("a"), false);
  assert.equal(paragraph.querySelector(".reader-chat-marker"), null);
});

test("a failed discard reports the error and does not permanently mute host history", async (t) => {
  const { controller: c, a } = mountedFixture(t);
  a.version = 1; a.draft = "saved draft";
  c.render(); c.open("a");
  const notices = [];
  c.view.announce = (message) => notices.push(message);
  c.transport.post = async (path) => {
    if (path === "api/chat/draft") throw new Error("offline");
    return { ...c.identity(), conversations: [{ ...a }] };
  };
  c.nodes.get("a").input.value = ""; c.close("a");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(notices.length, 1);
  await ParagraphChatController.prototype.reload.call(c);
  assert.equal(c.nodes.has("a"), true);
  assert.equal(c.discarded.has("a"), false);
});

test("a buffered SSE history frame cannot restore a draft discarded during the stream", async (t) => {
  const { controller: c, a, b } = mountedFixture(t);
  a.version = 1; a.draft = "saved draft";
  c.render(); c.open("a");
  let stream, releaseDelete;
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, body: new ReadableStream({ start(s) { stream = s; } }) }));
  c.transport.post = () => new Promise((resolve) => {
    releaseDelete = () => resolve({ ...c.identity(), conversations: [{ ...a, version: 2, draft: "" }] });
  });
  const watching = c.watch();
  c.nodes.get("a").input.value = ""; c.close("a");
  releaseDelete();
  await new Promise((resolve) => setImmediate(resolve));
  stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ ...c.identity(), conversations: [{ ...a }, { ...b, version: 1, draft: "other conversation" }] })}\n\n`));
  stream.close(); await watching;
  assert.equal(c.nodes.has("a"), false);
  assert.equal(c.state.records.has("a"), false);
  assert.equal(c.state.records.get("b").draft, "other conversation");
});

test("failed action recovery cannot mark a replacement conversation as failed after reload", async (t) => {
  const { controller: c, a } = mountedFixture(t);
  // Keep a real thread so closing collapses rather than discarding the chat.
  a.thread.push({ id: "kept", role: "user", text: "question", status: "completed" });
  c.render();
  const original = c.nodes.get("a");
  let finishReload;
  c.reload = () => new Promise((resolve) => { finishReload = resolve; });
  c.transport.post = async () => { throw new Error("lost acknowledgment"); };
  const failed = c.action("a", "draft", { draft: "old draft" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finishReload, "function");
  c.close("a");
  // Simulate a remount that replaces the node while the host keeps its record.
  c.clearNodes();
  c.transport.post = async () => ({ ...c.identity(), conversations: [{ ...a, version: 2, draft: "newer draft" }] });
  await ParagraphChatController.prototype.reload.call(c);
  const replacement = c.nodes.get("a");
  assert.notEqual(replacement, original);
  finishReload(); await failed;
  assert.equal(replacement.requestError, undefined);
  assert.equal(replacement.input.value, "newer draft");
});

test("a late draft acknowledgment cannot resurrect a discarded empty conversation", async () => {
  let release;
  const controller = {
    queues: new Map(),
    drafts: new Map(),
    nodes: new Map(),
    disposed: false,
    identity: () => ({ revision: "r" }),
    transport: {
      post: () => new Promise((resolve) => {
        release = () => resolve({ conversations: [{
          conversation_id: "empty", version: 1, thread: [], draft: "", status: "idle",
          attachment: { state: "attached", key: "p1" },
        }] });
      }),
    },
    state: {
      generation: 0,
      records: new Map([["empty", {
        conversation_id: "empty", version: 0, thread: [], draft: "", status: "idle",
      }]]),
      accept(result) {
        for (const record of result.conversations) this.records.set(record.conversation_id, record);
        return true;
      },
    },
    render() {},
  };
  const pending = ParagraphChatController.prototype.action.call(controller, "empty", "draft", { draft: "" });
  for (let attempt = 0; attempt < 1000 && !release; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(typeof release, "function");
  controller.state.records.delete("empty");
  release();
  assert.equal(await pending, false);
  assert.equal(controller.state.records.has("empty"), false);
});

test("bottom navigation uses the 24px threshold, tracks only unseen streaming growth, and respects motion", (t) => {
  const { controller: c, a, doc, win } = mountedFixture(t), n = c.nodes.get("a");
  a.thread.push({ id: "u", role: "user", text: "question", status: "completed" });
  c.render(); c.open("a");
  Object.assign(n.messages, { scrollHeight: 500, clientHeight: 100, scrollTop: 376 });
  fire(n.messages, "scroll"); assert.equal(n.scrollBottom.hidden, true);
  n.messages.scrollTop = 375; fire(n.messages, "scroll"); assert.equal(n.scrollBottom.hidden, false);
  assert.equal(n.scrollBottom.dataset.unread, "false");
  a.status = "streaming"; n.messages.scrollHeight += 10; c.updateScroll(n, true);
  assert.equal(n.messages.scrollTop, 375); assert.equal(n.scrollBottom.dataset.unread, "true");
  let request;
  n.messages.scrollTo = (options) => { request = options; n.messages.scrollTop = options.top - n.messages.clientHeight; };
  n.scrollBottom.focus(); fire(n.scrollBottom, "click");
  assert.equal(request.behavior, "smooth"); assert.equal(n.scrollBottom.hidden, true);
  assert.equal(n.scrollBottom.dataset.unread, "false"); assert.equal(doc.activeElement, n.panel);
  win.matchMedia = () => ({ matches: true }); fire(n.scrollBottom, "click"); assert.equal(request.behavior, "auto");
  delete n.messages.scrollTo; n.messages.scrollTop = 0; fire(n.messages, "scroll"); fire(n.scrollBottom, "click");
  assert.equal(n.messages.scrollTop, n.messages.scrollHeight);
  n.messages.scrollTop = 400; c.updateScroll(n); n.messages.scrollHeight += 20;
  c.updateScroll(n, true); assert.equal(n.messages.scrollTop, n.messages.scrollHeight, "pinned transcripts follow content");
});

test("streaming progress pills, skeletons and the composer Stop follow response state", (t) => {
  const { controller: c, a } = mountedFixture(t), n = c.nodes.get("a");
  a.status = "streaming"; a.thread.push({ id: "answer", role: "assistant", text: "", status: "streaming" });
  c.open("a");
  for (const [progress, label] of [["Connecting…", "연결 중"], ["Thinking…", "생각 중"], ["Reading current document…", "문서를 살펴보는 중"], ["Other phase", "생성 중"]]) {
    a.progress = progress; c.render();
    assert.equal(n.messages.querySelector(".reader-chat-message-state").textContent, label);
    assert.equal(n.messages.querySelector(".reader-chat-skeleton").children.length, 2);
    assert.equal(n.send.hidden, true); assert.equal(n.cancel.hidden, false);
    assert.equal(n.status.dataset.state, "streaming"); assert.equal(n.status.getAttribute("aria-live"), "polite");
  }
  assert.equal(n.cancel.getAttribute("aria-label"), "생성 중단");
  assert.ok(n.cancel.querySelector(".reader-chat-interrupt-orb"));
  let action; c.action = (...args) => { action = args; }; fire(n.cancel, "click"); assert.deepEqual(action, ["a", "cancel"]);
  a.thread[0].text = "Partial answer"; c.render();
  assert.equal(n.messages.querySelector(".reader-chat-skeleton"), null);
  assert.equal(n.messages.querySelector(".reader-chat-content").dataset.streaming, "true");
  for (const state of ["failed", "interrupted", "completed"]) {
    a.status = state; a.thread[0].status = state; c.render();
    assert.equal(n.status.dataset.state, state); assert.equal(n.send.hidden, false); assert.equal(n.cancel.hidden, true);
    assert.equal(n.messages.querySelector(".reader-chat-content").dataset.streaming, "false");
  }
});

test("live math hydrates closed expressions, caches safe output, flushes completion and discards obsolete work", async (t) => {
  const { doc } = mountedFixture(t);
  let calls = 0, delayed;
  const mathjax = {
    getMetricsFor: () => ({}),
    tex2chtmlPromise: async (tex) => {
      calls++;
      if (tex === "late" && !delayed) await new Promise((resolve) => { delayed = resolve; });
      const result = doc.createElement("mjx-container"); result.textContent = tex;
      if (tex === "bad") result.append(doc.createElement("mjx-merror"));
      if (tex === "unsafe") result.append(doc.createElement("script"));
      return result;
    },
    startup: { promise: Promise.resolve(), document: { reset() {}, updateDocument() {} } },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "MathJax");
  t.after(() => { if (previous) Object.defineProperty(globalThis, "MathJax", previous); else delete globalThis.MathJax; });
  doc.head = { append(script) { globalThis.MathJax = mathjax; script.onload(); } };
  const container = doc.createElement("div"); doc.body.append(container);
  const text = "Closed $E = mc^2$\n\n$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$\n\n and then $\\sum_{k=1}^n";
  await renderChatContent(container, text, { complete: false, streaming: true });
  assert.equal(container.querySelectorAll("mjx-container").length, 2);
  assert.ok(container.textContent.includes("$\\sum_{k=1}^n")); assert.equal(calls, 2);
  const subsequent = renderChatContent(container, text + " extra", { complete: false, streaming: true });
  assert.equal(container.querySelectorAll("mjx-container").length, 2, "cache is synchronous before throttle");
  await subsequent; assert.equal(calls, 2);
  await renderChatContent(container, "$\\href{https://bad}{bad}$ $bad$ $unsafe$", { complete: false, streaming: true });
  assert.equal(container.querySelectorAll("mjx-container").length, 0);
  assert.ok(container.textContent.includes("\\href")); assert.equal(calls, 4);
  const throttled = renderChatContent(container, "$pending$", { complete: false, streaming: true });
  await renderChatContent(container, "$final$", { complete: true }); await throttled;
  assert.equal(container.textContent, "final");
  const obsolete = renderChatContent(container, "$late$", { complete: true });
  await new Promise((resolve) => setTimeout(resolve, 10)); assert.ok(delayed);
  await renderChatContent(container, "new content", { complete: false }); delayed(); await obsolete;
  assert.equal(container.textContent, "new content");
  const beforeStaleRetry = calls;
  await renderChatContent(container, "$late$");
  assert.equal(calls, beforeStaleRetry + 1, "obsolete results are not cached");
  const beforeLiteral = calls;
  await renderChatContent(container, "x".repeat(120001));
  assert.equal(container.textContent.length, 120001); assert.equal(calls, beforeLiteral);
  await renderChatContent(container, "$hidden$", { complete: false, streaming: false });
  assert.equal(container.querySelectorAll("mjx-container").length, 0);
  const beforeBurst = calls;
  await Promise.all(Array.from({ length: 20 }, (_, index) => renderChatContent(container, `$burst_${index}$`, { complete: false, streaming: true })));
  assert.equal(calls - beforeBurst, 1, "rapid deltas coalesce into the latest conversion");
  const cacheCoordinator = new ChatMathCoordinator();
  const cacheOwner = cacheCoordinator.createOwner();
  const cacheContainer = doc.createElement("div"); doc.body.append(cacheContainer);
  const renderCached = (text) => renderChatContent(cacheContainer, text, { coordinator: cacheCoordinator, owner: cacheOwner });
  await renderCached("$cache_oldest$");
  // Independent turns share the transcript LRU and each retain their own allowance.
  for (let i = 0; i < 128; i++) {
    const next = doc.createElement("div"); doc.body.append(next);
    await renderChatContent(next, `$cache_${i}$`, { coordinator: cacheCoordinator, owner: cacheOwner });
  }
  const beforeEvicted = calls;
  const next = doc.createElement("div"); doc.body.append(next);
  await renderChatContent(next, "$cache_oldest$", { coordinator: cacheCoordinator, owner: cacheOwner });
  assert.equal(calls, beforeEvicted + 1, "transcript LRU evicts its oldest template");
  cacheCoordinator.dispose();
});

function mathFixture(t, convert, { realTime = false } = {}) {
  const fixture = mountedFixture(t);
  let tick = 0;
  const calls = [];
  const coordinator = new ChatMathCoordinator({
    ...(realTime ? {} : { now: () => (tick += 100) }),
    load: async () => ({
      getMetricsFor: (node) => { node.measured = (node.measured || 0) + 1; return { em: 16, ex: 8 }; },
      tex2chtmlPromise: async (tex) => {
        calls.push({ tex, time: Date.now() });
        if (convert) return convert(tex, fixture.doc);
        const result = fixture.doc.createElement("mjx-container"); result.textContent = tex; return result;
      },
      startup: { document: { reset() {}, updateDocument() {} } },
    }),
  });
  t.after(() => coordinator.dispose());
  const owner = coordinator.createOwner();
  const container = () => { const node = fixture.doc.createElement("div"); fixture.doc.body.append(node); return node; };
  const render = (node, text, complete = false) => renderChatContent(node, text, { coordinator, owner, complete, streaming: !complete });
  return { ...fixture, coordinator, owner, calls, container, render };
}
const until = async (predicate) => {
  const deadline = Date.now() + 5000;
  while (!predicate()) { assert.ok(Date.now() < deadline, "conversion deadline"); await new Promise((resolve) => setTimeout(resolve, 2)); }
};

test("controller serializes all transcripts, bounds pending snapshots/jobs and shares four-per-100ms batches", async (t) => {
  let active = 0, maximum = 0, release;
  const f = mathFixture(t, async (tex, doc) => {
    active++; maximum = Math.max(maximum, active);
    if (!release) await new Promise((resolve) => { release = resolve; });
    const node = doc.createElement("mjx-container"); node.textContent = tex; active--; return node;
  }, { realTime: true });
  const a = f.container(), b = f.container();
  const aWork = f.render(a, Array.from({ length: 60 }, (_, i) => `$a_${i}$`).join(" "));
  await until(() => release);
  const otherOwner = f.coordinator.createOwner();
  const renderB = (text) => renderChatContent(b, text, { coordinator: f.coordinator, owner: otherOwner, complete: false, streaming: true });
  const obsolete = Array.from({ length: 20 }, (_, i) => renderB(`$stale_${i}$`));
  const latest = renderB(Array.from({ length: 6 }, (_, i) => `$b_${i}$`).join(" "));
  assert.equal(f.coordinator.snapshots.size, 2);
  assert.ok(f.coordinator.jobs.length <= 32);
  // Cancel the large first snapshot; its running result must be discarded.
  f.coordinator.cancel([...f.owner.states][0]); release();
  const sampler = setInterval(() => assert.ok(f.coordinator.jobs.length <= 32), 1);
  t.after(() => clearInterval(sampler));
  await Promise.all([aWork, latest, ...obsolete]);
  assert.equal(maximum, 1);
  assert.ok(f.calls.every(({ tex }) => !tex.startsWith("stale")));
  assert.equal(a.querySelectorAll("mjx-container").length, 0);
  assert.equal(b.querySelectorAll("mjx-container").length, 6);
  assert.ok(f.calls[4].time - f.calls[0].time >= 95, "fifth conversion waits for next controller batch");
});

test("live/final turn attempt budgets survive deltas, metric changes and hide/reopen", async (t) => {
  const f = mathFixture(t), root = f.container();
  const transcript = new ChatTranscript(root, f.coordinator);
  t.after(() => transcript.dispose());
  const message = { id: "turn", role: "assistant", status: "streaming", text: Array.from({ length: 270 }, (_, i) => `$v_${i}$`).join(" ") };
  transcript.update([message]);
  await until(() => f.calls.length === 128 && !f.coordinator.snapshots.size);
  const state = [...transcript.owner.states][0];
  assert.equal(state.live.attempts, 128);
  transcript.update([{ ...message, text: message.text + " delta" }]);
  await until(() => !f.coordinator.snapshots.size);
  transcript.update([message], { visible: false });
  assert.equal(transcript.owner.cache.size, 0);
  root.clientWidth = 500; transcript.update([message]);
  await until(() => !f.coordinator.snapshots.size);
  assert.equal(f.calls.length, 128, "reopening/metrics do not reset live allowance");
  transcript.update([{ ...message, status: "completed" }]);
  await until(() => f.calls.length === 256 && !f.coordinator.snapshots.size);
  assert.equal(state.final.attempts, 128);
  assert.ok(root.textContent.includes("$v_269$"), "over-budget tail keeps delimiters");
  transcript.update([{ ...message, status: "completed" }]);
  assert.equal(f.calls.length, 256, "unchanged completion does not retry");
});

test("controller hide at zero width preserves all 128 mounted formulas and the last visible metric at final exhaustion", async (t) => {
  const f = mathFixture(t), c = f.controller, n = c.nodes.get("a");
  n.transcript.dispose(); n.transcript = new ChatTranscript(n.messages, f.coordinator);
  Object.defineProperty(n.messages, "clientWidth", { get: () => n.panel.hidden ? 0 : 400 });
  const message = { id: "full", role: "assistant", status: "completed", text: Array.from({ length: 128 }, (_, i) => `$x_${i}$`).join(" ") };
  f.a.thread = [message]; f.a.status = "completed"; c.open("a");
  const content = n.messages.querySelector(".reader-chat-content");
  Object.defineProperty(content, "clientWidth", { get: () => n.panel.hidden ? 0 : 400 });
  content.getBoundingClientRect = () => ({ width: content.clientWidth });
  await until(() => f.calls.length === 128 && !f.coordinator.snapshots.size);
  const maths = content.querySelectorAll(".reader-chat-math"), state = [...n.transcript.owner.states][0];
  const metric = state.metric, characters = state.final.characters;
  assert.equal(state.final.attempts, 128);
  c.close("a"); c.render();
  assert.equal(content.clientWidth, 0); assert.equal(n.messages.clientWidth, 0);
  assert.equal(n.transcript.owner.cache.size, 0); assert.equal(f.coordinator.jobs.length, 0);
  assert.equal(f.coordinator.snapshots.size, 0); assert.equal(state.metric, metric);
  message.text += " hidden delta"; c.render();
  assert.ok(!content.textContent.includes("hidden delta"), "hidden updates defer content reconciliation");
  for (const [index, math] of content.querySelectorAll(".reader-chat-math").entries()) {
    assert.equal(math, maths[index]); assert.ok(math.isConnected);
    assert.equal(math.dataset.metricKey, metric); assert.equal(math.dataset.typeset, "true");
  }
  c.open("a"); await until(() => !f.coordinator.snapshots.size);
  assert.ok(content.textContent.includes("hidden delta"));
  assert.equal(content.querySelectorAll("mjx-container").length, 128);
  assert.equal(content.querySelectorAll(".reader-chat-math").length, maths.length);
  assert.ok(content.querySelectorAll(".reader-chat-math").every((math, i) => math === maths[i]));
  assert.ok(maths.every((math) => math.isConnected));
  assert.equal(f.calls.length, 128); assert.equal(state.final.attempts, 128);
  assert.equal(state.final.characters, characters); assert.equal(state.live.attempts, 0);
  assert.equal(state.metric, metric); assert.equal(n.transcript.owner.cache.size, 0);
});

test("compatible in-flight math survives trailing deltas and memoizes every delayed failure", async (t) => {
  for (const outcome of ["safe", "reject", "merror", "unsafe", "bytes", "elements"]) await t.test(outcome, async (t) => {
    let finish;
    const f = mathFixture(t, async (_tex, doc) => {
      await new Promise((resolve) => { finish = resolve; });
      if (outcome === "reject") throw new Error("invalid delayed TeX");
      const result = doc.createElement("mjx-container"); result.textContent = "x";
      if (outcome === "merror") result.append(doc.createElement("mjx-merror"));
      if (outcome === "unsafe") result.append(doc.createElement("script"));
      if (outcome === "bytes") result.textContent = "한".repeat(22000);
      if (outcome === "elements") for (let i = 0; i < 4096; i++) result.append(doc.createElement("i"));
      return result;
    });
    const node = f.container(), first = f.render(node, "$x$ a");
    await until(() => finish);
    const math = node.querySelector(".reader-chat-math");
    const second = f.render(node, "$x$ a b"), third = f.render(node, "$x$ a b c");
    assert.equal(node.querySelector(".reader-chat-math"), math); assert.ok(math.isConnected);
    finish(); await Promise.all([first, second, third]);
    const state = [...f.owner.states][0];
    assert.equal(f.calls.length, 1); assert.equal(state.live.attempts, 1);
    assert.equal(state.live.characters, 1);
    assert.equal(node.querySelectorAll("mjx-container").length, outcome === "safe" ? 1 : 0);
    assert.equal(state.failed.has(JSON.stringify(["false", "x", state.metric])), outcome !== "safe");
    assert.equal(f.owner.cache.size, outcome === "safe" ? 1 : 0);
    await f.render(node, "$x$ a b c d"); await f.render(node, "$x$ a b c d e", true);
    assert.equal(f.calls.length, 1, "later deltas and final rendering never retry the same key");
    assert.equal(node.querySelector(".reader-chat-math"), math); assert.ok(math.isConnected);
    if (outcome !== "safe") assert.ok(node.textContent.includes("$x$"));
  });
});

test("metric changes and detached targets discard delayed conversions without caching or memoizing stale failures", async (t) => {
  for (const change of ["metric", "detached"]) await t.test(change, async (t) => {
    let finish;
    const f = mathFixture(t, async (_tex, doc) => {
      if (!finish) {
        await new Promise((resolve) => { finish = resolve; });
        throw new Error("obsolete failure");
      }
      return doc.createElement("mjx-container");
    });
    const node = f.container(); node.clientWidth = 400;
    const first = f.render(node, "$x$ a"); await until(() => finish);
    const oldMath = node.querySelector(".reader-chat-math");
    let next;
    if (change === "metric") { node.clientWidth = 390; next = f.render(node, "$x$ a b"); }
    else oldMath.remove();
    finish(); await first; if (next) await next;
    await until(() => !f.coordinator.inFlight);
    assert.equal([...f.owner.states][0].failed.size, 0);
    assert.equal(oldMath.querySelectorAll("mjx-container").length, 0);
    assert.equal(f.owner.cache.size, change === "metric" ? 1 : 0);
    if (change === "metric") {
      assert.equal(node.querySelectorAll("mjx-container").length, 1);
      assert.equal(f.calls.length, 2);
    }
  });
});

test("math resize preserves trailing sibling identity and order through deferred replacements", async (t) => {
  for (const source of [
    "Closed $x$ then [link](https://example.com)",
    "$x$ and $y$ then [link](https://example.com)",
    "$x$$y$ then [link](https://example.com)",
  ]) await t.test(source, async (t) => {
    const f = mathFixture(t), node = f.container();
    node.clientWidth = 400;
    await f.render(node, source);
    const block = node.children[0], siblings = [...block.childNodes];
    const maths = node.querySelectorAll(".reader-chat-math");
    const link = node.querySelector("a");
    link.focus();
    node.clientWidth = 390;
    await f.render(node, source);
    const resized = node.querySelectorAll(".reader-chat-math");
    assert.equal(node.children[0], block);
    assert.ok(node.querySelector("a") === link, "trailing link retains its exact DOM object");
    assert.equal(link.isConnected, true);
    assert.equal(f.doc.activeElement, link);
    assert.equal(block.childNodes.length, siblings.length, "obsolete nodes do not leak");
    for (const [index, sibling] of siblings.entries()) {
      if (!maths.includes(sibling)) {
        assert.equal(block.childNodes[index], sibling, "unchanged siblings retain identity and order");
        assert.equal(sibling.isConnected, true);
      }
    }
    assert.equal(resized.length, maths.length);
    for (const [index, math] of resized.entries()) {
      assert.notEqual(math, maths[index]);
      assert.notEqual(math.dataset.metricKey, maths[index].dataset.metricKey);
      assert.equal(math.dataset.typeset, "true");
      assert.equal(math.isConnected, true);
      assert.equal(maths[index].isConnected, false);
      assert.equal(block.childNodes[siblings.indexOf(maths[index])], math);
    }
    assert.equal(f.calls.length, maths.length * 2, "each expression is re-typeset for the new width");
  });
});

test("closing inline Markdown wrappers adopts exact connected math nodes in document order", async (t) => {
  for (const wrapper of ["**", "*", "~~"]) await t.test(wrapper, async (t) => {
    const f = mathFixture(t), node = f.container();
    const source = `${wrapper}The result is $x^2$ and $x^2$`;
    await f.render(node, source);
    const maths = node.querySelectorAll(".reader-chat-math");
    const tag = { "**": "strong", "*": "em", "~~": "s" }[wrapper];
    // Observe the actual adoption: the old target and new parent are both mounted.
    const originalInsert = Object.getPrototypeOf(node).insertBefore;
    let adoptions = 0;
    Object.getPrototypeOf(node).insertBefore = function (child, before) {
      if (maths.includes(child)) {
        assert.ok(child.isConnected); assert.ok(this.isConnected); adoptions++;
      }
      return originalInsert.call(this, child, before);
    };
    try { await f.render(node, source + wrapper); }
    finally { Object.getPrototypeOf(node).insertBefore = originalInsert; }
    assert.equal(adoptions, 2);
    assert.equal(node.querySelectorAll(".reader-chat-math").length, maths.length);
    assert.ok(node.querySelectorAll(".reader-chat-math").every((math, i) => math === maths[i]));
    assert.ok(maths.every((math) => math.isConnected && math.parentNode.tagName === tag));
    assert.equal(f.calls.length, 1, "duplicate TeX uses the safe cache");
  });
});

test("wrapper reconciliation consumes duplicate math once and repairs wrappers from which math moved", async (t) => {
  const f = mathFixture(t), node = f.container();
  await f.render(node, "**$x$** $x$");
  const maths = node.querySelectorAll(".reader-chat-math");
  await f.render(node, "*$x$* **$x$**");
  assert.equal(node.querySelectorAll(".reader-chat-math").length, maths.length);
  assert.ok(node.querySelectorAll(".reader-chat-math").every((math, i) => math === maths[i]));
  assert.equal(node.querySelector("em").querySelector(".reader-chat-math"), maths[0]);
  assert.equal(node.querySelector("strong").querySelector(".reader-chat-math"), maths[1]);
  assert.ok(maths.every((math) => math.isConnected)); assert.equal(f.calls.length, 1);
});

test("5000-formula block reconciliation enumerates siblings linearly and preserves mounted output", async (t) => {
  const f = mathFixture(t), node = f.container(), count = 5000;
  const source = Array.from({ length: count }, () => "$x$").join(" ");
  const render = (text) => renderChatContent(node, text, { coordinator: f.coordinator, owner: f.owner, complete: false });
  await render(source);
  const maths = node.querySelectorAll(".reader-chat-math");
  // Seed safe mounted output without spending seconds scheduling identical fake conversions.
  for (const math of maths) { math.replaceChildren(f.doc.createElement("mjx-container")); math.dataset.typeset = "true"; }
  const block = node.children[0], children = block.childNodes;
  let enumerated = 0;
  const counted = new Proxy(children, { get(target, key, receiver) {
    if (/^\d+$/u.test(String(key))) enumerated++;
    return Reflect.get(target, key, receiver);
  } });
  Object.defineProperty(block, "childNodes", { get: () => counted });
  const started = performance.now();
  await render(source + " trailing delta");
  assert.ok(enumerated < count * 10, `visited ${enumerated} sibling entries for ${count} formulas`);
  assert.ok(performance.now() - started < 2000, "large unchanged math remains responsive");
  assert.equal(node.querySelectorAll(".reader-chat-math").length, maths.length);
  assert.ok(node.querySelectorAll(".reader-chat-math").every((math, i) => math === maths[i]));
  assert.ok(maths.every((math) => math.isConnected)); assert.equal(f.calls.length, 0);
});

test("interrupted and failed partial answers re-typeset closed math on resize/reopen, keeping unfinished TeX literal", async (t) => {
  for (const status of ["interrupted", "failed"]) await t.test(status, async (t) => {
    const f = mathFixture(t), root = f.container(), transcript = new ChatTranscript(root, f.coordinator);
    t.after(() => transcript.dispose());
    const message = { id: "partial", role: "assistant", status: "streaming", text: "Closed $x^2$ then $unclosed" };
    root.clientWidth = 600; transcript.update([message], { visible: false });
    const content = root.querySelector(".reader-chat-content"); content.clientWidth = 600;
    transcript.update([message]);
    await until(() => !f.coordinator.snapshots.size);
    const oldMath = content.querySelector(".reader-chat-math");
    message.status = status; root.clientWidth = content.clientWidth = 390;
    transcript.update([message]); await until(() => !f.coordinator.snapshots.size);
    const mobileMath = content.querySelector(".reader-chat-math");
    assert.notEqual(mobileMath.dataset.metricKey, oldMath.dataset.metricKey);
    assert.equal(content.querySelectorAll("mjx-container").length, 1);
    assert.ok(content.textContent.includes("$unclosed"));
    transcript.update([message], { visible: false });
    root.clientWidth = content.clientWidth = 500;
    transcript.update([message]); await until(() => !f.coordinator.snapshots.size);
    assert.equal(content.querySelectorAll("mjx-container").length, 1);
    assert.ok(content.textContent.includes("$unclosed"));
    assert.equal(f.calls.length, 3); assert.equal([...transcript.owner.states][0].final.attempts, 2);
  });
});

test("128000-character budgets are independent for live/final and exhausted TeX stays literal", async (t) => {
  const f = mathFixture(t), node = f.container();
  const source = Array.from({ length: 16 }, (_, i) => `$${String(i).padStart(2, "0") + "x".repeat(7998)}$`);
  // Each snapshot is below the whole-answer limit; the turn allowance spans deltas.
  for (const expression of source) await f.render(node, expression);
  await f.render(node, "$extra$");
  assert.equal(f.calls.length, 16);
  assert.equal(node.textContent, "$extra$");
  const state = [...f.owner.states][0];
  assert.equal(state.live.characters, 128000);
  for (let i = 0; i < 16; i++) await f.render(node, `$${String(i).padStart(2, "0") + "y".repeat(7998)}$`, true);
  await f.render(node, "$final_overflow$", true);
  assert.equal(state.final.characters, 128000);
  assert.equal(f.calls.length, 32);
  assert.equal(node.textContent, "$final_overflow$");
});

test("failed, unsafe and oversized output is negatively memoized per TeX/display/metric turn key", async (t) => {
  const f = mathFixture(t, (tex, doc) => {
    if (tex === "fail") throw new Error("invalid TeX");
    const result = doc.createElement("mjx-container");
    if (tex === "bytes") result.textContent = "한".repeat(22000); // UTF-8 exceeds 64KiB, JS length does not.
    if (tex === "elements") for (let i = 0; i < 4096; i++) result.append(doc.createElement("i"));
    if (tex === "unsafe") result.append(doc.createElement("script"));
    if (tex === "error") result.append(doc.createElement("mjx-merror"));
    return result;
  });
  const node = f.container(), source = "$fail$ $bytes$ $elements$ $unsafe$ $error$ $\\require{evil}$";
  await f.render(node, source);
  assert.equal(f.calls.length, 5);
  assert.equal(node.textContent, source);
  assert.equal(node.querySelectorAll("mjx-container").length, 0);
  assert.equal(f.owner.cache.size, 0);
  for (let i = 0; i < 4; i++) await f.render(node, source + " delta".repeat(i));
  await f.render(node, source, true);
  assert.equal(f.calls.length, 5, "failures remain memoized across deltas and final reconciliation");
  node.clientWidth = 500; await f.render(node, source);
  assert.equal(f.calls.length, 10, "a different compatible-metric key may be attempted once");
});

test("incremental updates preserve exact paragraph, focused link and hydrated math objects; width invalidates CHTML", async (t) => {
  const f = mathFixture(t), node = f.container(); node.clientWidth = 100;
  const source = "Earlier [link](https://example.com).\n\nNow $x^2$ trailing";
  await f.render(node, source);
  const paragraph = node.children[0], link = node.querySelector("a"), math = node.querySelector(".reader-chat-math");
  link.focus(); const key = math.dataset.metricKey;
  await f.render(node, source + " text");
  assert.equal(node.children[0], paragraph); assert.equal(node.querySelector("a"), link);
  assert.equal(f.doc.activeElement, link); assert.equal(node.querySelector(".reader-chat-math"), math);
  assert.equal(f.calls.length, 1);
  node.clientWidth = 500; await f.render(node, source + " text");
  const resizedMath = node.querySelector(".reader-chat-math");
  assert.notEqual(resizedMath.dataset.metricKey, key);
  assert.equal(resizedMath.measured, 1); assert.equal(f.calls.length, 2);
  assert.equal(node.children[0], paragraph); assert.equal(node.querySelector("a"), link);
});

test("transcript/controller caches enforce count and byte LRUs without removing mounted output", (t) => {
  const f = mathFixture(t), c = f.coordinator, owners = Array.from({ length: 5 }, () => c.createOwner());
  const output = f.doc.createElement("mjx-container"); output.textContent = "safe";
  const bytes = new TextEncoder().encode(output.outerHTML).length;
  const mounted = output.cloneNode(true); const host = f.container(); host.append(mounted);
  for (let i = 0; i < 128; i++) c.put(owners[0], `a${i}`, output, bytes);
  c.get(owners[0], "a0"); c.put(owners[0], "a128", output, bytes);
  assert.equal(owners[0].cache.size, 128); assert.equal(c.get(owners[0], "a1"), null); assert.ok(c.get(owners[0], "a0"));
  for (let index = 1; index < 5; index++) {
    for (let i = 0; i < 128; i++) c.put(owners[index], `${index}:${i}`, output, bytes);
  }
  assert.equal(c.cache.size, 512); assert.equal(owners[0].cache.size, 0);
  c.get(owners[1], "1:0"); c.put(c.createOwner(), "new", output, bytes);
  assert.ok(c.get(owners[1], "1:0")); assert.equal(c.get(owners[1], "1:1"), null);
  for (const owner of c.owners) c.release(owner);
  output.textContent = "x".repeat(60000);
  const largeBytes = new TextEncoder().encode(output.outerHTML).length;
  for (const owner of owners) {
    for (let i = 0; i < 20; i++) {
      c.put(owner, `large${i}`, output, largeBytes);
      assert.ok(owner.bytes <= 1048576); assert.ok(c.bytes <= 4194304);
    }
    assert.equal(c.get(owner, "large0"), null); assert.ok(c.get(owner, "large19"));
  }
  assert.ok(c.cache.size < 85, "controller byte bound evicts before count bound");
  assert.equal(host.children[0], mounted); assert.ok(mounted.isConnected);
  c.dispose(); assert.equal(c.cache.size, 0); assert.equal(c.bytes, 0);
});

test("hide, message replacement, clearNodes and controller disposal invalidate in-flight paint/cache and release jobs", async (t) => {
  let finish;
  const f = mathFixture(t, async (_tex, doc) => {
    await new Promise((resolve) => { finish = resolve; });
    return doc.createElement("mjx-container");
  });
  const root = f.container(), transcript = new ChatTranscript(root, f.coordinator);
  const message = { id: "old", role: "assistant", status: "streaming", text: "$wait$ $queued$" };
  transcript.update([message]); await until(() => finish);
  const state = [...transcript.owner.states][0];
  transcript.update([message], { visible: false }); finish();
  await until(() => !f.coordinator.inFlight);
  assert.equal(transcript.owner.cache.size, 0); assert.equal(root.querySelectorAll("mjx-container").length, 0);
  assert.equal(state.live.attempts, 1); assert.equal(f.coordinator.jobs.length, 0);
  finish = null; transcript.update([message]); await until(() => finish);
  transcript.update([{ ...message, id: "replacement", text: "new answer" }]); finish();
  await until(() => !f.coordinator.inFlight);
  assert.equal(root.textContent.includes("new answer"), true); assert.equal(transcript.owner.cache.size, 0);
  finish = null; transcript.update([{ ...message, id: "dispose" }]); await until(() => finish);
  transcript.dispose(); finish(); await until(() => !f.coordinator.inFlight);
  assert.equal(f.coordinator.snapshots.size, 0); assert.equal(f.coordinator.jobs.length, 0); assert.equal(f.coordinator.cache.size, 0);
  // The actual controller replacement path releases its own transcript owners.
  const n = f.controller.nodes.get("a"); n.transcript.update([message]);
  f.controller.clearNodes(); assert.equal(f.controller.mathCoordinator.owners.size, 0);
  f.controller.dispose(); assert.equal(f.controller.mathCoordinator.disposed, true);
});

test("final reconciliation bypasses a pending live throttle and keeps reusable safe math", async (t) => {
  const f = mathFixture(t, null, { realTime: true }), node = f.container();
  await f.render(node, "$a$ $b$ $c$ $d$");
  const math = node.querySelector(".reader-chat-math");
  const pending = f.render(node, "$a$ $b$ $c$ $d$ $live$");
  await until(() => f.coordinator.timer);
  await f.render(node, "$a$ $b$ $c$ $d$ $final$", true); await pending;
  assert.equal(node.querySelector(".reader-chat-math"), math);
  assert.equal(f.calls.at(-1).tex, "final"); assert.ok(!f.calls.some(({ tex }) => tex === "live"));
  assert.equal([...f.owner.states][0].final.attempts, 1);
});

test("send and quick study immediately re-pin a scrolled-up transcript; smooth follow hides navigation until user interruption", async (t) => {
  const { controller: c, a } = mountedFixture(t), n = c.nodes.get("a");
  a.thread.push({ id: "user", role: "user", text: "old", status: "completed" });
  c.setChosenModel("a", "model"); c.render(); c.open("a");
  Object.assign(n.messages, { scrollHeight: 1000, clientHeight: 100, scrollTop: 0 }); n.pinned = false;
  c.updateScroll(n); assert.equal(n.scrollBottom.hidden, false);
  const requests = []; n.messages.scrollTo = (options) => { requests.push(options); if (options.behavior === "auto") n.messages.scrollTop = 900; };
  c.action = async () => { c.updateScroll(n, true); return true; }; c.watch = () => {};
  n.input.value = "new"; await c.send("a");
  assert.equal(requests[0].behavior, "auto"); assert.ok(n.pinned); assert.equal(n.scrollBottom.hidden, true);
  n.messages.scrollTop = 0; n.input.value = ""; n.pinned = false;
  fire(n.quick[0], "click"); assert.equal(requests.at(-1).behavior, "auto"); assert.ok(n.pinned);
  n.messages.scrollTop = 0; n.pinned = false; fire(n.scrollBottom, "click");
  c.updateScroll(n); assert.equal(n.scrollBottom.hidden, true); assert.equal(n.following, true);
  fire(n.messages, "wheel", { deltaY: -50 }); c.updateScroll(n);
  assert.equal(n.following, false); assert.equal(n.pinned, false); assert.equal(n.scrollBottom.hidden, false);
});

test("one shared provider progress mapping supplies visual and accessible labels", () => {
  for (const progress of ["Connecting…", "Thinking…", "Reading current document…"]) {
    const visual = chatProgressStage(progress);
    assert.ok(chatStatus({ status: "streaming", attachment: { state: "attached" }, progress }).includes(visual + "…"));
  }
  assert.equal(chatProgressStage("unknown"), "생성 중");
  assert.equal(chatProgressStage("unknown", { ellipsis: true }), "unknown");
});
