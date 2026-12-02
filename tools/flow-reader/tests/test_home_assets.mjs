import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../web/", import.meta.url));
const routes = JSON.parse(readFileSync(path.join(web, "home-assets.json"), "utf8"));

test("Homepage module imports resolve through the explicit local manifest without unused vendor routes", () => {
  const roots = ["home/home.js"];
  const seen = new Set();
  while (roots.length) {
    const route = roots.pop();
    if (seen.has(route)) continue;
    seen.add(route);
    assert.equal(routes[route], route, route);
    const source = readFileSync(path.join(web, route), "utf8");
    for (const match of source.matchAll(/(?:from\s*|import\s*)["']([^"']+)["']/g)) {
      assert.ok(match[1].startsWith("."), `Non-local import in ${route}: ${match[1]}`);
      roots.push(path.posix.normalize(path.posix.join(path.posix.dirname(route), match[1])));
    }
    assert.doesNotMatch(source, /\bimport\s*\(/, `Dynamic import in ${route}`);
  }
  const css = "vendor/basecoat-1.1.0/basecoat.cdn.min.css";
  assert.equal(routes[css], css);
  assert.doesNotMatch(readFileSync(path.join(web, css), "utf8"), /@import\s|url\(["']?https?:/i);

  for (const homeFile of [
    "home/home.css",
    "home/home.js",
    "home/icons.js",
    "home/shared.js",
    "home/pull-refresh.js",
    "home/search.js",
    "home/graph.js",
  ]) {
    assert.equal(routes[homeFile], homeFile, `Missing home asset manifest entry: ${homeFile}`);
  }
  for (const key of Object.keys(routes)) {
    assert.ok(!key.startsWith("vendor/webawesome-"), `Unused WebAwesome route in manifest: ${key}`);
  }
});
