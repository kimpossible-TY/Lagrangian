import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";

const engines = await import(process.env.FLOW_READER_PLAYWRIGHT_MODULE || "playwright");
const engine = process.env.ENGINE || process.env.BROWSER_ENGINE || process.argv[2] || "chromium";
assert.ok(["chromium", "webkit"].includes(engine), "ENGINE must be chromium or webkit");
const fixture = spawn(
  process.env.PYTHON || "python3",
  [fileURLToPath(new URL("./paragraph_chat_fixture.py", import.meta.url))],
  { stdio: ["ignore", "pipe", "inherit"] },
);
const lines = createInterface({ input: fixture.stdout });
const { url, token } = await new Promise((resolve, reject) => {
  lines.once("line", (line) => resolve(JSON.parse(line)));
  fixture.once("exit", (code) => reject(new Error(`Fixture exited: ${code}`)));
});
let browser;
try {
  const installedChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const executablePath = process.env.CHROME_BIN ||
    (!existsSync(engines.chromium.executablePath()) && existsSync(installedChrome) ? installedChrome : undefined);
  browser = await engines[engine].launch({
    headless: true,
    ...(engine === "chromium" && executablePath ? { executablePath } : {}),
  });
} catch (error) {
  fixture.kill("SIGTERM");
  await once(fixture, "exit");
  lines.close();
  throw error;
}
let checks = 0;
const check = (name, value) => {
  assert.ok(value, name);
  checks++;
};
const control = async (body) => {
  const response = await fetch(url + "fixture-control", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Fixture-Token": token },
    body: JSON.stringify(body),
  });
  assert.ok(response.ok);
};
const history = async () => {
  const state = await (await fetch(url + "api/state")).json();
  const response = await fetch(url + "api/chat/list", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: new URL(url).origin },
    body: JSON.stringify(state),
  });
  assert.ok(response.ok);
  return (await response.json()).conversations;
};
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 850 }, serviceWorkers: "block" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url + "?terminal=1");
  await page.waitForFunction(() => document.querySelector("#first[data-reader-key]") && document.querySelector("#reader-document").getAttribute("aria-busy") === "false");
  const select = async (text) => {
    await page.evaluate(async (text) => {
      const { logicalTextIndex, rangesFor } = await import(new URL("rendering/math/identity.js", location.href).href);
      const host = [...document.querySelectorAll("#reader-document [data-reader-key]")].find((node) => logicalTextIndex(node).text.includes(text));
      const index = logicalTextIndex(host), start = index.text.indexOf(text), ranges = rangesFor(index, start, start + text.length);
      const range = document.createRange();
      range.setStart(ranges[0].startContainer, ranges[0].startOffset);
      range.setEnd(ranges.at(-1).endContainer, ranges.at(-1).endOffset);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    }, text);
    await page.locator("#reader-chat-ask").waitFor({ state: "visible" });
    await page.waitForTimeout(120);
  };
  const openSelection = async (text) => { await select(text); await page.locator("#reader-chat-ask").click(); };
  const roots = page.locator("#reader-chat-overlay-layer .reader-chat");
  const top = () => page.locator("#second").evaluate((node) => node.getBoundingClientRect().top);
  const unchanged = async (before, name) => check(name, Math.abs((await top()) - before) < 0.5);
  const preAnchorTop = await top();
  check("No anchors before first Ask", await page.locator(".reader-chat-anchor-group").count() === 0);
  await openSelection("First paragraph");
  await unchanged(preAnchorTop, "Initial open does not reflow");
  const first = roots.first(), panel = first.locator(".reader-chat-panel"), input = first.locator("textarea"), marker = page.locator("#first .reader-chat-marker");
  await input.waitFor({ state: "visible" });
  const id = await first.getAttribute("data-conversation-id");
  await panel.evaluate((node) => { window.savedPanel = node; });
  check("Compact floating panel and orb", await panel.getAttribute("data-stage") === "compact" && await panel.getAttribute("data-layout") === "floating" && await marker.locator(".reader-chat-marker-orb").evaluate((node) => node.offsetWidth === 24 && node.offsetHeight === 24));
  const quote = first.locator(".reader-chat-quote-toggle");
  await quote.click();
  check("Quote expands", await quote.getAttribute("aria-expanded") === "true" && await quote.evaluate((node) => getComputedStyle(node).whiteSpace === "pre-wrap"));
  await quote.click();
  check("Quote collapses", await quote.getAttribute("aria-expanded") === "false");
  await first.locator(".reader-chat-source").click();
  check("Source remains available", await panel.isVisible());
  await first.locator(".reader-chat-settings-open").click();
  await page.locator("dialog.reader-chat-settings").getByRole("button", { name: "Close ChatGPT settings" }).click();
  check("Settings restores focus", await first.locator(".reader-chat-settings-open").evaluate((node) => node === document.activeElement));
  const quick = first.locator(".reader-chat-quick-action");
  await first.locator("select option[value='fixture-model']").waitFor({ state: "attached" });
  check("Bespoke icons", await quick.count() === 2 && await quick.locator("svg[stroke-width='1.6']").count() === 2);
  await input.fill("unsent draft");
  check("Draft disables quick actions", await quick.nth(0).isDisabled() && await quick.nth(1).isDisabled());
  await input.fill("");
  let before = preAnchorTop;
  const initial = await panel.boundingBox(), handle = first.locator(".reader-chat-drag-handle"), h = await handle.boundingBox();
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down(); await page.mouse.move(h.x + h.width / 2 - 90, h.y + h.height / 2 + 90, { steps: 5 }); await page.mouse.up();
  const moved = await panel.boundingBox();
  check("Drag moves within viewport", Math.abs(moved.x - initial.x) + Math.abs(moved.y - initial.y) > 10 && moved.x >= 11 && moved.y >= 11 && moved.x + moved.width <= 1269 && moved.y + moved.height <= 839);
  await unchanged(before, "Drag does not reflow");
  await handle.dblclick();
  await page.waitForTimeout(100);
  const reset = await panel.boundingBox();
  check("Double click resets placement", Math.abs(reset.x - initial.x) < 2 && Math.abs(reset.y - initial.y) < 2);
  await quick.nth(0).click();
  await page.waitForFunction(() => document.querySelector("#reader-chat-overlay-layer .reader-chat-panel")?.dataset.stage === "expanded");
  await page.waitForFunction(() => document.querySelector("#reader-chat-overlay-layer .reader-chat-status")?.dataset.state === "completed");
  await control({ mode: "markdown" });
  await input.fill("Format the boundary term");
  await first.locator("button[type=submit]").click();
  await page.waitForFunction(() => document.querySelector("#reader-chat-overlay-layer .reader-chat-status")?.dataset.state === "completed");
  const answer = first.locator('.reader-chat-message[data-role="assistant"]').last();
  await answer.locator('.reader-chat-math[data-typeset="true"]').first().waitFor();
  check("Assistant Markdown and math render safely", await answer.locator("strong").count() > 0 && await answer.locator("mjx-container").count() >= 2 && await answer.locator("img,script,iframe,a[href^='javascript:']").count() === 0 && (await answer.locator("pre code").textContent()).includes("<script>"));
  await control({ mode: "success" });
  check("Morph preserves panel", await panel.evaluate((node) => node === window.savedPanel));
  await unchanged(before, "Morph does not reflow");
  check("Expanded transcript scrolls inside the panel", await panel.evaluate((node) => {
    const messages = node.querySelector(".reader-chat-messages"), filler = document.createElement("div");
    filler.style.height = "1200px"; messages.append(filler); messages.scrollTop = messages.scrollHeight;
    const box = node.getBoundingClientRect(), composer = node.querySelector(".reader-chat-composer").getBoundingClientRect();
    const valid = messages.scrollTop > 0 && composer.bottom <= box.bottom + 1 && getComputedStyle(messages).overscrollBehaviorY === "contain";
    filler.remove(); return valid;
  }));
  check("Explain exact prompt", (await history()).find((record) => record.conversation_id === id).thread.some((m) => m.role === "user" && m.text === "이 구절과 수식의 의미와 전개 과정을 자세히 설명해 주세요."));
  await quick.nth(1).click();
  await page.waitForFunction(() => document.querySelector("#reader-chat-overlay-layer .reader-chat-status")?.dataset.state === "completed" && document.querySelectorAll("#reader-chat-overlay-layer .reader-chat-message[data-role='user']").length >= 2);
  await quick.nth(1).waitFor({ state: "visible" });
  await page.waitForFunction(() => { const button = document.querySelector("[data-quick-prompt=omit]"); return button && !button.disabled; });
  check("Omit exact prompt", (await history()).find((record) => record.conversation_id === id).thread.some((m) => m.role === "user" && m.text === "이 부분을 삭제하거나 생략해도 전체 논리와 전개에 문제가 없는지 검토해 주세요."));
  await control({ mode: "stall" });
  await input.fill("Interrupt this response");
  await first.locator("button[type=submit]").click();
  const interrupt = first.getByRole("button", { name: "Interrupt", exact: true });
  await interrupt.waitFor({ state: "visible" });
  await first.locator("button[type=submit]").evaluate((button) => button.click());
  check("Streaming prevents duplicate sends", (await history()).find((r) => r.conversation_id === id).thread.filter((m) => m.role === "user" && m.text === "Interrupt this response").length === 1);
  await interrupt.click();
  await page.waitForFunction(() => document.querySelector("#reader-chat-overlay-layer .reader-chat-status")?.dataset.state === "interrupted");
  check("Interrupted send preserves draft", await input.inputValue() === "Interrupt this response");
  await control({ mode: "success" });
  let lostAckSends = 0;
  await page.route("**/api/chat/send", async (route) => {
    lostAckSends++;
    const accepted = await route.fetch(), payload = route.request().postDataJSON();
    assert.ok(accepted.ok());
    const deadline = Date.now() + 5000;
    while (!(await history()).find((r) => r.conversation_id === payload.conversationID && r.status === "completed" && r.thread.some((m) => m.id === payload.messageID))) {
      assert.ok(Date.now() < deadline);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"Fixture lost acknowledgment"}' });
  });
  await input.fill("Lost acknowledgment question");
  await first.locator("button[type=submit]").click();
  await page.waitForFunction(() => document.querySelector("#reader-chat-overlay-layer textarea")?.value === "" && document.querySelector("#reader-chat-overlay-layer .reader-chat-status")?.dataset.state === "completed");
  await first.locator("button[type=submit]").evaluate((button) => button.click());
  check("Lost acknowledgment reconciles without duplicate send", lostAckSends === 1 && (await history()).find((r) => r.conversation_id === id).thread.filter((m) => m.role === "user" && m.text === "Lost acknowledgment question").length === 1);
  await page.unroute("**/api/chat/send");
  await first.getByRole("button", { name: "대화 접기" }).click();
  await unchanged(before, "Close does not reflow");
  check("Close returns focus", await marker.evaluate((node) => node === document.activeElement));
  before = await top(); await marker.click(); await unchanged(before, "Open does not reflow");
  await input.fill("Draft survives resizing");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.querySelector("#reader-chat-overlay-layer .reader-chat-panel:not([hidden])")?.dataset.layout === "sheet");
  check("Detached sheet geometry", await panel.evaluate((node) => { const b = node.getBoundingClientRect(); return Math.abs(b.left - 12) < 1 && Math.abs(b.right - (innerWidth - 12)) < 1 && Math.abs(b.bottom - (innerHeight - 12)) < 1; }));
  check("Resize preserves draft and panel", await input.inputValue() === "Draft survives resizing" && await panel.evaluate((node) => node === window.savedPanel));
  before = await top(); await page.keyboard.press("Escape"); await unchanged(before, "Narrow close does not reflow");
  check("Escape returns to own orb", await marker.evaluate((node) => node === document.activeElement));
  before = await top(); await marker.click(); await unchanged(before, "Narrow open does not reflow");
  await first.getByRole("button", { name: "대화 접기" }).click();
  const equationTop = () => page.locator("#equation").evaluate((node) => node.getBoundingClientRect().top);
  const narrowBefore = await equationTop();
  await openSelection("second independent");
  check("Narrow initial open does not reflow subsequent equation", Math.abs((await equationTop()) - narrowBefore) < 0.5);
  const second = roots.last(); await second.locator("textarea").waitFor({ state: "visible" });
  const secondPanel = second.locator(".reader-chat-panel");
  check("Narrow new conversation begins compact", await secondPanel.getAttribute("data-stage") === "compact");
  await secondPanel.evaluate((node) => { window.savedSheet = node; });
  before = await top();
  await second.locator(".reader-chat-quick-action").first().click();
  await page.waitForFunction(() => document.querySelectorAll("#reader-chat-overlay-layer .reader-chat-panel")[1]?.dataset.stage === "expanded");
  await page.waitForFunction(() => { const button = document.querySelectorAll("[data-quick-prompt=explain]")[1]; return button && !button.disabled; });
  await unchanged(before, "Narrow morph does not reflow");
  check("Narrow morph does not reflow subsequent equation", Math.abs((await equationTop()) - narrowBefore) < 0.5);
  await page.evaluate(() => {
    window.originalVisualViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
    window.fakeVisualViewport = new EventTarget();
    Object.assign(window.fakeVisualViewport, { height: 500, offsetTop: 40 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: window.fakeVisualViewport });
    window.visualViewport.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
  });
  await page.waitForTimeout(150);
  check("Visual viewport lifts sheet above keyboard", await secondPanel.evaluate((node) => {
    const style = getComputedStyle(node), root = style;
    return parseFloat(root.getPropertyValue("--reader-chat-vvh")) === 500 && parseFloat(root.getPropertyValue("--reader-chat-kb-inset")) === 304 && parseFloat(style.bottom) >= 316;
  }));
  await page.evaluate(() => {
    if (window.originalVisualViewport) Object.defineProperty(window, "visualViewport", window.originalVisualViewport);
    else delete window.visualViewport;
    window.dispatchEvent(new Event("resize"));
  });
  check("Narrow morph preserves panel", await secondPanel.evaluate((node) => node === window.savedSheet));
  await marker.evaluate((node) => node.click());
  await page.waitForFunction(() => document.querySelectorAll("#reader-chat-overlay-layer .reader-chat-panel:not([hidden])").length === 1 && document.querySelector("#first .reader-chat-marker").getAttribute("aria-expanded") === "true");
  check("Only one sheet remains open", await page.locator("#reader-chat-overlay-layer .reader-chat-panel:not([hidden])").count() === 1 && await panel.isVisible());
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.waitForFunction(() => document.querySelector("#reader-chat-overlay-layer .reader-chat-panel:not([hidden])")?.dataset.layout === "floating");
  check("Wide continuity", await input.inputValue() === "Draft survives resizing" && await panel.evaluate((node) => node === window.savedPanel));
  await page.locator("#second .reader-chat-marker").click();
  await input.focus();
  check("Focused panel rises within stacking band", await page.evaluate(() => {
    const panels = [...document.querySelectorAll("#reader-chat-overlay-layer .reader-chat-panel:not([hidden])")];
    const z = panels.map((node) => Number(getComputedStyle(node).zIndex));
    return z.length === 2 && z.every((value) => value >= 90 && value <= 115) && z[0] > z[1];
  }));
  await page.evaluate(() => { const spacer = document.createElement("div"); spacer.id = "fixture-spacer"; spacer.style.height = "1800px"; document.body.append(spacer); window.scrollTo(0, 1200); });
  await page.waitForTimeout(150);
  check("Source orb is offscreen", await marker.evaluate((node) => node.getBoundingClientRect().bottom < 0));
  await first.locator(".reader-chat-source").click();
  await page.waitForFunction(() => { const b = document.querySelector("#first").getBoundingClientRect(); return b.bottom > 0 && b.top < innerHeight; });
  check("Source jump preserves open panel and draft", await panel.isVisible() && await input.inputValue() === "Draft survives resizing");
  await page.evaluate(() => document.querySelector("#fixture-spacer").remove());
  await first.getByRole("button", { name: "대화 접기" }).click();
  await second.locator("textarea").fill("An unsent durable draft");
  await page.waitForTimeout(600); await page.reload();
  await page.locator("#second .reader-chat-marker").click();
  check("Draft restored on reload", await roots.last().locator("textarea").inputValue() === "An unsent durable draft");
  await control({ draftsUnavailable: true });
  await roots.last().locator("textarea").fill("Recover this failed autosave 🧮");
  await page.waitForFunction(() => [...document.querySelectorAll("#reader-chat-overlay-layer .reader-chat-status")].some((node) => node.dataset.state === "request-failed"));
  await page.reload(); await page.locator("#second .reader-chat-marker").click();
  const recovered = roots.last();
  await recovered.locator(".reader-chat-draft-recovery").waitFor({ state: "visible" });
  check("Failed autosave recovers without overwriting host draft", await recovered.locator("textarea").inputValue() === "Recover this failed autosave 🧮" && await recovered.locator(".reader-chat-draft-recovery pre").textContent() === "An unsent durable draft");
  await page.setViewportSize({ width: 390, height: 280 });
  await recovered.locator(".reader-chat-draft-recovery pre").evaluate((node) => { node.textContent = "Long recovered draft ".repeat(300); });
  check("Recovered text has bounded scrolling", await recovered.locator(".reader-chat-draft-recovery pre").evaluate((node) => node.scrollHeight > node.clientHeight && getComputedStyle(node).overflowY === "auto"));
  for (const selector of [".reader-chat-draft-recovery pre", ".reader-chat-draft-recovery button:first-of-type", ".reader-chat-draft-recovery button:last-of-type", "textarea", "button[type=submit]"]) {
    const element = recovered.locator(selector).first();
    await element.scrollIntoViewIfNeeded();
    check(`Short viewport reaches ${selector}`, await element.evaluate((node) => {
      const b = node.getBoundingClientRect(), panel = node.closest(".reader-chat-panel").getBoundingClientRect();
      return b.top >= Math.max(0, panel.top) - 1 && b.bottom <= Math.min(innerHeight, panel.bottom) + 1;
    }));
  }
  await page.setViewportSize({ width: 1280, height: 850 });
  await control({ draftsUnavailable: false });
  await recovered.getByRole("button", { name: "복구한 초안 저장" }).click();
  await recovered.locator(".reader-chat-draft-recovery").waitFor({ state: "hidden" });
  await page.evaluate(() => {
    window.originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("reader_chat_draft_v1_")) throw new Error("Fixture storage unavailable");
      return window.originalSetItem.call(this, key, value);
    };
  });
  await page.route("**/api/chat/draft", (route) => route.fulfill({ status: 503, body: "{}" }));
  await recovered.locator("textarea").fill("Volatile edit while storage is unavailable");
  check("Storage failure warns before unload", await recovered.locator(".reader-chat-draft-warning").isVisible() && await page.evaluate(() => { const event = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; }));
  await page.unroute("**/api/chat/draft");
  await page.evaluate(() => { Storage.prototype.setItem = window.originalSetItem; });
  await recovered.locator("textarea").fill("Failed stream draft");
  await page.waitForTimeout(600);
  await control({ mode: "disconnect" });
  await recovered.locator("button[type=submit]").click();
  await page.waitForFunction(() => [...document.querySelectorAll("#reader-chat-overlay-layer .reader-chat-status")].some((node) => node.dataset.state === "failed"));
  check("Failed stream preserves draft and partial response", await recovered.locator("textarea").inputValue() === "Failed stream draft" && (await recovered.locator('.reader-chat-message[data-status="failed"] .reader-chat-content').textContent()).includes("Incomplete"));
  await control({ mode: "success" });
  await recovered.getByRole("button", { name: "대화 접기" }).click();
  const equationText = await page.evaluate(async () => (await import(new URL("rendering/math/identity.js", location.href).href)).logicalTextIndex(document.querySelector("#equation")).text);
  await openSelection(equationText);
  await page.locator("#equation > .reader-chat-anchor-group").waitFor({ state: "attached" });
  check("Equation number and anchor row", await page.locator("#equation").evaluate((node) => { const group = node.querySelector(".reader-chat-anchor-group"), style = getComputedStyle(group); return style.gridRowStart === "1" && style.gridColumnStart === "3" && node.querySelector(".flow-equation-number").textContent === "(1)"; }));
  await control({ revision: "fixture-updated" }); await page.reload(); await page.locator("#first .reader-chat-marker").click();
  check("Revision requires reselection and preserves draft", (await roots.first().locator(".reader-chat-status").textContent()).includes("다시 선택") && await roots.first().locator("textarea").inputValue() === "Draft survives resizing");
  await roots.first().getByRole("button", { name: "대화 접기" }).click(); await openSelection("First paragraph");
  await roots.first().locator("button[type=submit]:enabled").waitFor();
  check("Reselection retains draft", await roots.first().locator("textarea").inputValue() === "Draft survives resizing");
  await control({ delete: true }); await page.reload();
  await page.locator(".reader-chat-unresolved .reader-chat-summary").click();
  check("Unresolved history remains accessible", (await page.locator(".reader-chat-unresolved").textContent()).includes("문단 위치를 확인하지 못했습니다"));
  check("No page errors", errors.length === 0);
  console.log(JSON.stringify({ checks, errors }));
  await context.close();
} finally {
  await browser.close(); fixture.kill("SIGTERM"); await once(fixture, "exit"); lines.close();
}
