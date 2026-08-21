/**
 * Ground-truth probe: measures the structural facts the current SiteConfig
 * schema has no room for. Read-only against the live storefront.
 * Usage: node probe-truth.mjs <url> [pdpUrl]
 *
 * A hand-run diagnostic, not part of the clone pipeline: nothing imports it and
 * no npm script calls it. It prints raw JSON for a human to read when the mirror
 * looks wrong and we need to know what the real page is actually doing.
 * The measurement logic that ships lives in lib/measure-render.mjs.
 */
import { chromium } from "playwright";

const url = process.argv[2];
const pdpUrl = process.argv[3];

const probe = () => {
  const px = (n) => Math.round(n * 10) / 10;
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return { x: px(r.x), y: px(r.y), w: px(r.width), h: px(r.height), cx: px(r.x + r.width / 2) };
  };
  const cs = (el, props) => {
    const s = getComputedStyle(el);
    const out = {};
    for (const p of props) out[p] = s.getPropertyValue(p);
    return out;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05;
  };
  // effective background: walk up until a non-transparent bg
  const effBg = (el) => {
    let n = el;
    while (n && n !== document.documentElement) {
      const bg = getComputedStyle(n).backgroundColor;
      if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") return bg;
      n = n.parentElement;
    }
    return getComputedStyle(document.body).backgroundColor;
  };

  const vw = window.innerWidth;

  // ---- header: topmost sticky/fixed bar containing the logo ----------------
  const logoImg = [...document.querySelectorAll("header img, [class*=header] img, [class*=Header] img, a[href='/'] img, a[href$='.com/'] img")]
    .filter(visible)
    .filter((el) => el.getBoundingClientRect().y < 300)
    .sort((a, b) => a.getBoundingClientRect().y - b.getBoundingClientRect().y)[0];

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

  const headerInfo = headerEl
    ? {
        tag: headerEl.tagName.toLowerCase(),
        cls: (headerEl.className || "").toString().slice(0, 120),
        rect: rect(headerEl),
        bg: effBg(headerEl),
        ...cs(headerEl, ["position", "background-color", "border-bottom", "box-shadow"]),
      }
    : null;

  const logoInfo = logoImg
    ? {
        src: logoImg.currentSrc || logoImg.src,
        alt: logoImg.alt,
        rect: rect(logoImg),
        naturalW: logoImg.naturalWidth,
        naturalH: logoImg.naturalHeight,
        // where does it sit horizontally?
        position: (() => {
          const r = logoImg.getBoundingClientRect();
          const c = r.x + r.width / 2;
          if (Math.abs(c - vw / 2) < vw * 0.08) return "center";
          return c < vw / 2 ? "left" : "right";
        })(),
      }
    : null;

  // Every logo-ish image near the top, not just the winner: this exists because
  // a mirror shipped with the wrong mark, and the only way to tell "we picked the
  // wrong candidate" from "there was no candidate" is to see the whole list.
  const topImages = [...document.querySelectorAll("img, svg")]
    .filter(visible)
    .filter((el) => el.getBoundingClientRect().y < 220)
    .slice(0, 12)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      src: el.currentSrc || el.src || (el.querySelector("use")?.getAttribute("href") ?? null),
      rect: rect(el),
    }));

  // ---- nav mode -----------------------------------------------------------
  const headerLinks = headerEl
    ? [...headerEl.querySelectorAll("a")].filter(visible).filter((a) => {
        const t = (a.textContent || "").trim();
        return t.length > 1 && t.length < 40;
      })
    : [];
  const inlineNav = headerLinks
    .filter((a) => a.getBoundingClientRect().height < 80)
    .map((a) => ({ label: (a.textContent || "").trim(), href: a.getAttribute("href"), rect: rect(a) }));

  // hamburger: a button in the header whose accessible name mentions menu, or
  // which contains >=2 short horizontal lines / svg paths
  const burger = headerEl
    ? [...headerEl.querySelectorAll("button, a, [role=button], summary")]
        .filter(visible)
        .find((b) => {
          const label = ((b.getAttribute("aria-label") || "") + " " + (b.className || "") + " " + (b.textContent || "")).toLowerCase();
          return /menu|hamburger|burger|drawer|nav-toggle|nav_toggle/.test(label);
        })
    : null;

  // ---- announcement bar: full-width band above the header -----------------
  const bands = [];
  const walk = (node, depth) => {
    if (depth > 6 || !node) return;
    for (const el of node.children) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width > vw * 0.9 && r.height > 12 && r.height < 120 && r.y < (headerInfo?.rect.y ?? 200)) {
        const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (txt) bands.push({ cls: (el.className || "").toString().slice(0, 80), rect: rect(el), bg: effBg(el), color: getComputedStyle(el).color, text: txt.slice(0, 400) });
      }
      walk(el, depth + 1);
    }
  };
  walk(document.body, 0);

  // marquee detection: any animated element in the top band
  const animatedTop = [...document.querySelectorAll("*")]
    .filter((el) => el.getBoundingClientRect().y < 140 && visible(el))
    .filter((el) => {
      const s = getComputedStyle(el);
      return (s.animationName && s.animationName !== "none") || /translate/.test(s.transform || "");
    })
    .slice(0, 6)
    .map((el) => ({
      cls: (el.className || "").toString().slice(0, 70),
      animationName: getComputedStyle(el).animationName,
      animationDuration: getComputedStyle(el).animationDuration,
      text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160),
    }));

  // ---- palette by painted area -------------------------------------------
  const areaByColor = new Map();
  for (const el of document.querySelectorAll("*")) {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    if (r.y > 4000) continue;
    const s = getComputedStyle(el);
    const bg = s.backgroundColor;
    if (!bg || bg === "rgba(0, 0, 0, 0)" || bg === "transparent") continue;
    const a = r.width * r.height;
    areaByColor.set(bg, (areaByColor.get(bg) || 0) + a);
  }
  const palette = [...areaByColor.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
    .map(([color, area]) => ({ color, areaKpx: Math.round(area / 1000) }));

  // text colors by area
  const textByColor = new Map();
  for (const el of document.querySelectorAll("h1,h2,h3,h4,p,a,span,button,li,div")) {
    const t = el.childNodes ? [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).length : 0;
    if (!t) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.y > 4000) continue;
    const c = getComputedStyle(el).color;
    textByColor.set(c, (textByColor.get(c) || 0) + r.width * r.height);
  }
  const inkPalette = [...textByColor.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([color, area]) => ({ color, areaKpx: Math.round(area / 1000) }));

  // ---- typography ---------------------------------------------------------
  const typeOf = (sel) => {
    const el = [...document.querySelectorAll(sel)].filter(visible)[0];
    if (!el) return null;
    return { sel, text: (el.textContent || "").trim().slice(0, 50), ...cs(el, ["font-family", "font-size", "font-weight", "letter-spacing", "line-height", "text-transform", "color"]) };
  };
  const fontFaces = [];
  for (const sheet of document.styleSheets) {
    let rules;
    // Cross-origin sheet: the CSSOM is walled off, so there is nothing to read
    // and nothing to report — the font URLs we want are in same-origin CSS.
    try { rules = sheet.cssRules; } catch { continue; }
    if (!rules) continue;
    for (const rule of rules) {
      if (rule.constructor?.name === "CSSFontFaceRule" || rule.type === 5) {
        const family = rule.style.getPropertyValue("font-family");
        const src = rule.style.getPropertyValue("src");
        const m = src.match(/url\(["']?([^"')]+)/);
        fontFaces.push({ family: family.replace(/["']/g, ""), weight: rule.style.getPropertyValue("font-weight"), url: m ? m[1] : null });
      }
    }
  }

  // ---- page background ----------------------------------------------------
  const pageBg = { html: getComputedStyle(document.documentElement).backgroundColor, body: getComputedStyle(document.body).backgroundColor };

  // ---- first section below header (hero) ---------------------------------
  const belowHeader = headerInfo ? headerInfo.rect.y + headerInfo.rect.h : 100;
  const heroCand = [...document.body.querySelectorAll("section, div")]
    .filter(visible)
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > vw * 0.9 && r.height > 200 && Math.abs(r.y - belowHeader) < 30;
    })
    .slice(0, 3)
    .map((el) => ({ cls: (el.className || "").toString().slice(0, 80), rect: rect(el), bg: effBg(el), img: el.querySelector("img")?.currentSrc ?? null }));

  return { vw, pageBg, headerInfo, logoInfo, topImages, inlineNavCount: inlineNav.length, inlineNav: inlineNav.slice(0, 12), hamburger: burger ? { cls: (burger.className || "").toString().slice(0, 80), label: burger.getAttribute("aria-label"), rect: rect(burger) } : null, bands: bands.slice(0, 6), animatedTop, palette, inkPalette, type: { h1: typeOf("h1"), h2: typeOf("h2"), body: typeOf("p"), navLink: typeOf("header a"), button: typeOf("button") }, fontFaces: fontFaces.slice(0, 14), heroCand };
};

const browser = await chromium.launch();
// finally, not a trailing close(): a throw from either run (nav timeout, a page
// that kills the probe) would otherwise leave a headless Chromium behind, and a
// stray browser process is the classic way to wedge the next demo run.
try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" });
  const page = await ctx.newPage();

  const run = async (target, label) => {
    await page.goto(target, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(3500);
    const data = await page.evaluate(probe);
    console.log(`\n########## ${label} :: ${target}\n`);
    console.log(JSON.stringify(data, null, 2));
  };

  await run(url, "HOME");
  if (pdpUrl) await run(pdpUrl, "PDP");
} finally {
  await browser.close();
}
