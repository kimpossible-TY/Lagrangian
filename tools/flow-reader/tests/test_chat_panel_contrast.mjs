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
    // Stop uses 95% action glass; text remains >=4.5:1 even over extreme backdrops.
    for (const backdrop of [0, 255]) {
      const composite = rgb(resolve("var(--color-action)", values)).map((channel) => channel * 0.95 + backdrop * 0.05);
      assert.ok(contrast(rgb(resolve("var(--color-surface)", values)), composite) >= 4.5, `${name} Stop glass contrast`);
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


test("orb identity inverts the image alone and retains panel keyboard access", () => {
  assert.equal(ruleWith(':root[data-theme="dark"] .reader-chat-marker-icon').filter, "invert(1)");
  assert.equal(ruleWith(':root:not([data-theme="light"]) .reader-chat-marker-icon', "prefers-color-scheme: dark").filter, "invert(1)");
  const icon = css.nodes.find((node) => node.selector === ".reader-chat-marker-icon");
  assert.equal(declarations(icon).width, "15px"); assert.equal(declarations(icon).height, "15px");
  const orb = css.nodes.find((node) => node.selector === ".reader-chat-marker-orb");
  assert.equal(declarations(orb).display, "inline-grid"); assert.equal(declarations(orb)["place-items"], "center");
  assert.equal(ruleWith(".reader-chat-panel:focus:not(:focus-visible)").outline, "none");
});

test("bottom and Stop controls retain glass, solid, high contrast and system color fallbacks", () => {
  for (const selector of [".reader-chat-scroll-bottom-orb", ".reader-chat-interrupt-orb"]) {
    const forced = ruleWith(selector, "forced-colors: active");
    assert.equal(forced.background, "Canvas"); assert.equal(forced.color, "CanvasText");
    assert.equal(forced.border, "1px solid CanvasText"); assert.equal(forced["backdrop-filter"], "none");
    assert.equal(ruleWith(selector, "prefers-contrast: more").border, "2px solid var(--color-text)");
    assert.equal(ruleWith(selector, "prefers-reduced-transparency: reduce")["backdrop-filter"], "none");
    assert.equal(ruleWith(selector, "backdrop-filter: blur(1px)")["backdrop-filter"], "var(--glass-blur)");
  }
  const baseline = css.nodes.find((node) => node.selectors?.includes(".reader-chat-scroll-bottom-orb"));
  assert.equal(declarations(baseline).background, "var(--glass-solid)");
  assert.equal(ruleWith(".reader-chat-scroll-bottom-orb", "prefers-reduced-transparency: reduce").background, "var(--glass-solid)");
  assert.equal(ruleWith(".reader-chat-interrupt-orb", "prefers-reduced-transparency: reduce").background, "var(--color-action)");
  assert.equal(ruleWith(".reader-chat-interrupt-orb::before", "prefers-reduced-motion: reduce").animation, "none");
  assert.equal(ruleWith(".reader-chat .reader-chat-interrupt:focus-visible", "forced-colors: active").outline, "2px solid Highlight");
  for (const selector of [".reader-chat .reader-chat-scroll-bottom", ".reader-chat .reader-chat-interrupt"]) {
    const sizing = css.nodes.find((node) => node.selectors?.includes(selector));
    assert.equal(declarations(sizing).width, "44px"); assert.equal(declarations(sizing).height, "44px");
  }
  // The opaque Stop pair is already covered by the >=4.5:1 theme matrix above.
  const stop = css.nodes.find((node) => node.selector === ".reader-chat-interrupt-orb");
  assert.equal(declarations(stop).color, "var(--color-surface)");
  assert.equal(declarations(stop).background, "var(--color-action)");
});

test("normal live status stays accessible while recovery notices remain visible", () => {
  const selector = '.reader-chat-status:is([data-state="idle"], [data-state="completed"], [data-state="streaming"]):not([data-unresolved="true"])';
  const hidden = ruleWith(selector);
  assert.equal(hidden.position, "absolute"); assert.equal(hidden["clip-path"], "inset(50%)");
  assert.equal(hidden.display, undefined);
  for (const state of ["failed", "interrupted", "needs-selection", "request-failed"]) assert.ok(!selector.includes(`[data-state="${state}"]`));
  assert.equal(ruleWith(".reader-chat-state-dot", "prefers-reduced-motion: reduce").animation, "none");
  assert.equal(ruleWith(".reader-chat-skeleton > span", "prefers-reduced-motion: reduce").animation, "none");
});

test("disabled tooltips cannot linger and Stop tooltip stays within the composer", () => {
  assert.equal(ruleWith(".reader-chat [data-tooltip]:not(:disabled):focus-visible::after").visibility, "visible");
  assert.equal(ruleWith(".reader-chat [data-tooltip]:not(:disabled):hover::after", "hover: hover").visibility, "visible");
  css.walkRules((rule) => {
    if (rule.selector.includes("[data-tooltip]") && rule.nodes.some((node) => node.prop === "visibility" && node.value === "visible"))
      assert.ok(rule.selector.includes(":not(:disabled)"), rule.selector);
  });
  const stop = ruleWith(".reader-chat .reader-chat-interrupt[data-tooltip]::after");
  assert.equal(stop.left, "auto"); assert.equal(stop.right, "0"); assert.equal(stop.transform, "none");
});

test("bottom alignment, rim-seated unread dot, Stop air gap and neutral shimmer match streaming presentation", () => {
  const bottom = ruleWith(".reader-chat .reader-chat-scroll-bottom");
  assert.equal(bottom.right, "0"); assert.equal(bottom.bottom, "8px");
  const dot = declarations(css.nodes.find((rule) => rule.selector === ".reader-chat-scroll-bottom-dot"));
  assert.equal(dot.top, "1px"); assert.equal(dot.right, "1px");
  assert.equal(dot.width, "8px"); assert.equal(dot.height, "8px"); assert.equal(dot.border, "1.5px solid var(--glass-solid)");
  const stop = declarations(css.nodes.find((rule) => rule.selector === ".reader-chat-interrupt-orb"));
  assert.equal(stop.width, "36px"); assert.equal(stop.height, "36px");
  const track = declarations(css.nodes.find((rule) => rule.selector === ".reader-chat-interrupt-orb::before"));
  assert.equal(track.inset, "-4px"); assert.equal(track.border, "1.5px solid color-mix(in srgb, var(--accent) 22%, transparent)");
  assert.equal(track["border-top-color"], "var(--accent)");
  const shimmer = declarations(css.nodes.find((rule) => rule.selector === ".reader-chat-skeleton > span"));
  assert.equal(shimmer.background, "linear-gradient(100deg, color-mix(in srgb, var(--color-text) 8%, transparent) 20%, color-mix(in srgb, var(--color-text) 16%, transparent) 45%, color-mix(in srgb, var(--color-text) 8%, transparent) 70%)");
  assert.equal(shimmer["background-size"], "200% 100%");
  assert.equal(ruleWith('.reader-chat-panel[data-stage="expanded"] .reader-chat-messages')["padding-block-end"], "12px");
  for (const selector of [':root[data-theme="dark"] .reader-chat-scroll-bottom-orb', ':root:not([data-theme="light"]) .reader-chat-scroll-bottom-orb']) {
    let solid;
    css.walkRules((rule) => { if (rule.selector === selector && declarations(rule).background === "#323538") solid = declarations(rule); });
    assert.ok(solid); assert.equal(solid["box-shadow"], "0 4px 12px rgb(0 0 0 / 38%), inset 0 1px 1px rgb(255 255 255 / 16%)");
    assert.ok(luminance(rgb(solid.background)) > luminance(rgb("#242628")));
    assert.equal(ruleWith(selector, selector.includes("not") ? "prefers-color-scheme: dark" : "backdrop-filter: blur(1px)").background, "rgb(50 53 56 / 84%)");
  }
  assert.equal(ruleWith(":root[data-theme] .reader-chat-scroll-bottom-orb", "forced-colors: active").background, "Canvas");
  assert.equal(ruleWith(":root[data-theme] .reader-chat-scroll-bottom-orb", "prefers-reduced-transparency: reduce").background, "var(--glass-solid)");
});
