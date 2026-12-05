// Run against paged-flow-fixture.py with the exact engine and Reader source.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { assertJumpVisible } from "./paged-jump-geometry.mjs";

const origin = new URL(process.env.PAGED_FLOW_ORIGIN);
assert.equal(origin.protocol, "http:");
assert.equal(origin.hostname, "127.0.0.1");
assert.ok(Number(origin.port) >= 1024);
const require = createRequire(import.meta.url);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || require.resolve("playwright"));
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const options = {
  viewport: { width: 1280, height: 800 },
  locale: "en-US",
  colorScheme: "light",
  reducedMotion: "reduce",
};
try {
  const page = await browser.newPage(options);
  const errors = [];
  const replies = [];
  let connection;
  let disconnected = false;
  let holdReply = false;
  let releaseReply;
  let heldFrame;
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.routeWebSocket("**/*", (socket) => {
    if (disconnected) {
      socket.close();
      return;
    }
    connection = socket;
    const engine = socket.connectToServer();
    engine.onMessage((message) => {
      const text = typeof message === "string" ? message : message.toString("utf8");
      if (text.startsWith("paged-flow,")) {
        const reply = JSON.parse(text.slice("paged-flow,".length));
        replies.push(reply);
        if (replies.length > 20) replies.shift();
        if (holdReply && reply.results?.length === 1) {
          holdReply = false;
          heldFrame = reply.frame;
          releaseReply = () => socket.send(message);
          return;
        }
      }
      socket.send(message);
    });
  });

  const open = page.locator("#reader-flow-open");
  const drawer = page.locator("#reader-flow");
  const section = page.locator("#reader-flow-section-toggle");
  const proof = (title) => drawer.getByRole("button", { name: new RegExp(title) });
  const point = (number) => page.locator(`.typst-page-inner[data-page-number="${number - 1}"]`);
  const readingPosition = () =>
    page.locator("#typst-container-main").evaluate((scroller) => scroller.scrollTop);
  const scrollTo = async (number, fraction) =>
    point(number).evaluate((sheet, part) => {
      const scroller = document.getElementById("typst-container-main");
      scroller.scrollTop +=
        sheet.getBoundingClientRect().top + sheet.getBoundingClientRect().height * part - 60;
    }, fraction);
  const waitActive = (title) =>
    page.waitForFunction(
      (value) =>
        document
          .querySelector('#reader-flow-list [aria-current="location"]')
          ?.textContent.includes(value),
      title,
    );
  const latestJump = () => replies.findLast((reply) => reply.results?.length === 1)?.results[0];
  const assertProofVisible = (label, pageNumber) => {
    const result = latestJump();
    assert.equal(result?.status, "mapped");
    assert.ok(result.position);
    // Each proof heading is the third SVG text line on its fixture page.
    return assertJumpVisible(page, label, pageNumber, 2, result.position);
  };
  const fill = (hex) =>
    page.waitForFunction(
      (value) => document.documentElement.style.getPropertyValue("--paged-accepted-fill") === value,
      hex,
    );
  const choose = async (title) => {
    await section.click();
    await page.locator("#reader-flow-section-menu").getByRole("button", { name: title }).click();
  };
  const evidence = process.env.PAGED_FLOW_SCREENSHOTS;
  if (evidence) await mkdir(evidence, { recursive: true });
  const capture = (theme) =>
    evidence && page.screenshot({ path: resolve(evidence, `paged-${theme}-flow.png`) });
  const showProof = async () => {
    const toggle = drawer.locator(".reader-flow-proof-toggle");
    if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  };

  await page.goto(new URL("/p/fixture/", origin).href);
  await point(3).waitFor();
  await fill("#fff4de");
  await open.waitFor().catch((error) => {
    throw new Error(JSON.stringify({ replies, errors }), { cause: error });
  });
  assert.equal(replies.find((reply) => reply.results?.length > 1)?.results[0]?.status, "mapped");
  await open.click();
  assert.equal(await drawer.getAttribute("data-mode"), "docked");
  await choose("Second section");
  await showProof();
  assert.ok(await proof("Ambiguous proof step").isDisabled());
  assert.ok(await proof("Unmapped proof step").isDisabled());
  assert.ok(await proof("Wrong line proof step").isDisabled());
  await proof("Second proof step").click();
  await waitActive("Second proof step");
  const light = await assertProofVisible("Light Flow: second proof", 2);
  await capture("light");
  assert.ok(
    replies.some((reply) => reply.results?.some((result) => result.status === "ambiguous")),
  );
  assert.ok(
    replies.some((reply) => reply.results?.some((result) => result.position?.page_no === 2)),
  );

  await scrollTo(2, 0.35);
  await waitActive("Second proof step");
  assert.equal(await section.textContent(), "Second section");
  holdReply = true;
  await proof("Second proof step").click();
  await expectReply();
  await page.emulateMedia({ colorScheme: "dark" });
  await fill("#17212f");
  await open.waitFor();
  assert.ok(replies.some((reply) => reply.frame !== heldFrame && reply.results?.length > 1));
  // The renderer can restore a saved position during the theme change.
  // Measure from the first page after the replacement frame has settled.
  if (!(await drawer.isVisible())) await open.click();
  await scrollTo(1, 0.35);
  await waitActive("First proof step");
  const beforeRelease = await readingPosition();
  releaseReply();
  await page.waitForTimeout(200);
  assert.equal(await readingPosition(), beforeRelease, "old frame must not jump to page 2");
  assert.equal(await section.textContent(), "First section");
  await proof("First proof step").click();
  await page.waitForFunction(
    (before) => document.getElementById("typst-container-main").scrollTop < before - 10,
    beforeRelease,
  );
  await waitActive("First proof step");
  const dark = await assertProofVisible("Dark Flow: first proof", 1);
  await capture("dark");
  await scrollTo(2, 0.35);
  await waitActive("Second proof step");

  // Vary the real toolbar box (as with larger chrome or a safe-area inset)
  // while independently zooming the document. This style is fixture-only.
  await page.addStyleTag({
    content: `@media (max-width: 1200px) {
      [data-paged-reader-chrome] .reader-toolbar { padding-top: 1.5rem; }
    }`,
  });
  await page.setViewportSize({ width: 1180, height: 800 });
  await page.waitForFunction(() =>
    document.querySelector(".typst-page-inner").getBoundingClientRect().width < 1200,
  );
  const zoomModifier = await page.evaluate(() =>
    /mac/i.test(navigator.platform) ? "Meta" : "Control",
  );
  await page.keyboard.press(`${zoomModifier}+=`);
  await page.waitForFunction(
    (width) => document.querySelector(".typst-page-inner").getBoundingClientRect().width > width,
    dark.pageWidth,
  );
  await scrollTo(1, 0.35);
  await waitActive("First proof step");
  const beforeZoomJump = await readingPosition();
  await proof("First proof step").click();
  await page.waitForFunction(
    (before) => document.getElementById("typst-container-main").scrollTop < before - 10,
    beforeZoomJump,
  );
  const zoomed = await assertProofVisible("Zoomed dark Flow: first proof", 1);
  assert.ok(zoomed.toolbarHeight > dark.toolbarHeight + 10);
  assert.ok(zoomed.pageWidth > light.pageWidth);
  await capture("dark-zoomed");

  await page.setViewportSize({ width: 760, height: 800 });
  if (!(await drawer.isVisible())) await open.click();
  await page.waitForFunction(() => document.querySelector("#reader-flow").dataset.mode === "modal");
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "hidden" });
  disconnected = true;
  await connection.close();
  await open.waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);

  const recompiled = await browser.newPage(options);
  recompiled.setDefaultTimeout(15000);
  const projection = recompiled.waitForResponse((response) =>
    response.url().includes("__reader_paged_flow__"),
  );
  await recompiled.goto(new URL("/p/recompiled/", origin).href);
  const response = await projection;
  assert.equal(response.status(), 200);
  const projected = (await response.json()).files[0].sections[0];
  assert.equal(projected.target, null);
  assert.equal(projected.nodes.at(-1).target, null);
  assert.equal(projected.nodes[0].target.label, "first-section");
  await recompiled.locator("#reader-flow-open").click();
  assert.ok(await recompiled.getByRole("button", { name: "Old unlabeled target" }).isDisabled());
  await recompiled.close();

  for (const route of ["mismatch", "absent", "stale", "unregistered"]) {
    const rejected = await browser.newPage(options);
    rejected.setDefaultTimeout(15000);
    const result = rejected.waitForResponse((response) =>
      response.url().includes("__reader_paged_flow__"),
    );
    await rejected.goto(new URL(`/p/${route}/`, origin).href);
    assert.equal((await result).status(), 404);
    await rejected.locator(".typst-page-inner").last().waitFor();
    assert.ok(await rejected.locator("#reader-flow-open").isHidden());
    await rejected.close();
  }
  console.log(
    "PASS: shared Flow drawer in both themes, exact proof jumps and scroll tracking across two sections, stale frame and disconnect, ambiguous and unmapped targets, and registered identity rejection",
  );

  async function expectReply() {
    for (let retry = 0; retry < 200 && !releaseReply; retry++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(releaseReply, "expected a real engine reply held before delivery");
  }
} finally {
  await browser.close();
}
