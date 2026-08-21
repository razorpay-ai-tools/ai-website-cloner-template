/**
 * measure-run.mjs — acceptance runner for scripts/lib/measure-render.mjs (A2).
 *
 * 1. moxiebeauty.in @ 1440x900 — hard assertions against the locked ground
 *    truth in specs/pixel-fidelity.md §1.
 * 2. sleepyowl.co — sanity measurement only (no assertions).
 *
 * Usage: node scripts/measure-run.mjs
 */
import { chromium } from "playwright";
import { measureRendered, deltaE76 } from "./lib/measure-render.mjs";

const VIEWPORT = { width: 1440, height: 900 };
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${detail}`);
};

const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: VIEWPORT, userAgent: UA });
  const page = await ctx.newPage();

  // ---------------- moxiebeauty.in (assertions) ----------------
  await page.goto("https://moxiebeauty.in", { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(3500);
  const m = await measureRendered(page, { viewport: VIEWPORT });

  const dSurface = deltaE76(m.roles.surface, "#fffbe3");
  check("roles.surface ~ #fffbe3 (dE<=3)", dSurface <= 3, `got ${m.roles.surface} dE=${dSurface.toFixed(2)}`);
  const dInk = deltaE76(m.roles.ink ?? "#000000", "#1c1c1c");
  check("roles.ink ~ #1c1c1c (dE<=3)", m.roles.ink != null && dInk <= 3, `got ${m.roles.ink} dE=${dInk.toFixed(2)}`);
  const dAccent = m.roles.accent ? deltaE76(m.roles.accent, "#ebfc68") : Infinity;
  check("roles.accent ~ #ebfc68 (dE<=3)", dAccent <= 3, `got ${m.roles.accent} dE=${dAccent === Infinity ? "inf" : dAccent.toFixed(2)}`);

  const h = m.chrome.header;
  check("header.logoPosition === center", h.logoPosition === "center", `got ${h.logoPosition}`);
  check("header.navMode === drawer", h.navMode === "drawer", `got ${h.navMode}`);
  check("header.burger.side === left", h.burger?.side === "left", `got ${JSON.stringify(h.burger)}`);

  const ann = m.chrome.announcement;
  check("announcement.marquee === true", ann?.marquee === true, `got ${JSON.stringify(ann?.marquee)}`);
  check("announcement has exactly 3 distinct messages", ann?.messages?.length === 3,
    `got ${ann?.messages?.length}: ${JSON.stringify(ann?.messages)}`);

  check("webfont.family === master", m.webfont?.family === "master", `got ${JSON.stringify(m.webfont?.family)}`);
  const haskoy = (m.webfont?.sources || []).some((s) => /Haskoy-400\.woff2/i.test(s.url));
  check("webfont has Haskoy-400.woff2 source", haskoy, `sources=${JSON.stringify(m.webfont?.sources)}`);

  console.log("\n--- moxie extras (informational) ---");
  console.log("actions:", JSON.stringify(h.actions), "| sticky:", h.sticky, "| inlineSearch:", h.inlineSearch,
    "| headerBg:", h.bg, "| headerH:", h.heightPx);
  console.log("announcement:", JSON.stringify({ ...ann, messages: undefined }), "| pageBg:", m.chrome.pageBg);
  console.log("palette top5:", JSON.stringify(m.palette.slice(0, 5)));
  console.log("ink top3:", JSON.stringify(m.inkPalette.slice(0, 3)));
  console.log("nav links:", m.nav.links.length, JSON.stringify(m.nav.links.slice(0, 10).map((l) => l.label)));
  console.log("hero:", JSON.stringify(m.hero));

  // ---------------- sleepyowl.co (sanity only) ----------------
  console.log("\n=== sleepyowl.co (sanity, no assertions) ===");
  try {
    await page.goto("https://sleepyowl.co", { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(3500);
    const s = await measureRendered(page, { viewport: VIEWPORT });
    console.log("roles:", JSON.stringify(s.roles));
    console.log("header:", JSON.stringify(s.chrome.header));
    console.log("announcement:", JSON.stringify(s.chrome.announcement));
    console.log("pageBg:", s.chrome.pageBg);
    console.log("webfont:", JSON.stringify(s.webfont && { family: s.webfont.family, sources: s.webfont.sources.slice(0, 3) }));
    console.log("palette top5:", JSON.stringify(s.palette.slice(0, 5)));
    console.log("ink top3:", JSON.stringify(s.inkPalette.slice(0, 3)));
    console.log("type.h1:", JSON.stringify(s.type.h1));
    console.log("hero:", JSON.stringify(s.hero));
  } catch (e) {
    console.log("sleepyowl sanity run errored:", e.message);
  }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} assertions passed`);
process.exit(failed.length ? 1 : 0);
