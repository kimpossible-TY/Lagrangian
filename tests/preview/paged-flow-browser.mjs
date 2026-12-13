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
  const verifyNavigator = async (theme, ink, surface) => {
    const pages = page.locator(".reader-toolbar #paged-reader-pages");
    const trigger = pages.locator("summary");
    const controls = pages.locator("#typst-top-toolbar-end");
    const input = controls.getByRole("textbox", { name: "Current page" });
    const focused = (control) => control.evaluate((node) => document.activeElement === node);
    const layout = () =>
      page.locator("#typst-container-main").evaluate((node) => [
        node.clientWidth, node.clientHeight, node.scrollLeft, node.scrollTop,
        ...[...node.querySelectorAll(".typst-page-inner")].map((rect) => {
          const { width, height } = rect.getBoundingClientRect();
          return [width, height];
        }),
      ]);
    const waitPage = (current) =>
      page.waitForFunction(
        (text) => document.querySelector("#paged-reader-pages summary")?.textContent === text,
        `${current} / 3`,
      );

    await scrollTo(1, 0.2);
    await trigger.waitFor();
    await waitPage(1);
    assert.equal(await page.locator("#typst-page-selector").count(), 1);
    const before = await layout();
    await trigger.press("Space");
    await controls.waitFor();
    assert.deepEqual(await layout(), before);
    assert.equal(await input.inputValue(), "1");
    assert.equal(await controls.locator(".typst-page-number-indicator").textContent(), "3");
    assert.deepEqual(
      await controls.evaluate((node) => {
        const style = getComputedStyle(node);
        return [style.color, style.backgroundColor, getComputedStyle(node.closest("header")).color];
      }),
      [ink, surface, ink],
    );
    if (evidence) await page.screenshot({ path: resolve(evidence, `paged-${theme}-navigator-open.png`) });

    await input.fill("4");
    await input.press("Enter");
    assert.deepEqual(await layout(), before);
    await input.press("Escape");
    assert.ok(await controls.isHidden());
    assert.ok(await focused(trigger));
    if (theme === "dark") assert.ok(await drawer.isVisible());
    await page.keyboard.press("g");
    assert.ok(await focused(input));
    await input.fill("2");
    await input.press("Enter");
    await waitPage(2);
    assert.ok(await focused(trigger));
    assert.ok(await open.isVisible());
    const scroller = page.locator("#typst-container-main");
    await page.waitForFunction(() => {
      const top = document.querySelector('.typst-page-inner[data-page-number="1"]')
        .getBoundingClientRect().top;
      return Math.abs(top - document.querySelector(".reader-toolbar").getBoundingClientRect().bottom) <= 1;
    });
    assert.ok(await scroller.evaluate((node, prior) => node.scrollTop > prior, before[3]));
    await trigger.click();
    assert.equal(await input.inputValue(), "2");
    await controls.getByRole("button", { name: "Next page" }).click();
    await waitPage(3);
    assert.equal(await input.inputValue(), "3");
    await controls.getByRole("button", { name: "Previous page" }).press("Space");
    await waitPage(2);
    assert.equal(await input.inputValue(), "2");
    await trigger.press("Escape");
    assert.ok(await controls.isHidden());
    if (theme === "dark") {
      await trigger.click();
      await input.fill("99");
      await scroller.evaluate((node) => {
        node.tabIndex = -1;
        node.focus({ preventScroll: true });
      });
      assert.ok(await focused(scroller));
      const beforeEscape = await readingPosition();
      await page.keyboard.press("Escape");
      assert.ok(await controls.isHidden());
      assert.ok(await drawer.isVisible());
      assert.ok(await focused(trigger));
      assert.equal(await readingPosition(), beforeEscape);
      await trigger.click();
      assert.equal(await input.inputValue(), "2");
      await trigger.press("Escape");
    }
  };

  await page.goto(new URL("/p/fixture/", origin).href);
  await point(3).waitFor();
  await fill("#fff4de");
  await open.waitFor().catch((error) => {
    throw new Error(JSON.stringify({ replies, errors }), { cause: error });
  });
  await verifyNavigator("light", "rgb(0, 0, 0)", "rgb(255, 244, 222)");
  const pageInput = page.getByRole("textbox", { name: "Current page" });
  const pageSummary = page.locator("#paged-reader-pages summary");
  const waitForPage = (number) => page.waitForFunction(
    (text) => document.querySelector("#paged-reader-pages summary")?.textContent === text,
    `${number} / 3`,
  );
  await scrollTo(1, 0.2);
  await waitForPage(1);
  await page.keyboard.press("g");
  await scrollTo(2, 0.2);
  await waitForPage(2);
  assert.equal(await pageInput.inputValue(), "2");
  const readingPageTwo = await readingPosition();
  await pageInput.press("Enter");
  assert.equal(await readingPosition(), readingPageTwo);

  await page.keyboard.press("g");
  await pageInput.fill("3");
  await scrollTo(1, 0.2);
  await waitForPage(1);
  await pageInput.press("Shift+Tab");
  await page.keyboard.press("g");
  assert.equal(await pageInput.inputValue(), "3");
  await pageInput.press("Escape");
  await pageSummary.press("Space");
  assert.equal(await pageInput.inputValue(), "1");
  await pageInput.fill("3");
  await pageInput.press("Enter");
  await waitForPage(3);

  const documentEnd = await page.locator("#typst-container-main").evaluate((scroller) => {
    scroller.scrollTop = scroller.scrollHeight;
    window.scrollTo(0, 100000);
    return {
      top: scroller.scrollTop,
      maxScroll: scroller.scrollHeight - scroller.clientHeight,
      pageBottom: [...scroller.querySelectorAll(".typst-page-inner")].at(-1).getBoundingClientRect().bottom,
      screenBottom: window.visualViewport?.height ?? innerHeight,
      outerScroll: window.scrollY,
    };
  });
  assert.equal(documentEnd.top, documentEnd.maxScroll);
  assert.equal(documentEnd.outerScroll, 0);
  assert.ok(documentEnd.pageBottom <= documentEnd.screenBottom + 1);
  assert.equal(replies.find((reply) => reply.results?.length > 1)?.results[0]?.status, "mapped");
  await open.click();
  assert.equal(await drawer.getAttribute("data-mode"), "docked");
  await choose("Second section");
  await showProof();
  assert.ok(await proof("Ambiguous proof step").isDisabled());
  assert.ok(await proof("Unmapped proof step").isDisabled());
  assert.ok(await proof("Wrong line proof step").isDisabled());
  await page.locator("#paged-reader-pages summary").click();
  await proof("Second proof step").click();
  await page.locator("#paged-reader-pages #typst-top-toolbar-end").waitFor({ state: "hidden" });
  await waitActive("Second proof step");
  const light = await assertProofVisible("Light Flow: second proof", 2);
  await capture("light");
  assert.ok(
    replies.some((reply) => reply.results?.some((result) => result.status === "ambiguous")),
  );
  assert.ok(
    replies.some((reply) => reply.results?.some((result) => result.position?.page_no === 2)),
  );

  const verifyNewerMovement = async (name, move) => {
    if (!(await drawer.isVisible())) await open.click();
    await choose("First section");
    await showProof();
    releaseReply = undefined;
    holdReply = true;
    await proof("First proof step").click();
    await expectReply();
    await move();
    const current = await readingPosition();
    assert.equal(typeof current, "number");
    releaseReply();
    await page.waitForTimeout(200);
    assert.equal(await readingPosition(), current, `the newer ${name} must retain its position`);
    releaseReply = undefined;
  };
  await verifyNewerMovement("document scroll", async () => {
    await scrollTo(3, 0.2);
    await waitForPage(3);
  });
  await verifyNewerMovement("page selection", async () => {
    await page.keyboard.press("g");
    await pageInput.fill("2");
    await pageInput.press("Enter");
    await waitForPage(2);
  });
  await verifyNewerMovement("outline selection", async () => {
    await page.getByRole("button", { name: "Open outline" }).click();
    await page.getByRole("link", { name: "End of document" }).click();
    await waitForPage(3);
  });
  await verifyNewerMovement("PDF reference", async () => {
    // Activate the renderer's actual link handler without a pointerdown on the document.
    await page.locator('.typst-page[data-page-number="2"] [onclick*="handleTypstLocation"]')
      .dispatchEvent("click");
    await waitForPage(2);
  });

  if (!(await drawer.isVisible())) await open.click();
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
  await verifyNavigator("dark", "rgb(255, 255, 255)", "rgb(23, 33, 47)");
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
  const outline = page.locator("#reader-navigation");
  const outlineTrigger = page.locator("#reader-menu");
  await page.keyboard.press("o");
  assert.equal(await outline.evaluate((dialog) => dialog.open), false);
  assert.ok(await drawer.evaluate((node) => node.contains(document.activeElement)));
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "hidden" });
  assert.ok(await open.evaluate((button) => button === document.activeElement));
  await page.keyboard.press("o");
  await page.waitForFunction(() => document.querySelector("#reader-navigation").open);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector("#reader-navigation").open);
  assert.ok(await outlineTrigger.evaluate((button) => button === document.activeElement));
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
  const narrow = await browser.newPage({ ...options, viewport: { width: 320, height: 760 } });
  await narrow.goto(new URL("/p/fixture/", origin).href);
  await narrow.locator("#reader-flow-open").waitFor();
  await narrow.locator("#paged-reader-pages summary").click();
  const narrowBounds = await narrow.locator(".reader-toolbar").evaluate((toolbar) => {
    const summary = toolbar.querySelector("summary").getBoundingClientRect();
    const menu = toolbar.querySelector("#reader-menu").getBoundingClientRect();
    const trailing = toolbar.querySelector(".reader-toolbar-trailing").getBoundingClientRect();
    const panel = toolbar.querySelector("#typst-top-toolbar-end").getBoundingClientRect();
    return [summary.left >= menu.right, summary.right <= trailing.left,
      panel.left >= 0, panel.right <= innerWidth];
  });
  assert.deepEqual(narrowBounds, [true, true, true, true]);
  const narrowPages = narrow.locator("#paged-reader-pages");
  const narrowInput = narrowPages.getByRole("textbox", { name: "Current page" });
  await narrowInput.fill("3");
  await narrowInput.press("Enter");
  assert.equal(await narrowPages.locator("summary").textContent(), "3 / 3");
  await narrowPages.locator("summary").click();
  assert.equal(await narrowInput.inputValue(), "3");
  await narrowPages.getByRole("button", { name: "Previous page" }).click();
  assert.equal(await narrowPages.locator("summary").textContent(), "2 / 3");
  await narrow.locator("#typst-container-main").evaluate((node) => { node.scrollTop = 0; });
  await narrow.waitForFunction(() =>
    document.querySelector("#paged-reader-pages summary")?.textContent === "1 / 3",
  );
  await narrow.setViewportSize({ width: 320, height: 2000 });
  await narrow.waitForFunction(() => {
    const scroller = document.querySelector("#typst-container-main");
    return scroller.scrollHeight === scroller.clientHeight;
  });
  await narrowInput.fill("3");
  await narrowInput.press("Enter");
  assert.equal(await narrowPages.locator("summary").textContent(), "3 / 3");
  await narrow.getByRole("button", { name: "Open outline" }).click();
  await narrow.getByRole("link", { name: "First section" }).click();
  assert.equal(await narrowPages.locator("summary").textContent(), "1 / 3");
  await narrow.close();
  console.log("PASS: registered document navigator shares the existing page controls, tracks jumps and scroll, and stays readable in both themes down to 320px");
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
