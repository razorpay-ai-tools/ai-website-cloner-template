import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertSafeRemoteUrl,
  extractPageSurface,
  extractCurrencyEvidence,
  extractLdJsonProducts,
  imageSourceFromTag,
  isBlockedNetworkAddress,
  normaliseTargetUrl,
  pickLogo,
  productsFromRenderedMeasurement,
  redirectPreservesSiteIdentity,
} from "./clone-core.mjs";
import { resolveSafeMirrorsDir } from "./runtime-paths.mjs";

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

test("currency evidence prefers explicit ISO and keeps ambiguous dollars unresolved", () => {
  assert.deepEqual(extractCurrencyEvidence('<meta itemprop="priceCurrency" content="USD">'), {
    code: "USD", symbol: "$", minorUnit: 2,
  });
  assert.equal(extractCurrencyEvidence("Only $19.00 today"), null);
});

test("JSON-LD prices respect the currency minor unit", () => {
  const html = '<script type="application/ld+json">' + JSON.stringify({
    "@type": "Product",
    name: "Tokyo item",
    url: "https://shop.example/products/tokyo",
    image: "https://shop.example/tokyo.jpg",
    offers: { price: "2495", priceCurrency: "JPY", availability: "InStock" },
  }) + '</script>';
  const [product] = extractLdJsonProducts(html);
  assert.equal(product.pricePaise, 2495);
  assert.equal(product.currencyCode, "JPY");
  assert.equal(product.currencyMinorUnit, 0);
});

test("rendered product fallback accepts only complete painted cards", () => {
  const products = productsFromRenderedMeasurement({
    renderedProducts: [
      {
        title: "  Linen Shirt  ",
        href: "https://shop.example/catalogue/linen-shirt?variant=blue",
        image: "https://cdn.example/linen-shirt.webp",
        priceMinor: 4999,
      },
      {
        title: "Editorial photo",
        href: "https://shop.example/story",
        image: "https://cdn.example/story.webp",
      },
      {
        title: "Linen Shirt",
        href: "https://shop.example/catalogue/linen-shirt",
        image: "https://cdn.example/linen-shirt.webp",
        priceMinor: 4999,
      },
    ],
  }, "https://shop.example");

  assert.deepEqual(products, [{
    slug: "linen-shirt",
    title: "Linen Shirt",
    pricePaise: 4999,
    image: "https://cdn.example/linen-shirt.webp",
    available: true,
    feature: "",
    url: "https://shop.example/catalogue/linen-shirt?variant=blue",
  }]);
});

test("network guard blocks private, loopback, link-local and multicast addresses", () => {
  for (const address of [
    "0.0.0.0", "10.20.30.40", "100.64.1.2", "127.0.0.1",
    "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "224.0.0.1", "239.255.255.255", "255.255.255.255", "::", "::1",
    "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1",
    "::ffff:7f00:1", "::ffff:a9fe:a9fe", "2001:db8::1", "2002:7f00:1::",
  ]) {
    assert.equal(isBlockedNetworkAddress(address), true, address);
  }
  for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888"]) {
    assert.equal(isBlockedNetworkAddress(address), false, address);
  }
});

test("remote URL guard rejects credentials, unsafe protocols and private DNS answers", async () => {
  const publicLookup = async () => [{ address: "8.8.8.8", family: 4 }];
  const privateLookup = async () => [{ address: "169.254.169.254", family: 4 }];

  await assert.rejects(() => assertSafeRemoteUrl("file:///etc/passwd", { lookupFn: publicLookup }), /http and https/i);
  await assert.rejects(() => assertSafeRemoteUrl("https://user:secret@shop.example/", { lookupFn: publicLookup }), /credentials/i);
  await assert.rejects(() => assertSafeRemoteUrl("http://127.0.0.1/"), /private|local/i);
  await assert.rejects(() => assertSafeRemoteUrl("http://[::1]/"), /private|local/i);
  await assert.rejects(() => assertSafeRemoteUrl("https://shop.example/", { lookupFn: privateLookup }), /private|local/i);
  assert.equal((await assertSafeRemoteUrl("https://shop.example/", { lookupFn: publicLookup })).hostname, "shop.example");
});

test("target normalisation never erases embedded credentials before validation", () => {
  assert.throws(() => normaliseTargetUrl("https://user:secret@shop.example/path"), /credentials/i);
});

test("localhost requires the explicit development switch and never opens an entire private network", async () => {
  const priorNodeEnv = process.env.NODE_ENV;
  const priorAllow = process.env.MAGIC_MIRROR_ALLOW_LOCALHOST;
  try {
    process.env.NODE_ENV = "development";
    delete process.env.MAGIC_MIRROR_ALLOW_LOCALHOST;
    await assert.rejects(() => assertSafeRemoteUrl("http://localhost:4600"), /local/i);

    process.env.MAGIC_MIRROR_ALLOW_LOCALHOST = "1";
    assert.equal((await assertSafeRemoteUrl("http://localhost:4600")).hostname, "localhost");
    await assert.rejects(() => assertSafeRemoteUrl("http://10.0.0.8"), /private|local/i);

    process.env.NODE_ENV = "production";
    await assert.rejects(() => assertSafeRemoteUrl("http://localhost:4600"), /local/i);
  } finally {
    if (priorNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = priorNodeEnv;
    if (priorAllow === undefined) delete process.env.MAGIC_MIRROR_ALLOW_LOCALHOST;
    else process.env.MAGIC_MIRROR_ALLOW_LOCALHOST = priorAllow;
  }
});

test("redirect identity distinguishes aliases from a different merchant", () => {
  assert.equal(redirectPreservesSiteIdentity("www.example.com", "checkout.example.com"), true);
  assert.equal(redirectPreservesSiteIdentity("shop.example.co.in", "www.example.co.in"), true);
  assert.equal(redirectPreservesSiteIdentity("moxiebeauty.com", "moxielash.com"), false);
  assert.equal(redirectPreservesSiteIdentity("merchant.in", "unrelated.in"), false);
  assert.equal(redirectPreservesSiteIdentity("one.com.br", "two.com.br"), false);
  assert.equal(redirectPreservesSiteIdentity("one.com.sg", "two.com.sg"), false);
  assert.equal(redirectPreservesSiteIdentity("one.github.io", "two.github.io"), false);
});

test("rendered product fallback excludes external sponsored cards", () => {
  const products = productsFromRenderedMeasurement({ renderedProducts: [
    { title: "Own product", href: "https://shop.example/products/own", image: "https://cdn.example/own.jpg", priceMinor: 1000 },
    { title: "Sponsored", href: "https://ads.example/products/ad", image: "https://ads.example/ad.jpg", priceMinor: 999 },
  ] }, "https://shop.example");
  assert.deepEqual(products.map((product) => product.title), ["Own product"]);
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

test("live clone route bounds optional PDP enrichment before first preview", async () => {
  const source = await readFile(
    path.join(REPO_ROOT, "src", "app", "api", "mirrors", "clone", "route.ts"),
    "utf8",
  );
  assert.match(source, /const LIVE_PDP_LIMIT = 2/);
  assert.match(source, /measurePdpMax: LIVE_PDP_LIMIT/);
  assert.match(source, /measurePdpConcurrency: LIVE_PDP_CONCURRENCY/);
  assert.match(source, /measurePdpBudgetMs: LIVE_PDP_BUDGET_MS/);
});

test("missing merchant ratings are omitted instead of fabricated", async () => {
  const source = await readFile(path.join(REPO_ROOT, "scripts", "lib", "clone-core.mjs"), "utf8");
  assert.doesNotMatch(source, /4\.5 \+ \(hashStr\(p\.slug\)/);
  assert.match(source, /p\.rating != null \? \{ rating: p\.rating \}/);
});

test("configured mirror output keeps an ordinary external runtime path", () => {
  const warnings = [];
  const result = resolveSafeMirrorsDir({
    configuredDir: "/Users/demo/.codex/runtime/magic-mirror-checkout/mock-api/mirrors",
    baseDir: "/workspace/cloner",
    fallbackDir: "/workspace/cloner/.runtime/mock-api/mirrors",
    homeDir: "/Users/demo",
    onUnsafe: (details) => warnings.push(details),
  });

  assert.equal(result, "/Users/demo/.codex/runtime/magic-mirror-checkout/mock-api/mirrors");
  assert.deepEqual(warnings, []);
});

for (const protectedDirectory of ["Desktop", "Documents", "Downloads"]) {
  test(`configured mirror output refuses the macOS ${protectedDirectory} directory`, () => {
    const warnings = [];
    const fallbackDir = "/workspace/cloner/.runtime/mock-api/mirrors";
    const configuredDir = `/Users/demo/${protectedDirectory}/checkout/mock-api/mirrors`;
    const result = resolveSafeMirrorsDir({
      configuredDir,
      baseDir: "/workspace/cloner",
      fallbackDir,
      homeDir: "/Users/demo",
      onUnsafe: (details) => warnings.push(details),
    });

    assert.equal(result, fallbackDir);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].configuredDir, configuredDir);
    assert.equal(warnings[0].fallbackDir, fallbackDir);
  });
}

test("tilde mirror output is expanded before protected-path validation", () => {
  const fallbackDir = "/workspace/cloner/.runtime/mock-api/mirrors";
  assert.equal(resolveSafeMirrorsDir({
    configuredDir: "~/Desktop/checkout/mock-api/mirrors",
    baseDir: "/workspace/cloner",
    fallbackDir,
    homeDir: "/Users/demo",
  }), fallbackDir);
});
