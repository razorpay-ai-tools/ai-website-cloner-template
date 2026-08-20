#!/usr/bin/env node
/**
 * gate-fidelity.mjs — the blocking pixel-fidelity gate (agent E1, spec §3).
 *
 *   node scripts/gate-fidelity.mjs --real <url> --mirror <url> [--json]
 *
 * ONE browser session: measures the real page and the mirror page fresh
 * (never cached — the account icon can flap between loads, so both sides are
 * always measured in the same run), screenshots both at 1440×900, clips the
 * chrome band (y 0 → mirror headerBottom + 8) and scores the 14 checks of
 * spec §3. Exit 0 = GATE PASS, 1 = GATE FAIL, 2 = usage error or crash.
 *
 * A rendering agent is done when this exits 0 — not when its code compiles.
 */

import { chromium } from "playwright";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { measureRendered, deltaE76, firstFamilyToken } from "./lib/measure-render.mjs";

const VIEWPORT = { width: 1440, height: 900 };
const NAV_TIMEOUT_MS = 60_000;
const BAND_PIXEL_THRESHOLD = 0.12;
const FOREIGN_HUE_DEG = 40;
const FOREIGN_MIN_KPX = 30;
const NEUTRAL_SAT = 0.15;

/* ---------------------------------------------------------------- usage */

function usageExit(msg) {
  if (msg) process.stderr.write(`gate-fidelity: ${msg}\n`);
  process.stderr.write(
    "usage: node scripts/gate-fidelity.mjs --real <url> --mirror <url> [--json]\n"
  );
  process.exit(2);
}

function parseArgs(argv) {
  const out = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--real") out.real = argv[++i];
    else if (a === "--mirror") out.mirror = argv[++i];
    else if (a === "--json") out.json = true;
    else usageExit(`unknown argument: ${a}`);
  }
  if (!out.real || !out.mirror) usageExit("--real and --mirror are both required");
  for (const [k, v] of [["real", out.real], ["mirror", out.mirror]]) {
    try { new URL(v); } catch { usageExit(`--${k} is not a valid URL: ${v}`); }
  }
  return out;
}

/* ------------------------------------------------------------- colour math */

function hexRgb(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || "");
  if (!m) return null;
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
}

/** HSL saturation of a hex colour (0..1). */
function satOf(hex) {
  const c = hexRgb(hex);
  if (!c) return 0;
  const r = c[0] / 255, g = c[1] / 255, b = c[2] / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  if (max === min) return 0;
  const l = (max + min) / 2;
  const d = max - min;
  return l > 0.5 ? d / (2 - max - min) : d / (max + min);
}

/** HSL hue of a hex colour in degrees (0..360), or null for pure neutrals. */
function hueOf(hex) {
  const c = hexRgb(hex);
  if (!c) return null;
  const r = c[0] / 255, g = c[1] / 255, b = c[2] / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return null;
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

function hueDist(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/* --------------------------------------------------------------- page prep */

/** Deterministic freeze applied AFTER measurement, BEFORE the screenshot
 *  (measurement needs live animation-name for marquee detection). */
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

/** Third-party noise blocked on BOTH sides so the band diff measures
 *  replication quality, not a chat bubble's mood. */
const BLOCK_PATTERNS = [
  "google-analytics.com", "googletagmanager.com", "doubleclick.net",
  "connect.facebook.net", "facebook.com/tr", "analytics.tiktok.com",
  "clarity.ms", "hotjar.com", "fullstory.com", "segment.io", "mixpanel.com",
  "amplitude.com", "sentry.io", "newrelic.com", "nr-data.net",
  "tawk.to", "crisp.chat", "intercom.io", "intercomcdn.com", "zendesk.com",
  "zdassets.com", "freshchat.com", "wati.io", "gorgias.chat",
  "pushowl.com", "webengage.com", "moengage.com", "clevertap.com",
  "wisepops.com", "privy.com", "klaviyo.com", "omnisend.com",
  "attentivemobile.com", "cdn.judge.me", "loox.io", "stamped.io", "yotpo.com",
];

/** Overlays hidden before the screenshot only (measurement stays pure). */
const HIDE_SELECTORS = [
  "#onetrust-consent-sdk", "#onetrust-banner-sdk", "#CybotCookiebotDialog",
  "#cookie-banner", ".cookie-banner", ".cookie-consent", ".cc-window",
  ".klaviyo-form", ".kl-private-reset-css-Xuajs1",
  "#tawkchat-container", ".crisp-client", "#intercom-container", "#launcher",
  "#webWidget", "#fc_frame", "#wati-widget", ".gorgias-chat-container",
  "#chat-widget-container", "#pushowl-prompt", "#wisepops-root",
  "[id*=attentive_overlay]", "#attentive_creative",
];

/* Runs inside the page: logo centre + header bottom, mirroring the exact
 * logo/header discovery of measure-render.mjs (which does not expose rects). */
function probeGeometry() {
  const vw = window.innerWidth;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05;
  };
  const logoCandidates = [
    ...document.querySelectorAll(
      "header img, header svg, [class*=header] img, [class*=Header] img, a[href='/'] img, [class*=logo] img, [class*=Logo] img"
    ),
  ]
    .filter(visible)
    .filter((el) => el.getBoundingClientRect().y < 300)
    .sort((a, b) => a.getBoundingClientRect().y - b.getBoundingClientRect().y);
  const logoImg = logoCandidates[0] || null;

  let headerEl = null;
  if (logoImg) {
    let n = logoImg;
    while (n && n !== document.body) {
      const r = n.getBoundingClientRect();
      if (r.width > vw * 0.8) { headerEl = n; break; }
      n = n.parentElement;
    }
  }
  headerEl = headerEl || document.querySelector("header");
  const hr = headerEl ? headerEl.getBoundingClientRect() : null;

  let logoCx = null;
  if (logoImg) {
    const r = logoImg.getBoundingClientRect();
    logoCx = r.x + r.width / 2;
  } else if (headerEl) {
    const a = [...headerEl.querySelectorAll("a[href='/'], a[href^='/?']")].filter(visible)[0];
    if (a) {
      const r = a.getBoundingClientRect();
      logoCx = r.x + r.width / 2;
    }
  }
  return {
    logoCx: logoCx == null ? null : Math.round(logoCx * 10) / 10,
    headerBottom: hr ? Math.round((hr.y + hr.height) * 10) / 10 : null,
  };
}

/**
 * Load one URL in a fresh context, measure it, and return measurement +
 * geometry + a chrome-band screenshot hook. Throws (→ exit 2) on HTTP >= 400
 * or navigation failure — a gate that scores an error page is lying.
 */
async function loadAndMeasure(browser, url, label) {
  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 1,
    colorScheme: "light",
    ignoreHTTPSErrors: true,
    locale: "en-IN",
    timezoneId: "Asia/Kolkata",
  });
  context.setDefaultTimeout(NAV_TIMEOUT_MS);
  await context.route("**/*", (route) => {
    const u = route.request().url();
    if (BLOCK_PATTERNS.some((p) => u.includes(p))) return route.abort();
    return route.continue();
  });

  // The context is handed back OPEN on success — the caller still needs the page
  // for the band screenshot — so every failure path here has to close it itself.
  // (main()'s finally closes the browser too; this keeps the invariant local.)
  try {
    const page = await context.newPage();
    page.on("dialog", (d) => d.dismiss().catch(() => {}));

    let response;
    try {
      response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    } catch (err) {
      throw new Error(`${label} page failed to load (${url}): ${String(err.message).split("\n")[0]}`);
    }
    const status = response ? response.status() : null;
    if (status != null && status >= 400) {
      throw new Error(`${label} URL returned HTTP ${status} (${url}) — cannot gate an error page`);
    }
    try {
      await page.waitForLoadState("networkidle", { timeout: 10_000 });
    } catch { /* bounded — proceed with what painted */ }
    await page.waitForTimeout(500);

    const measurement = await measureRendered(page, { viewport: VIEWPORT });
    const geometry = await page.evaluate(probeGeometry);

    return { context, page, measurement, geometry, status };
  } catch (err) {
    await context.close().catch(() => {});
    throw err;
  }
}

/** Freeze + hide overlays, then screenshot the chrome band.
 *  Both preparation steps are best-effort on purpose: if a CSP blocks the style
 *  tag or the page navigates under us, a band shot with animations still running
 *  is worth more than no band shot at all — `animations: "disabled"` below is the
 *  screenshot-level backstop, and any residual motion shows up as band-pixel
 *  diff rather than as a crash. */
async function screenshotBand(page, bandHeight) {
  await page.addStyleTag({ content: FREEZE_CSS }).catch(() => {});
  await page.evaluate((selectors) => {
    for (const sel of selectors) {
      let nodes = [];
      // A selector list this long is worth guarding: one unsupported selector
      // must not cost us every later overlay.
      try { nodes = document.querySelectorAll(sel); } catch { continue; }
      for (const n of nodes) {
        n.style.setProperty("display", "none", "important");
      }
    }
    window.scrollTo(0, 0);
  }, HIDE_SELECTORS).catch(() => {});
  await page.waitForTimeout(300);
  const h = Math.max(24, Math.min(Math.round(bandHeight), VIEWPORT.height));
  return page.screenshot({
    clip: { x: 0, y: 0, width: VIEWPORT.width, height: h },
    animations: "disabled",
    caret: "hide",
    scale: "css",
    type: "png",
  });
}

/** Pixel-diff two band PNGs over their shared top-left box. */
function bandMismatchRatio(realPng, mirrorPng) {
  const a = PNG.sync.read(realPng);
  const b = PNG.sync.read(mirrorPng);
  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  if (!width || !height) return { ratio: 1, width, height, mismatched: 0 };
  const crop = (png) => {
    if (png.width === width && png.height === height) return png;
    const out = new PNG({ width, height });
    for (let y = 0; y < height; y++) {
      const src = y * png.width * 4;
      png.data.copy(out.data, y * width * 4, src, src + width * 4);
    }
    return out;
  };
  const ca = crop(a), cb = crop(b);
  const diff = new PNG({ width, height });
  const mismatched = pixelmatch(ca.data, cb.data, diff.data, width, height, {
    threshold: 0.1,
    includeAA: true,
  });
  return { ratio: mismatched / (width * height), width, height, mismatched };
}

/* ------------------------------------------------------------------ checks */

/** The family the page is really rendering in, first token of the first stack we
 *  measured. Same tokeniser measure-render uses, imported rather than re-written
 *  so "font" here can never mean something else than "font" there. */
function renderedFamily(m) {
  return (
    firstFamilyToken(m.type?.h1?.fontFamily) ||
    firstFamilyToken(m.type?.h2?.fontFamily) ||
    firstFamilyToken(m.type?.body?.fontFamily) ||
    null
  );
}

const fmtNum = (n) =>
  n == null || !Number.isFinite(n) ? "n/a" : Math.round(n * 100) / 100 + "";

/**
 * Build the 14 checks. Each check:
 * { check, real, mirror, delta, threshold, result: "PASS"|"FAIL"|"SKIP" }
 */
function buildChecks({ real, mirror, band }) {
  const checks = [];
  const push = (check, realV, mirrorV, delta, threshold, pass, skip = false) =>
    checks.push({
      check,
      real: String(realV ?? "n/a"),
      mirror: String(mirrorV ?? "n/a"),
      delta: String(delta ?? "n/a"),
      threshold,
      result: skip ? "SKIP" : pass ? "PASS" : "FAIL",
    });

  const rm = real.measurement, mm = mirror.measurement;
  const rc = rm.chrome, mc = mm.chrome;

  // page-bg
  {
    const a = rm.roles.surface, b = mm.roles.surface;
    const dE = deltaE76(a, b);
    push("page-bg", a, b, fmtNum(dE), "dE<=3", dE <= 3);
  }

  // announce-bg / announce-h — SKIP both when the real site has no band.
  if (!rc.announcement) {
    push("announce-bg", "no band", mc.announcement ? mc.announcement.bg : "no band", "-", "dE<=5", true, true);
    push("announce-h", "no band", mc.announcement ? mc.announcement.heightPx : "no band", "-", "<=6px", true, true);
  } else if (!mc.announcement) {
    push("announce-bg", rc.announcement.bg, "absent", "Inf", "dE<=5", false);
    push("announce-h", rc.announcement.heightPx, "absent", "Inf", "<=6px", false);
  } else {
    const dE = deltaE76(rc.announcement.bg, mc.announcement.bg);
    push("announce-bg", rc.announcement.bg, mc.announcement.bg, fmtNum(dE), "dE<=5", dE <= 5);
    const dh = Math.abs(rc.announcement.heightPx - mc.announcement.heightPx);
    push("announce-h", rc.announcement.heightPx + "px", mc.announcement.heightPx + "px", fmtNum(dh), "<=6px", dh <= 6);
  }

  // header-bg (schema: header.bg falls back to surface)
  {
    const a = rc.header?.bg ?? rm.roles.surface;
    const b = mc.header?.bg ?? mm.roles.surface;
    const dE = deltaE76(a, b);
    push("header-bg", a, b, fmtNum(dE), "dE<=5", dE <= 5);
  }

  // header-h
  {
    const a = rc.header?.heightPx, b = mc.header?.heightPx;
    if (a == null || b == null) {
      push("header-h", a ?? "unmeasured", b ?? "unmeasured", "n/a", "<=10px", false);
    } else {
      const dh = Math.abs(a - b);
      push("header-h", a + "px", b + "px", fmtNum(dh), "<=10px", dh <= 10);
    }
  }

  // logo-pos
  {
    const a = rc.header?.logoPosition, b = mc.header?.logoPosition;
    push("logo-pos", a, b, a === b ? "match" : "mismatch", "exact", a != null && a === b);
  }

  // logo-cx
  {
    const a = real.geometry.logoCx, b = mirror.geometry.logoCx;
    if (a == null || b == null) {
      push("logo-cx", a ?? "unmeasured", b ?? "unmeasured", "n/a", "<=24px", false);
    } else {
      const d = Math.abs(a - b);
      push("logo-cx", fmtNum(a), fmtNum(b), fmtNum(d), "<=24px", d <= 24);
    }
  }

  // nav-mode
  {
    const a = rc.header?.navMode, b = mc.header?.navMode;
    push("nav-mode", a, b, a === b ? "match" : "mismatch", "exact", a != null && a === b);
  }

  // burger: presence + side
  {
    const a = rc.header?.burger ? rc.header.burger.side : "none";
    const b = mc.header?.burger ? mc.header.burger.side : "none";
    push("burger", a, b, a === b ? "match" : "mismatch", "exact", a === b);
  }

  // actions: exact order
  {
    const a = (rc.header?.actions || []).join(">") || "none";
    const b = (mc.header?.actions || []).join(">") || "none";
    push("actions", a, b, a === b ? "match" : "mismatch", "exact", a === b);
  }

  // ink
  {
    const a = rm.roles.ink, b = mm.roles.ink;
    if (!a || !b) {
      push("ink", a ?? "unmeasured", b ?? "unmeasured", "Inf", "dE<=6", false);
    } else {
      const dE = deltaE76(a, b);
      push("ink", a, b, fmtNum(dE), "dE<=6", dE <= 6);
    }
  }

  // font: rendered family, first token
  {
    const a = renderedFamily(rm), b = renderedFamily(mm);
    const same = a != null && b != null && a.toLowerCase() === b.toLowerCase();
    push("font", a ?? "unmeasured", b ?? "unmeasured", same ? "match" : "mismatch", "exact", same);
  }

  // no-foreign-hue: any mirror colour >=30Kpx whose hue is >40deg from every
  // real palette hue (bg + ink, near-neutrals sat<0.15 skipped on both sides).
  {
    const realHues = [...rm.palette, ...rm.inkPalette]
      .filter((p) => satOf(p.color) >= NEUTRAL_SAT)
      .map((p) => hueOf(p.color))
      .filter((h) => h != null);
    const offenders = [];
    for (const p of mm.palette) {
      if (p.areaKpx < FOREIGN_MIN_KPX) continue;
      if (satOf(p.color) < NEUTRAL_SAT) continue;
      const h = hueOf(p.color);
      if (h == null) continue;
      const near = realHues.some((rh) => hueDist(rh, h) <= FOREIGN_HUE_DEG);
      if (!near) offenders.push(`${p.color}(${p.areaKpx}Kpx,h${Math.round(h)})`);
    }
    push(
      "no-foreign-hue",
      `${realHues.length} real hues`,
      offenders.length ? offenders.join(" ") : "none",
      String(offenders.length),
      "0 allowed",
      offenders.length === 0
    );
  }

  // band-pixels
  {
    push(
      "band-pixels",
      `${band.width}x${band.height}`,
      `${band.mismatched}px diff`,
      fmtNum(band.ratio),
      `<=${BAND_PIXEL_THRESHOLD}`,
      band.ratio <= BAND_PIXEL_THRESHOLD
    );
  }

  return checks;
}

/* ------------------------------------------------------------------ output */

function printTable(checks) {
  const cols = [
    ["check", 15], ["real", 26], ["mirror", 30], ["delta", 10], ["threshold", 10], ["result", 6],
  ];
  const row = (vals) =>
    cols.map(([, w], i) => String(vals[i]).padEnd(w).slice(0, Math.max(w, String(vals[i]).length))).join(" | ");
  const lines = [];
  lines.push(row(cols.map(([k]) => k)));
  lines.push(cols.map(([, w]) => "-".repeat(w)).join("-|-"));
  for (const c of checks) {
    lines.push(row([c.check, c.real, c.mirror, c.delta, c.threshold, c.result]));
  }
  process.stdout.write(lines.join("\n") + "\n");
}

/* -------------------------------------------------------------------- main */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();

  let browser;
  let checks;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ["--force-color-profile=srgb", "--font-render-hinting=none", "--disable-dev-shm-usage"],
    });

    // Fresh measurements, both sides, same run, one browser session.
    const real = await loadAndMeasure(browser, args.real, "real");
    const mirror = await loadAndMeasure(browser, args.mirror, "mirror");

    // Chrome band: y 0 -> mirror headerBottom + 8 (fall back to the real
    // side's geometry, then a fixed 140px, when the mirror has no header).
    const headerBottom =
      mirror.geometry.headerBottom ?? real.geometry.headerBottom ?? 132;
    const bandHeight = headerBottom + 8;

    // Sequential, not Promise.all: two Chromium pages screenshotting at once
    // compete for the same compositor and the band shots stop being comparable.
    const realShot = await screenshotBand(real.page, bandHeight);
    const mirrorShot = await screenshotBand(mirror.page, bandHeight);
    const band = bandMismatchRatio(realShot, mirrorShot);

    checks = buildChecks({ real, mirror, band });

    await real.context.close().catch(() => {});
    await mirror.context.close().catch(() => {});
  } catch (err) {
    process.stderr.write(`gate-fidelity: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 2;
    return;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }

  const failed = checks.filter((c) => c.result === "FAIL");
  const gate = failed.length === 0;

  if (args.json) {
    process.stdout.write(
      JSON.stringify(
        {
          real: args.real,
          mirror: args.mirror,
          startedAt,
          viewport: VIEWPORT,
          checks,
          failCount: failed.length,
          gate: gate ? "PASS" : "FAIL",
        },
        null,
        2
      ) + "\n"
    );
  } else {
    process.stdout.write(`gate-fidelity @ ${startedAt}\nreal:   ${args.real}\nmirror: ${args.mirror}\n\n`);
    printTable(checks);
    process.stdout.write("\n");
  }
  process.stdout.write(gate ? "GATE: PASS\n" : `GATE: FAIL (${failed.length} checks)\n`);
  process.exitCode = gate ? 0 : 1;
}

main().catch((err) => {
  process.stderr.write(`gate-fidelity: ${err && err.message ? err.message : String(err)}\n`);
  process.exit(2);
});
