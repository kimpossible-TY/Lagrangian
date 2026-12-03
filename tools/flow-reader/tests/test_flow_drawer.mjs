import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import postcss from 'postcss';
import { overlayOpen } from '../web/features/navigation/reading-navigation.js';
import { FlowController } from '../web/features/flow/controller.js';

const web = new URL('../web/', import.meta.url);
const read = (path) => readFile(new URL(path, web), 'utf8');
const makeNode = (id, kind, role, lines, keys, target, children = []) => ({ id, kind, role,
  title: `${id}: T_{Phi_n} and S^{n-1}`, gist: 'A concise reasoning passage with M_p.',
  lines, keys, target, children, refs: [], label: null, section: target === 'p4' ? 'two' : 'one' });
const steps = [makeNode('step1', 'proof_step', 'setup', [12, 19], ['k1'], 'p1'),
  makeNode('step2', 'proof_step', 'move', [20, 28], ['k2'], 'p2',
    [makeNode('nested', 'proof_step', 'tool', [23, 24], ['k-nested'], 'nested-passage')]),
  makeNode('step3', 'proof_step', 'result', [29, 35], ['k3'], 'p3')];
const flowPayload = { available: true, revision: 'r1', flowToken: 'token1', sourceMapStatus: 'ready', files: [
  { file: 'one.typ', title: 'Chapter one', sections: [
    { section_id: 'flow-one', section: 'one', target: 'h1', title: 'First subsection', summary: 'An overview of the proof.', nodes: [
      makeNode('intro', 'beat', 'motivation', [1, 9], ['k0'], 'p0'),
      makeNode('proof', 'beat', 'gap', [10, 36], ['k1', 'k2', 'k3', 'k-nested'], 'p1', steps),
      makeNode('inactive', 'beat', 'example', [37, 49], [], 'p3', [makeNode('inactive-step', 'proof_step', 'example', [40, 44], [], 'p3')]),
    ] },
    { section_id: 'flow-two', section: 'two', target: 'h2', title: 'Second subsection', summary: '', nodes: [makeNode('last', 'beat', 'result', [50, 55], ['k4'], 'p4')] },
  ] },
] };
const state = { documentID: 'fixture', service: 'fixture-service', revision: 'r1', flowToken: 'token1', sourceMapStatus: 'ready' };

// Minimal DOM for always-on controller regressions; Chromium below exercises the
// actual shell, layout, native focus and input behavior separately.
function setupController(fetchFlow) {
  const elements = new Map();
  class Element extends EventTarget {
    constructor() {
      super();
      this.children = [];
      this.dataset = {};
      this.style = {};
      this.attributes = new Map();
      this.hidden = false;
    }
    append(...nodes) { for (const node of nodes) { node.parentElement = this; this.children.push(node); } }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    get firstChild() { return this.children[0]; }
    get childElementCount() { return this.children.length; }
    setAttribute(key, value) { this.attributes.set(key, value); }
    getAttribute(key) { return this.attributes.get(key) ?? null; }
    removeAttribute(key) { this.attributes.delete(key); }
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, new Element());
      return elements.get(selector);
    }
    querySelectorAll() { return []; }
    closest() { return this.hidden ? this : this.parentElement?.closest() ?? null; }
    getBoundingClientRect() { return { top: 100, bottom: 200, left: 50, height: 100 }; }
    focus() {}
    remove() {}
  }
  const doc = new Element();
  doc.body = new Element();
  doc.documentElement = { clientWidth: 1280, scrollHeight: 2000 };
  doc.createElement = () => new Element();
  doc.createTextNode = (textContent) => Object.assign(new Element(), { textContent });
  const observer = class { observe() {} disconnect() {} };
  doc.defaultView = Object.assign(new EventTarget(), {
    MutationObserver: observer, ResizeObserver: observer,
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    scrollY: 0, innerHeight: 800,
  });
  const article = Object.assign(new Element(), { ownerDocument: doc });
  doc.body.append(article);
  doc.querySelector('#reader-flow').hidden = true;
  const controller = new FlowController({ article, doc, fetchFlow,
    navigateAnchor: async () => {}, readingPosition: { capture: () => null, restore() {} } });
  return { controller, article, doc };
}

// Serves the actual shell, styles, controller and reading-position owner with isolated
// accepted-document/HTTP fixtures. It never connects to or changes an installed reader.
export async function serveFlowFixture() {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/api/flow') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(flowPayload));
      return;
    }
    if (url.pathname === '/fixture.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' });
      response.end(`
        import { FlowController } from './features/flow/controller.js';
        import { createReadingPosition } from './features/navigation/reading-position.js';
        import { overlayOpen } from './features/navigation/reading-navigation.js';
        const article = document.querySelector('#reader-document');
        article.removeAttribute('aria-busy');
        for (let sectionIndex = 0; sectionIndex < 2; sectionIndex++) {
          const section = document.createElement('section');
          section.dataset.readerSection = sectionIndex ? 'two' : 'one';
          const heading = document.createElement('h2');
          heading.id = sectionIndex ? 'h2' : 'h1';
          heading.textContent = sectionIndex ? 'Second subsection' : 'First subsection';
          section.append(heading);
          const ids = sectionIndex ? ['p4'] : ['p0', 'p1', 'p2', 'nested-passage', 'p3'];
          for (const id of ids) {
            const paragraph = document.createElement('p');
            paragraph.id = id;
            paragraph.dataset.readerKey = id === 'nested-passage' ? 'k-nested' : 'k' + id.slice(1);
            paragraph.style.minHeight = '280px';
            paragraph.textContent = id + ' — This accepted passage explains a mathematical argument. '.repeat(6);
            section.append(paragraph);
          }
          article.append(section);
        }
        const position = createReadingPosition(article, {
          readBlocks: () => [...article.querySelectorAll('[data-reader-key]')], readSection: () => 'one',
        });
        window.addEventListener('scroll', () => position.remember(), { passive: true });
        globalThis.jumps = [];
        globalThis.position = position;
        globalThis.overlayOpen = () => overlayOpen();
        globalThis.flow = new FlowController({ article, readingPosition: position,
          navigateAnchor: async (...args) => {
            globalThis.jumps.push(args);
            if (globalThis.navigationGate) await globalThis.navigationGate;
            document.getElementById(args[0]).scrollIntoView();
          },
          closeNavigation: () => document.querySelector('#reader-navigation').close(),
        });
        document.querySelector('#reader-menu').addEventListener('click', () => {
          if (flow.modal) flow.setOpen(false);
          document.querySelector('#reader-navigation').showModal();
        });
        document.querySelector('#reader-navigation-close').addEventListener('click', () => document.querySelector('#reader-navigation').close());
        globalThis.fixtureState = ${JSON.stringify(state)};
        await flow.update(fixtureState);
        globalThis.fixtureReady = true;
      `);
      return;
    }
    try {
      let path = url.pathname.slice(1) || 'index.html';
      if (path.includes('..')) throw new Error('invalid path');
      const manifest = JSON.parse(await read('assets.json'));
      if (!(path in manifest)) throw new Error('unregistered asset');
      let body = await read(path);
      if (path === 'index.html') {
        body = body.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
          .replace('</body>', '<script type="module" src="fixture.js"></script></body>');
      }
      const type = path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'text/html';
      response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
      response.end(body);
    } catch {
      response.writeHead(404); response.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

if (process.argv.includes('--serve')) {
  const fixture = await serveFlowFixture();
  console.log(fixture.url);
} else {
  test('duplicate IDs keep controller passage selection, DOM branches and subsection switching isolated', async (t) => {
    const duplicate = { ...flowPayload, files: [0, 1].map((i) => ({ file: `${i}.typ`, title: `File ${i}`,
      sections: [{ section_id: 's1', section: `accepted-${i}`, target: `heading-${i}`, title: `Section ${i}`,
        nodes: [makeNode('n1', 'beat', 'setup', [1, 9], [], `heading-${i}`, [
          makeNode('n1', 'beat', 'move', [2, 8], [`key-${i}`], `target-${i}`, [
            makeNode('n1', 'proof_step', 'result', [3, 4], [`key-${i}`], `target-${i}`),
          ]),
        ])] }],
    })) };
    const { controller: flow, article, doc } = setupController(async () => ({ ok: true, json: async () => duplicate }));
    t.after(() => flow.dispose());
    await flow.update(state);
    const roots = flow.index.sections.map((s) => s.nodes[0]);
    const steps = roots.map((r) => r.children[0].children[0]);
    const passage = doc.createElement('p');
    article.querySelectorAll = (selector) => selector === '[data-reader-key]' ? [passage] : [];
    const at = (i) => { passage.dataset.readerKey = `key-${i}`; flow.sync(); };
    at(0);
    assert.equal(flow.activeNodeId, steps[0].indexId);
    assert.equal(flow.sectionId, flow.index.sections[0].indexId);
    assert.equal(flow.items.get(steps[0].indexId).button.getAttribute('aria-current'), 'location');
    assert.equal(flow.items.has(steps[1].indexId), false);
    for (const root of [roots[0], roots[0].children[0]]) {
      assert.equal(flow.branches.get(root.indexId).children.hidden, false, 'every beat ancestor reveals its children');
    }
    flow.branches.get(roots[0].indexId).toggle.dispatchEvent(new Event('click'));
    at(0);
    assert.equal(flow.branches.get(roots[0].indexId).children.hidden, true, 'manual collapse survives sync');
    at(1);
    assert.equal(flow.activeNodeId, steps[1].indexId);
    assert.equal(flow.sectionId, flow.index.sections[1].indexId);
    assert.equal(flow.items.get(steps[1].indexId).button.getAttribute('aria-current'), 'location');
    assert.equal(flow.expansion.isExpanded(roots[0].indexId), false);
    assert.equal(flow.branches.get(roots[1].indexId).children.hidden, false);
    at(0);
    assert.equal(flow.branches.get(roots[0].indexId).children.hidden, false, 'departure resets collapse');
    flow.sectionMenu.children[3].dispatchEvent(new Event('click'));
    assert.equal(flow.sectionId, flow.index.sections[1].indexId, 'duplicate section ID menu switches to second file');
    await flow.activate(steps[1]);
    assert.equal(flow.activeNodeId, steps[1].indexId);
    assert.equal(flow.items.get(steps[1].indexId).here.hidden, false);
    // Without mapped passages, accepted headings still choose their scoped section.
    const heading = doc.createElement('h2');
    heading.id = 'heading-0';
    article.querySelectorAll = (selector) => selector === '[data-reader-key]' ? [] : [heading];
    flow.sync();
    assert.equal(flow.sectionId, flow.index.sections[0].indexId);
    assert.equal(flow.activeNodeId, roots[0].indexId);
  });

  for (const phase of ['headers', 'body']) {
    test(`hung Flow ${phase} time out, clear aborts/timers and retry the same state`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const clearTimer = t.mock.method(globalThis, 'clearTimeout');
      let attempts = 0, signal, options;
      const { controller: flow } = setupController(async (_url, opts) => {
        options = opts;
        signal = opts.signal;
        if (++attempts > 1) return { ok: true, json: async () => flowPayload };
        const hang = () => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Timed out', 'AbortError')), { once: true });
        });
        if (phase === 'headers') return hang();
        return { ok: true, json: hang };
      });
      t.after(() => flow.dispose());
      const pending = flow.update(state), request = flow.request;
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(options.cache, 'no-cache');
      assert.equal(flow.transport.pending.size, 1);
      t.mock.timers.tick(9999);
      assert.equal(signal.aborted, false);
      t.mock.timers.tick(1);
      await pending;
      assert.equal(signal.aborted, true);
      assert.equal(request.signal.aborted, true);
      assert.equal(flow.request, null);
      assert.equal(flow.identity, null);
      assert.equal(flow.transport.pending.size, 0);
      assert.equal(clearTimer.mock.callCount(), 1);
      await flow.update(state);
      assert.equal(attempts, 2);
      assert.equal(flow.opener.hidden, false);
      assert.equal(flow.index.sections.length, 2);
      assert.equal(flow.request, null);
      assert.equal(flow.transport.pending.size, 0);
      assert.equal(clearTimer.mock.callCount(), 2);
      t.mock.timers.tick(10000);
      assert.equal(signal.aborted, false, 'completed request has no timeout left');
      await flow.update(state);
      assert.equal(attempts, 2, 'successful identity stays cached');
    });
  }

  test('Flow failures clean up and retry; 404 absence does not read a body or retry', async (t) => {
    let attempts = 0;
    const { controller: flow } = setupController(async () => {
      if (++attempts === 1) return { ok: true, json: async () => { throw new Error('invalid JSON'); } };
      if (attempts === 2) throw new Error('network error');
      if (attempts === 3) return { ok: false, status: 503 };
      return { status: 404, json: () => { throw new Error('404 body must not be read'); } };
    });
    t.after(() => flow.dispose());
    for (let i = 1; i <= 3; i++) {
      await flow.update(state);
      assert.equal(attempts, i);
      assert.equal(flow.identity, null);
      assert.equal(flow.request, null);
      assert.equal(flow.transport.pending.size, 0);
    }
    await flow.update(state);
    await flow.update(state);
    assert.equal(attempts, 4);
    assert.equal(flow.opener.hidden, true);
    assert.equal(flow.transport.pending.size, 0);
  });

  for (const status of [503, 404]) {
    test(`Flow cancels unread ${status} bodies before transport cleanup`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const clearTimer = t.mock.method(globalThis, 'clearTimeout');
      let attempts = 0, cancelCount = 0, fetchSignal, response;
      const { controller: flow } = setupController(async (_url, options) => {
        if (++attempts > 1) return { ok: true, json: async () => flowPayload };
        fetchSignal = options.signal;
        response = new Response(new ReadableStream({
          start(stream) { stream.enqueue(new TextEncoder().encode('{')); },
          cancel() {
            cancelCount++;
            assert.equal(flow.transport.pending.size, 1, 'cancel before shared cleanup');
            // A producer that never acknowledges cancellation must not block update.
            return new Promise(() => {});
          },
        }), { status });
        return response;
      });
      t.after(() => flow.dispose());
      await flow.update(state);
      assert.equal(cancelCount, 1, 'actual response stream is cancelled');
      assert.equal(response.bodyUsed, true);
      assert.deepEqual(await response.body.getReader().read(), { done: true, value: undefined });
      assert.equal(flow.request, null);
      assert.equal(flow.transport.pending.size, 0);
      assert.equal(clearTimer.mock.callCount(), 1);
      assert.equal(flow.opener.hidden, true);
      await flow.update(state);
      assert.equal(attempts, status === 404 ? 1 : 2, 'only transient errors retry the same state');
      if (status === 404) await flow.update({ ...state, documentID: 'replacement' });
      assert.equal(flow.opener.hidden, false, 'later successful response is adopted');
      assert.equal(clearTimer.mock.callCount(), 2);
      flow.dispose();
      t.mock.timers.tick(10000);
      assert.equal(fetchSignal.aborted, false, 'unread body was stopped by cancellation');
      assert.equal(cancelCount, 1);
    });
  }

  test('shell/assets register Flow and composition uses existing navigation and reading position', async () => {
    const [html, controller, reader, assets] = await Promise.all([
      read('index.html'), read('features/flow/controller.js'), read('reader.js'), read('assets.json'),
    ]);
    assert.match(html, /reader-toolbar-trailing[\s\S]*reader-flow-open[\s\S]*class="reader-appearance"/);
    for (const id of ['reader-flow', 'reader-flow-title', 'reader-flow-section-toggle', 'reader-flow-section-menu', 'reader-flow-list', 'reader-flow-footer']) assert.ok(html.includes(`id="${id}"`));
    assert.doesNotMatch(controller, /innerHTML|insertAdjacentHTML|outerHTML/);
    assert.match(controller, /this.navigateAnchor\(node.target, true, true\)/);
    assert.match(reader, /void flow.update\(state\)/);
    assert.match(reader, /flow.dispose\(\)/);
    assert.match(reader, /#reader-flow\[data-mode="modal"\]:not\(\[hidden\]\)/);
    for (const file of ['features/flow/model.js', 'features/flow/controller.js']) assert.equal(JSON.parse(assets)[file], file);
  });

  test('modal Flow participates in overlay arbitration, docked Flow does not', () => {
    const base = 'dialog[open], [data-fallback]:not([hidden])';
    const modal = '#reader-flow[data-mode="modal"]:not([hidden])';
    const queries = [];
    let mode = 'modal', hidden = false, otherOverlay = null;
    const doc = {
      body: {},
      querySelector(selector) {
        queries.push(selector);
        if (selector === base) return otherOverlay;
        if (selector === modal && mode === 'modal' && !hidden) return {};
        return null;
      },
    };
    assert.equal(overlayOpen(doc), true);
    assert.deepEqual(queries, [base, modal], 'Flow is queried separately from existing overlays');
    mode = 'docked';
    assert.equal(overlayOpen(doc), false, 'docked Flow keeps reading gestures available');
    mode = 'modal'; hidden = true;
    assert.equal(overlayOpen(doc), false, 'hidden modal Flow does not block gestures');
    for (const overlay of [{ tagName: 'DIALOG' }, { dataset: { fallback: '' } }]) {
      queries.length = 0;
      otherOverlay = overlay;
      assert.equal(overlayOpen(doc), true);
      assert.deepEqual(queries, [base], 'existing exact-selector mocks retain overlay precedence');
    }
  });

  test('all seven role pills and active opener have AA contrast in light and dark themes', async () => {
    const css = postcss.parse(await read('reader.css'));
    const theme = postcss.parse(await read('theme.css'));
    const rules = new Map();
    css.walkRules((rule) => { if (rule.parent.type === 'root') rules.set(rule.selector, Object.fromEntries(rule.nodes.filter((n) => n.type === 'decl').map((n) => [n.prop, n.value]))); });
    const themeRules = new Map();
    theme.walkRules((rule) => { if (rule.parent.type === 'root') themeRules.set(rule.selector, Object.fromEntries(rule.nodes.filter((n) => n.type === 'decl').map((n) => [n.prop, n.value]))); });
    const luminance = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    for (const dark of [false, true]) {
      const tokens = { ...themeRules.get(':root'), ...(dark ? themeRules.get(':root[data-theme="dark"]') : {}) };
      for (const selector of ['#reader-flow-open[aria-expanded="true"]', ...['motivation', 'gap', 'setup', 'tool', 'move', 'result', 'example'].map((role) => `.reader-flow-role[data-role="${role}"]`)]) {
        const rule = rules.get(selector);
        assert.ok(rule, selector);
        const resolve = (value) => tokens[value.slice(4, -1)];
        const values = [rule.color, rule.background].map((v) => luminance(resolve(v))).sort((a, b) => b - a);
        assert.ok((values[0] + 0.05) / (values[1] + 0.05) >= 4.5, `${selector}, dark=${dark}`);
      }
    }
    assert.match(await read('reader.css'), /prefers-reduced-motion[\s\S]*prefers-reduced-transparency[\s\S]*forced-colors: active/);
  });

  let playwright;
  try {
    const moduleName = process.env.FLOW_READER_PLAYWRIGHT_MODULE ?? createRequire(import.meta.url).resolve('playwright');
    playwright = await import(moduleName);
  } catch { /* Browser integration requires the same optional host as other reader fixtures. */ }

  test('Flow browser acceptance: responsive UI, proofs, sync, freshness and disposal', { skip: !playwright }, async (t) => {
    const fixture = await serveFlowFixture();
    t.after(async () => { await new Promise((resolve) => fixture.server.close(resolve)); });
    const browser = await playwright.chromium.launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(fixture.url);
    await page.waitForFunction(() => globalThis.fixtureReady);
    const open = page.locator('#reader-flow-open'), drawer = page.locator('#reader-flow');
    const target = (name) => page.locator('.reader-flow-target').filter({ hasText: `${name}:` });
    const toggle = (name) => page.getByRole('button', { name: `Toggle proof: ${name}:`, exact: false });
    const at = async (id) => {
      await page.evaluate((id) => {
        const element = globalThis.document.getElementById(id);
        globalThis.window.scrollBy(0, element.getBoundingClientRect().top - 110);
      }, id);
      await page.waitForTimeout(80);
    };

    await t.test('desktop docking preserves passage offset and keeps document interactive', async () => {
      await at('p0');
      const before = await page.locator('#p0').boundingBox();
      // Locator auto-scrolling moves sticky controls before pointerdown; real input does not.
      const openerRect = await open.boundingBox();
      await page.mouse.click(openerRect.x + openerRect.width / 2, openerRect.y + openerRect.height / 2);
      assert.equal(await drawer.getAttribute('data-mode'), 'docked');
      assert.equal(await open.getAttribute('aria-expanded'), 'true');
      assert.ok(Math.abs((await page.locator('#p0').boundingBox()).y - before.y) <= 2);
      assert.equal(await page.evaluate(() => globalThis.overlayOpen()), false);
      assert.equal(await page.locator('#reader-document').evaluate((el) => el.inert), false);
      assert.equal(await drawer.locator('.reader-drawer-scrim').evaluate((el) => globalThis.getComputedStyle(el).display), 'none');
      const panel = await page.locator('.reader-flow-panel').boundingBox();
      assert.ok(panel.x > 800 && panel.width <= 368 && panel.height > 100);
      assert.equal(await toggle('inactive').getAttribute('aria-expanded'), 'false');
    });

    await t.test('scroll tracks proof, nested branch, exact footer and manual collapse override', async () => {
      await at('p2');
      await page.waitForFunction(() => globalThis.flow.index.nodeById.get(globalThis.flow.activeNodeId)?.id === 'step2');
      assert.equal(await target('step2').getAttribute('aria-current'), 'location');
      assert.equal(await toggle('proof').getAttribute('aria-expanded'), 'true');
      assert.equal(await target('step2').locator('.reader-flow-here').isVisible(), true);
      assert.match(await page.locator('#reader-flow-footer').textContent(), /Synced with proof · Step 2\/4.*L20–28/s);
      assert.equal(await page.locator('#reader-flow-indicator').isVisible(), true);
      await toggle('proof').click();
      await page.evaluate(() => globalThis.flow.sync());
      assert.equal(await toggle('proof').getAttribute('aria-expanded'), 'false');
      await at('p0'); await at('nested-passage');
      await page.waitForFunction(() => globalThis.flow.index.nodeById.get(globalThis.flow.activeNodeId)?.id === 'nested');
      assert.equal(await toggle('proof').getAttribute('aria-expanded'), 'true');
      assert.equal(await toggle('step2').getAttribute('aria-expanded'), 'true');
      assert.equal(await target('nested').isVisible(), true);
      await toggle('inactive').click();
      await at('p0');
      assert.equal(await toggle('inactive').getAttribute('aria-expanded'), 'true');
    });

    await t.test('node activation holds clicked highlight until navigation arrives without feedback jumps', async () => {
      await at('p0');
      await toggle('proof').click();
      await page.evaluate(() => {
        globalThis.navigationGate = new Promise((resolve) => { globalThis.finishNavigation = resolve; });
      });
      await target('step3').click();
      assert.equal(await target('step3').getAttribute('aria-current'), 'location');
      await page.evaluate(() => globalThis.flow.sync());
      assert.equal(await page.evaluate(() => globalThis.flow.index.nodeById.get(globalThis.flow.activeNodeId)?.id), 'step3');
      await page.evaluate(() => { globalThis.finishNavigation(); globalThis.navigationGate = null; });
      await page.waitForFunction(() => !globalThis.flow.pendingClick);
      assert.deepEqual(await page.evaluate(() => globalThis.jumps.at(-1)), ['p3', true, true]);
      assert.equal(await page.evaluate(() => globalThis.jumps.length), 1);
    });

    await t.test('subsection switcher, cross-section scrolling and bottom of document', async () => {
      await page.locator('#reader-flow-section-toggle').click();
      await page.locator('#reader-flow-section-menu').getByRole('button', { name: 'Second subsection' }).click();
      assert.equal(await target('last').isVisible(), true);
      await at('p0'); await at('p4');
      await page.waitForFunction(() => globalThis.flow.index.nodeById.get(globalThis.flow.activeNodeId)?.id === 'last');
      assert.match(await page.locator('#reader-flow-section-toggle').textContent(), /Second subsection/);
      await page.evaluate(() => globalThis.window.scrollTo(0, globalThis.document.documentElement.scrollHeight));
      await page.waitForTimeout(80);
      assert.equal(await target('last').getAttribute('aria-current'), 'location');
    });

    await t.test('breakpoint transition contains focus; modal dismissal and node navigation restore focus', async () => {
      await page.setViewportSize({ width: 1023, height: 800 });
      await page.waitForFunction(() => globalThis.document.querySelector('#reader-flow').dataset.mode === 'modal');
      assert.equal(await drawer.getAttribute('data-mode'), 'modal');
      assert.equal(await drawer.getAttribute('aria-modal'), 'true');
      assert.equal(await page.evaluate(() => globalThis.overlayOpen()), true);
      assert.equal(await page.locator('#reader-document').evaluate((el) => el.inert), true);
      const lastControl = page.locator('.reader-flow-target:visible').last();
      await lastControl.focus();
      await page.keyboard.press('Tab');
      assert.equal(await page.locator('#reader-flow-section-toggle').evaluate((el) => el === el.ownerDocument.activeElement), true);
      await page.keyboard.press('Shift+Tab');
      assert.equal(await lastControl.evaluate((el) => el === el.ownerDocument.activeElement), true);
      await page.keyboard.press('Escape');
      assert.equal(await drawer.isVisible(), false);
      assert.equal(await open.evaluate((el) => el === el.ownerDocument.activeElement), true);
      await page.setViewportSize({ width: 390, height: 844 });
      await open.click();
      const panel = await page.locator('.reader-flow-panel').boundingBox();
      assert.ok(panel.x >= 16 && panel.x + panel.width <= 374);
      await drawer.locator('.reader-drawer-scrim').click({ position: { x: 5, y: 200 } });
      assert.equal(await drawer.isVisible(), false);
      await open.click(); await page.locator('.reader-flow-target:visible').last().click();
      assert.equal(await drawer.isVisible(), false);
      await open.click();
      await page.setViewportSize({ width: 1024, height: 800 });
      await page.waitForFunction(() => globalThis.document.querySelector('#reader-flow').dataset.mode === 'docked');
      assert.equal(await drawer.getAttribute('data-mode'), 'docked');
      assert.equal(await drawer.getAttribute('aria-modal'), null);
      assert.equal(await page.locator('#reader-document').evaluate((el) => el.inert), false);
      await page.locator('#reader-menu').click();
      await page.setViewportSize({ width: 800, height: 800 });
      await page.waitForFunction(() => globalThis.document.querySelector('#reader-flow').dataset.mode === 'modal');
      assert.equal(await page.locator('#reader-navigation').evaluate((el) => el.open), false);
      await page.keyboard.press('Escape');
    });

    await t.test('duplicate file IDs and nested beats reveal the selected proof in the actual DOM', async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForFunction(() => globalThis.document.querySelector('#reader-flow').dataset.mode === 'docked');
      await page.evaluate(async () => {
        const flow = globalThis.flow;
        const template = flow.index.sections[0].nodes[0];
        const payload = { ...globalThis.fixtureState, available: true, files: [0, 1].map((i) => {
          const target = i ? 'p4' : 'p0';
          const step = { ...template, id: 'n1', kind: 'proof_step', title: `Step ${i}`, target,
            keys: [i ? 'k4' : 'k0'], children: [] };
          const nested = { ...template, id: 'n1', title: `Nested ${i}`, target, keys: [], children: [step] };
          const root = { ...template, id: 'n1', title: `Root ${i}`, target, keys: [], children: [nested] };
          return { file: `${i}.typ`, title: `File ${i}`, sections: [{ section_id: 's1',
            title: `Section ${i}`, target: i ? 'h2' : 'h1', section: i ? 'two' : 'one', nodes: [root] }] };
        }) };
        flow.fetchFlow = async () => ({ ok: true, json: async () => payload });
        await flow.update({ ...globalThis.fixtureState, documentID: 'duplicates' });
        flow.setOpen(true);
      });
      await at('p0');
      const selected = page.locator('.reader-flow-target[aria-current="location"]');
      assert.match(await selected.textContent(), /Step 0/);
      assert.equal(await selected.isVisible(), true, 'root and nested beat both auto-expand');
      await page.getByRole('button', { name: 'Toggle proof: Root 0', exact: true }).click();
      await page.evaluate(() => globalThis.flow.sync());
      assert.equal(await selected.isVisible(), false, 'manual ancestor collapse hides active proof');
      await at('p4');
      assert.match(await selected.textContent(), /Step 1/);
      assert.equal(await selected.isVisible(), true);
      assert.match(await page.locator('#reader-flow-section-toggle').textContent(), /Section 1/);
      await at('p0');
      assert.equal(await selected.isVisible(), true, 'leaving the subtree resets manual collapse');
      await page.locator('#reader-flow-section-toggle').click();
      await page.locator('#reader-flow-section-menu').getByRole('button', { name: 'Section 1', exact: true }).click();
      assert.match(await page.locator('#reader-flow-list').textContent(), /Step 1/);
      assert.doesNotMatch(await page.locator('#reader-flow-list').textContent(), /Step 0/);
      await page.evaluate(async () => {
        globalThis.flow.fetchFlow = (...args) => globalThis.fetch(...args);
        await globalThis.flow.update(globalThis.fixtureState);
      });
    });

    await t.test('pending mapping and heading fallback, safe text rendering, refetch and stale requests', async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.evaluate(async () => {
        const copy = JSON.parse(JSON.stringify(globalThis.flow.index.files));
        const erase = (node) => { node.keys = []; node.title = '<img src=x onerror=alert(1)> Phi_n'; node.children.forEach(erase); };
        copy.forEach((file) => file.sections.forEach((section) => section.nodes.forEach(erase)));
        globalThis.flow.fetchFlow = async () => ({ ok: true, json: async () => ({ available: true,
          files: copy, revision: 'r1', flowToken: 'token1', sourceMapStatus: 'pending' }) });
        await globalThis.flow.update({ ...globalThis.fixtureState, sourceMapStatus: 'pending' });
      });
      await open.click(); await at('p0');
      assert.equal(await page.locator('#reader-flow img').count(), 0);
      assert.ok(await page.locator('#reader-flow sub').count() > 0);
      assert.match(await page.locator('#reader-flow-list').textContent(), /<img src=x onerror=alert\(1\)>/);
      assert.match(await page.locator('#reader-flow-footer').textContent(), /Syncing positions…/);
      // Capture a late response and replace the accepted snapshot before it resolves.
      await page.evaluate(async () => {
        globalThis.requests = [];
        globalThis.flow.fetchFlow = (url, options) => new Promise((resolve) => globalThis.requests.push({ url, options, resolve }));
        globalThis.flow.update({ ...globalThis.fixtureState, revision: 'r2' });
        globalThis.flow.update({ ...globalThis.fixtureState, revision: 'r3' });
        globalThis.requests[0].resolve({ ok: true, json: async () => ({ available: true,
          revision: 'r2', flowToken: 'token1', sourceMapStatus: 'ready', files: [] }) });
      });
      assert.equal(await page.evaluate(() => globalThis.requests[0].options.signal.aborted), true);
      assert.match(await page.evaluate(() => globalThis.requests[1].url), /revision=r3/);
      assert.equal(await open.isVisible(), false);
      await page.evaluate(async () => {
        await globalThis.flow.update({ ...globalThis.fixtureState, flowToken: null });
        globalThis.requests[1].resolve({ ok: true, json: async () => ({ available: true,
          revision: 'r3', flowToken: 'token1', sourceMapStatus: 'ready', files: [] }) });
      });
      assert.equal(await open.isVisible(), false);
      await page.evaluate(async () => {
        globalThis.flow.fetchFlow = async () => ({ status: 404 });
        await globalThis.flow.update(globalThis.fixtureState);
      });
      assert.equal(await open.isVisible(), false);
    });

    await t.test('null/offline never fetch, HTTP recovery retries, identity changes refetch and disposal is final', async () => {
      await page.evaluate(async () => {
        globalThis.requestCount = 0;
        globalThis.flow.fetchFlow = async () => { globalThis.requestCount++; throw new Error('offline'); };
        await globalThis.flow.update({ ...globalThis.fixtureState, flowToken: null });
        await globalThis.flow.update({ ...globalThis.fixtureState, offline: true });
      });
      assert.equal(await page.evaluate(() => globalThis.requestCount), 0);
      await page.evaluate(async () => {
        await globalThis.flow.update(globalThis.fixtureState);
        await globalThis.flow.update(globalThis.fixtureState);
      });
      assert.equal(await page.evaluate(() => globalThis.requestCount), 2);
      await page.evaluate(async () => {
        globalThis.flow.fetchFlow = async (...args) => { globalThis.requestCount++; return globalThis.fetch(...args); };
        await globalThis.flow.update(globalThis.fixtureState);
        await globalThis.flow.update(globalThis.fixtureState);
        await globalThis.flow.update({ ...globalThis.fixtureState, flowToken: 'replacement' });
      });
      assert.equal(await page.evaluate(() => globalThis.requestCount), 4);
      assert.equal(await open.isVisible(), false, 'mismatched payload token stays hidden');
      await page.evaluate(async () => { await globalThis.flow.update(globalThis.fixtureState); globalThis.flow.setOpen(true); globalThis.flow.dispose(); });
      assert.equal(await drawer.isVisible(), false);
      assert.equal(await page.locator('#reader-flow-indicator').count(), 0);
      const count = await page.evaluate(() => globalThis.requestCount);
      await page.evaluate(() => globalThis.flow.update({ ...globalThis.fixtureState, revision: 'r9' }));
      assert.equal(await page.evaluate(() => globalThis.requestCount), count);
    });
    assert.deepEqual(errors, []);
    await page.close();
  });
}
