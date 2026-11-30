import "../../vendor/markdown-it-12.3.2/markdown-it.min.js";
import { loadMathJax } from "../../rendering/math/loader.js";

// Parse Markdown into tokens, then construct only the small set of DOM nodes
// below. Model output is never passed to innerHTML or the document renderer.
const markdown = globalThis.markdownit({ html: false, linkify: false, maxNesting: 20 });
const mathLimit = 8000;

function inlineMath(state, silent) {
  const start = state.pos;
  const source = state.src;
  const opening = source.startsWith("\\(", start) ? "\\(" : source[start] === "$" ? "$" : null;
  if (!opening || (opening === "$" && /[\s$]/u.test(source[start + 1] || " "))) return false;
  const closing = opening === "$" ? "$" : "\\)";
  let end = start + opening.length;
  for (;;) {
    end = source.indexOf(closing, end);
    if (end < 0 || end - start - opening.length > mathLimit) {
      if (!silent) state.push("text", "", 0).content = opening;
      state.pos = start + opening.length;
      return true;
    }
    let slashes = 0;
    for (let i = end - 1; source[i] === "\\"; i--) slashes++;
    if (slashes % 2 === 0) break;
    end += closing.length;
  }
  const value = source.slice(start + opening.length, end);
  if (!value.trim() || value.includes("\n") || (opening === "$" && /\s/u.test(value.at(-1))))
    return false;
  if (!silent) {
    const token = state.push("reader_math", "", 0);
    token.content = value;
    token.markup = opening;
  }
  state.pos = end + closing.length;
  return true;
}

function blockMath(state, startLine, endLine, silent) {
  const start = state.bMarks[startLine] + state.tShift[startLine];
  const opening = state.src.startsWith("$$", start)
    ? "$$"
    : state.src.startsWith("\\[", start)
      ? "\\["
      : null;
  if (!opening || state.sCount[startLine] >= 4) return false;
  const closing = opening === "$$" ? "$$" : "\\]";
  const end = state.src.indexOf(closing, start + opening.length);
  if (end < 0 || end - start - opening.length > mathLimit || end >= (state.bMarks[endLine] ?? state.src.length))
    return false;
  let next = startLine;
  while (next < endLine && state.eMarks[next] < end + closing.length) next++;
  if (state.src.slice(end + closing.length, state.eMarks[next]).trim()) return false;
  if (silent) return true;
  const token = state.push("reader_math_block", "", 0);
  token.block = true;
  token.markup = opening;
  token.content = state.src.slice(start + opening.length, end).trim();
  token.map = [startLine, next + 1];
  state.line = next + 1;
  return true;
}

markdown.inline.ruler.before("escape", "reader_math", inlineMath);
markdown.block.ruler.before("fence", "reader_math_block", blockMath, {
  alt: ["paragraph", "reference", "blockquote", "list"],
});

export { stripMathDelimiters } from "../../reader-common/paragraph-chat/state.js";

export function safeChatLink(value) {
  try {
    const url = new URL(value);
    return ["https:", "http:", "mailto:"].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export function chatTokens(source) {
  return markdown.parse(source, {});
}

const allowed = new Set([
  "p",
  "em",
  "strong",
  "s",
  "blockquote",
  "ul",
  "ol",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
]);
function appendTokens(parent, tokens) {
  const document = parent.ownerDocument;
  const stack = [parent];
  const append = (node) => stack.at(-1).append(node);
  for (const token of tokens) {
    if (token.type === "inline") appendTokens(stack.at(-1), token.children || []);
    else if (["reader_math", "reader_math_block"].includes(token.type)) {
      const node = document.createElement(token.block ? "div" : "span");
      node.className = "reader-chat-math";
      node.dataset.tex = token.content;
      node.dataset.display = String(Boolean(token.block));
      const opening = token.markup || (token.block ? "\\[" : "\\(");
      const closing = opening === "$" || opening === "$$" ? opening : token.block ? "\\]" : "\\)";
      node.textContent = opening + token.content + closing;
      append(node);
    } else if (token.type === "text" || token.type === "softbreak")
      append(document.createTextNode(token.type === "softbreak" ? "\n" : token.content));
    else if (token.type === "hardbreak" || token.type === "hr")
      append(document.createElement(token.type === "hr" ? "hr" : "br"));
    else if (["fence", "code_block", "code_inline"].includes(token.type)) {
      const code = document.createElement("code");
      code.textContent = token.content;
      if (token.type === "code_inline") append(code);
      else {
        const pre = document.createElement("pre");
        pre.append(code);
        append(pre);
      }
    } else if (token.type === "image") append(document.createTextNode(token.content));
    else if (token.nesting === 1) {
      const link = token.type === "link_open";
      const tag = link ? "a" : allowed.has(token.tag) ? token.tag : "span";
      const node = document.createElement(/^h[1-6]$/u.test(tag) ? "h4" : tag);
      if (link) {
        const href = safeChatLink(token.attrGet("href"));
        if (href) {
          node.href = href;
          node.target = "_blank";
          node.rel = "noopener noreferrer";
        }
      }
      if (tag === "ol" && /^\d{1,6}$/u.test(token.attrGet("start") || ""))
        node.start = Number(token.attrGet("start"));
      append(node);
      stack.push(node);
    } else if (token.nesting === -1 && stack.length > 1) stack.pop();
    else if (token.content) append(document.createTextNode(token.content));
  }
}

// All rendering state is ephemeral. A controller shares one coordinator; standalone
// callers get an isolated owner per content container, never a process-wide cache.
const renderStates = new WeakMap();
const mathKey = (node, metric) => JSON.stringify([node.dataset.display, node.dataset.tex, metric]);
const forbiddenTex =
  /\\(?:href|url|style|class|cssId|html\w*|includegraphics|require|def|gdef|newcommand|renewcommand|label|tag)\b/u;

function metricKey(container) {
  const style = globalThis.getComputedStyle?.(container);
  return JSON.stringify([
    Math.round(container.clientWidth || container.getBoundingClientRect?.().width || 0),
    style?.fontSize, style?.fontFamily, style?.fontWeight, style?.lineHeight,
  ]);
}

/** Bounded controller queue, turn allowances and transcript-owned output LRU. */
export class ChatMathCoordinator {
  constructor({ load = loadMathJax, now = () => Date.now() } = {}) {
    this.load = load;
    this.now = now;
    this.owners = new Set();
    this.cache = new Map();
    this.bytes = 0;
    this.snapshots = new Map();
    this.jobs = [];
    this.inFlight = false;
    this.batchStart = -Infinity;
    this.batchCount = 0;
  }
  createOwner() {
    const owner = { cache: new Map(), bytes: 0, states: new Set() };
    this.owners.add(owner);
    return owner;
  }
  evict(entry) {
    entry.owner.cache.delete(entry.key);
    this.cache.delete(entry);
    entry.owner.bytes -= entry.bytes;
    this.bytes -= entry.bytes;
  }
  get(owner, key) {
    const entry = owner.cache.get(key);
    if (!entry) return null;
    owner.cache.delete(key); owner.cache.set(key, entry);
    this.cache.delete(entry); this.cache.set(entry, true);
    return entry.output;
  }
  put(owner, key, output, bytes) {
    if (owner.cache.has(key)) this.evict(owner.cache.get(key));
    while (owner.cache.size >= 128 || owner.bytes + bytes > 1048576)
      this.evict(owner.cache.values().next().value);
    while (this.cache.size >= 512 || this.bytes + bytes > 4194304)
      this.evict(this.cache.keys().next().value);
    const entry = { owner, key, output: output.cloneNode(true), bytes };
    owner.cache.set(key, entry); this.cache.set(entry, true);
    owner.bytes += bytes; this.bytes += bytes;
  }
  cancel(state, invalidate = true) {
    // A new text snapshot supersedes queued work, but a compatible mounted
    // conversion still belongs to this turn. Lifecycle/metric changes revoke it.
    if (invalidate) state.ticket = {};
    this.jobs = this.jobs.filter((job) => job.state !== state);
    const snapshot = this.snapshots.get(state);
    this.snapshots.delete(state);
    snapshot?.resolve();
    if (!this.snapshots.size) { clearTimeout(this.timer); this.timer = null; }
  }
  release(owner, dispose = false) {
    for (const state of owner.states) this.cancel(state);
    for (const entry of owner.cache.values()) this.evict(entry);
    if (dispose) {
      for (const state of owner.states) renderStates.delete(state.container);
      owner.states.clear(); this.owners.delete(owner);
    }
  }
  dispose() {
    this.disposed = true;
    for (const owner of this.owners) this.release(owner, true);
    clearTimeout(this.timer);
  }
  valid(snapshot) {
    return !this.disposed && snapshot.state.ticket === snapshot.ticket &&
      snapshot.state.container.isConnected && snapshot.state.metric === snapshot.metric &&
      (!snapshot.node || (snapshot.node.isConnected &&
        snapshot.state.container.contains(snapshot.node) &&
        mathKey(snapshot.node, snapshot.node.dataset.metricKey) === snapshot.key));
  }
  submit(state, nodes, phase) {
    return new Promise((resolve) => {
      this.snapshots.set(state, { state, nodes, phase, index: 0, ticket: state.ticket, metric: state.metric, resolve });
      if (phase === "final") { clearTimeout(this.timer); this.timer = null; }
      this.schedule();
    });
  }
  schedule(delay = 0) {
    if (this.disposed || this.inFlight || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; void this.drain(); }, delay);
  }
  fill() {
    for (const snapshot of this.snapshots.values()) {
      while (snapshot.index < snapshot.nodes.length && this.jobs.length < 32) {
        const node = snapshot.nodes[snapshot.index++];
        if (node.dataset.typeset !== "true") this.jobs.push({ ...snapshot, node });
      }
      if (this.jobs.length >= 32) break;
    }
  }
  async drain() {
    if (this.inFlight || this.disposed) return;
    this.fill();
    // Final work bypasses the live batch throttle, but never the single converter.
    const index = this.jobs.findIndex((job) => job.phase === "final");
    const urgent = index < 0 && [...this.snapshots.values()].find((snapshot) =>
      snapshot.phase === "final" && snapshot.index < snapshot.nodes.length);
    const job = urgent ? { ...urgent, node: urgent.nodes[urgent.index++] }
      : this.jobs.splice(index < 0 ? 0 : index, 1)[0];
    if (!job) { this.settle(); return; }
    const { state, node, phase, metric } = job;
    const key = job.key = mathKey(node, metric);
    const budget = state[phase];
    const tex = node.dataset.tex;
    if (!this.valid(job) || node.dataset.typeset === "true" || state.failed.has(key) || budget.denied.has(key)) {
      this.schedule(); return;
    }
    const cached = this.get(state.owner, key);
    if (cached) {
      node.replaceChildren(cached.cloneNode(true)); node.dataset.typeset = "true";
      this.schedule(); return;
    }
    if (tex.length > mathLimit || forbiddenTex.test(tex)) {
      state.failed.add(key); this.schedule(); return;
    }
    if (budget.attempts >= 128 || budget.characters + tex.length > 128000) {
      budget.denied.add(key); this.schedule(); return;
    }
    const now = this.now();
    if (now - this.batchStart >= 100) { this.batchStart = now; this.batchCount = 0; }
    if (phase === "live" && this.batchCount >= 4) {
      this.jobs.unshift(job); this.schedule(Math.max(1, 100 - (now - this.batchStart))); return;
    }
    if (phase === "live") this.batchCount++;
    budget.attempts++; budget.characters += tex.length;
    this.inFlight = true;
    try {
      const mathjax = await this.load();
      if (!this.valid(job) || !node.isConnected) return;
      const display = node.dataset.display === "true";
      const result = await mathjax.tex2chtmlPromise(tex, { ...mathjax.getMetricsFor(node, display), display });
      if (!this.valid(job) || !node.isConnected) return;
      const bytes = new TextEncoder().encode(result.outerHTML).length;
      const elements = result.querySelectorAll("*").length + 1;
      if (bytes > 65536 || elements > 4096 || result.querySelector("mjx-merror,a[href],img,image,foreignObject,script,iframe")) {
        state.failed.add(key); return;
      }
      this.put(state.owner, key, result, bytes);
      node.replaceChildren(result); node.dataset.typeset = "true";
      mathjax.startup.document.reset(); mathjax.startup.document.updateDocument();
    } catch {
      if (this.valid(job)) state.failed.add(key);
    } finally {
      this.inFlight = false;
      this.settle(); this.schedule();
    }
  }
  settle() {
    for (const [state, snapshot] of this.snapshots) {
      if (snapshot.index === snapshot.nodes.length && !this.jobs.some((job) => job.state === state)) {
        this.snapshots.delete(state); snapshot.resolve();
      }
    }
  }
}

function stateFor(container, coordinator, owner) {
  let state = renderStates.get(container);
  if (!state) {
    coordinator ||= new ChatMathCoordinator();
    owner ||= coordinator.createOwner();
    const allowance = () => ({ attempts: 0, characters: 0, denied: new Set() });
    state = { container, coordinator, owner, failed: new Set(), live: allowance(), final: allowance() };
    renderStates.set(container, state); owner.states.add(state);
  }
  return state;
}
function cancelMath(container) {
  const state = renderStates.get(container);
  state?.coordinator.cancel(state);
}

// One lookup per changed block, shared across inline parents. Keep obsolete
// wrappers mounted until every reusable math target has moved to its new parent.
function blockMathReuse(block) {
  const byKey = new Map();
  const nodes = block?.querySelectorAll(".reader-chat-math") || [];
  for (const node of nodes) {
    const key = mathKey(node, node.dataset.metricKey);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(node);
  }
  if (block?.classList?.contains("reader-chat-math"))
    byKey.set(mathKey(block, block.dataset.metricKey), [block]);
  // pop() consumes document order without quadratic Array.shift() calls.
  for (const matches of byKey.values()) matches.reverse();
  return { block, byKey, kept: new Set(), obsolete: new Set() };
}

function keepMath(node, reuse) {
  reuse.kept.add(node);
  for (const math of node.querySelectorAll?.(".reader-chat-math") || []) reuse.kept.add(math);
}

function matchingMath(candidate, current, reuse) {
  const key = mathKey(candidate, candidate.dataset.metricKey);
  if (current?.classList?.contains("reader-chat-math") && current.isConnected &&
      !reuse.kept.has(current) && mathKey(current, current.dataset.metricKey) === key) return current;
  const matches = reuse.byKey.get(key);
  while (matches?.length) {
    const match = matches.pop();
    if (!reuse.kept.has(match) && match.isConnected) return match;
  }
  return null;
}

function moveMath(parent, match, before, reuse) {
  // An unvisited old wrapper no longer matches its remembered source once one
  // of its formulas moves out. Otherwise duplicate TeX could leave it empty.
  for (let old = match.parentNode; old && old !== reuse.block?.parentNode; old = old.parentNode) {
    old._chatSource = null;
    if (old === reuse.block) break;
  }
  parent.insertBefore(match, before || null);
  reuse.kept.add(match);
}

function reconcileNode(parent, current, candidate, reuse) {
  const source = candidate._chatSource;
  if (current?._chatSource === source && !reuse.kept.has(current)) {
    keepMath(current, reuse);
    return current;
  }
  const math = candidate.classList?.contains("reader-chat-math");
  if (math) {
    const match = matchingMath(candidate, current, reuse);
    if (match) {
      if (match !== current) {
        moveMath(parent, match, current, reuse);
        if (current) reuse.obsolete.add(current);
      }
      reuse.kept.add(match);
      return match;
    }
  }
  if (current && !reuse.kept.has(current) && current.nodeType === candidate.nodeType &&
      current.nodeName === candidate.nodeName && !math &&
      !current.classList?.contains("reader-chat-math") &&
      (candidate.nodeType === 3 || current.cloneNode(false).outerHTML === candidate.cloneNode(false).outerHTML)) {
    if (candidate.nodeType === 3) current.textContent = candidate.textContent;
    else reconcile(current, candidate, reuse);
    current._chatSource = source;
    reuse.kept.add(current);
    return current;
  }
  parent.insertBefore(candidate, current || null);
  if (current) reuse.obsolete.add(current);
  reuse.kept.add(candidate);
  // Insert the new wrapper first, so its existing math targets stay connected
  // until they can be adopted into another connected parent.
  for (const placeholder of candidate.querySelectorAll?.(".reader-chat-math") || []) {
    const match = matchingMath(placeholder, null, reuse);
    if (!match) continue;
    moveMath(placeholder.parentNode, match, placeholder, reuse);
    placeholder.remove();
  }
  return candidate;
}

function reconcile(parent, fresh, blockReuse) {
  const next = [...fresh.childNodes];
  // Consume the original siblings once: deferred obsolete nodes must not shift
  // matching or cleanup, and math adopted by earlier candidates is already kept.
  const previous = [...parent.childNodes];
  let index = 0;
  for (const candidate of next) {
    while (index < previous.length && (previous[index].parentNode !== parent ||
        blockReuse?.kept.has(previous[index]))) index++;
    const current = previous[index++];
    if (!blockReuse && current?._chatSource === candidate._chatSource) continue;
    const reuse = blockReuse || blockMathReuse(current);
    reconcileNode(parent, current, candidate, reuse);
    if (!blockReuse) for (const old of reuse.obsolete) {
      if (!reuse.kept.has(old)) old.remove();
    }
  }
  for (; index < previous.length; index++) {
    const old = previous[index];
    if (old.parentNode !== parent || blockReuse?.kept.has(old)) continue;
    if (blockReuse) blockReuse.obsolete.add(old);
    else old.remove();
  }
}

export async function renderChatContent(container, text, {
  complete = true, streaming = false, coordinator, owner,
} = {}) {
  const state = stateFor(container, coordinator, owner);
  const metric = metricKey(container);
  state.coordinator.cancel(state, state.metric !== metric || (!complete && !streaming));
  state.metric = metric;
  const fresh = container.ownerDocument.createElement("div");
  if (text.length > 120000) fresh.textContent = text;
  else appendTokens(fresh, chatTokens(text));
  for (const node of fresh.querySelectorAll(".reader-chat-math")) node.dataset.metricKey = state.metric;
  const remember = (node) => {
    node._chatSource = node.outerHTML ?? node.textContent;
    for (const child of node.childNodes) remember(child);
  };
  remember(fresh);
  reconcile(container, fresh);
  const maths = [...container.querySelectorAll(".reader-chat-math")];
  if (!complete && !streaming) return;
  for (const node of maths) {
    if (node.dataset.typeset === "true") continue;
    const cached = state.coordinator.get(state.owner, mathKey(node, state.metric));
    if (cached && container.isConnected) {
      node.replaceChildren(cached.cloneNode(true)); node.dataset.typeset = "true";
    }
  }
  await state.coordinator.submit(state, maths, complete ? "final" : "live");
}

export function chatProgressStage(progress, { ellipsis = false } = {}) {
  const label = {
    "Connecting…": "연결 중",
    "Thinking…": "생각 중",
    "Reading current document…": "문서를 살펴보는 중",
  }[progress];
  return label ? label + (ellipsis ? "…" : "") : ellipsis ? progress : "생성 중";
}

export function chatStatus(record) {
  const labels = {
    idle: "질문을 작성해 주세요",
    streaming: "답변 생성 중…",
    completed: "답변 완료",
    failed: "답변을 마치지 못했습니다. 초안을 확인하고 다시 보내세요.",
    interrupted: "답변을 중단했습니다. 부분 답변과 초안이 보존되었습니다.",
  };
  const unresolved =
    record.attachment.state === "unresolved"
      ? "문단 위치를 확인하지 못했습니다. 기록은 보존되어 있습니다. "
      : "";
  const progress = record.status === "completed" || record.status === "idle"
    ? "" : chatProgressStage(record.progress, { ellipsis: true });
  return (
    unresolved +
    (labels[record.status] || "대화 상태 미확인 · 연결을 확인해 주세요") +
    (progress ? ` ${progress}` : "")
  );
}

/** Keyed message nodes preserve expanded context and focus during streaming. */
export class ChatTranscript {
  constructor(root, coordinator = new ChatMathCoordinator()) {
    this.root = root;
    this.coordinator = coordinator;
    this.owner = coordinator.createOwner();
    this.nodes = new Map();
  }
  hide() {
    this.coordinator.release(this.owner);
    for (const item of this.nodes.values()) {
      cancelMath(item.content);
      item.contentSignature = null;
      item.signature = null;
    }
  }
  dispose() {
    this.hide();
    this.coordinator.release(this.owner, true);
    this.nodes.clear();
  }
  update(thread, { visible = true, progress = "" } = {}) {
    if (!visible) this.hide();
    const document = this.root.ownerDocument;
    const alive = new Set();
    for (const [index, message] of thread.entries()) {
      const key = message.id || `${message.role}:${index}`;
      alive.add(key);
      let item = this.nodes.get(key);
      if (!item) {
        const root = document.createElement("article");
        root.className = "reader-chat-message";
        root.dataset.role = message.role;
        const label = document.createElement("p");
        label.className = "reader-chat-message-label";
        label.textContent = message.role === "user" ? "질문" : "답변";
        const state = document.createElement("span");
        state.className = "reader-chat-message-state";
        const content = document.createElement("div");
        content.className = "reader-chat-content";
        label.append(state);
        root.append(label, content);
        if (message.role === "user") {
          const details = document.createElement("details");
          details.className = "reader-chat-message-context";
          const summary = document.createElement("summary");
          summary.textContent = "질문 문맥 보기";
          const quote = document.createElement("blockquote");
          quote.textContent = message.context?.selection || "선택 문맥을 확인할 수 없습니다.";
          const revision = document.createElement("p");
          revision.textContent = `문서 리비전: ${message.revision || "미확인"}`;
          details.append(summary, quote, revision);
          root.append(details);
        }
        item = { root, content, state };
        this.nodes.set(key, item);
        this.root.append(root);
      }
      const signature = JSON.stringify([
        message.text,
        message.status,
        message.status === "streaming" ? progress : "",
        visible ? metricKey(this.root) : null,
      ]);
      if (item.signature !== signature) {
        item.signature = signature;
        item.root.dataset.status = message.status;
        const streaming = message.role === "assistant" && message.status === "streaming";
        item.state.dataset.streaming = String(streaming);
        item.state.replaceChildren();
        if (streaming) {
          const dot = document.createElement("span");
          dot.className = "reader-chat-state-dot";
          dot.setAttribute("aria-hidden", "true");
          item.state.append(dot, document.createTextNode(chatProgressStage(progress)));
        } else item.state.textContent = message.role === "assistant" && message.status !== "completed"
          ? { failed: " · 부분 답변 · 오류", interrupted: " · 부분 답변 · 중단됨" }[message.status] || " · 상태 미확인"
          : "";
        const contentSignature = JSON.stringify([message.text, message.status, visible, visible ? metricKey(this.root) : null]);
        // Progress-only changes update the pill without replacing live content.
        if (visible && item.contentSignature !== contentSignature) {
          item.contentSignature = contentSignature;
          item.content.dataset.streaming = String(streaming && Boolean(message.text.trim()));
          // Questions remain literal; Markdown/math belong only to answers.
          if (message.role === "user") item.content.textContent = message.text;
          else if (streaming && !message.text.trim()) {
            cancelMath(item.content);
            const skeleton = document.createElement("div");
            skeleton.className = "reader-chat-skeleton";
            skeleton.setAttribute("aria-hidden", "true");
            skeleton.append(document.createElement("span"), document.createElement("span"));
            item.content.replaceChildren(skeleton);
          } else void renderChatContent(item.content, message.text, {
            complete: visible && message.status !== "streaming",
            streaming: visible && message.status === "streaming",
            coordinator: this.coordinator, owner: this.owner,
          });
        }
      }
    }
    for (const [key, item] of this.nodes) {
      if (!alive.has(key)) {
        cancelMath(item.content);
        const state = renderStates.get(item.content);
        this.owner.states.delete(state);
        renderStates.delete(item.content);
        item.root.remove();
        this.nodes.delete(key);
      }
    }
  }
}
