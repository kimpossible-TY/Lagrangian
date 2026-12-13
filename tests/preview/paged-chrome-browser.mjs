// Run against an isolated engine serving a writable copy of fixtures/paged-chrome.typ with native themes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { assertJumpVisible } from "./paged-jump-geometry.mjs";

const engine = new URL(process.env.PAGED_CHROME_ENGINE_ORIGIN);
assert.equal(engine.protocol, "http:");
assert.equal(engine.hostname, "127.0.0.1");
assert.ok(Number(engine.port) >= 1024);
const fixture = process.env.PAGED_CHROME_FIXTURE_PATH;
assert.ok(fixture, "PAGED_CHROME_FIXTURE_PATH must point to the engine's isolated fixture copy");
const canonicalFixture = resolve(import.meta.dirname, "fixtures/paged-chrome.typ");
assert.notEqual(resolve(fixture), canonicalFixture);
const original = await readFile(canonicalFixture, "utf8");
assert.equal(await readFile(fixture, "utf8"), original);
const require = createRequire(import.meta.url);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || require.resolve("playwright"));
const reader =
  process.env.PAGED_CHROME_READER_ROOT || resolve(import.meta.dirname, "../../tools/flow-reader");
const proxy = spawn(
  "python3",
  [
    "-B",
    "-c",
    `
from http.server import ThreadingHTTPServer
from flow_reader.server.preview_proxy import PreviewProxy
from flow_reader.server.routing import handler_for_reader
proxy = PreviewProxy([{"id": "fixture", "port": ${Number(engine.port)}}])
handler = handler_for_reader({}, None, None, capability="fixture", previews=proxy)
with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
    print(server.server_port, flush=True)
    server.serve_forever()
`,
  ],
  {
    stdio: ["ignore", "pipe", "inherit"],
    cwd: reader,
    env: { ...process.env, PYTHONPATH: reader },
  },
);
const output = createInterface({ input: proxy.stdout });
let browser;
let fixtureEdited = false;
try {
  const [port] = await once(output, "line", { signal: AbortSignal.timeout(10000) });
  const base = `http://127.0.0.1:${port}/p/fixture/`;
  browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN,
    args: ["--disable-dev-shm-usage"],
  });
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    locale: "en-US",
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  const errors = [];
  const frameTypes = [];
  let bookmarks = [];
  let fullFrame;
  let chromeFrame;
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      const prefix =
        typeof payload === "string" ? payload.slice(0, 28) : payload.toString("utf8", 0, 28);
      frameTypes.push(prefix.split(",")[0]);
      if (prefix.startsWith("paged-chrome,")) {
        chromeFrame = JSON.parse(payload.toString().slice("paged-chrome,".length));
        bookmarks = chromeFrame.bookmarks;
      }
      if (prefix.startsWith("new,")) fullFrame = Buffer.from(payload);
    });
    socket.on("socketerror", (error) => errors.push(error));
  });
  const response = await page.goto(base);
  assert.equal(response.status(), 200);
  const fill = (hex) =>
    page.waitForFunction(
      (expected) =>
        document.documentElement.style.getPropertyValue("--paged-accepted-fill") === expected,
      hex,
      { timeout: 15000 },
    );
  await fill("#fff4de").catch(async (error) => {
    const state = await page.evaluate(() => ({
      registered: document.documentElement.hasAttribute("data-paged-reader-chrome"),
      fill: document.documentElement.style.getPropertyValue("--paged-accepted-fill"),
      pages: document.querySelectorAll(".typst-page-inner").length,
      activity: document.getElementById("typst-preview-status")?.dataset.phase,
    }));
    throw new Error(JSON.stringify({ state, frameTypes, errors }), { cause: error });
  });
  await page.locator(".typst-page-inner").last().waitFor();
  assert.equal(await page.locator(".typst-page-inner").count(), 3);
  assert.ok(frameTypes.includes("paged-chrome"));

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
  });
  assert.equal(
    await page.evaluate(() => matchMedia("(prefers-reduced-transparency: reduce)").matches),
    true,
  );
  const assertAppearance = async (fill, ink) => {
    for (const surface of [".reader-toolbar", "#reader-navigation .reader-drawer-panel"]) {
      assert.deepEqual(
        await page.locator(surface).evaluate((element) => {
          const style = getComputedStyle(element);
          return [style.backgroundColor, style.color, style.backdropFilter];
        }),
        [fill, ink, "none"],
      );
    }
  };
  const snapshot = () =>
    page.locator("#typst-container-main").evaluate((node) => ({
      top: node.scrollTop,
      left: node.scrollLeft,
      width: node.clientWidth,
      height: node.clientHeight,
      sizes: [...node.querySelectorAll(".typst-page-inner")].map((rect) => [
        rect.getAttribute("data-page-width"),
        rect.getAttribute("data-page-height"),
      ]),
    }));
  const scroll = (height) =>
    page.locator("#typst-container-main").evaluate((node, value) => {
      node.scrollTop = value;
    }, height);
  await scroll(240);
  await page.waitForFunction(
    () => document.querySelector("#typst-container-main").scrollTop === 240,
  );

  const menu = page.getByRole("button", { name: "Open outline" });
  const close = page.getByRole("button", { name: "Close outline" });
  const help = page.getByRole("button", { name: "Help" });
  const helpPanel = page.locator("#typst-help-panel");
  const outline = page.getByRole("navigation", { name: "Document outline" });
  const focused = (control) => control.evaluate((element) => element === document.activeElement);
  const pageWidth = async (minimum = 0) => {
    // A rendering pass may briefly expose a zero-width placeholder.
    const width = await page.waitForFunction(
      (threshold) => {
        const rect = document.querySelector('.typst-page-inner[data-page-number="0"]');
        const width = rect?.getBoundingClientRect().width;
        return width > threshold ? width : false;
      },
      minimum,
      { timeout: 15000 },
    );
    return width.jsonValue();
  };
  const zoomModifier = await page.evaluate(() =>
    /mac/i.test(navigator.platform) ? "Meta" : "Control",
  );
  const before = await snapshot();
  await help.press("Space");
  await helpPanel.waitFor();
  await help.press("Space");
  await helpPanel.waitFor({ state: "hidden" });
  await menu.press("Space");
  await outline.waitFor();
  await assertAppearance("rgb(255, 244, 222)", "rgb(0, 0, 0)");
  assert.deepEqual(await outline.getByRole("link").allTextContents(), [
    "First bookmark",
    "Second bookmark",
    "Nested bookmark",
    "Final bookmark",
  ]);
  assert.equal(
    await outline
      .getByRole("link", { name: "Nested bookmark" })
      .evaluate((row) => row.style.getPropertyValue("--outline-depth")),
    "1",
  );
  assert.deepEqual(await snapshot(), before);
  const modalWidth = await pageWidth();
  for (const key of ["j", "k", "Control+=", "Control+-", "Meta+=", "Meta+-"]) {
    await page.keyboard.press(key);
    assert.deepEqual(await snapshot(), before, key);
    assert.equal(await pageWidth(), modalWidth, key);
  }
  const evidence = process.env.PAGED_CHROME_SCREENSHOTS;
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await page.screenshot({ path: resolve(evidence, "paged-light-outline.png") });
  }
  await close.press("Space");
  await outline.waitFor({ state: "hidden" });
  assert.equal(await focused(menu), true);
  await page.keyboard.press("o");
  await outline.waitFor();
  await page.keyboard.press("Escape");
  await outline.waitFor({ state: "hidden" });
  assert.equal(await focused(menu), true);
  assert.deepEqual(await snapshot(), before);
  await page.keyboard.press("j");
  assert.equal((await snapshot()).top, before.top + 50);
  await page.keyboard.press("k");
  assert.deepEqual(await snapshot(), before);

  // The reading line starts just inside the second page. Keyboard zoom moves
  // that page below the line while the scroll position and accepted frame stay put.
  const mixedPageTop = await page.evaluate(() => {
    const page = document.querySelector('.typst-page-inner[data-page-number="1"]');
    const toolbar = document.querySelector(".reader-toolbar");
    return (
      document.getElementById("typst-container-main").scrollTop +
      page.getBoundingClientRect().top -
      toolbar.getBoundingClientRect().bottom +
      12
    );
  });
  await scroll(mixedPageTop);
  await fill("#242146");
  const mixedScroll = (await snapshot()).top;
  const mixedWidth = await pageWidth();
  const beforeZoomFrames = frameTypes.length;
  const scrolling = await page.evaluateHandle(() => {
    const scroller = document.getElementById("typst-container-main");
    const events = { count: 0 };
    scroller.addEventListener("scroll", () => events.count++);
    return events;
  });
  await page.keyboard.press(`${zoomModifier}+=`);
  await pageWidth(mixedWidth);
  await fill("#fff4de");
  assert.equal((await snapshot()).top, mixedScroll);
  await assertAppearance("rgb(255, 244, 222)", "rgb(0, 0, 0)");
  await page.keyboard.press(`${zoomModifier}+-`);
  await fill("#242146");
  await assertAppearance("rgb(36, 33, 70)", "rgb(255, 255, 255)");
  assert.equal((await snapshot()).top, mixedScroll);
  assert.equal(await scrolling.evaluate((events) => events.count), 0);
  assert.equal(frameTypes.length, beforeZoomFrames);
  await scrolling.dispose();

  await scroll(before.top);
  await fill("#fff4de");
  await menu.press("Space");
  const first = outline.getByRole("link", { name: "First bookmark" });
  const nested = outline.getByRole("link", { name: "Nested bookmark" });
  const current = () => first.getAttribute("aria-current");
  assert.equal(await current(), "location");
  await nested.focus();
  const focusedRow = await nested.elementHandle();
  const oldDestination = await nested.getAttribute("href");
  fixtureEdited = true;
  const withInsertion = original.replace(
    "= Second bookmark",
    "= Added bookmark\n== Nested bookmark <inserted>\n\n= Second bookmark",
  );
  await writeFile(fixture, withInsertion);
  await outline.getByRole("link", { name: "Added bookmark" }).waitFor();
  const duplicates = outline.getByRole("link", { name: "Nested bookmark" });
  assert.equal(await duplicates.count(), 2);
  assert.equal(await focusedRow.evaluate((row) => row === document.activeElement), true);
  assert.equal(await focused(duplicates.last()), true);
  assert.notEqual(await duplicates.last().getAttribute("href"), oldDestination);
  assert.notEqual(
    await duplicates.first().getAttribute("href"),
    await duplicates.last().getAttribute("href"),
  );
  assert.equal(await current(), "location");
  assert.deepEqual(await snapshot(), before);
  await focusedRow.dispose();

  await duplicates.first().focus();
  await writeFile(fixture, withInsertion.replace("<inserted>", ""));
  await close
    .evaluate((control) => control.id)
    .then((id) => page.waitForFunction((expected) => document.activeElement.id === expected, id));
  // Focus an unidentified heading and add another with the same title.
  await duplicates.first().focus();
  await writeFile(
    fixture,
    withInsertion.replace(
      "== Nested bookmark <inserted>",
      "== Nested bookmark\n== Nested bookmark",
    ),
  );
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("#reader-outline a")].filter(
        (a) => a.textContent === "Nested bookmark",
      ).length === 3,
  );
  assert.equal(await focused(close), true);
  assert.deepEqual(await snapshot(), before);

  await writeFile(fixture, "#set heading(outlined: false)\n" + original);
  await outline.waitFor({ state: "hidden" });
  assert.equal(await menu.isDisabled(), true);
  assert.equal(await focused(help), true);
  assert.deepEqual(await snapshot(), before);
  await writeFile(fixture, original);
  await page.waitForFunction(() => !document.getElementById("reader-menu").disabled);
  fixtureEdited = false;

  const jumpToBookmark = async (name) => {
    await menu.click();
    const target = bookmarks.find(({ title }) => title === name);
    assert.ok(target, `Expected a compiler bookmark for ${name}`);
    await outline.getByRole("link", { name }).click();
    await outline.waitFor({ state: "hidden" });
    return target.position;
  };
  const wideTarget = await jumpToBookmark("Final bookmark");
  const waitForVisiblePage = (index) =>
    page.waitForFunction((expected) => {
      const rect = document
        .querySelector(`.typst-page-inner[data-page-number="${expected}"]`)
        .getBoundingClientRect();
      const toolbar = document.querySelector(".reader-toolbar").getBoundingClientRect();
      return rect.top <= toolbar.bottom && rect.bottom > toolbar.bottom;
    }, index);
  await waitForVisiblePage(2);
  const wideLast = await assertJumpVisible(page, "Wide outline: final bookmark", 3, 0, wideTarget);
  const destination = await snapshot();
  assert.ok(destination.top > before.top);
  const theme = page.getByRole("combobox", { name: "Document theme" });
  await theme.selectOption("dark");
  await fill("#17212f");
  assert.deepEqual(await snapshot(), destination);

  await page.addStyleTag({
    content: `@media (max-width: 400px) {
      [data-paged-reader-chrome] .reader-toolbar { padding-top: 1.5rem; }
    }
    @media (max-width: 360px) {
      [data-paged-reader-chrome] .reader-toolbar { padding-top: 2.25rem; }
    }`,
  });
  await page.setViewportSize({ width: 390, height: 760 });
  // Let the existing viewport resize handler settle before recording a reading position.
  await delay(250);
  const narrow = await snapshot();
  await menu.click();
  await outline.waitFor();
  await assertAppearance("rgb(23, 33, 47)", "rgb(255, 255, 255)");
  assert.equal(
    await page.locator("#reader-navigation").evaluate((element) => element.matches(":modal")),
    true,
  );
  await page.keyboard.press("Tab");
  assert.equal(
    await page
      .locator("#reader-navigation")
      .evaluate((element) => element.contains(document.activeElement)),
    true,
  );
  if (evidence) await page.screenshot({ path: resolve(evidence, "paged-dark-outline.png") });
  await close.click();
  assert.deepEqual(await snapshot(), narrow);
  assert.equal(await menu.evaluate((element) => document.activeElement === element), true);
  const firstTarget = await jumpToBookmark("First bookmark");
  const narrowFirst = await assertJumpVisible(
    page, "Narrow outline: first bookmark", 1, 0, firstTarget,
  );
  assert.ok(narrowFirst.toolbarHeight > wideLast.toolbarHeight);
  assert.equal(await focused(menu), true);
  if (evidence) await page.screenshot({ path: resolve(evidence, "paged-dark-outline-first.png") });
  const lastTarget = await jumpToBookmark("Final bookmark");
  await assertJumpVisible(page, "Narrow outline: final bookmark", 3, 0, lastTarget, "end");
  assert.equal(await focused(menu), true);
  if (evidence) await page.screenshot({ path: resolve(evidence, "paged-dark-outline-last.png") });

  await page.setViewportSize({ width: 240, height: 760 });
  await delay(250);
  await scroll(400);
  assert.ok((await snapshot()).top > 0);
  const startTarget = await jumpToBookmark("First bookmark");
  const start = await assertJumpVisible(
    page, "Narrow outline: start clamp", 1, 0, startTarget, "start",
  );
  assert.ok(start.toolbarHeight > narrowFirst.toolbarHeight);
  assert.equal(await focused(menu), true);
  if (evidence) await page.screenshot({ path: resolve(evidence, "paged-dark-outline-start-clamp.png") });
  assert.ok(await page.locator("#reader-flow-open").isHidden());
  assert.deepEqual(errors, []);

  // Deliver two vector messages together to the real socket listener. A
  // controlled failure in the second WASM merge follows one successful merge.
  assert.ok(fullFrame && chromeFrame);
  await page.evaluate(({ full, chrome }) => {
    const container = document.getElementById("typst-container");
    const socket = container.typstWebsocket;
    const impl = container.documents[0].impl;
    const session = impl.kModule;
    const originalMerge = session.manipulateData.bind(session);
    const send = socket.send.bind(socket);
    const originalRender = impl.onDidRender;
    const record = window.fixtureRender = { merged: 0, failed: false, viewport: 0, recovery: [] };
    session.manipulateData = (update) => {
      if (update.action !== "merge") return originalMerge(update);
      if (new TextDecoder().decode(update.data.subarray(0, 7)) === "fixture") {
        record.failed = true;
        throw new Error("fixture vector merge failure");
      }
      const result = originalMerge(update);
      record.merged++;
      return result;
    };
    socket.send = (message) => {
      if (message.startsWith("current")) record.recovery.push(message);
      else send(message);
    };
    impl.onDidRender = () => {
      originalRender?.();
      if (record.failed) record.viewport++;
    };
    const emit = (data) => socket.dispatchEvent(new MessageEvent("message", { data }));
    const packet = (text) => new TextEncoder().encode(text).buffer;
    const announce = () => emit(packet(`paged-chrome,${JSON.stringify(chrome)}`));
    announce();
    emit(Uint8Array.from(atob(full), (character) => character.charCodeAt(0)).buffer);
    announce();
    emit(packet("diff-v1,fixture"));
  }, { full: fullFrame.toString("base64"), chrome: chromeFrame });
  await page.waitForFunction(() => window.fixtureRender.failed);
  assert.deepEqual(await page.evaluate(() => window.fixtureRender.recovery), ["current paged-flow-v1"]);
  assert.equal(await page.evaluate(() => window.fixtureRender.merged), 1);
  await page.evaluate(() => document.getElementById("typst-container").documents[0].addViewportChange());
  await page.waitForFunction(() => window.fixtureRender.viewport > 0);
  assert.ok(await menu.isDisabled());
  assert.ok(await page.locator("#paged-reader-pages").isHidden());
  assert.ok(await page.locator("#reader-flow-open").isHidden());
  await page.evaluate(({ full, chrome }) => {
    const socket = document.getElementById("typst-container").typstWebsocket;
    const emit = (data) => socket.dispatchEvent(new MessageEvent("message", { data }));
    emit(new TextEncoder().encode(`paged-chrome,${JSON.stringify(chrome)}`).buffer);
    emit(Uint8Array.from(atob(full), (character) => character.charCodeAt(0)).buffer);
  }, { full: fullFrame.toString("base64"), chrome: chromeFrame });
  await page.waitForFunction(() => !document.getElementById("reader-menu").disabled);

  // The same registered tab reconnects to a legacy peer that closes on any
  // unknown request. The captured full vector frame is real engine output.
  const rollback = await browser.newPage({ locale: "en-US" });
  const commands = [];
  let closeModern;
  await rollback.routeWebSocket("**/p/fixture/**", (socket) => {
    const requests = [];
    commands.push(requests);
    const modern = commands.length === 1;
    if (modern) closeModern = () => socket.close({ code: 1012, reason: "engine rollback" });
    socket.onMessage((message) => {
      requests.push(message);
      if (message === "current") {
        socket.send(Buffer.from("keepalive,true"));
        if (modern) socket.send(Buffer.from("paged-flow-capability,v1"));
        socket.send(fullFrame);
      } else if (message === "current paged-flow-v1" && modern) {
        socket.send(fullFrame);
      } else if (message === "ping") {
        socket.send(Buffer.from("pong,"));
      } else {
        socket.close({ code: 1002 });
      }
    });
  });
  await rollback.goto(base);
  const rollbackPages = rollback.locator("#paged-reader-pages");
  await rollbackPages.waitFor();
  assert.deepEqual(commands[0].slice(0, 2), ["current", "current paged-flow-v1"]);
  closeModern();
  await rollbackPages.waitFor({ state: "hidden" });
  await rollbackPages.waitFor({ state: "visible" });
  assert.deepEqual(commands[1], ["current"]);
  assert.equal(commands.length, 2);
  assert.equal(await rollback.locator(".typst-page-inner").count(), 3);
  assert.ok(await rollback.locator("#reader-flow-open").isHidden());
  await rollback.close();

  await page.goto(engine.href);
  await page.locator(".typst-page-inner").first().waitFor();
  assert.equal(await page.locator(".reader-toolbar").count(), 0);
  await page.getByRole("combobox", { name: "Document theme" }).waitFor();
  console.log(
    "PASS: compiled pages, outline focus and geometry, fill redraws, frame invalidation, legacy reconnect, and standalone controls",
  );
} finally {
  if (fixtureEdited) await writeFile(fixture, original);
  await browser?.close();
  output.close();
  if (proxy.exitCode === null && proxy.signalCode === null) {
    const exited = once(proxy, "exit");
    proxy.kill();
    await exited;
  }
}
