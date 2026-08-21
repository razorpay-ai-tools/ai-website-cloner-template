import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("guided tour close requests call the matching real SDK surface", async () => {
  const bridge = await readFile(new URL("../../src/components/mirror/MirrorBridge.tsx", import.meta.url), "utf8");
  const buyNow = await readFile(new URL("../../src/components/mirror/MirrorBuyNow.tsx", import.meta.url), "utf8");
  const cart = await readFile(new URL("../../src/components/mirror/MirrorCart.tsx", import.meta.url), "utf8");
  const login = await readFile(new URL("../../src/components/mirror/MirrorLogin.tsx", import.meta.url), "utf8");

  assert.match(bridge, /type === "mm:close"/);
  assert.match(bridge, /entry === "checkout"\) closeMirrorCheckouts\(\)/);
  assert.match(bridge, /entry === "sidecart"\) closeMirrorCarts\(\)/);
  assert.match(bridge, /entry === "login"\) closeMirrorLogins\(\)/);
  assert.match(buyNow, /export function closeMirrorCheckouts/);
  assert.match(cart, /export function closeMirrorCarts/);
  assert.match(login, /export function closeMirrorLogins/);
});
