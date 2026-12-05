// Run against paged-flow-fixture.py with the exact engine and Reader source.
import assert from "node:assert/strict";
import { createRequire } from "node:module";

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
  let holdReply = false;
  let releaseReply;
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.routeWebSocket("**/*", (socket) => {
    const engine = socket.connectToServer();
    engine.onMessage((message) => {
      const text = typeof message === "string" ? message : message.toString("utf8");
      if (text.startsWith("paged-flow,")) {
        const reply = JSON.parse(text.slice("paged-flow,".length));
        replies.push(reply);
        if (holdReply && reply.results?.length === 1) {
          holdReply = false;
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
  const fill = (hex) =>
    page.waitForFunction(
      (value) => document.documentElement.style.getPropertyValue("--paged-accepted-fill") === value,
      hex,
    );
  const choose = async (title) => {
    await section.click();
    await page.locator("#reader-flow-section-menu").getByRole("button", { name: title }).click();
  };

  await page.goto(new URL("/p/fixture/", origin).href);
  await point(3).waitFor();
  await fill("#fff4de");
  await open.waitFor().catch((error) => {
    throw new Error(JSON.stringify({ replies, errors }), { cause: error });
  });
  await open.click();
  assert.equal(await drawer.getAttribute("data-mode"), "docked");
  await choose("Second section");
  await drawer.locator(".reader-flow-proof-toggle").click();
  assert.ok(await proof("Ambiguous proof step").isDisabled());
  assert.ok(await proof("Unmapped proof step").isDisabled());
  await proof("Second proof step").click();
  await waitActive("Second proof step");
  assert.ok(
    replies.some((reply) => reply.results?.some((result) => result.status === "ambiguous")),
  );
  assert.ok(
    replies.some((reply) => reply.results?.some((result) => result.position?.page_no === 2)),
  );

  await scrollTo(1, 0.35);
  await waitActive("First proof step");
  assert.equal(await section.textContent(), "First section");
  await choose("Second section");
  await drawer.locator(".reader-flow-proof-toggle").click();
  holdReply = true;
  await proof("Second proof step").click();
  await expectReply();
  await page.emulateMedia({ colorScheme: "dark" });
  await fill("#17212f");
  releaseReply();
  await open.waitFor();
  assert.ok(
    (await point(1).boundingBox()).y > -500,
    "delayed old-frame reply must not jump to page 2",
  );

  await page.setViewportSize({ width: 760, height: 800 });
  if (!(await drawer.isVisible())) await open.click();
  await page.waitForFunction(() => document.querySelector("#reader-flow").dataset.mode === "modal");
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);

  for (const route of ["mismatch", "absent", "stale", "unregistered"]) {
    const rejected = await browser.newPage(options);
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
    "PASS: shared Flow drawer in both themes, exact proof jumps and reverse observation across two sections, delayed frame rejection, ambiguous and unmapped targets, and registered identity rejection",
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
