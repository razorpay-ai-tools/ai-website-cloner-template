/**
 * measure-render.mjs — measure the RENDERED page (agent A2, spec §2b).
 *
 * Pure measurement, no schema imports, no fs writes, no console.*, no
 * process.exit, no import.meta.url. Everything returned here was observed on
 * the painted page; a colour that is painted nowhere can never be returned.
 *
 * Exports:
 *   measureRendered(page, { viewport })  -> RenderMeasurement (see typedef)
 *   hexOf(cssColor, under?)              -> lowercase #rrggbb | null
 *   deltaE76(hexA, hexB)                 -> CIE76 delta-E number
 *   assignRoles(palette, inkPalette, viewportArea) -> { surface, ink, accent }
 *   firstFamilyToken(fontFamily)         -> first family in a CSS stack | null
 */

// ---------------------------------------------------------------------------
// Pure colour helpers (Node-side; also usable by the gate)
// ---------------------------------------------------------------------------

const NAMED = {
  white: [255, 255, 255], black: [0, 0, 0], red: [255, 0, 0],
  green: [0, 128, 0], blue: [0, 0, 255], gray: [128, 128, 128],
  grey: [128, 128, 128], transparent: null,
};

/**
 * Parse a CSS colour into [r, g, b, a] (0-255 channels, 0-1 alpha).
 * Handles #rgb/#rrggbb/#rrggbbaa, rgb()/rgba() (comma and space syntax),
 * color(srgb ...) and a few named colours. Returns null when unparseable
 * or fully transparent.
 */
function parseCssColor(input) {
  if (input == null) return null;
  const s = String(input).trim().toLowerCase();
  if (!s || s === "none") return null;
  if (s in NAMED) {
    const v = NAMED[s];
    return v ? [v[0], v[1], v[2], 1] : null;
  }
  if (s[0] === "#") {
    const h = s.slice(1);
    if (h.length === 3 || h.length === 4) {
      const r = parseInt(h[0] + h[0], 16), g = parseInt(h[1] + h[1], 16), b = parseInt(h[2] + h[2], 16);
      const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
      if ([r, g, b].some(Number.isNaN)) return null;
      return [r, g, b, a];
    }
    if (h.length === 6 || h.length === 8) {
      const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      if ([r, g, b].some(Number.isNaN)) return null;
      return [r, g, b, a];
    }
    return null;
  }
  let m = s.match(/^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
  if (m) {
    const a = m[4] == null ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    return [Math.round(+m[1]), Math.round(+m[2]), Math.round(+m[3]), Math.min(1, Math.max(0, a))];
  }
  m = s.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)$/);
  if (m) {
    const a = m[4] == null ? 1 : Math.min(1, Math.max(0, parseFloat(m[4])));
    return [Math.round(+m[1] * 255), Math.round(+m[2] * 255), Math.round(+m[3] * 255), a];
  }
  return null;
}

/**
 * Normalise any CSS colour to a lowercase 6-digit hex. Alpha is composited
 * over `under` (default white) so semi-transparent paints compare correctly.
 * Returns null for unparseable or fully-transparent input.
 */
export function hexOf(cssColor, under = "#ffffff") {
  const c = parseCssColor(cssColor);
  if (!c) return null;
  let [r, g, b, a] = c;
  if (a <= 0.02) return null;
  if (a < 1) {
    const u = parseCssColor(under) || [255, 255, 255, 1];
    r = r * a + u[0] * (1 - a);
    g = g * a + u[1] * (1 - a);
    b = b * a + u[2] * (1 - a);
  }
  const to2 = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${to2(r)}${to2(g)}${to2(b)}`;
}

function srgbToLinear(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function hexToLab(hex) {
  const c = parseCssColor(hex);
  if (!c) return null;
  const [R, G, B] = [srgbToLinear(c[0]), srgbToLinear(c[1]), srgbToLinear(c[2])];
  // sRGB D65 -> XYZ
  let x = (R * 0.4124564 + G * 0.3575761 + B * 0.1804375) / 0.95047;
  let y = R * 0.2126729 + G * 0.7151522 + B * 0.072175;
  let z = (R * 0.0193339 + G * 0.119192 + B * 0.9503041) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  x = f(x); y = f(y); z = f(z);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

/** CIE76 colour distance between two hex colours. */
export function deltaE76(hexA, hexB) {
  const a = hexToLab(hexA), b = hexToLab(hexB);
  if (!a || !b) return Infinity;
  return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
}

function relLuminance(hex) {
  const c = parseCssColor(hex);
  if (!c) return 0;
  return 0.2126 * srgbToLinear(c[0]) + 0.7152 * srgbToLinear(c[1]) + 0.0722 * srgbToLinear(c[2]);
}

function contrastRatio(hexA, hexB) {
  const la = relLuminance(hexA), lb = relLuminance(hexB);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

function hslSaturation(hex) {
  const c = parseCssColor(hex);
  if (!c) return 0;
  const r = c[0] / 255, g = c[1] / 255, b = c[2] / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  if (max === min) return 0;
  const l = (max + min) / 2;
  const d = max - min;
  return l > 0.5 ? d / (2 - max - min) : d / (max + min);
}

/**
 * LOCKED role-assignment rules (spec §2b). Inputs are painted palettes only,
 * so the invariant "a colour painted nowhere can never be returned" holds by
 * construction (the sole exception is the spec's own #ffffff surface
 * fallback when nothing dominant was painted).
 *
 * @param {Array<{color:string, areaKpx:number}>} palette    painted bg, desc
 * @param {Array<{color:string, areaKpx:number}>} inkPalette text colour, desc
 * @param {number} viewportArea px^2 of the viewport (e.g. 1440*900)
 * @returns {{surface:string, ink:string|null, accent:string|null}}
 */
export function assignRoles(palette, inkPalette, viewportArea) {
  const pal = (palette || []).filter((p) => p && p.color);
  const ink = (inkPalette || []).filter((p) => p && p.color);

  // surface: largest painted bg, if it covers >= 25% of the viewport area.
  let surface = "#ffffff";
  if (pal.length && pal[0].areaKpx * 1000 >= viewportArea * 0.25) surface = pal[0].color;

  // ink: largest text colour with >= 3:1 contrast vs surface. If none clears
  // the bar, degrade to the highest-contrast painted text colour (never invent).
  let inkColor = null;
  for (const t of ink) {
    if (contrastRatio(t.color, surface) >= 3) { inkColor = t.color; break; }
  }
  if (!inkColor && ink.length) {
    inkColor = [...ink].sort(
      (a, b) => contrastRatio(b.color, surface) - contrastRatio(a.color, surface)
    )[0].color;
  }

  // accent: largest painted colour that is not surface-ish (dE>10), not a
  // near-neutral, and covers >= 20 Kpx. Null when nothing qualifies.
  const candidates = pal.filter(
    (p) => p.areaKpx >= 20 && deltaE76(p.color, surface) > 10
  );
  let accent = candidates.find((p) => hslSaturation(p.color) >= 0.25)?.color ?? null;
  if (!accent) {
    // "or it is the single largest non-neutral": weakly-chromatic fallback.
    accent = candidates.find((p) => hslSaturation(p.color) >= 0.1)?.color ?? null;
  }

  return { surface, ink: inkColor, accent };
}

// ---------------------------------------------------------------------------
// In-browser probe (serialised into page.evaluate — fully self-contained)
// ---------------------------------------------------------------------------

const BROWSER_PROBE = () => {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const MEASURE_MAX_Y = 4000;

  const px = (n) => Math.round(n * 10) / 10;
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: px(r.x), y: px(r.y), w: px(r.width), h: px(r.height), cx: px(r.x + r.width / 2) };
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05;
  };
  const onScreenX = (el) => {
    const r = el.getBoundingClientRect();
    return r.right > 0 && r.left < vw;
  };
  /** visible() plus every ancestor painted (catches inputs inside a closed
   *  modal whose own style looks visible). */
  const deepVisible = (el) => {
    if (!visible(el)) return false;
    let n = el.parentElement;
    while (n && n !== document.documentElement) {
      const s = getComputedStyle(n);
      if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) <= 0.05) return false;
      if (n.getAttribute && n.getAttribute("aria-hidden") === "true") return false;
      n = n.parentElement;
    }
    return true;
  };

  // -- colour parsing + alpha compositing (browser copy) --------------------
  const parseC = (str) => {
    if (!str) return null;
    const m = str.match(/rgba?\(\s*([\d.]+)[, ]\s*([\d.]+)[, ]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/);
    if (m) return [+m[1], +m[2], +m[3], m[4] == null ? 1 : +m[4]];
    const cm = str.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/);
    if (cm) return [+cm[1] * 255, +cm[2] * 255, +cm[3] * 255, cm[4] == null ? 1 : +cm[4]];
    return null;
  };
  const fmt = (c) => `rgb(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])})`;
  /** Solid effective background of el: own bg composited over ancestors. */
  const solidBg = (el) => {
    const stack = [];
    let n = el;
    while (n && n.nodeType === 1) {
      const c = parseC(getComputedStyle(n).backgroundColor);
      if (c && c[3] > 0.02) {
        stack.push(c);
        if (c[3] >= 0.98) break;
      }
      n = n.parentElement;
    }
    let base = [255, 255, 255, 1];
    for (let i = stack.length - 1; i >= 0; i--) {
      const c = stack[i];
      const a = c[3];
      base = [c[0] * a + base[0] * (1 - a), c[1] * a + base[1] * (1 - a), c[2] * a + base[2] * (1 - a), 1];
    }
    return fmt(base);
  };

  // -- painted background palette by area ------------------------------------
  const areaByColor = new Map();
  const all = document.querySelectorAll("*");
  for (const el of all) {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    if (r.y > MEASURE_MAX_Y) continue;
    if (r.right <= 0 || r.left >= vw) continue; // off-canvas paints nothing
    const s = getComputedStyle(el);
    if (s.visibility === "hidden" || Number(s.opacity) <= 0.05) continue;
    const raw = parseC(s.backgroundColor);
    if (!raw || raw[3] <= 0.02) continue;
    const key = raw[3] >= 0.98 ? fmt(raw) : solidBg(el);
    const visW = Math.min(r.right, vw) - Math.max(r.left, 0);
    const visH = Math.min(r.bottom, MEASURE_MAX_Y) - Math.max(r.top, 0);
    if (visW <= 0 || visH <= 0) continue;
    areaByColor.set(key, (areaByColor.get(key) || 0) + visW * visH);
  }
  const paletteRaw = [...areaByColor.entries()]
    .sort((a, b) => b[1] - a[1]).slice(0, 16)
    .map(([color, area]) => ({ color, area }));

  // -- text (ink) palette by area --------------------------------------------
  const inkByColor = new Map();
  for (const el of document.querySelectorAll("h1,h2,h3,h4,h5,p,a,span,button,li,div,td,th,label,figcaption")) {
    const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (!hasText) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.y > MEASURE_MAX_Y) continue;
    if (r.right <= 0 || r.left >= vw) continue;
    const s = getComputedStyle(el);
    if (s.visibility === "hidden" || Number(s.opacity) <= 0.05) continue;
    const c = parseC(s.color);
    if (!c || c[3] <= 0.02) continue;
    inkByColor.set(fmt(c), (inkByColor.get(fmt(c)) || 0) + r.width * r.height);
  }
  const inkRaw = [...inkByColor.entries()]
    .sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([color, area]) => ({ color, area }));

  // -- header + logo ---------------------------------------------------------
  const logoCandidates = [
    ...document.querySelectorAll(
      "header img, header svg, header [class*=logo], header [class*=Logo], [class*=header] img, [class*=Header] img, a[href='/'] img, a[href='/'] svg, [class*=logo] img, [class*=Logo] img"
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
  const headerRect = headerEl ? rectOf(headerEl) : null;

  // Spec §2a: "Measured CSS position of the header element" — the element's
  // OWN position, not a wrapper's (Moxie's Shopify section wrapper is sticky
  // but the header itself is static, and static is the ground truth).
  let sticky = false;
  if (headerEl) {
    const pos = getComputedStyle(headerEl).position;
    sticky = pos === "sticky" || pos === "fixed";
  }

  let logo = null;
  const logoSrcOf = (el) => {
    const tag = el.tagName.toLowerCase();
    // `currentSrc` resolves <picture>/<source> selection and lazy-loader
    // srcsets to the exact asset the browser painted.
    if (tag === "img") return el.currentSrc || el.src || null;
    // CSS-background logos are common in older/headless storefront headers.
    const bg = getComputedStyle(el).backgroundImage || "";
    const match = bg.match(/url\(["']?([^"')]+)["']?\)/i);
    if (match) {
      try { return new URL(match[1], document.baseURI).href; } catch { /* unresolvable */ }
    }
    return null;
  };
  if (logoImg) {
    logo = { rect: rectOf(logoImg), src: logoSrcOf(logoImg) };
  } else if (headerEl) {
    const homeLink = [...headerEl.querySelectorAll("a[href='/'], a[href^='/?']")].filter(visible)[0];
    if (homeLink) logo = { rect: rectOf(homeLink), src: null };
  }

  // -- hamburger --------------------------------------------------------------
  const BURGER_RE = /menu|hamburger|burger|drawer|nav[-_]?toggle/i;
  let burger = null;
  if (headerEl) {
    const b = [...headerEl.querySelectorAll("button, a, [role=button], summary")]
      .filter(visible)
      .find((el) => {
        const hay =
          (el.getAttribute("aria-label") || "") + " " +
          (typeof el.className === "string" ? el.className : (el.className?.baseVal || "")) + " " +
          (el.textContent || "").trim().slice(0, 30);
        return BURGER_RE.test(hay);
      });
    if (b) {
      const r = rectOf(b);
      burger = { rect: r, side: r.cx < vw / 2 ? "left" : "right", sizePx: Math.round(Math.max(r.w, r.h)) };
    }
  }

  // -- nav links (for navMode) ------------------------------------------------
  const navLinks = [];
  if (headerEl) {
    const seen = new Set();
    const scopes = [headerEl, ...document.querySelectorAll("nav, [class*=drawer] , [class*=menu-drawer]")];
    for (const scope of scopes) {
      for (const a of scope.querySelectorAll("a[href]")) {
        if (seen.has(a)) continue;
        seen.add(a);
        const t = (a.textContent || "").replace(/\s+/g, " ").trim();
        if (t.length < 2 || t.length > 40) continue;
        const r = a.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.height > 90) continue;
        if (r.y > (headerRect ? headerRect.y + headerRect.h + 400 : 600) && !(r.right <= 0 || r.left >= vw)) continue;
        const s = getComputedStyle(a);
        if (s.display === "none") continue;
        const href = a.getAttribute("href") || "";
        if (href === "/") continue; // home/logo link, not nav
        if (/cart|account|login|search|wishlist/i.test(href)) continue; // action icons

        navLinks.push({ label: t, href, rect: rectOf(a), offscreen: r.right <= 0 || r.left >= vw });
      }
      if (navLinks.length >= 40) break;
    }
  }
  const offscreenNav = navLinks.filter((l) => l.offscreen);

  // -- right-cluster actions ----------------------------------------------------
  const actions = [];
  if (headerEl && headerRect) {
    // Accessible name, href, class, id AND short label text are all evidence of
    // what a control IS. Sites phrase the same control a dozen ways: Shopify
    // Dawn ships `href="/account/login"`, a headless build may ship only
    // `aria-label="Sign in to <Brand>"`, others say "My Account" / "Log in" /
    // "Profile". Missing any of those spellings makes the measurer under-report
    // the cluster and blame the renderer for a control that IS painted.
    const kinds = [
      ["search", /search/i],
      [
        "account",
        /account|sign[-_ ]?in|signin|log[-_ ]?in|login|profile|customer|\buser\b/i,
      ],
      ["wishlist", /wishlist|wish[-_ ]?list|favou?rite|\bheart\b/i],
      ["cart", /cart|\bbag\b|basket/i],
    ];
    const found = new Map();
    for (const el of headerEl.querySelectorAll("a, button, [role=button], summary, details")) {
      if (!deepVisible(el) || !onScreenX(el)) continue;
      const r = el.getBoundingClientRect();
      const cx = r.x + r.width / 2;
      if (cx < vw * 0.5) continue;
      // Own text only when it reads like a LABEL. A wrapper whose textContent
      // is a whole drawer ("Favourites Shop All✨ Jumbo Sizes …") would
      // otherwise classify as wishlist; capping the length keeps labels and
      // drops prose.
      const label = (el.textContent || "").replace(/\s+/g, " ").trim();
      const hay =
        (el.getAttribute("aria-label") || "") + " " +
        (el.getAttribute("title") || "") + " " +
        (el.getAttribute("href") || "") + " " +
        (typeof el.className === "string" ? el.className : (el.className?.baseVal || "")) + " " +
        (el.id || "") + " " +
        (label.length <= 24 ? label : "");
      for (const [kind, re] of kinds) {
        if (re.test(hay) && !found.has(kind)) found.set(kind, cx);
      }
    }
    actions.push(
      ...[...found.entries()].sort((a, b) => a[1] - b[1]).map(([kind, cx]) => ({ kind, cx: px(cx) }))
    );
  }

  // -- inline search ------------------------------------------------------------
  let inlineSearch = false;
  if (headerEl && headerRect) {
    const inBand = (el) => {
      const r = el.getBoundingClientRect();
      return r.top >= headerRect.y - 4 && r.bottom <= headerRect.y + headerRect.h + 4;
    };
    const inp = [...headerEl.querySelectorAll("input[type=search], input[type=text], input:not([type])")]
      .filter(deepVisible).filter(onScreenX).filter(inBand)
      .find((el) => el.getBoundingClientRect().width >= 80);
    if (inp) inlineSearch = true;
    if (!inlineSearch) {
      const pill = [...headerEl.querySelectorAll("[role=search], [class*=search]")]
        .filter(deepVisible).filter(onScreenX).filter(inBand)
        .find((el) => el.getBoundingClientRect().width >= 120 && (el.textContent || "").trim().length > 0 && el.querySelector("input"));
      if (pill) inlineSearch = true;
    }
  }

  // -- announcement band above the header ----------------------------------------
  const headerTop = headerRect ? headerRect.y : 140;
  let band = null;
  const scan = (node, depth) => {
    if (!node || depth > 7) return;
    for (const el of node.children) {
      if (!visible(el)) { scan(el, depth + 1); continue; }
      const r = el.getBoundingClientRect();
      if (r.width > vw * 0.9 && r.height >= 12 && r.height <= 120 && r.y < headerTop && r.bottom <= headerTop + 4) {
        const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (txt) {
          if (!band || r.height <= band.rect.h) {
            band = { el, rect: rectOf(el), text: txt.slice(0, 1200) };
          }
        }
      }
      scan(el, depth + 1);
    }
  };
  scan(document.body, 0);

  let announcement = null;
  if (band) {
    // Colour from the first text-bearing descendant (the innermost strip owns
    // the painted ground, e.g. .ct-announcement-inner on Moxie).
    let textEl = band.el;
    const w = document.createTreeWalker(band.el, NodeFilter.SHOW_TEXT);
    let t;
    while ((t = w.nextNode())) {
      if (t.textContent.trim()) { textEl = t.parentElement; break; }
    }
    // marquee: any animated descendant (or self)
    let marquee = false;
    let durationSec = null;
    for (const el of [band.el, ...band.el.querySelectorAll("*")]) {
      const s = getComputedStyle(el);
      if (s.animationName && s.animationName !== "none") {
        marquee = true;
        const d = s.animationDuration || "";
        const first = d.split(",")[0].trim();
        if (first.endsWith("ms")) durationSec = parseFloat(first) / 1000;
        else if (first.endsWith("s")) durationSec = parseFloat(first);
        if (durationSec != null && !(durationSec > 0)) durationSec = null;
        break;
      }
    }
    // Element-level message parts: the marquee repeats one leaf element per
    // message (e.g. .ct-announcement-title x9 on Moxie). Separator glyphs are
    // often pseudo-element content, invisible to textContent.
    const leafTexts = [];
    let pseudoSep = null;
    for (const el of band.el.querySelectorAll("*")) {
      const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
      if (!hasText) continue;
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (txt) leafTexts.push(txt.slice(0, 200));
      if (!pseudoSep) {
        for (const which of ["::before", "::after"]) {
          const c = getComputedStyle(el, which).content || "";
          const gm = c.match(/^"(.+)"$/);
          if (gm && gm[1].trim() && gm[1].trim().length <= 3) { pseudoSep = gm[1].trim(); break; }
        }
      }
      if (leafTexts.length >= 40) break;
    }
    announcement = {
      text: band.text,
      parts: leafTexts,
      pseudoSep,
      bg: solidBg(textEl),
      color: fmt(parseC(getComputedStyle(textEl).color) || [0, 0, 0, 1]),
      heightPx: Math.round(band.rect.h),
      marquee,
      durationSec,
    };
  }

  // -- typography -----------------------------------------------------------------
  const typeOf = (sel) => {
    const el = [...document.querySelectorAll(sel)].filter(visible).filter(onScreenX)[0];
    if (!el) return null;
    const s = getComputedStyle(el);
    return {
      fontFamily: s.fontFamily,
      fontSize: s.fontSize,
      fontWeight: s.fontWeight,
      color: fmt(parseC(s.color) || [0, 0, 0, 1]),
    };
  };
  const type = {};
  for (const [name, sel] of [
    ["h1", "h1"], ["h2", "h2"], ["body", "p"], ["nav", "header a"], ["button", "button"],
  ]) {
    const v = typeOf(sel);
    if (v) type[name] = v;
  }

  // -- locale, currency and rendered product cards -------------------------------
  // This is deliberately paint-led. It covers headless/custom storefronts that
  // expose neither Shopify/Woo APIs nor complete JSON-LD, without inventing a
  // catalogue from headings or stock imagery.
  const htmlLang = (document.documentElement.lang || "").trim() || null;
  const langRegion = htmlLang?.toUpperCase().split("-")[1] || null;
  const declaredCurrency = document.querySelector(
    'meta[itemprop="priceCurrency"], meta[property="product:price:currency"], meta[property="og:price:currency"]'
  )?.getAttribute("content")?.trim().toUpperCase() || null;
  const regionalCurrency = {
    US: "USD", CA: "CAD", AU: "AUD", NZ: "NZD", SG: "SGD",
    IN: "INR", GB: "GBP", JP: "JPY", CN: "CNY", KR: "KRW",
  }[langRegion] || null;
  const currencyHint = /^[A-Z]{3}$/.test(declaredCurrency || "") ? declaredCurrency : regionalCurrency;
  const currencyDefs = [
    { symbol: "₹", code: "INR" }, { symbol: "$", code: null },
    { symbol: "€", code: "EUR" }, { symbol: "£", code: "GBP" },
    { symbol: "¥", code: null }, { symbol: "₩", code: "KRW" },
    { symbol: "₫", code: "VND" }, { symbol: "₱", code: "PHP" },
    { symbol: "฿", code: "THB" }, { symbol: "₦", code: "NGN" },
  ];
  const parsePaintedPrice = (text) => {
    const normal = String(text || "").replace(/\u00a0/g, " ");
    // Prefer explicit ISO tokens: a bare "$" is ambiguous, whereas CAD/AUD/
    // SGD in the exact painted string is measured evidence.
    const iso = normal.match(/\b(INR|USD|EUR|GBP|JPY|CAD|AUD|SGD|AED|SAR|NZD|ZAR)\s*([\d][\d., ]*)/i);
    let code = iso?.[1]?.toUpperCase() || null;
    let symbol = code || null;
    let amount = iso?.[2] || null;
    if (!amount) {
      for (const def of currencyDefs) {
        const at = normal.indexOf(def.symbol);
        if (at < 0) continue;
        const hit = normal.slice(at + def.symbol.length).match(/^\s*([\d][\d., ]*)/);
        if (!hit) continue;
        code = def.code || currencyHint; symbol = def.symbol; amount = hit[1]; break;
      }
    }
    if (!amount || !code) return null;
    let cleaned = amount.replace(/\s/g, "");
    const lastComma = cleaned.lastIndexOf(","), lastDot = cleaned.lastIndexOf(".");
    const decimalAt = Math.max(lastComma, lastDot);
    const decimalDigits = decimalAt >= 0 ? cleaned.length - decimalAt - 1 : 0;
    if (decimalDigits === 2) {
      cleaned = cleaned.slice(0, decimalAt).replace(/[.,]/g, "") + "." + cleaned.slice(decimalAt + 1);
    } else cleaned = cleaned.replace(/[.,]/g, "");
    const major = Number(cleaned);
    const minorUnit = ["JPY", "KRW", "VND"].includes(code)
      ? 0
      : ["BHD", "JOD", "KWD", "OMR"].includes(code) ? 3 : 2;
    return Number.isFinite(major) && major > 0
      ? { minor: Math.round(major * (10 ** minorUnit)), code, symbol, minorUnit }
      : null;
  };

  const renderedProducts = [];
  const seenProducts = new Set();
  for (const a of document.querySelectorAll("a[href]")) {
    if (!deepVisible(a) || !onScreenX(a)) continue;
    if (headerEl?.contains(a)) continue;
    const img = a.querySelector("img");
    if (!img || !deepVisible(img)) continue;
    const ir = img.getBoundingClientRect();
    if (ir.width < 70 || ir.height < 70 || ir.y > MEASURE_MAX_Y) continue;
    const image = img.currentSrc || img.src;
    if (!image || image.startsWith("data:")) continue;

    let card = a;
    let price = null;
    for (let depth = 0; depth < 6 && card; depth++, card = card.parentElement) {
      const cr = card.getBoundingClientRect();
      if (cr.width > vw * 0.7 || cr.height > 1000) break;
      price = parsePaintedPrice(card.innerText);
      if (price) break;
    }
    if (!card || !price) continue;
    let href;
    try { href = new URL(a.getAttribute("href"), document.baseURI).href; } catch { continue; }
    const heading = card.querySelector("h1,h2,h3,h4,h5,h6,[class*=title i],[class*=name i]");
    const alt = (img.getAttribute("alt") || "").trim();
    let title = (heading?.textContent || alt || a.getAttribute("aria-label") || "")
      .replace(/\s+/g, " ").trim();
    if (!title || title.length > 180) continue;
    const key = `${href}|${image}|${title.toLowerCase()}`;
    if (seenProducts.has(key)) continue;
    seenProducts.add(key);
    renderedProducts.push({
      title: title.slice(0, 180), href, image, priceMinor: price.minor,
      currencyCode: price.code, currencySymbol: price.symbol,
      currencyMinorUnit: price.minorUnit,
    });
    if (renderedProducts.length >= 24) break;
  }

  const currencyCounts = new Map();
  for (const product of renderedProducts) {
    const key = `${product.currencyCode}|${product.currencySymbol}`;
    currencyCounts.set(key, (currencyCounts.get(key) || 0) + 1);
  }
  const dominantCurrency = [...currencyCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  const [currencyCode, currencySymbol] = dominantCurrency ? dominantCurrency.split("|") : [null, null];
  const currencyMinorUnit = renderedProducts.find((product) => product.currencyCode === currencyCode)?.currencyMinorUnit ?? null;

  // -- @font-face rules --------------------------------------------------------------
  const fontFaces = [];
  for (const sheet of document.styleSheets) {
    let rules;
    // Cross-origin stylesheet: .cssRules throws by design. Skipping is correct —
    // a face we cannot read is a face we must not claim to have measured.
    try { rules = sheet.cssRules; } catch { continue; }
    if (!rules) continue;
    const base = sheet.href || document.baseURI;
    for (const rule of rules) {
      if (rule.type !== 5 && rule.constructor?.name !== "CSSFontFaceRule") continue;
      const family = (rule.style.getPropertyValue("font-family") || "").replace(/["']/g, "").trim();
      const srcDecl = rule.style.getPropertyValue("src") || "";
      const urls = [];
      const re = /url\(\s*["']?([^"')]+)["']?\s*\)/g;
      let m;
      while ((m = re.exec(srcDecl))) {
        const u = m[1].trim();
        if (u.startsWith("data:")) continue; // spec: data: URIs are never the brand face
        try { urls.push(new URL(u, base).href); } catch { /* unresolvable */ }
      }
      if (family) {
        fontFaces.push({
          family,
          weight: (rule.style.getPropertyValue("font-weight") || "400").trim() || "400",
          style: (rule.style.getPropertyValue("font-style") || "normal").trim() || "normal",
          urls,
        });
      }
    }
  }

  // -- hero -------------------------------------------------------------------------
  let hero = null;
  if (headerRect) {
    const belowHeader = headerRect.y + headerRect.h;
    // Prefer the full-bleed image itself: its rect is the hero's true box
    // (container candidates are often page-length wrappers).
    const heroImgs = [...document.querySelectorAll("img")]
      .filter(visible)
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > vw * 0.9 && r.height > 200 && r.y > belowHeader - 40 && r.y < belowHeader + 400;
      });
    // Prefer the slide actually on screen (carousels park siblings at x=±vw).
    const heroImg = heroImgs.find(onScreenX) || heroImgs[0] || null;
    if (heroImg) {
      hero = { src: heroImg.currentSrc || heroImg.src || null, rect: rectOf(heroImg) };
    } else {
      const cand = [...document.body.querySelectorAll("section, div, a, main")]
        .filter(visible)
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > vw * 0.9 && r.height > 200 && Math.abs(r.y - belowHeader) < 40;
        })
        .sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height)[0];
      if (cand) {
        const img = cand.querySelector("img");
        hero = { src: img ? img.currentSrc || img.src || null : null, rect: rectOf(cand) };
      }
    }
  }

  return {
    vw, vh,
    paletteRaw, inkRaw,
    pageBg: solidBg(document.body),
    header: headerEl ? { rect: headerRect, bg: solidBg(headerEl), sticky } : null,
    logo,
    burger,
    navLinks: navLinks.slice(0, 24).map(({ label, href, offscreen }) => ({ label, href, offscreen })),
    navStats: { total: navLinks.length, offscreen: offscreenNav.length },
    actions,
    inlineSearch,
    announcement,
    type,
    fontFaces,
    hero,
    locale: {
      htmlLang,
      numberLocale: htmlLang || null,
      currencyCode,
      currencySymbol,
      currencyMinorUnit,
    },
    renderedProducts,
  };
};

// ---------------------------------------------------------------------------
// Node-side assembly
// ---------------------------------------------------------------------------

const GENERIC_FAMILIES = new Set([
  "serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui",
  "ui-serif", "ui-sans-serif", "ui-monospace", "ui-rounded", "math",
  "-apple-system", "blinkmacsystemfont", "segoe ui", "roboto", "helvetica",
  "helvetica neue", "arial", "times new roman", "georgia", "courier new",
]);

const SEPARATOR_CANDIDATES = ["•", "●", "◦", "∙", "·", "★", "✦", "✧", "|", "‣", "–", "—", "*"];

/** First family of a CSS font stack, unquoted. Exported because the fidelity
 *  gate compares families and must tokenise them exactly the way we do. */
export function firstFamilyToken(fontFamily) {
  if (!fontFamily) return null;
  const tok = fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, "").trim();
  return tok || null;
}

/**
 * Dedupe a marquee band into its distinct messages (spec: return the first
 * full cycle once, not the DOM's repetitions). Prefers element-level parts
 * (one leaf element per message copy); falls back to splitting the band text
 * on a separator glyph. Separator glyphs living in pseudo-element content
 * (invisible to textContent) come through as pseudoSep.
 */
function distinctMessages(text, parts, pseudoSep) {
  const dedupe = (list) => {
    const seen = new Set();
    const out = [];
    for (const p of list) {
      const t = String(p).replace(/\s+/g, " ").trim();
      if (!t) continue;
      const key = t.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(t);
    }
    return out;
  };

  let sep;
  for (const c of SEPARATOR_CANDIDATES) {
    if ((text || "").includes(c)) { sep = c; break; }
  }
  if (!sep && pseudoSep && SEPARATOR_CANDIDATES.includes(pseudoSep)) sep = pseudoSep;

  if (Array.isArray(parts) && parts.length >= 2) {
    // Strip in-text separators from element-level parts too.
    const cleaned = sep ? parts.map((p) => String(p).split(sep).join(" ")) : parts;
    const messages = dedupe(cleaned);
    if (messages.length) return { messages, separator: sep };
  }
  if (!text) return { messages: [], separator: sep };
  return { messages: dedupe(sep ? text.split(sep) : [text]), separator: sep };
}

function normalisePalette(raw) {
  const merged = new Map();
  for (const { color, area } of raw || []) {
    const hex = hexOf(color);
    if (!hex) continue;
    merged.set(hex, (merged.get(hex) || 0) + area);
  }
  return [...merged.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([color, area]) => ({ color, areaKpx: Math.round(area / 1000) }));
}

function buildWebfont(raw) {
  const headingFamily =
    firstFamilyToken(raw.type?.h1?.fontFamily) ||
    firstFamilyToken(raw.type?.h2?.fontFamily) ||
    firstFamilyToken(raw.type?.body?.fontFamily);
  if (!headingFamily) return null;
  if (GENERIC_FAMILIES.has(headingFamily.toLowerCase())) return null;

  const faces = (raw.fontFaces || []).filter(
    (f) => f.family.toLowerCase() === headingFamily.toLowerCase() && f.urls.length
  );
  if (!faces.length) return null;

  const sources = [];
  const seen = new Set();
  for (const f of faces) {
    for (const url of f.urls) {
      let host = "";
      try { host = new URL(url).hostname; } catch { continue; }
      // Google-hosted faces are substitutable, not a self-hosted brand face.
      if (/(^|\.)fonts\.gstatic\.com$|(^|\.)fonts\.googleapis\.com$/.test(host)) return null;
      const key = `${f.weight}|${url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = { weight: f.weight, url };
      if (f.style && f.style !== "normal") entry.style = f.style;
      sources.push(entry);
      break; // first non-data url per face is the real file
    }
  }
  if (!sources.length) return null;
  return { family: headingFamily, sources };
}

/**
 * Measure the rendered page. Pure measurement — every returned fact was
 * observed on the painted page at the current viewport.
 *
 * @param {import('playwright').Page} page already-navigated Playwright page
 * @param {{viewport?: {width:number, height:number}}} [opts]
 * @returns {Promise<RenderMeasurement>}
 *
 * @typedef {{
 *   palette: Array<{color:string, areaKpx:number}>,
 *   inkPalette: Array<{color:string, areaKpx:number}>,
 *   roles: { surface:string, ink:string|null, accent:string|null },
 *   chrome: object,
 *   webfont: {family:string, sources:Array<{weight:string,url:string,style?:string}>}|null,
 *   type: Record<string, {fontFamily:string,fontSize:string,fontWeight:string,color:string}>,
 *   hero: {src:string|null, rect:{x:number,y:number,w:number,h:number,cx:number}}|null,
 *   locale: {htmlLang:string|null,numberLocale:string|null,currencyCode:string|null,currencySymbol:string|null,currencyMinorUnit:number|null},
 *   renderedProducts: Array<{title:string,href:string,image:string,priceMinor:number,currencyCode:string,currencySymbol:string}>,
 *   nav: {links: Array<{label:string, href:string|null}>}
 * }} RenderMeasurement
 */
export async function measureRendered(page, { viewport } = {}) {
  if (viewport) {
    const current = page.viewportSize();
    if (!current || current.width !== viewport.width || current.height !== viewport.height) {
      await page.setViewportSize(viewport);
    }
  }
  // Let webfonts and late paints settle (bounded — never hangs). Swallowed on
  // purpose: the only ways this rejects are a page that navigated mid-measure or
  // a realm without document.fonts, and in both cases the right answer is to
  // measure what is painted now rather than to fail the whole measurement.
  await page.evaluate(
    () => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))])
  ).catch(() => {});
  await page.waitForTimeout(250);

  const raw = await page.evaluate(BROWSER_PROBE);

  const palette = normalisePalette(raw.paletteRaw);
  const inkPalette = normalisePalette(raw.inkRaw);
  const roles = assignRoles(palette, inkPalette, raw.vw * raw.vh);

  // ---- header chrome (spec §2a shape) ----
  const vw = raw.vw;
  let logoPosition = "left";
  if (raw.logo) {
    const cx = raw.logo.rect.cx;
    if (Math.abs(cx - vw / 2) < vw * 0.08) logoPosition = "center";
    else logoPosition = cx < vw / 2 ? "left" : "right";
  }

  // navMode: drawer iff burger present AND >=60% of measured nav links are
  // outside [0, vw]. When a burger exists but no nav link is measurable at
  // all (display:none drawer), that is also a drawer — there is nothing inline.
  let navMode = "inline";
  if (raw.burger) {
    const { total, offscreen } = raw.navStats;
    if (total === 0 || offscreen / total >= 0.6) navMode = "drawer";
  }

  const header = {
    logoPosition,
    navMode,
    actions: (raw.actions || []).map((a) => a.kind),
    sticky: !!raw.header?.sticky,
    inlineSearch: !!raw.inlineSearch,
  };
  if (raw.burger) header.burger = { side: raw.burger.side, sizePx: raw.burger.sizePx };
  const headerBg = raw.header ? hexOf(raw.header.bg) : null;
  if (headerBg) header.bg = headerBg;
  if (raw.header?.rect?.h) header.heightPx = Math.round(raw.header.rect.h);

  const chrome = { header };
  if (raw.announcement) {
    const { messages, separator } = distinctMessages(
      raw.announcement.text, raw.announcement.parts, raw.announcement.pseudoSep
    );
    const ann = {
      messages,
      marquee: !!raw.announcement.marquee,
      bg: hexOf(raw.announcement.bg) || "#ffffff",
      color: hexOf(raw.announcement.color) || "#000000",
      heightPx: raw.announcement.heightPx,
    };
    if (raw.announcement.durationSec != null) ann.durationSec = raw.announcement.durationSec;
    if (separator) ann.separator = separator;
    chrome.announcement = ann;
  }
  const pageBg = hexOf(raw.pageBg);
  if (pageBg) chrome.pageBg = pageBg;

  return {
    palette,
    inkPalette,
    roles,
    chrome,
    webfont: buildWebfont(raw),
    type: raw.type || {},
    hero: raw.hero || null,
    logo: raw.logo || null,
    locale: raw.locale || null,
    renderedProducts: raw.renderedProducts || [],
    nav: { links: (raw.navLinks || []).map(({ label, href }) => ({ label, href })) },
  };
}
