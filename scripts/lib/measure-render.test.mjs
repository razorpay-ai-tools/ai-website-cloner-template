import assert from "node:assert/strict";
import { test } from "node:test";

import { chromium } from "playwright";

import { measureRendered } from "./measure-render.mjs";

test("rendered measurement captures custom product cards, locale, currency and CSS logo", async (t) => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (error) {
    t.skip(`Chromium unavailable: ${error?.message || error}`);
    return;
  }
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(`<!doctype html>
    <html lang="fr-FR"><head><base href="https://shop.example/"><style>
      body { margin: 0; color: #171717; background: #fff; }
      header { height: 90px; display:flex; align-items:center; }
      header a { display:block; width:180px; height:50px; }
      .brand-logo { background: url(https://cdn.example/wordmark.svg) center / contain no-repeat; }
      main { display:grid; grid-template-columns:repeat(3,220px); gap:20px; }
      article { width:220px; height:320px; }
      article img { width:220px; height:220px; display:block; }
    </style></head><body>
      <header><a class="brand-logo" href="/" aria-label="Shop home"></a></header>
      <main>
        <article><a href="/catalogue/chemise"><img src="https://cdn.example/chemise.jpg" alt="Chemise en lin"></a><h2>Chemise en lin</h2><p>EUR 49,90</p></article>
        <article><a href="/catalogue/pantalon"><img src="https://cdn.example/pantalon.jpg" alt="Pantalon"></a><h2>Pantalon</h2><p>EUR 79,00</p></article>
        <article><a href="/catalogue/veste"><img src="https://cdn.example/veste.jpg" alt="Veste"></a><h2>Veste</h2><p>EUR 129,00</p></article>
      </main>
    </body></html>`, { waitUntil: "load" });

  const measured = await measureRendered(page, { viewport: { width: 1440, height: 900 } });
  assert.equal(measured.locale.htmlLang, "fr-FR");
  assert.equal(measured.locale.currencyCode, "EUR");
  assert.equal(measured.locale.currencySymbol, "EUR");
  assert.equal(measured.renderedProducts.length, 3);
  assert.equal(measured.renderedProducts[0].priceMinor, 4990);
  assert.equal(measured.logo.src, "https://cdn.example/wordmark.svg");
});
