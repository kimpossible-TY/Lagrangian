import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import postcss from "postcss";

const css = postcss.parse(readFileSync(new URL("../web/reader.css", import.meta.url), "utf8"));
const theme = postcss.parse(readFileSync(new URL("../web/theme.css", import.meta.url), "utf8"));

function declarations(rule) {
  return Object.fromEntries(rule.nodes.filter((node) => node.type === "decl").map(({ prop, value }) => [prop, value]));
}
function tokens(selector) {
  const rule = theme.nodes.flatMap((node) => node.type === "atrule" ? node.nodes : [node])
    .find((node) => node.type === "rule" && node.selector === selector);
  assert.ok(rule, `Missing theme selector ${selector}`);
  return declarations(rule);
}
function resolve(value, values, seen = new Set()) {
  const match = /^var\((--[\w-]+)\)$/.exec(value);
  if (!match) return value;
  assert.ok(!seen.has(match[1]) && values[match[1]], `Invalid token ${match[1]}`);
  seen.add(match[1]);
  return resolve(values[match[1]], values, seen);
}
function rgb(hex) {
  assert.match(hex, /^#[\da-f]{6}$/i);
  return [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
}
function luminance(channels) {
  const linear = channels.map((channel) => channel / 255)
    .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}
function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}
function ruleWith(selector, parent) {
  let found;
  css.walkRules((rule) => {
    if (rule.selectors.includes(selector) && (!parent || rule.parent.params?.includes(parent))) found = rule;
  });
  assert.ok(found, `Missing ${selector} in ${parent || "stylesheet"}`);
  return declarations(found);
}

test("Chat colors and hover remain legible across themes and materials", () => {
  const hover = ruleWith(".reader-chat button:hover:not(:disabled)", "hover: hover");
  assert.equal(hover.color, "var(--color-text)");
  assert.equal(hover.background, "var(--color-tint)");
  css.walkRules((rule) => {
    if (rule.selector.includes(".reader-chat") && rule.selector.includes(":hover")) {
      rule.walkDecls("opacity", () => assert.fail(`Hover opacity in ${rule.selector}`));
    }
  });
  assert.equal(ruleWith(".reader-chat-panel").background, "var(--color-surface)");
  assert.equal(ruleWith(".reader-chat-composer").background, "transparent");
  assert.equal(ruleWith(".reader-chat-composer").border, "0");
  const light = tokens(":root");
  const themes = { light, dark: { ...light, ...tokens(':root[data-theme="dark"]') },
    system: { ...light, ...tokens(':root:not([data-theme="light"])') } };
  for (const [name, values] of Object.entries(themes)) {
    for (const [foreground, background] of [["--color-text", "--color-tint"],
      ["--color-text", "--color-surface"], ["--color-text", "--color-page"],
      ["--color-subtle", "--color-surface"], ["--color-subtle", "--color-page"],
      ["--warning", "--color-page"], ["--warning", "--color-surface"], ["--color-action", "--color-page"],
      ["--color-surface", "--color-action"]]) {
      const ratio = contrast(rgb(resolve(`var(${foreground})`, values)), rgb(resolve(`var(${background})`, values)));
      assert.ok(ratio >= 4.5, `${name}, ${foreground} on ${background}: ${ratio.toFixed(2)}:1`);
    }
    const match = /^rgb\((\d+) (\d+) (\d+) \/ (\d+)%\)$/.exec(resolve("var(--glass-fill)", values));
    assert.ok(match);
    for (const backdrop of [0, 255]) {
      const alpha = Number(match[4]) / 100;
      const composite = match.slice(1, 4).map((channel) => Number(channel) * alpha + backdrop * (1 - alpha));
      for (const foreground of ["--color-text", "--warning"]) {
        const ratio = contrast(rgb(resolve(`var(${foreground})`, values)), composite);
        assert.ok(ratio >= 4.5, `${name}, ${foreground} glass over ${backdrop}: ${ratio.toFixed(2)}:1`);
      }
    }
    for (const foreground of ["--color-text", "--warning"]) {
      const ratio = contrast(rgb(resolve(`var(${foreground})`, values)), rgb(resolve("var(--glass-solid)", values)));
      assert.ok(ratio >= 4.5, `${name}, ${foreground} on solid glass: ${ratio.toFixed(2)}:1`);
    }
  }
});

test("Floating glass keeps a solid baseline and accessible fallbacks", () => {
  const glass = ruleWith("#reader-chat-overlay-layer .reader-chat-panel[data-layout]", "backdrop-filter: blur(1px)");
  assert.equal(glass.background, "var(--glass-fill)");
  assert.equal(glass["backdrop-filter"], "var(--glass-blur)");
  assert.equal(glass["-webkit-backdrop-filter"], "var(--glass-blur)");
  const solid = ruleWith("#reader-chat-overlay-layer .reader-chat-panel[data-layout]", "prefers-reduced-transparency: reduce");
  assert.equal(solid.background, "var(--glass-solid)");
  assert.equal(solid["backdrop-filter"], "none");
  assert.equal(ruleWith('.reader-chat-panel[data-layout="sheet"]')["max-height"], "calc(var(--reader-chat-vvh, 100dvh) - 24px - env(safe-area-inset-bottom, 0px) - env(safe-area-inset-top, 0px))");
  assert.equal(ruleWith(".flow-equation > .reader-chat-anchor-group")["grid-row"], "1");
  assert.equal(ruleWith(".flow-equation > .reader-chat-anchor-group")["grid-column"], "3");
  const group = ruleWith(".reader-chat-anchor-group");
  assert.equal(group.display, "inline-flex");
  assert.equal(group["flex-wrap"], "wrap");
  css.walkRules((rule) => {
    if (rule.selector.includes(".reader-chat-anchor-group")) {
      rule.walkDecls("height", (decl) => assert.notEqual(decl.value, "0", `Zero height in ${rule.selector}`));
    }
  });
});

test("Dark orb rim retains status shadows", () => {
  const root = declarations(css.nodes.find((node) => node.selector === ":root"));
  assert.equal(root["--reader-chat-orb-rim"], "#fff9");
  assert.equal(ruleWith(':root[data-theme="dark"]')["--reader-chat-orb-rim"], "#ffffff28");
  assert.equal(ruleWith(':root:not([data-theme="light"])', "prefers-color-scheme: dark")["--reader-chat-orb-rim"], "#ffffff28");
  for (const selector of [".reader-chat-marker-orb", '.reader-chat-marker[aria-expanded="true"] .reader-chat-marker-orb']) {
    const rule = css.nodes.find((node) => node.type === "rule" && node.selector === selector);
    assert.match(declarations(rule)["box-shadow"], /var\(--reader-chat-orb-rim\)/);
  }
  const pulse = css.nodes.find((node) => node.name === "keyframes" && node.params === "reader-chat-pulse");
  assert.match(declarations(pulse.nodes[0])["box-shadow"], /var\(--reader-chat-orb-rim\)/);
  css.walkRules((rule) => {
    if (rule.selector.includes(".reader-chat-marker-orb") &&
        (rule.selector.includes('[data-theme="dark"]') || rule.parent.params?.includes("prefers-color-scheme: dark"))) {
      assert.equal(declarations(rule)["box-shadow"], undefined, `Dark theme overrides status shadow: ${rule.selector}`);
    }
  });
  assert.equal(ruleWith(":root .reader-chat-marker-orb", "forced-colors: active")["box-shadow"], "none");
});


test("Floating controls keep their focus and material boundaries", () => {
  assert.equal(ruleWith(".reader-chat-panel[data-layout] textarea").padding, "0.5em 10px");
  const focus = declarations(css.nodes.find((node) => node.selector === ".reader-chat-panel[data-layout] textarea:focus-visible"));
  assert.equal(focus.outline, "2px solid var(--accent)");
  assert.equal(focus["outline-offset"], "-2px");
  assert.equal(focus["border-radius"], "8px");
  assert.equal(focus["border-block-end-color"], "transparent");
  assert.equal(ruleWith(".reader-chat-panel[data-layout] textarea:focus-visible", "forced-colors: active")["outline-color"], "Highlight");
  const quote = ruleWith(".reader-chat .reader-chat-quote-toggle");
  assert.equal(quote["min-height"], "44px");
  assert.equal(quote["border-inline-start"], undefined);
  const bar = declarations(css.nodes.find((node) => node.selector === ".reader-chat .reader-chat-quote-toggle::before"));
  assert.equal(bar.width, "2.5px");
  assert.equal(bar.background, "var(--accent)");
  assert.equal(ruleWith('.reader-chat .reader-chat-quote-toggle:is(.is-expanded, [aria-expanded="true"])::before').height, "calc(100% - 14px)");
  assert.equal(ruleWith(".reader-chat .reader-chat-quote-toggle::before", "forced-colors: active").background, "Highlight");
  assert.equal(ruleWith('.reader-chat-panel[data-layout="sheet"] .reader-chat-drag-handle').display, "none");
  css.walkRules((rule) => {
    if (rule.selector.includes(".reader-chat-heading-actions button svg") || rule.selector.includes(".reader-chat-quick-action svg")) {
      rule.walkDecls(/^(?:-webkit-)?backdrop-filter$/, () => assert.fail(`Nested blur in ${rule.selector}`));
    }
  });
});
