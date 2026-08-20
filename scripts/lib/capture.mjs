/**
 * capture.mjs — stage 1 of the replication engine: capture a storefront with a
 * REAL browser instead of guessing at its HTML.
 *
 * Why this exists (see specs/replication-engine.md): the fetch-based extractor in
 * clone-core.mjs reads the server's first byte. On SPA storefronts that byte is a
 * shell — bewakoof.com and thesouledstore.com return a ~10KB skeleton with zero
 * products in it. Everything the mirror needs (products, real header geometry,
 * fonts that actually resolved, the composed stylesheet cascade) exists only AFTER
 * hydration. So we drive Chromium, wait for the page to settle, scroll it to make
 * lazy images commit, and only then read the DOM.
 *
 * Per page:
 *   goto -> waitForLoadState('networkidle') -> document.fonts.ready
 *        -> auto-scroll to the bottom in steps -> scroll back to top
 *        -> rendered outerHTML, ordered stylesheet list, font faces + files,
 *           full-page PNG, asset inventory, LayoutBlueprint at 1440 and 390.
 *
 * House rules inherited from clone-core.mjs and enforced here:
 *   - no console.* anywhere (every problem comes back in `warnings`)
 *   - no process.exit, no fs writes, no import.meta.url
 *   - hard timeouts on every await; every AbortSignal is honoured
 *   - the browser is closed in a `finally`, always, on every path
 */

import { chromium } from "playwright";

import { blueprintProbe, summariseBlueprint } from "./blueprint.mjs";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const PAGE_TIMEOUT_MS = 20_000;
export const SITE_TIMEOUT_MS = 45_000;
export const DESKTOP_VIEWPORT = { width: 1440, height: 900 };
export const MOBILE_VIEWPORT = { width: 390, height: 844 };
export const MAX_STYLESHEETS = 200;
export const MAX_STYLESHEET_BYTES = 3_000_000;
export const MAX_SCROLL_STEPS = 30;

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/**
 * Pure beacon/ad hosts. Blocked because they add seconds to `networkidle`
 * and get stripped by the sanitiser anyway. Deliberately NOT blocking review
 * widgets, chat bubbles or personalisation apps: those paint boxes, and blocking
 * them would change the layout we are trying to measure.
 */
const BEACON_HOSTS = [
  "google-analytics.com", "googletagmanager.com", "analytics.google.com",
  "doubleclick.net", "googlesyndication.com", "googleadservices.com",
  "facebook.net", "facebook.com/tr", "connect.facebook.net",
  "hotjar.com", "hotjar.io", "clarity.ms", "segment.io", "segment.com",
  "mixpanel.com", "amplitude.com", "criteo.com", "criteo.net", "taboola.com",
  "outbrain.com", "bing.com/bat", "clicktale.net", "quantserve.com",
  "scorecardresearch.com", "adsrvr.org", "branch.io", "appsflyer.com",
  "tiktok.com/i18n", "analytics.tiktok.com", "snap.licdn.com", "px.ads.linkedin.com",
  "moengage.com", "webengage.co", "clevertap.com", "wzrk.co", "shopifysvc.com/mini-profiler",
];

const FONT_EXT_RE = /\.(woff2?|ttf|otf|eot)(\?|#|$)/i;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

class Deadline {
  /** @param {number} budgetMs */
  constructor(budgetMs) {
    this.start = Date.now();
    this.budgetMs = budgetMs;
  }
  get elapsed() { return Date.now() - this.start; }
  get remaining() { return Math.max(0, this.budgetMs - this.elapsed); }
  get expired() { return this.remaining <= 0; }
  /** A per-step timeout that can never outlive the overall budget. */
  slice(preferredMs) { return Math.max(1, Math.min(preferredMs, this.remaining)); }
}

function abortError(signal) {
  if (!signal) return null;
  if (typeof signal.aborted === "boolean" && signal.aborted) {
    return new Error("aborted");
  }
  return null;
}

function throwIfAborted(signal) {
  const err = abortError(signal);
  if (err) throw err;
}

/** Race any promise against a hard timeout so no await can hang the pipeline. */
async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}-timeout-after-${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Never throws — returns `{ ok, value, error }` so a partial capture survives. */
async function attempt(label, fn, ms, warnings) {
  try {
    const value = await withTimeout(Promise.resolve().then(fn), ms, label);
    return { ok: true, value };
  } catch (err) {
    warnings.push(`${label}: ${err && err.message ? err.message : String(err)}`);
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

/** PNG IHDR is fixed-offset, so dimensions come free — no image dependency. */
function pngSize(buffer) {
  if (!buffer || buffer.length < 24) return null;
  if (buffer[0] !== 0x89 || buffer[1] !== 0x50) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function safeUrl(value, base) {
  try { return new URL(value, base); } catch { return null; }
}

function isBeacon(url) {
  const lower = String(url).toLowerCase();
  for (const host of BEACON_HOSTS) if (lower.includes(host)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Browser lifecycle
// ---------------------------------------------------------------------------

/**
 * Launch Chromium once, hand it to `fn`, and close it no matter what happens.
 * The only place in this module that creates a browser process.
 *
 * @template T
 * @param {(browser: import('playwright').Browser) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withBrowser(fn) {
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-dev-shm-usage",
      "--no-sandbox",
      "--font-render-hinting=none",
    ],
  });
  try {
    return await fn(browser);
  } finally {
    // never leave a Chromium process behind, even if `fn` threw or timed out
    try { await browser.close(); } catch { /* already gone */ }
  }
}

async function newContext(browser, viewport) {
  return browser.newContext({
    viewport,
    userAgent: USER_AGENT,
    locale: "en-IN",
    timezoneId: "Asia/Kolkata",
    deviceScaleFactor: 1,
    ignoreHTTPSErrors: true,
    javaScriptEnabled: true,
    colorScheme: "light",
    extraHTTPHeaders: {
      "accept-language": "en-IN,en;q=0.9",
      "upgrade-insecure-requests": "1",
    },
  });
}

// ---------------------------------------------------------------------------
// In-page collectors (kept as plain functions so Playwright serialises them)
// ---------------------------------------------------------------------------

/* The functions below execute INSIDE the page. They are serialised by
 * Playwright, so they must not reference anything in this module's scope —
 * `document`, `window`, `fetch` and `performance` here are the PAGE's, never
 * Node's. (No `eslint-env browser` marker: flat config ignores it and ESLint 10
 * will treat it as an error.) */

/** Ordered stylesheet manifest: inline text now, external hrefs to fetch next. */
function collectStyleManifest() {
  const nodes = document.querySelectorAll('style, link[rel~="stylesheet" i], link[as="style" i][href]');
  const out = [];
  let i = 0;
  for (const node of nodes) {
    if (node.tagName === "STYLE") {
      out.push({
        index: i++, kind: "inline", href: null,
        media: node.media || null,
        text: node.textContent || "",
        disabled: !!node.disabled,
      });
    } else {
      const href = node.getAttribute("href");
      if (!href) continue;
      let abs = href;
      try { abs = new URL(href, document.baseURI).href; } catch { /* keep raw */ }
      out.push({
        index: i++, kind: "external", href: abs,
        media: node.media || null, text: null,
        disabled: !!node.disabled,
      });
    }
  }
  return out;
}

/** Read a same-origin / CORS-readable sheet straight out of the CSSOM. */
function readCssom(href) {
  for (const sheet of document.styleSheets) {
    if (sheet.href !== href) continue;
    try {
      const rules = sheet.cssRules;
      if (!rules) return null;
      let text = "";
      for (const rule of rules) text += rule.cssText + "\n";
      return text;
    } catch { return null; }
  }
  return null;
}

/**
 * Fetch a stylesheet FROM THE PAGE. Some CDNs 403 a request whose Referer is not
 * the storefront, and cookie-gated theme assets exist too; an in-page fetch
 * carries the right origin, referer and cookies for free.
 */
async function fetchInPage(href) {
  try {
    const res = await fetch(href, { credentials: "include", redirect: "follow" });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, status: res.status, text: await res.text() };
  } catch (e) {
    return { ok: false, status: 0, error: String((e && e.message) || e) };
  }
}

function collectFonts() {
  const FONT_FILE = /\.(woff2?|ttf|otf|eot)(\?|#|$)/i;
  const faces = [];
  try {
    document.fonts.forEach((f) => {
      faces.push({
        family: (f.family || "").replace(/^["']|["']$/g, ""),
        weight: f.weight || null,
        style: f.style || null,
        stretch: f.stretch || null,
        display: f.display || null,
        status: f.status || null,
        unicodeRange: f.unicodeRange && f.unicodeRange !== "U+0-10FFFF" ? f.unicodeRange : null,
      });
    });
  } catch { /* FontFaceSet unavailable */ }
  const files = [];
  try {
    for (const entry of performance.getEntriesByType("resource")) {
      if (!FONT_FILE.test(entry.name)) continue;
      files.push({ url: entry.name, bytes: entry.encodedBodySize || entry.transferSize || 0 });
    }
  } catch { /* resource timing unavailable */ }
  const bodyStack = document.body ? getComputedStyle(document.body).fontFamily : null;
  let headingStack = null;
  const h = document.querySelector("h1, h2");
  if (h) headingStack = getComputedStyle(h).fontFamily;
  return { faces, files, bodyStack, headingStack, ready: document.fonts ? document.fonts.status : null };
}

function collectAssets() {
  const images = [];
  const seen = new Set();
  for (const img of document.images) {
    const src = img.currentSrc || img.src;
    if (!src || seen.has(src)) continue;
    seen.add(src);
    const r = img.getBoundingClientRect();
    images.push({
      src,
      srcset: img.getAttribute("srcset") || null,
      naturalWidth: img.naturalWidth || null,
      naturalHeight: img.naturalHeight || null,
      displayWidth: Math.round(r.width),
      displayHeight: Math.round(r.height),
      alt: img.getAttribute("alt") || null,
      loading: img.getAttribute("loading") || null,
      complete: !!img.complete,
    });
    if (images.length >= 400) break;
  }
  const backgrounds = [];
  const bgSeen = new Set();
  const all = document.body ? document.body.querySelectorAll("*") : [];
  for (let i = 0; i < all.length && i < 4000 && backgrounds.length < 120; i++) {
    const bi = getComputedStyle(all[i]).backgroundImage;
    if (!bi || bi === "none") continue;
    const matches = bi.match(/url\((['"]?)([^'")]+)\1\)/g) || [];
    for (const raw of matches) {
      const u = raw.replace(/^url\((['"]?)/, "").replace(/(['"]?)\)$/, "");
      if (!u || u.startsWith("data:") || bgSeen.has(u)) continue;
      bgSeen.add(u);
      let abs = u;
      try { abs = new URL(u, document.baseURI).href; } catch { /* keep raw */ }
      const r = all[i].getBoundingClientRect();
      backgrounds.push({ url: abs, width: Math.round(r.width), height: Math.round(r.height) });
    }
  }
  const videos = [];
  for (const v of document.querySelectorAll("video")) {
    const source = v.querySelector("source");
    const s = v.currentSrc || v.getAttribute("src") || (source && source.src);
    if (s) videos.push({ src: s, poster: v.getAttribute("poster") || null });
    if (videos.length >= 20) break;
  }
  const iframes = [];
  for (const f of document.querySelectorAll("iframe")) {
    const s = f.getAttribute("src");
    if (s) iframes.push({ src: s, title: f.getAttribute("title") || null });
    if (iframes.length >= 40) break;
  }
  const scripts = [];
  for (const s of document.querySelectorAll("script[src]")) {
    scripts.push(s.getAttribute("src"));
    if (scripts.length >= 120) break;
  }
  return { images, backgrounds, videos, iframes, scripts };
}

/**
 * Scroll to the bottom in steps, pausing so IntersectionObserver-driven lazy
 * images actually commit, then return to the top so every rect the blueprint
 * measures shares the screenshot's coordinate space.
 */
async function autoScroll({ maxSteps, stepPause }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let lastHeight = -1;
  let steps = 0;
  for (; steps < maxSteps; steps++) {
    const before = window.scrollY;
    window.scrollBy(0, Math.round(window.innerHeight * 0.85));
    await sleep(stepPause);
    const height = document.documentElement.scrollHeight;
    const atBottom = window.scrollY + window.innerHeight >= height - 4;
    const stuck = window.scrollY === before;
    if (atBottom && height === lastHeight) break;
    if (stuck && height === lastHeight) break;
    lastHeight = height;
  }
  window.scrollTo(0, 0);
  await sleep(350);
  // decode() anything still pending so the screenshot is not half-blank
  const pending = [];
  for (const img of document.images) {
    if (img.complete) continue;
    if (typeof img.decode === "function") pending.push(img.decode().catch(() => {}));
  }
  await Promise.race([Promise.all(pending), sleep(1200)]);
  return {
    steps,
    height: document.documentElement.scrollHeight,
    width: document.documentElement.scrollWidth,
  };
}

// ---------------------------------------------------------------------------
// capturePage
// ---------------------------------------------------------------------------

/**
 * Capture one rendered page.
 *
 * @param {string} url
 * @param {{
 *   viewport?: {width:number,height:number},
 *   timeoutMs?: number,
 *   browser?: import('playwright').Browser,
 *   signal?: AbortSignal,
 *   pageKind?: 'home'|'pdp'|'collection'|'other',
 *   mobileBlueprint?: boolean,
 *   mobileScreenshot?: boolean,
 *   blockBeacons?: boolean,
 * }} [options]
 */
export async function capturePage(url, options = {}) {
  const {
    viewport = DESKTOP_VIEWPORT,
    timeoutMs = PAGE_TIMEOUT_MS,
    browser,
    signal,
    pageKind = null,
    mobileBlueprint = true,
    mobileScreenshot = false,
    blockBeacons = true,
  } = options;

  if (!browser) {
    return withBrowser((b) => capturePage(url, { ...options, browser: b }));
  }

  const warnings = [];
  const timings = {};
  const deadline = new Deadline(timeoutMs);
  const t0 = Date.now();
  const mark = (key, from) => { timings[key] = Date.now() - from; };

  const target = safeUrl(url);
  if (!target) {
    return failedCapture(url, ["invalid-url: " + url], timings);
  }
  throwIfAborted(signal);

  const context = await newContext(browser, viewport);
  /** @type {string[]} */
  const consoleErrors = [];
  /** @type {Array<{url:string,status:number}>} */
  const failedRequests = [];

  try {
    context.setDefaultTimeout(deadline.slice(timeoutMs));
    context.setDefaultNavigationTimeout(deadline.slice(timeoutMs));

    if (blockBeacons) {
      await context.route("**/*", (route) => {
        const reqUrl = route.request().url();
        if (isBeacon(reqUrl)) return route.abort("blockedbyclient").catch(() => {});
        return route.continue().catch(() => {});
      });
    }

    const page = await context.newPage();
    page.on("pageerror", (err) => {
      if (consoleErrors.length < 20) consoleErrors.push(String(err && err.message ? err.message : err));
    });
    page.on("requestfailed", (req) => {
      if (failedRequests.length < 40 && !isBeacon(req.url())) {
        failedRequests.push({ url: req.url(), status: 0 });
      }
    });
    page.on("response", (res) => {
      if (res.status() >= 400 && failedRequests.length < 40 && !isBeacon(res.url())) {
        failedRequests.push({ url: res.url(), status: res.status() });
      }
    });

    // ---- navigate ---------------------------------------------------------
    // Two-step on purpose: a storefront that keeps a long-lived request open
    // never fires DOMContentLoaded within budget, but its DOM is already there.
    // So on failure we retry with `commit` (headers received) and carry on —
    // the settle + scroll phases below give the DOM its chance to fill in.
    const navStart = Date.now();
    const navBudget = Math.max(4_000, Math.round(deadline.slice(timeoutMs) * 0.55));
    let nav = await attempt(
      "navigate",
      () => page.goto(target.href, { waitUntil: "domcontentloaded", timeout: navBudget }),
      navBudget + 500,
      warnings,
    );
    if (!nav.ok && !deadline.expired) {
      nav = await attempt(
        "navigate-retry-commit",
        () => page.goto(target.href, { waitUntil: "commit", timeout: deadline.slice(8_000) }),
        deadline.slice(8_500),
        warnings,
      );
      if (nav.ok) warnings.push("navigation-settled-at-commit-not-domcontentloaded");
    }
    mark("navigate", navStart);
    if (!nav.ok) {
      return failedCapture(url, warnings, timings, { consoleErrors, failedRequests });
    }
    const httpStatus = nav.value ? nav.value.status() : null;
    throwIfAborted(signal);

    // ---- settle: networkidle, then fonts ----------------------------------
    const settleStart = Date.now();
    await attempt(
      "networkidle",
      () => page.waitForLoadState("networkidle", { timeout: deadline.slice(6_000) }),
      deadline.slice(6_500),
      warnings,
    );
    await attempt(
      "fonts-ready",
      () => page.evaluate("(async () => { await document.fonts.ready; return true; })()"),
      deadline.slice(5_000),
      warnings,
    );
    mark("settle", settleStart);
    throwIfAborted(signal);

    // ---- auto-scroll to trigger lazy media --------------------------------
    const scrollStart = Date.now();
    const scrolled = await attempt(
      "auto-scroll",
      () => page.evaluate(autoScroll, { maxSteps: MAX_SCROLL_STEPS, stepPause: 220 }),
      deadline.slice(11_000),
      warnings,
    );
    mark("scroll", scrollStart);
    throwIfAborted(signal);

    // ---- rendered DOM -----------------------------------------------------
    const htmlStart = Date.now();
    const htmlRes = await attempt("html", () => page.content(), deadline.slice(6_000), warnings);
    const html = htmlRes.ok ? htmlRes.value : "";
    mark("html", htmlStart);
    const finalUrl = page.url();

    if (html && html.length < 6_000) warnings.push(`suspiciously-small-dom-${html.length}b`);
    if (/just a moment|checking your browser|cf-browser-verification|access denied|attention required/i.test(html.slice(0, 4000))) {
      warnings.push("bot-challenge-detected");
    }

    // ---- stylesheets, in cascade order ------------------------------------
    const cssStart = Date.now();
    const css = await collectStylesheets(page, deadline, warnings);
    mark("css", cssStart);

    // ---- fonts ------------------------------------------------------------
    const fontStart = Date.now();
    const fontRes = await attempt("fonts", () => page.evaluate(collectFonts), deadline.slice(5_000), warnings);
    const fonts = normaliseFonts(fontRes.ok ? fontRes.value : null, css, finalUrl);
    mark("fonts", fontStart);

    // ---- asset inventory --------------------------------------------------
    const assetStart = Date.now();
    const assetRes = await attempt("assets", () => page.evaluate(collectAssets), deadline.slice(6_000), warnings);
    const assets = normaliseAssets(assetRes.ok ? assetRes.value : null, fonts, finalUrl);
    mark("assets", assetStart);
    throwIfAborted(signal);

    // ---- blueprint at desktop --------------------------------------------
    const probeSrc = blueprintProbe();
    const probeCall = (opts) => `(${probeSrc})(${JSON.stringify(opts)})`;
    const bpStart = Date.now();
    const desktopProbe = await attempt(
      "blueprint-desktop",
      () => page.evaluate(probeCall({ pageKind, maxElements: 12_000 })),
      deadline.slice(10_000),
      warnings,
    );
    mark("blueprintDesktop", bpStart);

    // ---- full-page screenshot (ground truth for the visual QA loop) -------
    const shotStart = Date.now();
    let screenshot = null;
    const shotRes = await attempt(
      "screenshot",
      () => page.screenshot({ fullPage: true, type: "png", timeout: deadline.slice(12_000), animations: "disabled", scale: "css" }),
      deadline.slice(12_500),
      warnings,
    );
    if (shotRes.ok) screenshot = shotRes.value;
    else {
      const fallback = await attempt(
        "screenshot-viewport-fallback",
        () => page.screenshot({ fullPage: false, type: "png", timeout: deadline.slice(6_000) }),
        deadline.slice(6_500),
        warnings,
      );
      if (fallback.ok) { screenshot = fallback.value; warnings.push("screenshot-is-viewport-only"); }
    }
    mark("screenshot", shotStart);

    // ---- mobile pass ------------------------------------------------------
    let mobileProbe = null;
    let screenshotMobile = null;
    if (mobileBlueprint && !deadline.expired) {
      const mStart = Date.now();
      const resized = await attempt(
        "mobile-resize",
        async () => {
          await page.setViewportSize(MOBILE_VIEWPORT);
          await page.evaluate(`(async () => { window.scrollTo(0, 0); await new Promise(r => setTimeout(r, 500)); return true; })()`);
          return true;
        },
        deadline.slice(4_000),
        warnings,
      );
      if (resized.ok) {
        const mp = await attempt(
          "blueprint-mobile",
          () => page.evaluate(probeCall({ pageKind, maxElements: 12_000 })),
          deadline.slice(9_000),
          warnings,
        );
        if (mp.ok) mobileProbe = mp.value;
        if (mobileScreenshot) {
          const ms = await attempt(
            "screenshot-mobile",
            () => page.screenshot({ fullPage: true, type: "png", timeout: deadline.slice(9_000), animations: "disabled", scale: "css" }),
            deadline.slice(9_500),
            warnings,
          );
          if (ms.ok) screenshotMobile = ms.value;
        }
      }
      mark("blueprintMobile", mStart);
    }

    const blueprint = summariseBlueprint({
      desktop: desktopProbe.ok ? desktopProbe.value : { error: desktopProbe.error },
      mobile: mobileProbe,
    });
    for (const w of blueprint.warnings || []) warnings.push("blueprint: " + w);

    timings.total = Date.now() - t0;

    return {
      ok: true,
      url: target.href,
      finalUrl,
      httpStatus,
      pageKind: blueprint.pageKind || pageKind || "other",
      html,
      htmlBytes: Buffer.byteLength(html, "utf8"),
      css,
      cssBytes: css.reduce((n, s) => n + (s.bytes || 0), 0),
      fonts,
      screenshot,
      screenshotSize: pngSize(screenshot),
      screenshotMobile,
      screenshotMobileSize: pngSize(screenshotMobile),
      assets,
      blueprint,
      platform: blueprint.platform || null,
      document: scrolled.ok ? scrolled.value : null,
      viewport,
      diagnostics: { consoleErrors, failedRequests: failedRequests.slice(0, 20) },
      timings,
      warnings,
    };
  } catch (err) {
    warnings.push("capture-page-threw: " + (err && err.message ? err.message : String(err)));
    timings.total = Date.now() - t0;
    return failedCapture(url, warnings, timings, { consoleErrors, failedRequests });
  } finally {
    try { await context.close(); } catch { /* context already torn down */ }
  }
}

function failedCapture(url, warnings, timings, extra = {}) {
  return {
    ok: false,
    url,
    finalUrl: null,
    httpStatus: null,
    pageKind: null,
    html: "",
    htmlBytes: 0,
    css: [],
    cssBytes: 0,
    fonts: { faces: [], files: [], families: [], resolved: false },
    screenshot: null,
    screenshotSize: null,
    screenshotMobile: null,
    screenshotMobileSize: null,
    assets: { images: [], backgrounds: [], fonts: [], videos: [], iframes: [], scripts: [] },
    blueprint: { ok: false, warnings: ["capture-failed"] },
    platform: null,
    document: null,
    diagnostics: { consoleErrors: extra.consoleErrors || [], failedRequests: extra.failedRequests || [] },
    timings,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Stylesheets
// ---------------------------------------------------------------------------

/**
 * One ordered array of every stylesheet, inline and external, with its source
 * URL. External sheets are fetched IN THE PAGE (right referer/cookies), with a
 * CSSOM read as the fallback when the fetch is refused.
 */
async function collectStylesheets(page, deadline, warnings) {
  const manifestRes = await attempt(
    "css-manifest",
    () => page.evaluate(collectStyleManifest),
    deadline.slice(5_000),
    warnings,
  );
  if (!manifestRes.ok) return [];
  const manifest = manifestRes.value || [];
  const out = [];
  let budget = MAX_STYLESHEET_BYTES;

  for (const entry of manifest) {
    if (out.length >= MAX_STYLESHEETS) {
      warnings.push(`css-truncated-after-${MAX_STYLESHEETS}-sheets`);
      break;
    }
    if (entry.kind === "inline") {
      const text = entry.text || "";
      out.push({
        index: entry.index, kind: "inline", href: null, media: entry.media,
        text, bytes: Buffer.byteLength(text, "utf8"), source: "inline", error: null,
      });
      continue;
    }
    if (deadline.remaining < 800) {
      out.push({ index: entry.index, kind: "external", href: entry.href, media: entry.media, text: "", bytes: 0, source: "skipped", error: "budget-exhausted" });
      continue;
    }
    if (budget <= 0) {
      out.push({ index: entry.index, kind: "external", href: entry.href, media: entry.media, text: "", bytes: 0, source: "skipped", error: "byte-budget-exhausted" });
      continue;
    }

    let text = null;
    let source = null;
    let error = null;

    const fetched = await attempt(
      `css-fetch(${entry.href})`,
      () => page.evaluate(fetchInPage, entry.href),
      Math.min(6_000, Math.max(1_000, deadline.remaining)),
      [], // fetch failures are expected; recorded per-sheet instead of globally
    );
    if (fetched.ok && fetched.value && fetched.value.ok) {
      text = fetched.value.text;
      source = "in-page-fetch";
    } else {
      const status = fetched.ok && fetched.value ? fetched.value.status : 0;
      error = `fetch-status-${status}`;
      const cssom = await attempt(
        `css-cssom(${entry.href})`,
        () => page.evaluate(readCssom, entry.href),
        Math.min(4_000, Math.max(1_000, deadline.remaining)),
        [], // as above: this sheet's own `error` field carries the failure
      );
      if (cssom.ok && cssom.value) { text = cssom.value; source = "cssom"; error = error + "-recovered-via-cssom"; }
    }

    // Third resort: fetch from Node with an explicit Referer. Needed for
    // fonts.googleapis.com, whose CSS an in-page fetch cannot read and whose
    // cross-origin CSSOM is unreadable too — and that CSS holds the @font-face
    // src URLs we need to know which faces really resolved.
    if (text == null && deadline.remaining > 1_200) {
      const node = await attempt(
        `css-node-fetch(${entry.href})`,
        async () => {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), Math.min(4_000, deadline.remaining));
          try {
            const res = await fetch(entry.href, {
              signal: ctrl.signal,
              redirect: "follow",
              headers: {
                "user-agent": USER_AGENT,
                accept: "text/css,*/*;q=0.1",
                "accept-language": "en-IN,en;q=0.9",
                referer: page.url(),
              },
            });
            if (!res.ok) return { ok: false, status: res.status };
            return { ok: true, text: await res.text() };
          } finally {
            clearTimeout(timer);
          }
        },
        Math.min(5_000, Math.max(1_000, deadline.remaining)),
        [], // as above: this sheet's own `error` field carries the failure
      );
      if (node.ok && node.value && node.value.ok) {
        text = node.value.text;
        source = "node-fetch";
        error = error + "-recovered-via-node-fetch";
      }
    }

    if (text == null) {
      warnings.push(`stylesheet-unreadable: ${entry.href} (${error})`);
      out.push({ index: entry.index, kind: "external", href: entry.href, media: entry.media, text: "", bytes: 0, source: "failed", error });
      continue;
    }
    const bytes = Buffer.byteLength(text, "utf8");
    budget -= bytes;
    out.push({ index: entry.index, kind: "external", href: entry.href, media: entry.media, text, bytes, source, error });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fonts
// ---------------------------------------------------------------------------

/**
 * `document.fonts` tells us which faces the browser actually loaded but never
 * exposes their `src`. So the URLs come from two other places: @font-face blocks
 * in the CSS we just inlined, and the resource timeline of files that really
 * downloaded. Both get merged and matched back to family names.
 */
function normaliseFonts(raw, css, baseUrl) {
  const faces = raw && Array.isArray(raw.faces) ? raw.faces : [];
  const timelineFiles = raw && Array.isArray(raw.files) ? raw.files : [];

  const declared = [];
  const fontFaceRe = /@font-face\s*\{([^}]*)\}/gi;
  for (const sheet of css || []) {
    if (!sheet.text) continue;
    let m;
    fontFaceRe.lastIndex = 0;
    while ((m = fontFaceRe.exec(sheet.text)) !== null) {
      const body = m[1];
      const famMatch = /font-family\s*:\s*([^;]+)/i.exec(body);
      const family = famMatch ? famMatch[1].trim().replace(/^["']|["']$/g, "") : null;
      const weightMatch = /font-weight\s*:\s*([^;]+)/i.exec(body);
      const styleMatch = /font-style\s*:\s*([^;]+)/i.exec(body);
      const urls = [];
      const urlRe = /url\((['"]?)([^'")]+)\1\)/gi;
      let um;
      while ((um = urlRe.exec(body)) !== null) {
        const raw2 = um[2];
        if (raw2.startsWith("data:")) { urls.push("data:inline"); continue; }
        const abs = safeUrl(raw2, sheet.href || baseUrl);
        urls.push(abs ? abs.href : raw2);
      }
      declared.push({
        family,
        weight: weightMatch ? weightMatch[1].trim() : null,
        style: styleMatch ? styleMatch[1].trim() : null,
        urls,
        sheet: sheet.href || "inline",
      });
      if (declared.length >= 200) break;
    }
  }

  const fileMap = new Map();
  for (const f of timelineFiles) {
    if (!f.url || !FONT_EXT_RE.test(f.url)) continue;
    fileMap.set(f.url, { url: f.url, bytes: f.bytes || 0, family: null, from: "resource-timing" });
  }
  for (const d of declared) {
    for (const u of d.urls) {
      if (u === "data:inline") continue;
      const existing = fileMap.get(u);
      if (existing) { existing.family = existing.family || d.family; }
      else fileMap.set(u, { url: u, bytes: 0, family: d.family, from: "font-face-rule" });
    }
  }

  const loaded = faces.filter((f) => f.status === "loaded");
  const families = [];
  for (const f of loaded) if (f.family && !families.includes(f.family)) families.push(f.family);

  function firstFamily(stack) {
    if (!stack) return null;
    return String(stack).split(",")[0].trim().replace(/^["']|["']$/g, "") || null;
  }
  const headingFamily = firstFamily(raw && raw.headingStack);
  const bodyFamily = firstFamily(raw && raw.bodyStack);

  // "resolved" = the family the page renders body text in is one the browser
  // actually finished loading (or is a legitimate system stack).
  const SYSTEM = /^(-apple-system|blinkmacsystemfont|system-ui|segoe ui|helvetica|helvetica neue|arial|roboto|sans-serif|serif|inherit|ui-sans-serif)$/i;
  const bodyResolved = !!bodyFamily && (families.some((f) => f.toLowerCase() === bodyFamily.toLowerCase()) || SYSTEM.test(bodyFamily));
  const headingResolved = !!headingFamily && (families.some((f) => f.toLowerCase() === headingFamily.toLowerCase()) || SYSTEM.test(headingFamily));

  return {
    faces: loaded.slice(0, 60),
    declaredCount: declared.length,
    unloadedCount: faces.length - loaded.length,
    families,
    files: Array.from(fileMap.values()).slice(0, 80),
    used: {
      headingFamily, headingStack: (raw && raw.headingStack) || null,
      bodyFamily, bodyStack: (raw && raw.bodyStack) || null,
    },
    resolved: bodyResolved && (headingResolved || !headingFamily),
    bodyResolved,
    headingResolved,
    status: (raw && raw.ready) || null,
  };
}

// ---------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------

function normaliseAssets(raw, fonts, baseUrl) {
  const images = [];
  for (const img of (raw && raw.images) || []) {
    const abs = safeUrl(img.src, baseUrl);
    images.push({
      url: abs ? abs.href : img.src,
      naturalWidth: img.naturalWidth || null,
      naturalHeight: img.naturalHeight || null,
      displayWidth: img.displayWidth || null,
      displayHeight: img.displayHeight || null,
      alt: img.alt || null,
      lazy: img.loading === "lazy",
      loaded: !!img.complete,
      srcset: img.srcset || null,
    });
  }
  return {
    images,
    backgrounds: (raw && raw.backgrounds) || [],
    fonts: (fonts && fonts.files) || [],
    videos: (raw && raw.videos) || [],
    iframes: (raw && raw.iframes) || [],
    scripts: (raw && raw.scripts) || [],
    counts: {
      images: images.length,
      imagesUnloaded: images.filter((i) => !i.loaded).length,
      backgrounds: ((raw && raw.backgrounds) || []).length,
      fonts: ((fonts && fonts.files) || []).length,
      iframes: ((raw && raw.iframes) || []).length,
      scripts: ((raw && raw.scripts) || []).length,
    },
  };
}

// ---------------------------------------------------------------------------
// Page discovery
// ---------------------------------------------------------------------------

// Collection-path matching lives in the blueprint probe (it classifies the
// anchors while it can still see the DOM); this module only re-tests the PRODUCT
// shape, to keep a product URL out of the collection fallback below.
const PRODUCT_PATH_RE = /\/products?\/[^/?#]+|\/p\/[^/?#]+|\/pd\/[^/?#]+|\/dp\/[^/?#]+|\/item\/[^/?#]+/i;
const CATEGORY_WORD_RE = /\b(men|women|kids|shop|new|arrival|collection|category|all|sale|tshirt|t-shirt|shirt|top|bottom|dress|shoes|bags|skin|hair|face|makeup|audio|watch|best ?seller|trending)\b/i;
const NON_PAGE_RE = /\/(cart|checkout|account|login|register|search|blogs?|pages\/(contact|about|faq|policy|policies|terms|privacy|shipping|refund))\b/i;

/**
 * Pick a PDP and a collection URL from what the home DOM actually contains.
 * Nothing is synthesised: every candidate is an `<a href>` that was really on
 * the page. When there is no such link we return null, per the spec.
 */
export function discoverPages(blueprint, finalUrl) {
  const warnings = [];
  const origin = safeUrl(finalUrl) ? safeUrl(finalUrl).origin : null;
  const links = (blueprint && blueprint.links) || { products: [], collections: [], nav: [], gridFirst: [] };

  // Also the security boundary for the sub-page captures: every URL that comes
  // out of here is fed straight to capturePage -> page.goto, and it came off a
  // stranger's DOM. Requiring the final URL's own origin rules out every other
  // scheme and host a hostile storefront could aim us at (file:, data:, an
  // intranet address). The `!origin` arm only fires if the captured page's own
  // URL failed to parse, which page.url() does not do.
  const sameOrigin = (u) => {
    const parsed = safeUrl(u);
    return parsed && (!origin || parsed.origin === origin) && !NON_PAGE_RE.test(parsed.pathname);
  };

  // --- PDP -----------------------------------------------------------------
  let pdp = null;
  let pdpConfidence = null;

  // 1. a product-shaped URL sitting inside the detected product grid
  const gridProducts = (links.products || []).filter((l) => l.inGrid && sameOrigin(l.url));
  if (gridProducts.length) { pdp = gridProducts[0].url; pdpConfidence = "high:grid+product-path"; }

  // 2. any product-shaped URL, visible ones first
  if (!pdp) {
    const byPath = (links.products || []).filter((l) => sameOrigin(l.url));
    byPath.sort((a, b) => (Number(b.visible) - Number(a.visible)) || (Number(b.hasImage) - Number(a.hasImage)));
    if (byPath.length) { pdp = byPath[0].url; pdpConfidence = "medium:product-path"; }
  }

  // 3. the first anchor out of a real product-grid card — platform-agnostic, and
  //    the only thing that works on storefronts with no /products/ convention
  if (!pdp) {
    const gridFirst = (links.gridFirst || []).filter((l) => sameOrigin(l.url) && l.url !== finalUrl);
    if (gridFirst.length) { pdp = gridFirst[0].url; pdpConfidence = "medium:grid-card-anchor"; }
  }
  if (!pdp) warnings.push("no-pdp-link-found-in-dom");

  // --- collection ----------------------------------------------------------
  let collection = null;
  let collectionConfidence = null;
  const collections = (links.collections || []).filter((l) => sameOrigin(l.url));
  const navCollections = collections.filter((l) => l.inNav);
  if (navCollections.length) { collection = navCollections[0].url; collectionConfidence = "high:nav+collection-path"; }
  if (!collection && collections.length) {
    const visibleFirst = collections.slice().sort((a, b) => Number(b.visible) - Number(a.visible));
    collection = visibleFirst[0].url; collectionConfidence = "medium:collection-path";
  }
  if (!collection) {
    // fall back to a real nav link whose own label reads like a category. Still
    // a link that exists in the DOM — we never mint a URL.
    const navCandidates = (links.nav || []).filter((l) => {
      if (!sameOrigin(l.url)) return false;
      const parsed = safeUrl(l.url);
      if (!parsed) return false;
      const segments = parsed.pathname.split("/").filter(Boolean);
      if (segments.length < 1 || segments.length > 2) return false;
      if (PRODUCT_PATH_RE.test(parsed.pathname)) return false;
      return CATEGORY_WORD_RE.test(l.label || "") || CATEGORY_WORD_RE.test(parsed.pathname);
    });
    if (navCandidates.length) {
      collection = navCandidates[0].url;
      collectionConfidence = "low:nav-label-heuristic";
      warnings.push("collection-url-from-nav-label-heuristic");
    }
  }
  if (!collection) warnings.push("no-collection-link-found-in-dom");

  return { pdp, pdpConfidence, collection, collectionConfidence, warnings };
}

// ---------------------------------------------------------------------------
// captureSite
// ---------------------------------------------------------------------------

/**
 * Capture `/` plus one discovered PDP and one discovered collection, inside a
 * single browser and a single wall-clock budget.
 *
 * @param {string} url
 * @param {{signal?: AbortSignal, timeoutMs?: number, viewport?: {width:number,height:number}, pageTimeoutMs?: number, mobileScreenshot?: boolean}} [options]
 */
export async function captureSite(url, options = {}) {
  const {
    signal,
    timeoutMs = SITE_TIMEOUT_MS,
    viewport = DESKTOP_VIEWPORT,
    pageTimeoutMs = PAGE_TIMEOUT_MS,
    mobileScreenshot = false,
  } = options;

  const warnings = [];
  const timings = {};
  const deadline = new Deadline(timeoutMs);
  const t0 = Date.now();

  const entry = safeUrl(url && /^https?:/i.test(url) ? url : `https://${url}`);
  if (!entry) {
    return { home: null, pdp: null, collection: null, platform: null, warnings: ["invalid-url: " + url], timings: { total: 0 } };
  }

  return withBrowser(async (browser) => {
    let home = null;
    let pdp = null;
    let collection = null;
    let platform = null;

    try {
      throwIfAborted(signal);
      const homeStart = Date.now();
      home = await capturePage(entry.href, {
        browser, viewport, signal, pageKind: "home", mobileScreenshot,
        timeoutMs: deadline.slice(pageTimeoutMs),
      });
      timings.home = Date.now() - homeStart;
      for (const w of home.warnings || []) warnings.push("home: " + w);
      platform = home.platform || null;

      if (!home.ok) {
        warnings.push("home-capture-failed-skipping-subpages");
        timings.total = Date.now() - t0;
        return { home, pdp: null, collection: null, platform, warnings, timings };
      }

      const discovery = discoverPages(home.blueprint, home.finalUrl);
      for (const w of discovery.warnings) warnings.push("discovery: " + w);

      const grab = async (label, target, kind, via) => {
        if (!target) return null;
        if (deadline.expired || deadline.remaining < 6_000) {
          warnings.push(`${label}-skipped-no-budget-remaining`);
          return null;
        }
        throwIfAborted(signal);
        const started = Date.now();
        const page = await capturePage(target, {
          browser, viewport, signal, pageKind: kind, mobileScreenshot,
          timeoutMs: deadline.slice(pageTimeoutMs),
        });
        timings[label] = Date.now() - started;
        page.discoveredVia = via;
        for (const w of page.warnings || []) warnings.push(`${label}: ${w}`);
        if (!page.ok) warnings.push(`${label}-capture-failed: ${target}`);
        return page;
      };

      if (discovery.pdp) {
        // PDP first: it carries the most archetype signal (gallery, variants, CTAs)
        pdp = await grab("pdp", discovery.pdp, "pdp", discovery.pdpConfidence);
        collection = await grab("collection", discovery.collection, "collection", discovery.collectionConfidence);
      } else {
        // A home page with no product links at all (bewakoof's gender splash,
        // thesouledstore's banner-only landing) is common. Take the collection
        // first, then discover the PDP from the page that actually lists products.
        collection = await grab("collection", discovery.collection, "collection", discovery.collectionConfidence);
        if (collection && collection.ok) {
          const second = discoverPages(collection.blueprint, collection.finalUrl);
          for (const w of second.warnings) warnings.push("discovery(collection): " + w);
          if (second.pdp) {
            pdp = await grab("pdp", second.pdp, "pdp", "via-collection:" + second.pdpConfidence);
          }
        }
      }
    } catch (err) {
      warnings.push("capture-site-aborted: " + (err && err.message ? err.message : String(err)));
    }

    timings.total = Date.now() - t0;
    return { home, pdp, collection, platform, warnings, timings };
  });
}

const capture = { capturePage, captureSite, withBrowser, discoverPages };
export default capture;
