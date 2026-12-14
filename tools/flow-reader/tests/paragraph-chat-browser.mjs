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
  const top = () => page.locator("#second").evaluate((node) => node.getBoundingClientRect().top + window.scrollY);
  const unchanged = async (before, name) => check(name, Math.abs((await top()) - before) < 0.5);
  check("No anchors before first Ask", await page.locator(".reader-chat-anchor-group").count() === 0);
  await openSelection("First paragraph");
  const first = roots.first(), panel = first.locator(".reader-chat-panel"), input = first.locator("textarea"), marker = page.locator("#first .reader-chat-marker");
  let before;
  await input.waitFor({ state: "visible" });
  check("Ask opens with panel focus without textarea focus", await panel.evaluate((node) => node.tabIndex === -1 && node.contains(document.activeElement) && document.activeElement !== node.querySelector("textarea")));
  const scrollBefore = await page.evaluate(() => scrollY);
  await page.keyboard.press("Escape");
  check("Empty Escape removes the panel, marker and empty anchor group", await panel.isHidden() && await marker.count() === 0 && await page.locator("#first .reader-chat-anchor-group").count() === 0);
  check("Empty Escape focuses a connected fallback", await page.evaluate(() => {
    const active = document.activeElement;
    const fallbacks = [document.querySelector("#reader-menu"), document.querySelector(".reader-skip"), document.body];
    return fallbacks.includes(active) && active.isConnected;
  }));
  check("Empty Escape does not scroll", await page.evaluate((position) => scrollY === position, scrollBefore));
  await openSelection("First paragraph");
  await panel.waitFor({ state: "visible" });
  const emptyCloseScroll = await page.evaluate(() => scrollY);
  await first.getByRole("button", { name: "대화 접기" }).click();
  check("Empty close removes the panel, marker and empty anchor group", await first.count() === 0 && await marker.count() === 0 && await page.locator("#first .reader-chat-anchor-group").count() === 0);
  check("Empty close focuses a connected fallback without scrolling", await page.evaluate((position) => {
    const active = document.activeElement;
    const fallbacks = [document.querySelector("#reader-menu"), document.querySelector(".reader-skip"), document.body];
    return fallbacks.includes(active) && active.isConnected && scrollY === position;
  }, emptyCloseScroll));
  check("Empty Escape and close leave no host history", (await history()).length === 0);
  // A bare open stays transient when the page reloads without a send or draft.
  await openSelection("First paragraph");
  await panel.waitFor({ state: "visible" });
  await page.reload();
  await page.waitForFunction(() => document.querySelector("#first[data-reader-key]") && document.querySelector("#reader-document").getAttribute("aria-busy") === "false");
  check("Reload without send or draft leaves no conversation", (await history()).length === 0 && await marker.count() === 0 && await page.locator("#first .reader-chat-anchor-group").count() === 0);
  // Open again and keep a real draft so the orb and collapse checks have content.
  await openSelection("First paragraph");
  await input.waitFor({ state: "visible" });
  const firstDraft = page.waitForResponse((response) =>
    response.url().endsWith("/api/chat/draft") && response.request().method() === "POST" &&
    response.ok() && response.request().postDataJSON()?.draft === "First paragraph draft");
  await input.fill("First paragraph draft");
  await firstDraft;
  await page.keyboard.press("Escape");
  check("Non-empty Escape collapses to its own orb", await panel.isHidden() && await marker.evaluate((node) => node === document.activeElement));
  await marker.click();
  await marker.locator(".reader-chat-marker-icon").evaluate((img) => img.decode());
  check("ChatGPT identity loads inside the orb", await marker.locator(".reader-chat-marker-orb .reader-chat-marker-icon").evaluate((img) => img.naturalWidth > 0 && img.alt === "" && img.src.endsWith("chatgpt.ico") && img.offsetWidth === 15 && img.offsetHeight === 15));
  const firstMarkerFits = () => marker.evaluate((node) => {
    const box = node.getBoundingClientRect(), next = document.querySelector("#second").getBoundingClientRect();
    const paragraph = document.querySelector("#first").getBoundingClientRect();
    return box.width >= 44 && box.height >= 44 && box.bottom <= next.top + 0.5 && box.right <= paragraph.right + 0.5;
  });
  check("First orb fits before the next paragraph", await firstMarkerFits());
  await page.locator("#first").evaluate((node) => { node.style.width = "44px"; });
  check("First orb wraps without overlap or clipping", await firstMarkerFits() && await marker.evaluate((node) => {
    const range = document.createRange();
    const text = document.querySelector("#first").firstChild;
    range.selectNodeContents(text);
    return node.getBoundingClientRect().top >= range.getBoundingClientRect().bottom - 0.5;
  }));
  await page.locator("#first").evaluate((node) => { node.style.removeProperty("width"); });
  check("Panel is fixed outside the document", await panel.evaluate((node) => getComputedStyle(node).position === "fixed" && !!node.closest("#reader-chat-overlay-layer") && !node.closest("#reader-document")));
  check("Header buttons have disjoint 44px targets", await first.locator(".reader-chat-heading-actions button:visible").evaluateAll((nodes) => {
    const boxes = nodes.map((node) => node.getBoundingClientRect()).sort((a, b) => a.left - b.left);
    return boxes.length > 1 && boxes.every((box, index) => box.width >= 44 && box.height >= 44 && (!index || boxes[index - 1].right <= box.left + 0.5));
  }));
  let id = await first.getAttribute("data-conversation-id");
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
  const unsentSaved = page.waitForResponse((response) =>
    response.url().endsWith("/api/chat/draft") && response.request().method() === "POST" &&
    response.ok() && response.request().postDataJSON()?.draft === "unsent draft");
  await input.fill("unsent draft");
  await unsentSaved;
  check("Draft disables quick actions", await quick.nth(0).isDisabled() && await quick.nth(1).isDisabled());
  await quick.nth(0).hover();
  check("Disabled quick-action tooltip stays hidden", await quick.nth(0).evaluate((node) => getComputedStyle(node, "::after").visibility === "hidden"));
  // Clearing the only draft leaves an empty conversation, so close discards it
  // and asks the host to delete the persisted row instead of resurrecting it.
  const clearedDraft = page.waitForResponse((response) =>
    response.url().endsWith("/api/chat/draft") && response.request().method() === "POST" &&
    response.ok() && response.request().postDataJSON()?.draft === "");
  const clearedScroll = await page.evaluate(() => scrollY);
  await input.fill("");
  await first.getByRole("button", { name: "대화 접기" }).click();
  await clearedDraft;
  check("Cleared-draft close does not scroll", await page.evaluate((position) => scrollY === position, clearedScroll));
  check("Cleared-draft close removes the marker and empty anchor group", await marker.count() === 0 && await page.locator("#first .reader-chat-anchor-group").count() === 0);
  check("Cleared-draft close focuses a connected fallback", await page.evaluate(() => {
    const active = document.activeElement;
    const fallbacks = [document.querySelector("#reader-menu"), document.querySelector(".reader-skip"), document.body];
    return fallbacks.includes(active) && active.isConnected;
  }));
  await page.reload();
  await page.waitForFunction(() => document.querySelector("#first[data-reader-key]") && document.querySelector("#reader-document").getAttribute("aria-busy") === "false");
  check("Cleared draft does not resurrect after reload", (await history()).length === 0 && await marker.count() === 0 && await page.locator("#first .reader-chat-anchor-group").count() === 0);
  // Re-open through Ask with content before exercising collapse and orb checks.
  await openSelection("First paragraph");
  await panel.waitFor({ state: "visible" });
  await page.waitForFunction(() => document.querySelectorAll("#reader-chat-overlay-layer .reader-chat").length === 1);
  id = await first.getAttribute("data-conversation-id");
  await panel.evaluate((node) => { window.savedPanel = node; });
  const compactDraft = page.waitForResponse((response) =>
    response.url().endsWith("/api/chat/draft") && response.request().method() === "POST" &&
    response.ok() && response.request().postDataJSON()?.draft === "Compact draft");
  await input.fill("Compact draft");
  await compactDraft;
  before = await top();
  await first.getByRole("button", { name: "대화 접기" }).click();
  await unchanged(before, "Compact close does not reflow");
  await marker.click();
  await unchanged(before, "Compact open does not reflow");
  await input.fill("");
  const initial = await panel.boundingBox(), handle = first.locator(".reader-chat-drag-handle"), h = await handle.boundingBox();
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down(); await page.mouse.move(h.x + h.width / 2 - 90, h.y + h.height / 2 + 90, { steps: 5 }); await page.mouse.up();
  const moved = await panel.boundingBox();
  check("Drag moves within viewport", Math.abs(moved.x - initial.x) + Math.abs(moved.y - initial.y) > 10 && moved.x >= 11 && moved.y >= 11 && moved.x + moved.width <= 1269 && moved.y + moved.height <= 839);
  await unchanged(before, "Drag does not reflow");
  await handle.dblclick();
  await page.waitForTimeout(100);
  const reset = await panel.boundingBox();
  await unchanged(before, "Reset does not reflow");
  check("Double click resets placement", Math.abs(reset.x - initial.x) < 2 && Math.abs(reset.y - initial.y) < 2);
  await page.waitForFunction(() => { const button = document.querySelector("[data-quick-prompt=explain]"); return button && !button.disabled; });
  await quick.nth(0).click();
  check("Quick-study send retains focus in panel", await quick.nth(0).isDisabled() && await panel.evaluate((node) => node.contains(document.activeElement) && document.activeElement !== node.querySelector("textarea")));
  await page.keyboard.press("Escape");
  check("Escape after quick-study returns focus to own orb", await panel.isHidden() && await marker.evaluate((node) => node === document.activeElement));
  await marker.click();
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
  const sendButton = first.locator("button[type=submit]");
  const stopButton = first.getByRole("button", { name: "생성 중단", exact: true });
  // Multiple historical turns make the transcript scrollable before sending.
  const awayFromBottom = async (root) => root.locator(".reader-chat-messages").evaluate((node) => {
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 }));
    node.scrollTop = 0; node.dispatchEvent(new Event("scroll"));
  });
  const assertFollowing = async (root, target, name) => {
    // Math attachment notifies ResizeObserver on the next layout frame.
    await target.evaluate((node) => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const scroll = await root.locator(".reader-chat-messages").evaluate((node) => {
      const button = node.parentNode.querySelector(".reader-chat-scroll-bottom");
      return { gap: node.scrollHeight - node.scrollTop - node.clientHeight, hidden: button.hidden, unread: button.dataset.unread };
    });
    const bounds = await target.evaluate((node) => {
      const box = node.getBoundingClientRect(), scroller = node.closest(".reader-chat-messages").getBoundingClientRect();
      return { bottom: box.bottom, top: scroller.top, viewportBottom: scroller.bottom };
    });
    check(`${name}: ${JSON.stringify({ scroll, bounds })}`, scroll.gap <= 24 && scroll.hidden && scroll.unread === "false" && bounds.bottom <= bounds.viewportBottom + 1 && bounds.bottom > bounds.top);
  };
  await awayFromBottom(first);
  await control({ mode: "stall-connecting" });
  await input.fill("Wait for a connection"); await sendButton.click();
  await first.locator('.reader-chat-message-state[data-streaming="true"]').filter({ hasText: "연결 중" }).waitFor();
  const connecting = first.locator('.reader-chat-message[data-role="assistant"]').last();
  await assertFollowing(first, connecting.locator(".reader-chat-skeleton"), "Desktop send immediately reveals connecting skeleton without unread navigation");
  check("Connecting pill breathes with two skeleton bars", await connecting.locator(".reader-chat-skeleton > span").count() === 2 && await connecting.locator(".reader-chat-state-dot").evaluate((node) => getComputedStyle(node).animationName === "reader-chat-breathe"));
  check("Streaming status is sr-only and Stop occupies the send slot", await sendButton.isHidden() && await stopButton.isVisible() && await stopButton.locator(".reader-chat-interrupt-orb").count() === 1 && await first.locator(".reader-chat-status").evaluate((node) => node.getAttribute("aria-live") === "polite" && getComputedStyle(node).clipPath === "inset(50%)" && node.getBoundingClientRect().height === 1));
  await stopButton.click();
  await page.waitForFunction(() => document.querySelector("#reader-chat-overlay-layer .reader-chat-status")?.dataset.state === "interrupted");
  check("Interruption restores send and visible notice", await sendButton.isVisible() && await stopButton.isHidden() && await first.locator(".reader-chat-status").evaluate((node) => getComputedStyle(node).clipPath === "none" && node.getBoundingClientRect().height > 1));
  await awayFromBottom(first);
  await control({ mode: "stall-math" });
  await input.fill("Stream live equations"); await sendButton.click();
  const live = first.locator('.reader-chat-message[data-role="assistant"]').last();
  await live.locator("mjx-container").nth(1).waitFor();
  await assertFollowing(first, live.locator(".reader-chat-content"), "Desktop streaming math follows immediately after another send");
  check("Closed math typesets before completion and trailing math stays literal", await stopButton.isVisible() && await live.getAttribute("data-status") === "streaming" && (await live.locator(".reader-chat-content").textContent()).includes("$\\sum_{k=1}^n"));
  const messages = first.locator(".reader-chat-messages"), bottomButton = first.getByRole("button", { name: "맨 아래로 이동" });
  await live.evaluate((node) => { const filler = document.createElement("div"); filler.className = "fixture-scroll-filler"; filler.style.height = "1200px"; node.append(filler); });
  await messages.hover(); await page.mouse.wheel(0, -10000);
  await page.waitForFunction(() => document.querySelector(".reader-chat-messages").scrollTop <= 1);
  await bottomButton.waitFor({ state: "visible" });
  const priorScroll = await messages.evaluate((node) => node.scrollTop);
  await live.locator(".fixture-scroll-filler").evaluate((node) => { node.style.height = "1400px"; });
  await page.waitForFunction(() => document.querySelector(".reader-chat-scroll-bottom")?.dataset.unread === "true");
  check("Streaming growth preserves older-text scroll", await messages.evaluate((node) => node.scrollTop) === priorScroll);
  await bottomButton.click();
  await page.waitForFunction(() => { const messages = document.querySelector(".reader-chat-messages"), button = document.querySelector(".reader-chat-scroll-bottom"); return messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 24 && button.hidden && button.dataset.unread === "false"; });
  check("Bottom control returns transcript to latest content", await bottomButton.isHidden());
  await page.emulateMedia({ reducedMotion: "reduce" });
  await messages.hover(); await page.mouse.wheel(0, -10000);
  await page.waitForFunction(() => document.querySelector(".reader-chat-messages").scrollTop <= 1);
  await bottomButton.click();
  check("Reduced motion scrolls immediately", await messages.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight <= 24));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await live.locator(".fixture-scroll-filler").evaluate((node) => node.remove());
  await stopButton.click();
  await page.waitForFunction(() => document.querySelector("#reader-chat-overlay-layer .reader-chat-status")?.dataset.state === "interrupted");
  const desktopMetric = await live.locator(".reader-chat-math").first().getAttribute("data-metric-key");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction((metric) => {
    const partial = document.querySelector('#reader-chat-overlay-layer .reader-chat-message[data-status="interrupted"]:last-child');
    const maths = partial?.querySelectorAll(".reader-chat-math");
    return maths?.length === 2 && [...maths].every((node) =>
      node.dataset.metricKey !== metric && node.dataset.typeset === "true" && node.querySelector("mjx-container"));
  }, desktopMetric);
  check("Interrupted partial math re-typesets after mobile resize and keeps unfinished TeX literal",
    await live.locator("mjx-container").count() === 2 &&
    (await live.locator(".reader-chat-content").textContent()).includes("$\\sum_{k=1}^n"));
  await page.setViewportSize({ width: 1280, height: 850 });
  await live.locator("mjx-container").nth(1).waitFor();
  await control({ mode: "stall" });
  await input.fill("Interrupt this response");
  await first.locator("button[type=submit]").click();
  const interrupt = first.getByRole("button", { name: "생성 중단", exact: true });
  await interrupt.waitFor({ state: "visible" });
  check("Send hides during streaming", await first.locator("button[type=submit]").isHidden());
  await first.locator("button[type=submit]").evaluate((button) => button.click());
  check("Streaming prevents duplicate sends", (await history()).find((r) => r.conversation_id === id).thread.filter((m) => m.role === "user" && m.text === "Interrupt this response").length === 1);
  await interrupt.click();
  await page.waitForFunction(() => document.querySelector("#reader-chat-overlay-layer .reader-chat-status")?.dataset.state === "interrupted");
  check("Send returns after interruption", await first.locator("button[type=submit]").isVisible());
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
  const lostAckResponse = page.waitForResponse((res) => res.url().endsWith("/api/chat/send") && res.status() === 503);
  await first.locator("button[type=submit]").click();
  await lostAckResponse;
  await page.waitForFunction(() => document.querySelector("#reader-chat-overlay-layer textarea")?.value === "" && document.querySelector("#reader-chat-overlay-layer .reader-chat-status")?.dataset.state === "completed");
  await first.locator("button[type=submit]").evaluate((button) => button.click());
  check("Lost acknowledgment reconciles without duplicate send", lostAckSends === 1 && (await history()).find((r) => r.conversation_id === id).thread.filter((m) => m.role === "user" && m.text === "Lost acknowledgment question").length === 1);
  await page.unroute("**/api/chat/send");
  await page.route("**/api/chat/send", (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"Rejected"}' }));
  await input.fill("Rejected send retains this draft");
  const rejectedResponse = page.waitForResponse((res) => res.url().endsWith("/api/chat/send") && res.status() === 503);
  await first.locator("button[type=submit]").click();
  await rejectedResponse;
  await first.locator('.reader-chat-status[data-state="request-failed"]').waitFor();
  check("Rejected send preserves draft and records no message", await input.inputValue() === "Rejected send retains this draft" && !(await history()).find((r) => r.conversation_id === id).thread.some((m) => m.role === "user" && m.text === "Rejected send retains this draft"));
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
  const equationTop = () => page.locator("#equation").evaluate((node) => node.getBoundingClientRect().top + window.scrollY);
  await openSelection("second independent");
  const second = roots.last(); await second.locator("textarea").waitFor({ state: "visible" });
  await page.locator("#second .reader-chat-marker").waitFor({ state: "visible" });
  const secondDraft = page.waitForResponse((response) =>
    response.url().endsWith("/api/chat/draft") && response.request().method() === "POST" &&
    response.ok() && response.request().postDataJSON()?.draft === "Second passage draft");
  await second.locator("textarea").fill("Second passage draft");
  await secondDraft;
  const narrowBefore = await equationTop();
  await second.getByRole("button", { name: "대화 접기" }).click();
  check("Narrow compact close does not reflow equation", Math.abs((await equationTop()) - narrowBefore) < 0.5);
  await page.locator("#second .reader-chat-marker").click();
  check("Narrow compact open does not reflow equation", Math.abs((await equationTop()) - narrowBefore) < 0.5);
  await second.locator("textarea").fill("");
  check("Mobile sheet hides drag handle", await second.locator(".reader-chat-drag-handle").isHidden());
  check("Mobile Luna model label fits", await second.locator(".reader-chat-model").evaluate((select) => {
    const style = getComputedStyle(select);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    context.font = style.font;
    const available = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return select.selectedOptions[0]?.textContent === "GPT-6 Luna · xhigh" && context.measureText(select.selectedOptions[0].textContent).width <= available;
  }));
  check("Mobile composer controls do not overlap", await second.locator(".reader-chat-composer-actions").evaluate((row) => {
    const controls = [...row.querySelectorAll("select, .reader-chat-quick-action, .reader-chat-send")];
    const boxes = controls.map((node) => node.getBoundingClientRect());
    const bounds = row.getBoundingClientRect();
    return boxes.length === 4 && boxes.every((box, index) => box.width > 0 && box.left >= bounds.left - 0.5 && box.right <= bounds.right + 0.5 && (!index || boxes[index - 1].right <= box.left + 0.5));
  }));
  const secondPanel = second.locator(".reader-chat-panel");
  check("Narrow new conversation begins compact", await secondPanel.getAttribute("data-stage") === "compact");
  await secondPanel.evaluate((node) => { window.savedSheet = node; });
  before = await top();
  await second.locator(".reader-chat-quick-action").first().click();
  await page.waitForFunction(() => document.querySelectorAll("#reader-chat-overlay-layer .reader-chat-panel")[1]?.dataset.stage === "expanded");
  await page.waitForFunction(() => { const button = document.querySelectorAll("[data-quick-prompt=explain]")[1]; return button && !button.disabled; });
  await unchanged(before, "Narrow morph does not reflow");
  check("Narrow morph does not reflow subsequent equation", Math.abs((await equationTop()) - narrowBefore) < 0.5);
  for (const mode of ["stall-connecting", "stall-math"]) {
    const mobileInput = second.locator("textarea");
    await mobileInput.fill("");
    await awayFromBottom(second);
    await control({ mode });
    // Quick study and composer send both reset an older transcript's position.
    if (mode === "stall-connecting") await second.locator(".reader-chat-quick-action").first().click();
    else { await mobileInput.fill("Mobile live equations"); await second.locator("button[type=submit]").click(); }
    const latest = second.locator('.reader-chat-message[data-role="assistant"]').last();
    const target = mode === "stall-connecting" ? latest.locator(".reader-chat-skeleton") : latest.locator(".reader-chat-content");
    if (mode === "stall-math") await latest.locator("mjx-container").nth(1).waitFor();
    else await target.waitFor();
    await assertFollowing(second, target, `Mobile ${mode} follows new turn immediately`);
    check(`Mobile ${mode} disabled tooltips stay hidden`, await second.locator(".reader-chat-quick-action").evaluateAll((nodes) => nodes.every((node) => node.disabled && getComputedStyle(node, "::after").visibility === "hidden")));
    await second.getByRole("button", { name: "생성 중단", exact: true }).click();
    await second.locator('.reader-chat-status[data-state="interrupted"]').waitFor({ state: "visible" });
  }
  await control({ mode: "success" });
  await page.evaluate(() => {
    window.savedViewportDescriptors = Object.fromEntries(["height", "offsetTop"].map((key) => [key, Object.getOwnPropertyDescriptor(window.visualViewport, key)]));
    Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => 500 });
    Object.defineProperty(window.visualViewport, "offsetTop", { configurable: true, get: () => 40 });
    window.visualViewport.dispatchEvent(new Event("resize"));
  });
  await page.waitForTimeout(150);
  await unchanged(before, "Keyboard resize does not reflow");
  check("Keyboard resize does not reflow equation", Math.abs((await equationTop()) - narrowBefore) < 0.5);
  check("Visual viewport lifts sheet above keyboard", await secondPanel.evaluate((node) => {
    const style = getComputedStyle(node), root = style;
    return parseFloat(root.getPropertyValue("--reader-chat-vvh")) === 500 && parseFloat(root.getPropertyValue("--reader-chat-kb-inset")) === 304 && parseFloat(style.bottom) >= 316;
  }));
  await page.evaluate(() => {
    for (const key of ["height", "offsetTop"]) {
      if (window.savedViewportDescriptors[key]) Object.defineProperty(window.visualViewport, key, window.savedViewportDescriptors[key]);
      else delete window.visualViewport[key];
    }
    window.visualViewport.dispatchEvent(new Event("resize"));
  });
  await unchanged(before, "Keyboard dismissal does not reflow");
  check("Keyboard dismissal does not reflow equation", Math.abs((await equationTop()) - narrowBefore) < 0.5);
  await second.getByRole("button", { name: "대화 접기" }).click();
  check("Narrow close does not reflow equation", Math.abs((await equationTop()) - narrowBefore) < 0.5);
  await page.locator("#second .reader-chat-marker").click();
  check("Narrow reopen does not reflow equation", Math.abs((await equationTop()) - narrowBefore) < 0.5);
  check("Sheet is fixed outside document", await secondPanel.evaluate((node) => getComputedStyle(node).position === "fixed" && !!node.closest("#reader-chat-overlay-layer") && !node.closest("#reader-document")));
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
  await recovered.locator(".reader-chat-draft-recovery summary").click();
  await recovered.locator(".reader-chat-draft-recovery pre").evaluate((node) => { node.textContent = "Long recovered draft ".repeat(300); });
  check("Recovered text has bounded scrolling", await recovered.locator(".reader-chat-draft-recovery pre").evaluate((node) => node.scrollHeight > node.clientHeight && getComputedStyle(node).overflowY === "auto"));
  for (const selector of [".reader-chat-draft-recovery summary", ".reader-chat-draft-recovery pre", ".reader-chat-draft-recovery button:first-of-type", ".reader-chat-draft-recovery button:last-of-type", "textarea", "button[type=submit]"]) {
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
  // The service normally reuses a paragraph conversation; emulate existing independent
  // records to exercise wrapped anchors without changing persistent fixture history.
  await page.route("**/api/chat/list", async (route) => {
    const response = await route.fetch(), data = await response.json();
    const original = data.conversations.find((record) => record.conversation_id === id);
    if (original) for (let i = 0; i < 9; i++) data.conversations.push({ ...original, conversation_id: `fixture-orb-${i}` });
    await route.fulfill({ response, json: data });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const orbs = page.locator("#first .reader-chat-marker");
  await orbs.nth(9).waitFor({ state: "attached" });
  check("Wrapped orbs have distinct targets and do not overlap the next paragraph", await page.evaluate(() => {
    const boxes = [...document.querySelectorAll("#first .reader-chat-marker")].map((node) => node.getBoundingClientRect());
    const group = document.querySelector("#first .reader-chat-anchor-group").getBoundingClientRect();
    const next = document.querySelector("#second").getBoundingClientRect();
    return boxes.length === 10 && boxes.some((box) => box.top > boxes[0].top + 1) && group.bottom <= next.top + 0.5 && boxes.every((box, i) => box.width >= 44 && box.height >= 44 && boxes.slice(i + 1).every((other) => box.right <= other.left + 0.5 || other.right <= box.left + 0.5 || box.bottom <= other.top + 0.5 || other.bottom <= box.top + 0.5));
  }));
  const multiTop = await top();
  for (let i = 0; i < await orbs.count(); i++) {
    const orb = orbs.nth(i);
    await orb.focus();
    check(`Orb ${i} receives focus`, await orb.evaluate((node) => node === document.activeElement));
    await page.keyboard.press("Enter");
    check(`Orb ${i} opens its panel`, await orb.getAttribute("aria-expanded") === "true");
    await page.keyboard.press("Escape");
    check(`Orb ${i} regains focus`, await orb.evaluate((node) => node === document.activeElement && node.getAttribute("aria-expanded") === "false"));
    await unchanged(multiTop, `Orb ${i} toggle does not reflow`);
  }
  await page.unroute("**/api/chat/list");
  // Supply a focused regression reply through the normal conversation loader.
  await page.route("**/api/chat/list", async (route) => {
    const response = await route.fetch(), data = await response.json();
    const record = data.conversations.find((record) => record.conversation_id === id);
    record.thread.findLast((message) => message.role === "assistant").text = "Closed $x$ then [link](https://example.com)";
    await route.fulfill({ response, json: data });
  });
  await page.setViewportSize({ width: 414, height: 844 });
  await page.reload();
  await page.locator("#first .reader-chat-marker").click();
  const focusReply = roots.first().locator('.reader-chat-message[data-role="assistant"]').last();
  await focusReply.locator('.reader-chat-math[data-typeset="true"] mjx-container').waitFor();
  await focusReply.locator("a").evaluate((link) => {
    window.resizeLink = link;
    window.resizeMath = link.parentNode.querySelector(".reader-chat-math");
    window.resizeSiblings = [...link.parentNode.childNodes];
    link.focus();
  });
  check("Trailing reply link receives manual focus", await focusReply.locator("a").evaluate((link) => document.activeElement === link));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => {
    const math = window.resizeLink.parentNode?.querySelector(".reader-chat-math");
    return math && math !== window.resizeMath && math.dataset.metricKey !== window.resizeMath.dataset.metricKey &&
      math.dataset.typeset === "true" && math.querySelector("mjx-container");
  });
  check("Math resize preserves exact trailing link identity and manual focus", await focusReply.locator("a").evaluate((link) =>
    link === window.resizeLink && link.isConnected && document.activeElement === link));
  check("Math resize preserves sibling order without obsolete nodes", await focusReply.locator("a").evaluate((link) => {
    const siblings = [...link.parentNode.childNodes];
    return !window.resizeMath.isConnected && siblings.length === window.resizeSiblings.length &&
      siblings.every((node, index) => window.resizeSiblings[index] === window.resizeMath
        ? node.classList?.contains("reader-chat-math") : node === window.resizeSiblings[index]);
  }));
  await page.unroute("**/api/chat/list");
  await page.setViewportSize({ width: 1280, height: 850 });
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
