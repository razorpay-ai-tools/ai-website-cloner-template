import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { extractPageSurface, imageSourceFromTag, pickLogo } from "./clone-core.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("lazy-loaded logo uses the real asset instead of a placeholder src", () => {
  const tag = '<img class="header-logo" src="data:image/gif;base64,AAAA" data-src="/brand.svg" width="120" height="30">';
  assert.equal(imageSourceFromTag(tag), "/brand.svg");
  assert.equal(pickLogo(tag, "https://store.example/").url, "https://store.example/brand.svg");
});

test("srcset chooses its highest resolution logo candidate", () => {
  const tag = '<img alt="Store logo" srcset="/logo-120.png 120w, /logo-360.png 360w">';
  assert.equal(imageSourceFromTag(tag), "/logo-360.png");
});

test("explicit page paint wins over browser theme colour", () => {
  const html = '<meta name="theme-color" content="#ffffff">';
  assert.equal(extractPageSurface("body { background-color: #121212; }", html), "#121212");
  assert.equal(extractPageSurface("", html), "#ffffff");
});

test("clone writers never fall back to a macOS-protected Desktop path", async () => {
  const sources = await Promise.all([
    readFile(path.join(REPO_ROOT, "scripts", "clone-site.mjs"), "utf8"),
    readFile(path.join(REPO_ROOT, "src", "app", "api", "mirrors", "clone", "route.ts"), "utf8"),
  ]);

  for (const source of sources) {
    assert.doesNotMatch(source, /\/Desktop\//);
    assert.match(source, /\.runtime/);
  }
});
