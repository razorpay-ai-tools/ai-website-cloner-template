/**
 * visual-qa.mjs — objective visual scorer for the replication engine (spec stage 4).
 *
 * Compares a screenshot of OUR served mirror against a screenshot of the REAL storefront
 * and returns a score plus ranked, human-meaningful diff regions so a fixing agent knows
 * WHERE to work, not just that it is losing.
 *
 * Design rules:
 *  - No console.* in this module. It returns data; the CLI prints.
 *  - Both pages get IDENTICAL treatment before capture (animations frozen, lazy content
 *    forced in, scrolled to top, same third-party blocking, same masks) — otherwise the
 *    number measures nondeterminism, not replication quality.
 *  - Full-page heights almost never match. We crop to the shared box and REPORT the crop
 *    instead of silently comparing different amounts of page.
 *  - Always closes browsers it launched, in a finally.
 *
 * Deps: playwright (already used by capture), pixelmatch + pngjs (tiny, pure JS).
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';

/* ------------------------------------------------------------------ constants */

export const DEFAULT_VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

/**
 * Requests aborted on BOTH pages. Our mirror strips merchant scripts, analytics and
 * third-party embeds by construction (engine constraint 3), so leaving them live on the
 * source would compare "site + chat bubble + consent modal" against "sanitised site" and
 * blame the difference on layout. Blocking symmetrically is the apples-to-apples choice.
 */
export const DEFAULT_BLOCK_PATTERNS = [
  'google-analytics.com', 'googletagmanager.com', 'doubleclick.net',
  'connect.facebook.net', 'facebook.com/tr', 'analytics.tiktok.com',
  'clarity.ms', 'hotjar.com', 'hotjar.io', 'fullstory.com', 'mouseflow.com',
  'segment.io', 'segment.com/analytics.js', 'mixpanel.com', 'amplitude.com',
  'sentry.io', 'bugsnag.com', 'newrelic.com', 'nr-data.net',
  'tawk.to', 'crisp.chat', 'intercom.io', 'intercomcdn.com', 'zendesk.com',
  'zdassets.com', 'freshchat.com', 'wati.io', 'gorgias.chat', 'livechatinc.com',
  'pushowl.com', 'webengage.com', 'moengage.com', 'clevertap.com',
  'wisepops.com', 'privy.com', 'klaviyo.com', 'omnisend.com', 'attentivemobile.com',
  'shopifysvc.com/mini-profiler', 'cdn.judge.me', 'loox.io', 'stamped.io',
  'yotpo.com', 'okendo.io', 'shopifycloud.com/beacon',
];

/**
 * Hidden (display:none) on BOTH pages. Only overlays that sit ON TOP of content —
 * consent bars, newsletter popups, chat bubbles, sticky app badges. Hiding an overlay
 * reveals the page underneath, which is the thing we actually want to score. Every
 * selector that matched is reported back so the reader can audit the treatment.
 */
export const DEFAULT_HIDE_SELECTORS = [
  '#onetrust-consent-sdk', '#onetrust-banner-sdk', '.ot-sdk-row',
  '#CybotCookiebotDialog', '.cookiebot', '#cookie-banner', '.cookie-banner',
  '.cookie-consent', '.cc-window', '#gdpr-consent', '[class*="CookieConsent"]',
  '.klaviyo-form', '[class*="needsclick"][class*="kl-private"]', '.kl-private-reset-css-Xuajs1',
  '#tawkchat-container', '.crisp-client', '#intercom-container',
  '#intercom-frame', '#launcher', '#webWidget', '#fc_frame', '#wati-widget',
  '.gorgias-chat-container', '#gorgias-chat-container', '#chat-widget-container',
  '#pushowl-prompt', '#wisepops-root', '.wisepops-popup',
  '[id*="attentive_overlay"], #attentive_creative',
  '.judgeme-badge-container', '.jdgm-widget-actions-wrapper',
];

/** Painted a flat colour in BOTH screenshots — genuinely nondeterministic surfaces. */
export const DEFAULT_MASK_SELECTORS = [
  'video',
  'iframe[src*="youtube"]',
  'iframe[src*="youtu.be"]',
  'iframe[src*="vimeo"]',
  'iframe[src*="instagram"]',
  'model-viewer',
  '[class*="marquee"]',
  '[class*="ticker"]',
];

/* ------------------------------------------------------------------ png helpers */

/** Read width/height straight out of the IHDR chunk — no need to decode pixels. */
function pngSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) throw new Error('not a PNG buffer');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function decodePng(buf) {
  const png = PNG.sync.read(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
  return png; // { width, height, data: RGBA Buffer }
}

/** Crop an already-decoded PNG in place-ish, returning a new PNG of w x h from (0,0). */
function cropTopLeft(png, w, h) {
  if (png.width === w && png.height === h) return png;
  const out = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    const src = y * png.width * 4;
    png.data.copy(out.data, y * w * 4, src, src + w * 4);
  }
  return out;
}

/* ------------------------------------------------------------------ page prep */

const FREEZE_CSS = `
*, *::before, *::after {
  animation-delay: -0.0001s !important;
  animation-duration: 0s !important;
  animation-iteration-count: 1 !important;
  animation-play-state: paused !important;
  transition-duration: 0s !important;
  transition-delay: 0s !important;
  caret-color: transparent !important;
}
html, body { scroll-behavior: auto !important; }
`;

/**
 * Runs inside the page. Returns what it actually did so the caller can report the
 * treatment instead of hiding it.
 */
/* c8 ignore start — browser-context function */
function prepareInPage({ hideSelectors, freezeCss }) {
  const report = { hidden: [], videos: 0, unlocked: false };

  const style = document.createElement('style');
  style.setAttribute('data-visual-qa', 'freeze');
  style.textContent = freezeCss;
  document.head.appendChild(style);

  for (const sel of hideSelectors) {
    let nodes = [];
    try { nodes = Array.from(document.querySelectorAll(sel)); } catch { continue; }
    if (!nodes.length) continue;
    for (const n of nodes) {
      n.style.setProperty('display', 'none', 'important');
      n.style.setProperty('visibility', 'hidden', 'important');
    }
    report.hidden.push({ selector: sel, count: nodes.length });
  }

  // Consent/newsletter overlays often lock the scroll container; unlock so full-page
  // capture sees the whole document rather than one frozen viewport.
  for (const el of [document.documentElement, document.body]) {
    const cs = getComputedStyle(el);
    if (cs.overflow === 'hidden' || cs.position === 'fixed') {
      el.style.setProperty('overflow', 'visible', 'important');
      el.style.setProperty('position', 'static', 'important');
      report.unlocked = true;
    }
  }

  for (const v of document.querySelectorAll('video')) {
    try { v.pause(); v.currentTime = 0; v.removeAttribute('autoplay'); report.videos++; } catch { /* ignore */ }
  }
  for (const el of document.querySelectorAll('img[loading="lazy"]')) el.loading = 'eager';

  return report;
}
/* c8 ignore stop */

/* c8 ignore start — browser-context function */
async function autoScrollInPage({ step, pauseMs }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let y = 0;
  const max = 60; // hard cap so an infinite-scroll page cannot run away with the budget
  for (let i = 0; i < max; i++) {
    const h = document.documentElement.scrollHeight;
    y += step;
    window.scrollTo(0, y);
    await sleep(pauseMs);
    if (y >= h) break;
  }
  window.scrollTo(0, 0);
  await sleep(pauseMs);
  return document.documentElement.scrollHeight;
}
/* c8 ignore stop */

/* ------------------------------------------------------------------ screenshot */

/**
 * Screenshot one URL, deterministically.
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {{width:number,height:number}} [opts.viewport]
 * @param {number} [opts.timeoutMs]      total budget for this page (default 45000)
 * @param {import('playwright').Browser} [opts.browser]  reuse a launched browser
 * @param {boolean} [opts.fullPage]      default true
 * @param {string[]} [opts.hideSelectors]
 * @param {string[]} [opts.maskSelectors]
 * @param {string[]|false} [opts.blockPatterns] false disables third-party blocking
 * @param {number} [opts.settleMs]
 * @returns {Promise<{png:Buffer,width:number,height:number,url:string,treatment:object}>}
 */
export async function screenshotUrl(url, opts = {}) {
  const {
    viewport = DEFAULT_VIEWPORTS[0],
    timeoutMs = 45_000,
    browser: sharedBrowser,
    fullPage = true,
    hideSelectors = DEFAULT_HIDE_SELECTORS,
    maskSelectors = DEFAULT_MASK_SELECTORS,
    blockPatterns = DEFAULT_BLOCK_PATTERNS,
    settleMs = 500,
    scrollStep = 700,
    scrollPauseMs = 120,
  } = opts;

  const deadline = Date.now() + timeoutMs;
  const left = (reserve = 0) => Math.max(1000, deadline - Date.now() - reserve);

  let browser = sharedBrowser;
  let ownsBrowser = false;
  let context;
  // Declared whole up front: `treatment` is the audit trail this function returns,
  // and a reader should be able to see its full shape without hunting assignments.
  const treatment = { blocked: 0, hidden: [], masked: [], unlocked: false, httpStatus: null, warnings: [] };

  try {
    if (!browser) {
      const { chromium } = await import('playwright');
      browser = await chromium.launch({ args: ['--force-color-profile=srgb', '--font-render-hinting=none'] });
      ownsBrowser = true;
    }

    context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
      colorScheme: 'light',
      // Same UA for source and mirror. We deliberately do NOT emulate a mobile UA:
      // asymmetric emulation would compare a mobile source against a desktop mirror.
      ignoreHTTPSErrors: true,
    });
    context.setDefaultTimeout(Math.min(20_000, timeoutMs));

    if (blockPatterns && blockPatterns.length) {
      await context.route('**/*', (route) => {
        const u = route.request().url();
        if (blockPatterns.some((p) => u.includes(p))) {
          treatment.blocked++;
          return route.abort();
        }
        return route.continue();
      });
    }

    const page = await context.newPage();
    page.on('dialog', (d) => d.dismiss().catch(() => {}));
    await page.addStyleTag({ content: FREEZE_CSS }).catch(() => {});

    let response;
    try {
      response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: left(15_000) });
    } catch (err) {
      // A storefront holding a long-lived request open never fires DOMContentLoaded
      // inside budget even though its DOM is there. Retry at `commit` and carry on;
      // if THAT throws, the throw escapes to compareUrls, which records the viewport
      // as failed rather than scoring a blank page.
      treatment.warnings.push(`goto(domcontentloaded) failed: ${err.message.split('\n')[0]}`);
      response = await page.goto(url, { waitUntil: 'commit', timeout: left(10_000) });
    }
    treatment.httpStatus = response ? response.status() : null;
    if (treatment.httpStatus && treatment.httpStatus >= 400) {
      treatment.warnings.push(`HTTP ${treatment.httpStatus} — this is an error page, not the real page`);
    }

    try {
      await page.waitForLoadState('networkidle', { timeout: Math.min(8000, left(8000)) });
    } catch {
      treatment.warnings.push('networkidle not reached within budget');
    }

    const prep = await page.evaluate(prepareInPage, { hideSelectors, freezeCss: FREEZE_CSS });
    treatment.hidden = prep.hidden;
    treatment.unlocked = prep.unlocked;
    treatment.videosPaused = prep.videos;

    // Force lazy content in, then return to the top so a carousel/parallax mid-flight
    // does not read as a replication failure.
    try {
      await page.evaluate(autoScrollInPage, { step: scrollStep, pauseMs: scrollPauseMs });
    } catch (err) {
      treatment.warnings.push(`auto-scroll failed: ${err.message.split('\n')[0]}`);
    }

    try {
      await page.evaluate(() => document.fonts && document.fonts.ready);
    } catch { treatment.warnings.push('document.fonts.ready unavailable'); }

    // Re-apply the freeze: hydration after scroll can add nodes/animations.
    await page.evaluate(prepareInPage, { hideSelectors, freezeCss: FREEZE_CSS }).catch(() => {});
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await page.waitForTimeout(settleMs);

    const mask = [];
    for (const sel of maskSelectors) {
      let count = 0;
      try { count = await page.locator(sel).count(); } catch { continue; }
      if (count > 0) {
        mask.push(page.locator(sel));
        treatment.masked.push({ selector: sel, count });
      }
    }

    const png = await page.screenshot({
      fullPage,
      animations: 'disabled',
      caret: 'hide',
      scale: 'css',
      mask,
      maskColor: '#000000',
      timeout: left(0),
      type: 'png',
    });

    const { width, height } = pngSize(png);
    return { png, width, height, url, treatment };
  } finally {
    if (context) await context.close().catch(() => {});
    if (ownsBrowser && browser) await browser.close().catch(() => {});
  }
}

/* ------------------------------------------------------------------ diff */

/**
 * Pixel-diff two PNGs. Handles differing sizes by cropping both to the shared top-left
 * box and reporting exactly how much of each side was discarded.
 *
 * @param {Buffer} aPng  source (ground truth)
 * @param {Buffer} bPng  mirror (ours)
 * @param {object} [opts]
 * @param {number} [opts.threshold] pixelmatch colour-distance threshold (0..1), default 0.1
 * @returns {Promise<{score:number,diffPng:Buffer,width:number,height:number,
 *                    mismatchedPixels:number,totalPixels:number,crop:object}>}
 */
export async function comparePngs(aPng, bPng, opts = {}) {
  const { threshold = 0.1, includeAA = true, alpha = 0.12 } = opts;

  const a0 = decodePng(aPng);
  const b0 = decodePng(bPng);

  const width = Math.min(a0.width, b0.width);
  const height = Math.min(a0.height, b0.height);

  const crop = {
    comparedWidth: width,
    comparedHeight: height,
    source: { width: a0.width, height: a0.height },
    mirror: { width: b0.width, height: b0.height },
    sourceRowsCropped: a0.height - height,
    mirrorRowsCropped: b0.height - height,
    sourceColsCropped: a0.width - width,
    mirrorColsCropped: b0.width - width,
    heightRatio: Math.min(a0.height, b0.height) / Math.max(a0.height, b0.height),
    // Fraction of the taller page that was NOT scored at all.
    unscoredFractionOfSource: a0.height ? (a0.height - height) / a0.height : 0,
    unscoredFractionOfMirror: b0.height ? (b0.height - height) / b0.height : 0,
  };

  const a = cropTopLeft(a0, width, height);
  const b = cropTopLeft(b0, width, height);
  const diff = new PNG({ width, height });

  const mismatchedPixels = pixelmatch(a.data, b.data, diff.data, width, height, {
    threshold,
    includeAA,
    alpha,                    // faded greyscale backdrop -> red is unambiguous
    diffColor: [255, 0, 0],
    aaColor: [255, 255, 0],
  });

  const totalPixels = width * height;
  return {
    score: totalPixels ? 1 - mismatchedPixels / totalPixels : 0,
    diffPng: PNG.sync.write(diff),
    width,
    height,
    mismatchedPixels,
    totalPixels,
    crop,
  };
}

/* ------------------------------------------------------------------ regions */

/** Is this diff-image pixel a mismatch marker? red = diff, yellow = anti-aliased diff. */
function isMismatchPixel(r, g, b) {
  if (r > 180 && g < 110 && b < 110) return true;           // diffColor red
  if (r > 180 && g > 180 && b < 110) return true;           // aaColor yellow
  return false;
}

function bandFor(y, h, { pageHeight, viewportHeight, headerHeight }) {
  const mid = y + h / 2;
  if (mid <= headerHeight) return 'header';
  const footerStart = pageHeight - Math.max(360, pageHeight * 0.12);
  if (mid >= footerStart) return 'footer';
  if (mid <= viewportHeight) return 'hero';
  if (pageHeight <= viewportHeight * 1.4) return 'body';
  return 'grid';
}

/**
 * A tall region can straddle several bands. Return the band that owns the most rows plus
 * the full list, so "grid" never silently hides the fact that the header is in there too.
 */
function bandsForBox(y, h, geom) {
  const rows = {};
  const stepCount = Math.min(64, Math.max(1, h));
  for (let i = 0; i < stepCount; i++) {
    const yy = y + Math.floor((i * h) / stepCount);
    const b = bandFor(yy, 1, geom);
    rows[b] = (rows[b] || 0) + 1;
  }
  const spans = Object.entries(rows).sort((a, b) => b[1] - a[1]);
  return { band: spans[0][0], spans: spans.map(([n]) => n) };
}

/**
 * Aggregate a pixel diff into a coarse grid, merge contiguous hot cells into boxes, and
 * label each box with the page band it sits in. "score 0.72" tells a fixing agent nothing;
 * "header band, 38% mismatched, box(0,0,1440,88)" tells it where to go.
 *
 * @param {Buffer} diffPng  output of comparePngs
 * @param {number} width
 * @param {number} height
 * @param {object} [opts]
 * @param {number} [opts.gridRows=24]
 * @param {number} [opts.gridCols=12]
 * @param {boolean} [opts.bandLabels=true]
 * @param {number} [opts.hotThreshold=0.08]  cell mismatch fraction that counts as "hot"
 * @param {number} [opts.viewportHeight=900] used only for band naming
 * @param {number} [opts.headerHeight=120]   used only for band naming
 * @returns {Array<{box:{x,y,w,h}, mismatchFraction:number, mismatchedPixels:number,
 *                  band:string, cells:number}>} sorted worst-first
 */
export function rankDiffRegions(diffPng, width, height, opts = {}) {
  const {
    gridRows = 24,
    gridCols = 12,
    bandLabels = true,
    hotThreshold = 0.08,
    viewportHeight = 900,
    headerHeight = 120,
  } = opts;

  if (!width || !height) return [];
  const png = decodePng(diffPng);
  const W = Math.min(width, png.width);
  const H = Math.min(height, png.height);

  const rows = Math.max(1, Math.min(gridRows, H));
  const cols = Math.max(1, Math.min(gridCols, W));

  // Row/col boundaries (integer, remainder absorbed by the last cell).
  const rowEdges = Array.from({ length: rows + 1 }, (_, i) => Math.round((i * H) / rows));
  const colEdges = Array.from({ length: cols + 1 }, (_, i) => Math.round((i * W) / cols));

  const counts = new Float64Array(rows * cols);
  for (let y = 0; y < H; y++) {
    // binary-search-free row lookup: rows are monotonic and small
    let r = Math.min(rows - 1, Math.floor((y * rows) / H));
    while (r > 0 && y < rowEdges[r]) r--;
    while (r < rows - 1 && y >= rowEdges[r + 1]) r++;
    const base = y * png.width * 4;
    for (let x = 0; x < W; x++) {
      const i = base + x * 4;
      if (!isMismatchPixel(png.data[i], png.data[i + 1], png.data[i + 2])) continue;
      let c = Math.min(cols - 1, Math.floor((x * cols) / W));
      while (c > 0 && x < colEdges[c]) c--;
      while (c < cols - 1 && x >= colEdges[c + 1]) c++;
      counts[r * cols + c]++;
    }
  }

  const cellArea = (r, c) =>
    (rowEdges[r + 1] - rowEdges[r]) * (colEdges[c + 1] - colEdges[c]);

  const hot = new Uint8Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const area = cellArea(r, c) || 1;
      if (counts[r * cols + c] / area >= hotThreshold) hot[r * cols + c] = 1;
    }
  }

  // 1) merge horizontally contiguous hot cells inside each row -> runs
  const runs = [];
  for (let r = 0; r < rows; r++) {
    let c = 0;
    while (c < cols) {
      if (!hot[r * cols + c]) { c++; continue; }
      let end = c;
      while (end + 1 < cols && hot[r * cols + end + 1]) end++;
      let px = 0;
      for (let k = c; k <= end; k++) px += counts[r * cols + k];
      runs.push({ r, c0: c, c1: end, px });
      c = end + 1;
    }
  }

  // 2) merge vertically stacked runs with the identical column span -> bands
  const used = new Array(runs.length).fill(false);
  const regions = [];
  for (let i = 0; i < runs.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const g = { ...runs[i], r1: runs[i].r };
    for (let j = i + 1; j < runs.length; j++) {
      if (used[j]) continue;
      if (runs[j].c0 === g.c0 && runs[j].c1 === g.c1 && runs[j].r === g.r1 + 1) {
        used[j] = true;
        g.r1 = runs[j].r;
        g.px += runs[j].px;
      }
    }
    const x = colEdges[g.c0];
    const y = rowEdges[g.r];
    const w = colEdges[g.c1 + 1] - x;
    const h = rowEdges[g.r1 + 1] - y;
    const area = w * h || 1;
    const labels = bandLabels
      ? bandsForBox(y, h, { pageHeight: H, viewportHeight, headerHeight })
      : { band: undefined, spans: undefined };
    regions.push({
      box: { x, y, w, h },
      mismatchFraction: g.px / area,
      mismatchedPixels: Math.round(g.px),
      cells: (g.c1 - g.c0 + 1) * (g.r1 - g.r + 1),
      band: labels.band,
      spans: labels.spans,
    });
  }

  // Worst-first = most damage done, not the highest percentage of a tiny cell.
  regions.sort((a, b) => b.mismatchedPixels - a.mismatchedPixels);
  return regions;
}

/**
 * Per-band aggregate mismatch — always meaningful even when the whole page is broken and
 * region merging collapses into one blob.
 */
export function bandStats(diffPng, width, height, opts = {}) {
  const { viewportHeight = 900, headerHeight = 120 } = opts;
  const png = decodePng(diffPng);
  const W = Math.min(width, png.width);
  const H = Math.min(height, png.height);
  const acc = {};
  for (let y = 0; y < H; y++) {
    const band = bandFor(y, 1, { pageHeight: H, viewportHeight, headerHeight });
    const a = (acc[band] ||= { band, mismatchedPixels: 0, totalPixels: 0 });
    a.totalPixels += W;
    const base = y * png.width * 4;
    for (let x = 0; x < W; x++) {
      const i = base + x * 4;
      if (isMismatchPixel(png.data[i], png.data[i + 1], png.data[i + 2])) a.mismatchedPixels++;
    }
  }
  return Object.values(acc)
    .map((a) => ({ ...a, mismatchFraction: a.totalPixels ? a.mismatchedPixels / a.totalPixels : 0 }))
    .sort((x, y) => y.mismatchedPixels - x.mismatchedPixels);
}

/* ------------------------------------------------------------------ compareUrls */

function slugify(s) {
  return String(s).replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-|-$/g, '').slice(0, 60).toLowerCase() || 'page';
}

/**
 * Full QA pass: screenshot source + mirror at each viewport, diff, rank regions, write PNGs.
 *
 * @param {string} sourceUrl  the real storefront (ground truth)
 * @param {string} mirrorUrl  our served mirror
 * @param {object} [opts]
 * @param {Array<{width:number,height:number}>} [opts.viewports]
 * @param {string} [opts.outDir]  where source/mirror/diff PNGs are written
 * @param {string} [opts.label]   filename prefix (defaults to a slug of mirrorUrl)
 * @param {number} [opts.timeoutMs] per-page budget
 * @param {number} [opts.threshold] pixelmatch threshold
 * @param {number} [opts.maxRegions] regions kept per viewport (default 10)
 * @param {number} [opts.gateScore] reference gate (default 0.90, per spec stage 4)
 * @returns {Promise<{score:number, perViewport:Array, summary:object}>}
 */
export async function compareUrls(sourceUrl, mirrorUrl, opts = {}) {
  const {
    viewports = DEFAULT_VIEWPORTS,
    outDir,
    label = slugify(mirrorUrl),
    timeoutMs = 45_000,
    threshold = 0.1,
    maxRegions = 10,
    gateScore = 0.9,
    gridRows = 24,
    gridCols = 12,
    hotThreshold = 0.08,
    headerHeight = 120,
    browser: sharedBrowser,
  } = opts;

  let browser = sharedBrowser;
  let ownsBrowser = false;
  const perViewport = [];
  const startedAt = Date.now();

  try {
    if (!browser) {
      const { chromium } = await import('playwright');
      browser = await chromium.launch({ args: ['--force-color-profile=srgb', '--font-render-hinting=none'] });
      ownsBrowser = true;
    }
    if (outDir) await mkdir(outDir, { recursive: true });

    for (const viewport of viewports) {
      const vp = `${viewport.width}x${viewport.height}`;
      const entry = { viewport, viewportLabel: vp };
      try {
        const shot = { viewport, timeoutMs, browser, ...pickShotOpts(opts) };
        const src = await screenshotUrl(sourceUrl, shot);
        const mir = await screenshotUrl(mirrorUrl, shot);

        const cmp = await comparePngs(src.png, mir.png, { threshold });
        const regions = rankDiffRegions(cmp.diffPng, cmp.width, cmp.height, {
          gridRows, gridCols, hotThreshold,
          viewportHeight: viewport.height, headerHeight,
        });
        const bands = bandStats(cmp.diffPng, cmp.width, cmp.height, {
          viewportHeight: viewport.height, headerHeight,
        });

        entry.score = cmp.score;
        entry.mismatchedPixels = cmp.mismatchedPixels;
        entry.totalPixels = cmp.totalPixels;
        entry.comparedWidth = cmp.width;
        entry.comparedHeight = cmp.height;
        entry.crop = cmp.crop;
        entry.regions = regions.slice(0, maxRegions);
        entry.regionCount = regions.length;
        entry.bands = bands;
        entry.treatment = { source: src.treatment, mirror: mir.treatment };
        entry.pageHeights = { source: src.height, mirror: mir.height };
        entry.httpStatus = { source: src.treatment.httpStatus, mirror: mir.treatment.httpStatus };
        // A 404/500 renders fine and diffs fine — and the resulting score is a lie.
        entry.usable = !(entry.httpStatus.source >= 400 || entry.httpStatus.mirror >= 400);

        if (outDir) {
          const base = path.join(outDir, `${label}-${vp}`);
          await writeFile(`${base}-source.png`, src.png);
          await writeFile(`${base}-mirror.png`, mir.png);
          await writeFile(`${base}-diff.png`, cmp.diffPng);
          entry.sourcePath = `${base}-source.png`;
          entry.mirrorPath = `${base}-mirror.png`;
          entry.diffPath = `${base}-diff.png`;
        }
      } catch (err) {
        entry.error = err && err.message ? err.message.split('\n')[0] : String(err);
        entry.score = 0;
        entry.regions = [];
      }
      perViewport.push(entry);
    }
  } finally {
    if (ownsBrowser && browser) await browser.close().catch(() => {});
  }

  // A viewport counts toward the headline score only if both sides really loaded.
  const scored = perViewport.filter((v) => !v.error && v.usable !== false);
  const worst = scored.length ? Math.min(...scored.map((v) => v.score)) : 0;
  const mean = scored.length ? scored.reduce((s, v) => s + v.score, 0) / scored.length : 0;

  const caveats = [];
  for (const v of perViewport) {
    if (v.usable === false) {
      caveats.push(
        `${v.viewportLabel}: NOT A VALID COMPARISON — source HTTP ${v.httpStatus.source}, ` +
        `mirror HTTP ${v.httpStatus.mirror}. Treat this score as unusable, not as a low score.`
      );
    }
    if (v.crop && (v.crop.sourceRowsCropped || v.crop.mirrorRowsCropped)) {
      caveats.push(
        `${v.viewportLabel}: page heights differ (source ${v.crop.source.height}px, mirror ${v.crop.mirror.height}px); ` +
        `scored the shared top ${v.comparedHeight}px — ${(Math.max(v.crop.unscoredFractionOfSource, v.crop.unscoredFractionOfMirror) * 100).toFixed(1)}% of the taller page was not scored.`
      );
    }
    for (const side of ['source', 'mirror']) {
      const t = v.treatment && v.treatment[side];
      if (!t) continue;
      if (t.masked && t.masked.length) {
        caveats.push(`${v.viewportLabel} ${side}: masked ${t.masked.map((m) => `${m.selector}x${m.count}`).join(', ')}`);
      }
      if (t.hidden && t.hidden.length) {
        caveats.push(`${v.viewportLabel} ${side}: hid overlay ${t.hidden.map((m) => `${m.selector}x${m.count}`).join(', ')}`);
      }
      for (const w of t.warnings || []) caveats.push(`${v.viewportLabel} ${side}: ${w}`);
    }
    if (v.error) caveats.push(`${v.viewportLabel}: FAILED — ${v.error}`);
  }

  return {
    score: worst,
    perViewport,
    summary: {
      sourceUrl,
      mirrorUrl,
      label,
      worstScore: worst,
      meanScore: mean,
      gateScore,
      passesGate: worst >= gateScore,
      viewportsCompared: scored.length,
      viewportsFailed: perViewport.filter((v) => v.error).length,
      viewportsUnusable: perViewport.filter((v) => v.usable === false).length,
      worstViewport: scored.length
        ? scored.reduce((a, b) => (a.score <= b.score ? a : b)).viewportLabel
        : null,
      topRegions: perViewport
        .flatMap((v) => (v.regions || []).map((r) => ({ ...r, viewport: v.viewportLabel })))
        .sort((a, b) => b.mismatchedPixels - a.mismatchedPixels)
        .slice(0, maxRegions),
      bandRollup: rollupBands(perViewport),
      durationMs: Date.now() - startedAt,
      caveats,
      outDir: outDir || null,
    },
  };
}

function rollupBands(perViewport) {
  const acc = {};
  for (const v of perViewport) {
    for (const b of v.bands || []) {
      const a = (acc[b.band] ||= { band: b.band, mismatchedPixels: 0, totalPixels: 0 });
      a.mismatchedPixels += b.mismatchedPixels;
      a.totalPixels += b.totalPixels;
    }
  }
  return Object.values(acc)
    .map((a) => ({ ...a, mismatchFraction: a.totalPixels ? a.mismatchedPixels / a.totalPixels : 0 }))
    .sort((x, y) => y.mismatchFraction - x.mismatchFraction);
}

function pickShotOpts(opts) {
  const out = {};
  for (const k of ['hideSelectors', 'maskSelectors', 'blockPatterns', 'settleMs', 'fullPage', 'scrollStep', 'scrollPauseMs']) {
    if (opts[k] !== undefined) out[k] = opts[k];
  }
  return out;
}
