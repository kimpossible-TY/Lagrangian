// Run against an isolated engine serving fixtures/paged-chrome.typ with native themes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const engine = new URL(process.env.PAGED_CHROME_ENGINE_ORIGIN);
assert.equal(engine.protocol, "http:");
assert.equal(engine.hostname, "127.0.0.1");
assert.ok(Number(engine.port) >= 1024);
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
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      const prefix =
        typeof payload === "string" ? payload.slice(0, 28) : payload.toString("utf8", 0, 28);
      frameTypes.push(prefix.split(",")[0]);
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
  const outline = page.getByRole("navigation", { name: "Document outline" });
  const before = await snapshot();
  await page.keyboard.press("o");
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
  const evidence = process.env.PAGED_CHROME_SCREENSHOTS;
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await page.screenshot({ path: resolve(evidence, "paged-light-outline.png") });
  }
  await page.keyboard.press("Escape");
  await outline.waitFor({ state: "hidden" });
  assert.equal(await menu.evaluate((element) => element === document.activeElement), true);
  assert.deepEqual(await snapshot(), before);

  await menu.click();
  await outline.getByRole("link", { name: "Final bookmark" }).click();
  await outline.waitFor({ state: "hidden" });
  const waitForVisiblePage = (index) =>
    page.waitForFunction((expected) => {
      const rect = document
        .querySelector(`.typst-page-inner[data-page-number="${expected}"]`)
        .getBoundingClientRect();
      const toolbar = document.querySelector(".reader-toolbar").getBoundingClientRect();
      return rect.top <= toolbar.bottom && rect.bottom > toolbar.bottom;
    }, index);
  await waitForVisiblePage(2);
  const destination = await snapshot();
  assert.ok(destination.top > before.top);
  const theme = page.getByRole("combobox", { name: "Document theme" });
  await theme.selectOption("dark");
  await fill("#17212f");
  assert.deepEqual(await snapshot(), destination);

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
  await menu.click();
  await outline.getByRole("link", { name: "First bookmark" }).click();
  await outline.waitFor({ state: "hidden" });
  await waitForVisiblePage(0);
  assert.ok((await snapshot()).top < narrow.top);
  assert.equal(await page.locator("#reader-flow-open").count(), 0);
  assert.deepEqual(errors, []);

  await page.goto(engine.href);
  await page.locator(".typst-page-inner").first().waitFor();
  assert.equal(await page.locator(".reader-toolbar").count(), 0);
  await page.getByRole("combobox", { name: "Document theme" }).waitFor();
  console.log(
    "PASS: three compiled pages, light and dark outline jumps and opaque appearance, focus and position preservation, narrow modality and standalone controls",
  );
} finally {
  await browser?.close();
  output.close();
  if (proxy.exitCode === null && proxy.signalCode === null) {
    const exited = once(proxy, "exit");
    proxy.kill();
    await exited;
  }
}
