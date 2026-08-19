#!/usr/bin/env node
/**
 * clone-site.mjs — fast-clone pipeline.
 *
 *   node scripts/clone-site.mjs <url> [--slug x] [--dry-run]
 *
 * Turns a live storefront into a Magic Mirror in one run:
 *   1. src/mirrors/<slug>/config.ts        (SiteConfig module)
 *   2. src/mirrors/registry.ts             (idempotent import + entry append)
 *   3. public/sites/<slug>/                (logo, favicon, hero, product images)
 *   4. <MOCK_API_DIR>/mirrors/<slug>.json  (mock checkout orders + branding)
 *
 * Zero npm dependencies: Node >= 24 global fetch + regex parsing only.
 * --dry-run performs the full fetch + extraction and prints every would-be
 * output without writing a single byte.
 */

import { mkdir, readFile, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

// ---------------------------------------------------------------------------
// Paths + constants
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIRRORS_SRC_DIR = path.join(REPO_ROOT, "src", "mirrors");
const REGISTRY_PATH = path.join(MIRRORS_SRC_DIR, "registry.ts");
const PUBLIC_SITES_DIR = path.join(REPO_ROOT, "public", "sites");
const MOCK_API_MIRRORS_DIR = "/Users/subhojit.roy/Desktop/LEARING/checkout/mock-api/mirrors";

const FETCH_TIMEOUT_MS = 8_000;
const ASSET_TIMEOUT_MS = 10_000;
const ASSET_CONCURRENCY = 8;
const MAX_PRODUCTS = 8;

const UA_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "accept-language": "en-IN,en;q=0.9",
};

/** Google-font allowlist mirrored from src/mirrors/schema.ts MirrorFont. */
const MIRROR_FONTS = [
  "Inter", "Montserrat", "Open Sans", "Roboto", "Noto Sans", "Merriweather",
  "Roboto Slab", "Rokkitt", "Space Grotesk", "Syne", "Familjen Grotesk",
  "Playfair Display", "Poppins",
];

/** Honest substitutions for common storefront faces not on the allowlist. */
const FONT_ALIASES = {
  metropolis: "Montserrat",
  gotham: "Montserrat",
  "proxima nova": "Montserrat",
  futura: "Montserrat",
  "gt walsheim": "Poppins",
  circular: "Poppins",
  "sofia pro": "Poppins",
  "dm sans": "Inter",
  "helvetica neue": "Inter",
  helvetica: "Inter",
  arial: "Inter",
  lato: "Open Sans",
  "nunito sans": "Open Sans",
  nunito: "Open Sans",
  "work sans": "Inter",
  raleway: "Montserrat",
  oswald: "Roboto Slab",
  "playfair display": "Playfair Display",
  georgia: "Merriweather",
  "times new roman": "Merriweather",
};

const GENERIC_FAMILIES = new Set([
  "sans-serif", "serif", "monospace", "cursive", "fantasy", "system-ui",
  "ui-sans-serif", "ui-serif", "ui-monospace", "ui-rounded", "inherit",
  "initial", "unset", "-apple-system", "blinkmacsystemfont", "segoe ui",
  "roboto", "helvetica", "helvetica neue", "arial", "noto sans", "icon",
  "sans serif", "apple color emoji", "segoe ui emoji", "segoe ui symbol",
  "noto color emoji", "var(--font-body-family)", "var(--font-heading-family)",
]);

/** Fixed placeholder catalogue prices in rupees (degraded / OG-only mode). */
const PLACEHOLDER_PRICES_RUPEES = [999, 1299, 1499, 1999, 2499, 2999, 3999, 4999];

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { url: undefined, slug: undefined, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--slug") args.slug = argv[++i];
    else if (a.startsWith("--slug=")) args.slug = a.slice("--slug=".length);
    else if (!a.startsWith("-") && !args.url) args.url = a;
    else {
      console.error(`Unknown argument: ${a}`);
      process.exit(1);
    }
  }
  if (!args.url) {
    console.error("Usage: node scripts/clone-site.mjs <url> [--slug x] [--dry-run]");
    process.exit(1);
  }
  // Users paste whatever their address bar holds — a PDP link with a path,
  // query params, a hash, trailing punctuation from a chat message. The clone
  // always starts from the storefront ROOT, so comprehend the link and reduce
  // it to its origin rather than rejecting it or cloning a product page as if
  // it were the homepage.
  const cleaned = args.url.trim().replace(/[),.;。]+$/, "");
  const withScheme = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    console.error(`FATAL: "${args.url}" is not a URL I can understand.`);
    process.exit(1);
  }
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    console.log(`Link:     ${withScheme}`);
    console.log(`          → cloning the storefront at its root, ${parsed.origin}`);
  }
  args.url = parsed.origin + "/";
  return args;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

const timings = [];
async function timed(label, fn) {
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    timings.push({ label, ms: Math.round(performance.now() - t0) });
  }
}

function log(msg) {
  console.log(msg);
}

/** fetch with browser UA, timeout, and one retry on 429/430. */
async function fetchGuarded(url, { timeout = FETCH_TIMEOUT_MS, headers = {} } = {}) {
  const doFetch = () =>
    fetch(url, {
      headers: { ...UA_HEADERS, ...headers },
      redirect: "follow",
      signal: AbortSignal.timeout(timeout),
    });
  let res = await doFetch();
  if (res.status === 429 || res.status === 430) {
    await new Promise((r) => setTimeout(r, 600));
    res = await doFetch();
  }
  return res;
}

function slugify(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "site";
}

function defaultSlugForHost(hostname) {
  let h = hostname.replace(/^www\./, "");
  h = h.replace(/\.(com|in|co\.in|net|org|shop|store|io|co|xyz|me|life)$/i, "");
  return slugify(h);
}

function camelIdent(slug) {
  const parts = slug.split(/[^a-zA-Z0-9]+/).filter(Boolean);
  let ident = parts
    .map((p, i) => (i === 0 ? p.toLowerCase() : p[0].toUpperCase() + p.slice(1).toLowerCase()))
    .join("");
  if (/^[0-9]/.test(ident)) ident = `site${ident}`;
  return `${ident}Config`;
}

function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h;
}

function stripTags(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeEntities(s) {
  return stripTags(s); // safe for attribute values too
}

function absUrl(href, base) {
  try {
    return new URL(href, base).toString();
  } catch {
    return undefined;
  }
}

function extFromUrl(url, fallback) {
  try {
    const p = new URL(url).pathname.toLowerCase();
    const m = p.match(/\.(svg|png|jpe?g|webp|gif|avif|ico)$/);
    if (m) return m[0] === ".jpeg" ? ".jpg" : m[0];
  } catch { /* ignore */ }
  return fallback;
}

/** Set/replace width param on a Shopify CDN image URL; pass-through otherwise. */
function shopifySize(url, width) {
  if (!url) return url;
  if (!/cdn\.shopify\.com|\/cdn\/shop\//.test(url)) return url;
  try {
    const u = new URL(url);
    u.searchParams.set("width", String(width));
    return u.toString();
  } catch {
    return url;
  }
}

function roundToNiceRupees(paise) {
  // round to nearest ₹100, floor at ₹100
  return Math.max(10_000, Math.round(paise / 10_000) * 10_000);
}

// ---------------------------------------------------------------------------
// Color helpers
// ---------------------------------------------------------------------------

function normalizeHex(raw) {
  if (!raw) return undefined;
  let s = raw.trim().toLowerCase();
  // bare "R, G, B" triplet (Shopify Dawn-style custom properties)
  const triplet = s.match(/^(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})$/);
  if (triplet) {
    const [r, g, b] = [triplet[1], triplet[2], triplet[3]].map((n) => Math.min(255, parseInt(n, 10)));
    return `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
  }
  const rgb = s.match(/^rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)/);
  if (rgb) {
    const [r, g, b] = [rgb[1], rgb[2], rgb[3]].map((n) => Math.min(255, parseInt(n, 10)));
    return `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
  }
  const m = s.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (!m) return undefined;
  let hex = m[1];
  if (hex.length === 4 || hex.length === 8) hex = hex.slice(0, hex.length === 4 ? 3 : 6);
  if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
  return `#${hex}`;
}

function hexToHsl(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let s = 0;
  if (max !== min) s = l > 0.5 ? (max - min) / (2 - max - min) : (max - min) / (max + min);
  return { s, l };
}

function isNearWhiteOrBlack(hex) {
  const { l } = hexToHsl(hex);
  return l >= 0.92 || l <= 0.08;
}

function isSaturatedOrDark(hex) {
  const { s, l } = hexToHsl(hex);
  return l < 0.75 && (s >= 0.15 || l < 0.35);
}

// ---------------------------------------------------------------------------
// HTML extraction helpers (regex, no DOM)
// ---------------------------------------------------------------------------

function getMeta(html, key) {
  // matches <meta property="key" content="..."> and reversed attribute order,
  // property= or name=, single or double quotes
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]*?content=["']([^"']+)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*?(?:property|name)=["']${key}["']`, "i"),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) return decodeEntities(m[1]);
  }
  return undefined;
}

function getTitleTag(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? stripTags(m[1]) : undefined;
}

function getLinkHref(html, relPattern) {
  const re = new RegExp(
    `<link[^>]+rel=["'][^"']*${relPattern}[^"']*["'][^>]*>`,
    "gi",
  );
  const tags = html.match(re) || [];
  for (const tag of tags) {
    const href = tag.match(/href=["']([^"']+)["']/i);
    if (href) return decodeEntities(href[1]);
  }
  // reversed order: href before rel
  const re2 = new RegExp(
    `<link[^>]+href=["']([^"']+)["'][^>]*rel=["'][^"']*${relPattern}[^"']*["']`,
    "i",
  );
  const m2 = html.match(re2);
  return m2 ? decodeEntities(m2[1]) : undefined;
}

function findAllImgTags(html) {
  return html.match(/<img\b[^>]*>/gi) || [];
}

function attrOf(tag, name) {
  const m = tag.match(new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, "i"));
  return m ? decodeEntities(m[1]) : undefined;
}

function pickLogo(html, baseUrl) {
  const imgs = findAllImgTags(html);
  let best = null;
  for (const tag of imgs) {
    const cls = (attrOf(tag, "class") || "").toLowerCase();
    const alt = (attrOf(tag, "alt") || "").toLowerCase();
    const src = attrOf(tag, "src") || attrOf(tag, "data-src") || "";
    const srcL = src.toLowerCase();
    const hasLogo = cls.includes("logo") || alt.includes("logo") || srcL.includes("logo");
    if (!hasLogo || !src || src.startsWith("data:")) continue;
    let score = 1;
    if (cls.includes("logo")) score += 2;
    if (cls.includes("header")) score += 4; // e.g. boAt header__logo-image
    if (srcL.includes("logo")) score += 1;
    if (!best || score > best.score) {
      const width = parseInt(attrOf(tag, "width") || "", 10);
      const height = parseInt(attrOf(tag, "height") || "", 10);
      best = {
        score,
        url: absUrl(src.startsWith("//") ? `https:${src}` : src, baseUrl),
        width: Number.isFinite(width) && width > 0 ? width : undefined,
        height: Number.isFinite(height) && height > 0 ? height : undefined,
      };
    }
  }
  return best;
}

function pickFavicon(html, baseUrl) {
  const apple = getLinkHref(html, "apple-touch-icon");
  const icon = getLinkHref(html, "icon");
  const href = apple || icon;
  if (href) return absUrl(href.startsWith("//") ? `https:${href}` : href, baseUrl);
  return absUrl("/favicon.ico", baseUrl);
}

function extractInlineCss(html) {
  const blocks = html.match(/<style[^>]*>([\s\S]*?)<\/style>/gi) || [];
  return blocks.map((b) => b.replace(/<\/?style[^>]*>/gi, "")).join("\n");
}

function firstStylesheetUrl(html, baseUrl) {
  const origin = new URL(baseUrl).origin;
  const re = /<link[^>]+rel=["']stylesheet["'][^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const href = m[0].match(/href=["']([^"']+)["']/i)?.[1];
    if (!href) continue;
    const abs = absUrl(href.startsWith("//") ? `https:${href}` : href, baseUrl);
    if (!abs) continue;
    try {
      const u = new URL(abs);
      // same-origin OR the site's own Shopify CDN asset (still first-party CSS)
      if (u.origin === origin || /cdn\.shopify\.com|\/cdn\/shop\//.test(abs)) return abs;
    } catch { /* ignore */ }
  }
  return undefined;
}

function extractFontFamily(cssText) {
  // 1) @font-face declarations first — the brand's own faces.
  const faceRe = /@font-face\s*{[^}]*font-family\s*:\s*["']?([^;"'}]+)["']?/gi;
  let m;
  while ((m = faceRe.exec(cssText))) {
    const fam = m[1].trim();
    if (fam && !GENERIC_FAMILIES.has(fam.toLowerCase())) return fam;
  }
  // 2) any font-family declaration, first non-generic family in the stack
  const famRe = /font-family\s*:\s*([^;}{]+)[;}]/gi;
  while ((m = famRe.exec(cssText))) {
    const stack = m[1].split(",").map((f) => f.trim().replace(/^["']|["']$/g, ""));
    for (const f of stack) {
      if (f && !f.startsWith("var(") && !GENERIC_FAMILIES.has(f.toLowerCase())) return f;
    }
  }
  return undefined;
}

function matchMirrorFont(sourceFamily) {
  if (!sourceFamily) return "Inter";
  const key = sourceFamily.toLowerCase().trim();
  for (const f of MIRROR_FONTS) if (f.toLowerCase() === key) return f;
  if (FONT_ALIASES[key]) return FONT_ALIASES[key];
  for (const alias of Object.keys(FONT_ALIASES)) {
    if (key.includes(alias)) return FONT_ALIASES[alias];
  }
  return "Inter";
}

function extractPrimaryColor(cssText, html) {
  // 1. CSS custom properties whose name mentions primary|button|accent|brand.
  //    Values may be hex, rgb(), or Shopify Dawn-style bare "R, G, B" triplets.
  //    Skip text/dimension vars (--primary-button-TEXT-color, --button-HEIGHT…):
  //    we want the button GROUND, not its label color.
  const varRe = /--([\w-]*(?:primary|button|accent|brand)[\w-]*)\s*:\s*(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\)|\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?!\d|\s*,))/g;
  const SKIP_VAR = /text|height|width|radius|border|padding|margin|font|shadow|hover|outline|spacing|letter|opacity|blur|offset/i;
  let m;
  const varCandidates = [];
  while ((m = varRe.exec(cssText))) {
    if (SKIP_VAR.test(m[1])) continue;
    const hex = normalizeHex(m[2]);
    if (hex && !isNearWhiteOrBlack(hex)) varCandidates.push({ name: m[1], hex });
  }
  if (varCandidates.length > 0) {
    // prefer background/bg-named vars (the button ground) over bare accents
    const bg = varCandidates.find((c) => /background|bg/i.test(c.name));
    const pick = bg || varCandidates[0];
    return { color: pick.hex, source: `css var --${pick.name}` };
  }
  // 2. hex/rgb inside rules whose selector mentions btn|button|primary
  const ruleRe = /([^{}]{1,300})\{([^{}]{1,2000})\}/g;
  while ((m = ruleRe.exec(cssText))) {
    const selector = m[1];
    if (!/btn|button|primary/i.test(selector)) continue;
    const colorMatch = m[2].match(/(?:background(?:-color)?|color)\s*:\s*(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\))/i);
    if (colorMatch) {
      const hex = normalizeHex(colorMatch[1]);
      if (hex && !isNearWhiteOrBlack(hex)) return { color: hex, source: `rule "${selector.trim().slice(0, 60)}"` };
    }
  }
  // 3. theme-color meta if not near white/black
  const themeColor = normalizeHex(getMeta(html, "theme-color"));
  if (themeColor && !isNearWhiteOrBlack(themeColor)) return { color: themeColor, source: "theme-color meta" };
  // 4. most frequent saturated/dark hex across all CSS (count >= 20)
  const counts = new Map();
  const hexRe = /#[0-9a-fA-F]{3,8}\b/g;
  while ((m = hexRe.exec(cssText))) {
    const hex = normalizeHex(m[0]);
    if (!hex) continue;
    counts.set(hex, (counts.get(hex) || 0) + 1);
  }
  let bestHex, bestCount = 0;
  for (const [hex, count] of counts) {
    if (count >= 20 && count > bestCount && isSaturatedOrDark(hex)) {
      bestHex = hex;
      bestCount = count;
    }
  }
  if (bestHex) return { color: bestHex, source: `most frequent css hex (x${bestCount})` };
  return { color: "#1a2024", source: "default" };
}

function extractAnnouncement(html) {
  const re = /<(\w+)[^>]*(?:class|id)=["'][^"']*(?:announcement|promo(?!tion-code)|top-bar|topbar|marquee)[^"']*["'][^>]*>([\s\S]{0,800}?)<\/\1>/gi;
  let m;
  while ((m = re.exec(html))) {
    const text = stripTags(m[2]);
    if (text.length >= 8 && text.length <= 160) return { text, source: "extracted" };
  }
  return { text: "Free shipping on all orders | COD available", source: "synthesized" };
}

function extractNav(html, baseUrl) {
  const items = [];
  const seenHref = new Set();
  const seenLabel = new Set();
  const re = /<a\b[^>]*href=["'](\/collections\/[^"'#?]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && items.length < 6) {
    const href = m[1];
    const label = stripTags(m[2]);
    if (!label || label.length < 2 || label.length > 28) continue;
    const labelKey = label.toLowerCase();
    if (seenHref.has(href) || seenLabel.has(labelKey)) continue;
    seenHref.add(href);
    seenLabel.add(labelKey);
    items.push({ label, href });
  }
  if (items.length >= 3) return { items, source: "collections anchors" };
  // fallback: anchors inside <nav>/<header>
  const navBlocks = html.match(/<(?:nav|header)\b[\s\S]*?<\/(?:nav|header)>/gi) || [];
  for (const block of navBlocks) {
    const aRe = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let a;
    while ((a = aRe.exec(block)) && items.length < 6) {
      const label = stripTags(a[2]);
      const href = a[1];
      const labelKey = label.toLowerCase();
      if (!label || label.length < 2 || label.length > 28) continue;
      if (seenHref.has(href) || seenLabel.has(labelKey)) continue;
      if (/^(javascript:|mailto:|tel:)/i.test(href)) continue;
      seenHref.add(href);
      seenLabel.add(labelKey);
      items.push({ label, href });
    }
    if (items.length >= 6) break;
  }
  if (items.length >= 3) return { items, source: "nav/header anchors" };
  return {
    items: [
      { label: "Shop", href: "#catalogue" },
      { label: "Bestsellers", href: "#catalogue" },
      { label: "New Arrivals", href: "#catalogue" },
      { label: "About", href: "#" },
    ],
    source: "synthesized",
  };
}

function extractBrandName(html, hostname) {
  let name = getMeta(html, "og:site_name");
  if (!name) {
    const title = getTitleTag(html);
    if (title) name = title.split(/[|–—-]/)[0].trim();
  }
  if (!name) name = hostname.replace(/^www\./, "").split(".")[0];
  const display = name.replace(/\s+(lifestyle|official store|official site|india)\s*$/i, "").trim() || name;
  return { full: name, display };
}

// ---------------------------------------------------------------------------
// Platform detection + product extraction
// ---------------------------------------------------------------------------

function detectPlatform(html) {
  if (/Shopify\.shop|cdn\.shopify\.com|\/cdn\/shop\//.test(html)) return "shopify";
  if (/wp-content|woocommerce/i.test(html)) return "woocommerce";
  if (/<script[^>]+type=["']application\/ld\+json["']/i.test(html)) return "ldjson";
  return "og-only";
}

function paiseFromRupeeString(s) {
  const n = parseFloat(String(s));
  return Number.isFinite(n) ? Math.round(n * 100) : undefined;
}

async function fetchShopifyProducts(origin) {
  const url = `${origin}/products.json?limit=32`;
  const res = await fetchGuarded(url);
  if (res.url.includes("/password")) return { products: [], reason: "password-protected store" };
  if (!res.ok) return { products: [], reason: `HTTP ${res.status}` };
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("json")) return { products: [], reason: `non-JSON response (${ct})` };
  const data = await res.json();
  const raw = Array.isArray(data.products) ? data.products : [];
  const products = raw.map((p) => {
    const v = (p.variants || [])[0] || {};
    const pricePaise = paiseFromRupeeString(v.price);
    const mrpPaise = paiseFromRupeeString(v.compare_at_price);
    const image = p.images?.[0]?.src;
    const bodyText = stripTags(p.body_html || "");
    const feature =
      (bodyText && bodyText.split(/[.!?]/)[0].trim().slice(0, 90)) ||
      p.product_type ||
      "Customer favourite";
    return {
      slug: p.handle || slugify(p.title || "product"),
      title: decodeEntities(p.title || "Product"),
      pricePaise,
      mrpPaise: mrpPaise && pricePaise && mrpPaise > pricePaise ? mrpPaise : undefined,
      image,
      available: (p.variants || []).some((x) => x.available !== false) && p.images?.length > 0,
      feature,
    };
  });
  return { products };
}

async function fetchWooProducts(origin) {
  const url = `${origin}/wp-json/wc/store/v1/products?per_page=32`;
  const res = await fetchGuarded(url);
  if (!res.ok) return { products: [], reason: `HTTP ${res.status}` };
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("json")) return { products: [], reason: `non-JSON response (${ct})` };
  const data = await res.json();
  if (!Array.isArray(data)) return { products: [], reason: "unexpected payload shape" };
  const products = data.map((p) => {
    const prices = p.prices || {};
    const minor = parseInt(prices.price, 10); // already minor units
    const regular = parseInt(prices.regular_price, 10);
    const rating = parseFloat(p.average_rating);
    return {
      slug: p.slug || slugify(p.name || "product"),
      title: stripTags(p.name || "Product"),
      pricePaise: Number.isFinite(minor) ? minor : undefined,
      mrpPaise: Number.isFinite(regular) && regular > minor ? regular : undefined,
      image: p.images?.[0]?.src,
      available: p.is_in_stock !== false,
      rating: Number.isFinite(rating) && rating > 0 ? Math.round(rating * 10) / 10 : undefined,
      feature: stripTags(p.short_description || "") .split(/[.!?]/)[0].trim().slice(0, 90) || "Customer favourite",
    };
  });
  return { products };
}

function extractLdJsonProducts(html) {
  const products = [];
  const blocks = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const block of blocks) {
    const body = block.replace(/^<script[^>]*>/i, "").replace(/<\/script>$/i, "");
    let json;
    try {
      json = JSON.parse(body);
    } catch {
      continue;
    }
    const nodes = [];
    const push = (n) => { if (n && typeof n === "object") nodes.push(n); };
    if (Array.isArray(json)) json.forEach(push);
    else push(json);
    // expand @graph
    for (const n of [...nodes]) if (Array.isArray(n["@graph"])) n["@graph"].forEach(push);
    for (const n of nodes) {
      const type = [].concat(n["@type"] || []).map(String);
      if (type.includes("ItemList") && Array.isArray(n.itemListElement)) {
        for (const el of n.itemListElement) push(el?.item || el);
      }
    }
    for (const n of nodes) {
      const type = [].concat(n["@type"] || []).map(String);
      if (!type.includes("Product")) continue;
      const offers = Array.isArray(n.offers) ? n.offers[0] : n.offers;
      const price = offers?.price ?? offers?.lowPrice;
      const pricePaise = paiseFromRupeeString(price);
      if (!n.name || !pricePaise) continue;
      let slug;
      try {
        const u = new URL(n.url || (offers?.url ?? ""), "https://x.invalid");
        slug = slugify(u.pathname.split("/").filter(Boolean).pop() || n.name);
      } catch {
        slug = slugify(n.name);
      }
      products.push({
        slug,
        title: String(n.name),
        pricePaise,
        mrpPaise: undefined,
        image: Array.isArray(n.image) ? n.image[0] : typeof n.image === "object" ? n.image?.url : n.image,
        available: !/OutOfStock/i.test(String(offers?.availability || "")),
        feature: stripTags(String(n.description || "")).split(/[.!?]/)[0].trim().slice(0, 90) || "Customer favourite",
      });
    }
  }
  // dedup by slug
  const seen = new Set();
  return products.filter((p) => (seen.has(p.slug) ? false : (seen.add(p.slug), true)));
}

/** keep available + has image + discounted first, pad with available-only, top 8 */
function selectProducts(all) {
  const ok = all.filter((p) => p.available && p.image && Number.isFinite(p.pricePaise) && p.pricePaise > 0);
  const discounted = ok.filter((p) => p.mrpPaise && p.mrpPaise > p.pricePaise);
  const rest = ok.filter((p) => !discounted.includes(p));
  return [...discounted, ...rest].slice(0, MAX_PRODUCTS);
}

function placeholderProducts(brandDisplay, primaryColor) {
  return PLACEHOLDER_PRICES_RUPEES.map((rupees, i) => ({
    slug: `signature-${i + 1}`,
    title: `${brandDisplay} Signature ${i + 1}`,
    pricePaise: rupees * 100,
    mrpPaise: Math.round(rupees * 1.4) * 100,
    image: undefined, // gradient SVG generated locally
    placeholderSvg: gradientSvg(primaryColor, i),
    available: true,
    feature: "Handpicked bestseller",
  }));
}

function gradientSvg(primary, i) {
  const angle = (i * 45) % 360;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">
  <defs><linearGradient id="g" gradientTransform="rotate(${angle} .5 .5)">
    <stop offset="0%" stop-color="${primary}"/><stop offset="100%" stop-color="${primary}" stop-opacity="0.45"/>
  </linearGradient></defs>
  <rect width="600" height="600" fill="url(#g)"/>
  <circle cx="${150 + i * 40}" cy="${420 - i * 30}" r="120" fill="#ffffff" opacity="0.12"/>
</svg>\n`;
}

// ---------------------------------------------------------------------------
// Order ids
// ---------------------------------------------------------------------------

function siteCode(slug) {
  const alnum = slug.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return (alnum + "XXXXX").slice(0, 5);
}

function orderIdsFor(slug, count) {
  if (slug === "boat-lifestyle") {
    // grandfathered legacy ids — never regenerate
    return Array.from({ length: count }, (_, i) => `order_MIRRORBOAT${String(i + 1).padStart(3, "0")}`);
  }
  const code = siteCode(slug);
  return Array.from({ length: count }, (_, i) => `order_MIRROR${code}${String(i + 1).padStart(3, "0")}`);
}

// ---------------------------------------------------------------------------
// Asset download pool
// ---------------------------------------------------------------------------

async function downloadAssets(manifest, destRoot) {
  const entries = Object.entries(manifest);
  const results = new Map(); // path -> { ok, error? }
  let idx = 0;
  async function worker() {
    while (idx < entries.length) {
      const [rel, src] = entries[idx++];
      try {
        const res = await fetchGuarded(src, { timeout: ASSET_TIMEOUT_MS, headers: { accept: "*/*" } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length === 0) throw new Error("empty body");
        const dest = path.join(destRoot, rel);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, buf);
        results.set(rel, { ok: true, bytes: buf.length });
      } catch (err) {
        results.set(rel, { ok: false, error: err.message || String(err) });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(ASSET_CONCURRENCY, entries.length) }, worker));
  return results;
}

// ---------------------------------------------------------------------------
// Registry append (idempotent, tolerant of formatting)
// ---------------------------------------------------------------------------

async function appendToRegistry(slug, dryRun) {
  const ident = camelIdent(slug);
  const importLine = `import ${ident} from "./${slug}/config";`;
  let src;
  try {
    src = await readFile(REGISTRY_PATH, "utf8");
  } catch {
    return {
      ok: false,
      error:
        `src/mirrors/registry.ts not found. Create it (export const MIRRORS = { ... }) and add:\n` +
        `  ${importLine}\n  "${slug}": ${ident},`,
    };
  }
  if (src.includes(`"./${slug}/config"`) || src.includes(`'./${slug}/config'`) ||
      new RegExp(`["']${slug}["']\\s*:`).test(src)) {
    return { ok: true, skipped: true };
  }
  let next = src;
  // 1. import: after marker comment if present, else after last import
  if (next.includes("// clone-site:imports")) {
    next = next.replace("// clone-site:imports", `// clone-site:imports\n${importLine}`);
  } else {
    const imports = [...next.matchAll(/^import .*$/gm)];
    if (imports.length > 0) {
      const last = imports[imports.length - 1];
      const at = last.index + last[0].length;
      next = next.slice(0, at) + `\n${importLine}` + next.slice(at);
    } else {
      next = `${importLine}\n${next}`;
    }
  }
  // 2. entry: after marker if present, else right after `export const MIRRORS ... {`
  const entryLine = `  "${slug}": ${ident},`;
  if (next.includes("// clone-site:entries")) {
    next = next.replace("// clone-site:entries", `// clone-site:entries\n${entryLine}`);
  } else {
    const m = next.match(/export\s+const\s+MIRRORS[^={]*=\s*\{/);
    if (!m) {
      return {
        ok: false,
        error:
          `Could not find "export const MIRRORS = {" in src/mirrors/registry.ts. ` +
          `Add manually:\n  ${importLine}\n  "${slug}": ${ident},`,
      };
    }
    const at = m.index + m[0].length;
    next = next.slice(0, at) + `\n${entryLine}` + next.slice(at);
  }
  if (!dryRun) await writeFile(REGISTRY_PATH, next);
  return { ok: true, appended: true, importLine, entryLine };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const t0 = performance.now();
  const args = parseArgs(process.argv.slice(2));

  // ---- fetch homepage ------------------------------------------------------
  let html, finalUrl;
  try {
    const res = await timed("fetch homepage", async () => {
      const r = await fetchGuarded(args.url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r;
    });
    finalUrl = res.url;
    html = await res.text();
  } catch (err) {
    console.error(`FATAL: could not fetch ${args.url}: ${err.message || err}`);
    console.error("Nothing was written.");
    process.exit(1);
  }

  const origin = new URL(finalUrl).origin;
  const hostname = new URL(finalUrl).hostname;
  const sourceHost = hostname.replace(/^www\./, "");
  const slug = args.slug ? slugify(args.slug) : defaultSlugForHost(hostname);

  if (slug === "boat-lifestyle" && !args.dryRun) {
    console.error(
      "REFUSED: slug \"boat-lifestyle\" is grandfathered with legacy order ids " +
      "(order_MIRRORBOAT001..008) and must not be regenerated. " +
      "Use --slug to pick a different slug, or run with --dry-run to inspect.",
    );
    process.exit(1);
  }
  if (slug === "boat-lifestyle") {
    log("NOTE: slug boat-lifestyle is grandfathered — dry-run only; write mode refuses this slug.");
  }

  log(`URL:      ${finalUrl}`);
  log(`Slug:     ${slug}${args.dryRun ? "  (dry-run: nothing will be written)" : ""}`);
  log(`HTML:     ${(html.length / 1024).toFixed(0)} KB`);

  // ---- detect platform -----------------------------------------------------
  const platform = detectPlatform(html);
  log(`Platform: ${platform}`);

  // ---- brand extraction inputs (stylesheet fetch) + products, in parallel --
  const cssUrl = firstStylesheetUrl(html, finalUrl);
  const [cssTextResult, productResult] = await Promise.all([
    timed("fetch stylesheet", async () => {
      if (!cssUrl) return "";
      try {
        const r = await fetchGuarded(cssUrl, { headers: { accept: "text/css,*/*" } });
        return r.ok ? await r.text() : "";
      } catch {
        return "";
      }
    }),
    timed("fetch products", async () => {
      if (platform === "shopify") return fetchShopifyProducts(origin);
      if (platform === "woocommerce") return fetchWooProducts(origin);
      if (platform === "ldjson") return { products: extractLdJsonProducts(html) };
      return { products: [], reason: "og-only page" };
    }),
  ]);

  // ---- extract brand -------------------------------------------------------
  const brand = await timed("extract brand", async () => {
    const cssAll = extractInlineCss(html) + "\n" + cssTextResult;
    const name = extractBrandName(html, hostname);
    const logo = pickLogo(html, finalUrl);
    const favicon = pickFavicon(html, finalUrl);
    const sourceFont = extractFontFamily(cssAll);
    const renderFont = matchMirrorFont(sourceFont);
    const primary = extractPrimaryColor(cssAll, html);
    const themeColor = normalizeHex(getMeta(html, "theme-color"));
    const surface = themeColor && isNearWhiteOrBlack(themeColor) ? themeColor : "#ffffff";
    const announcement = extractAnnouncement(html);
    const nav = extractNav(html, finalUrl);
    const ogImage = getMeta(html, "og:image");
    const heroSrc = ogImage
      ? absUrl(ogImage.startsWith("//") ? `https:${ogImage}` : ogImage, finalUrl)
      : undefined;
    const heroW = parseInt(getMeta(html, "og:image:width") || "", 10);
    const heroH = parseInt(getMeta(html, "og:image:height") || "", 10);
    const description =
      getMeta(html, "description") || getMeta(html, "og:description") ||
      `${name.display} — mirrored demo storefront.`;
    return {
      name, logo, favicon, sourceFont, renderFont, primary, surface,
      announcement, nav, heroSrc,
      heroAspect: Number.isFinite(heroW) && Number.isFinite(heroH) && heroW > 0 && heroH > 0
        ? [heroW, heroH] : [1280, 535],
      headline: getMeta(html, "og:title") || getTitleTag(html) || name.display,
      description,
    };
  });

  // ---- products ------------------------------------------------------------
  let degraded = false;
  let rawProducts = productResult.products || [];
  let selected = selectProducts(rawProducts);
  if (selected.length === 0) {
    degraded = true;
    log(`No usable products (${productResult.reason || "none extracted"}) — placeholder mode.`);
    selected = placeholderProducts(brand.name.display, brand.primary.color);
  }
  const orderIds = orderIdsFor(slug, selected.length);
  selected = selected.map((p, i) => ({ ...p, orderId: orderIds[i] }));

  // ---- assemble asset manifest ----------------------------------------------
  const assetManifest = {};
  const localSvgs = {}; // rel path -> svg text (placeholder mode)
  let logoPath;
  if (brand.logo?.url) {
    logoPath = `brand/logo${extFromUrl(brand.logo.url, ".png")}`;
    assetManifest[logoPath] = brand.logo.url;
  }
  let faviconPath;
  if (brand.favicon) {
    faviconPath = `brand/favicon${extFromUrl(brand.favicon, ".ico")}`;
    assetManifest[faviconPath] = brand.favicon;
  }
  let heroPath;
  if (brand.heroSrc) {
    heroPath = `hero-1${extFromUrl(brand.heroSrc, ".jpg")}`;
    assetManifest[heroPath] = shopifySize(brand.heroSrc, 1400);
  }
  for (const p of selected) {
    if (p.image) {
      const rel = `products/${p.slug}${extFromUrl(p.image, ".jpg")}`;
      assetManifest[rel] = shopifySize(p.image, 600);
      p.imageRel = rel;
    } else if (p.placeholderSvg) {
      const rel = `products/${p.slug}.svg`;
      localSvgs[rel] = p.placeholderSvg;
      p.imageRel = rel;
    }
  }

  // ---- download assets (write mode only) ------------------------------------
  const siteAssetDir = path.join(PUBLIC_SITES_DIR, slug);
  let assetResults = new Map();
  if (!args.dryRun) {
    assetResults = await timed("download assets", () => downloadAssets(assetManifest, siteAssetDir));
    for (const [rel, svg] of Object.entries(localSvgs)) {
      const dest = path.join(siteAssetDir, rel);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, svg);
      assetResults.set(rel, { ok: true, bytes: svg.length, generated: true });
    }
  }
  const assetOk = (rel) => args.dryRun || assetResults.get(rel)?.ok !== false;

  // ---- build SiteConfig ------------------------------------------------------
  const config = await timed("build config", async () => {
    const brandName = brand.name.display;
    const prices = selected.map((p) => p.pricePaise).sort((a, b) => a - b);
    const median = prices[Math.floor(prices.length / 2)] || 99_900;
    const cheapest4 = [...selected].sort((a, b) => a.pricePaise - b.pricePaise).slice(0, 4).map((p) => p.slug);

    const products = selected.map((p) => {
      const rating =
        p.rating ?? Math.round((4.5 + (hashStr(p.slug) % 5) / 10) * 10) / 10;
      const prod = {
        slug: p.slug,
        title: p.title,
        ...(p.title.length > 40
          ? { shortTitle: p.title.split(/[|(]/)[0].trim().slice(0, 40) }
          : {}),
        feature: p.feature,
        rating,
        pricePaise: p.pricePaise,
        ...(p.mrpPaise ? { mrpPaise: p.mrpPaise } : {}),
        image: p.imageRel && assetOk(p.imageRel) ? p.imageRel : (p.image ?? p.imageRel),
        orderId: p.orderId,
      };
      return prod;
    });

    return {
      slug,
      namespace: slug,
      brandName,
      locale: "en",
      currency: { code: "INR", symbol: "₹", numberLocale: "en-IN" },
      tokens: {
        primary: brand.primary.color,
        surface: brand.surface,
      },
      typography: {
        sourceStack: brand.sourceFont
          ? `${brand.sourceFont}, ${brand.renderFont}, sans-serif`
          : `${brand.renderFont}, sans-serif`,
        render: brand.renderFont,
        weights: ["400", "500", "600", "700"],
      },
      announcement: {
        text: brand.announcement.text,
        heightPx: 37,
      },
      header: {
        logo: logoPath && assetOk(logoPath) ? logoPath : (brand.logo?.url ?? "brand/logo.svg"),
        logoWidth: brand.logo?.width ?? 120,
        logoHeight: brand.logo?.height ?? 40,
        nav: brand.nav.items.map(({ label, href }) => ({ label, href })),
        search: { placeholder: `Search ${brandName}` },
        showAccount: true,
        showCart: true,
      },
      ...(heroPath
        ? {
            hero: {
              slides: [
                {
                  src: assetOk(heroPath) ? heroPath : brand.heroSrc,
                  alt: brand.headline,
                },
              ],
              aspect: brand.heroAspect,
              autoplayMs: 5000,
            },
          }
        : {}),
      trustStrip: [
        { primary: "Secure Payments", secondary: "Razorpay protected checkout" },
        { primary: "Fast Delivery", secondary: "Ships within 24 hours" },
        { primary: "Easy Returns", secondary: "7-day hassle-free returns" },
        { primary: "GST Billing", secondary: "Invoice on every order" },
      ],
      catalogue: {
        sectionTitle: `Best of ${brandName}`,
        sectionId: "catalogue",
        viewAllLabel: "View all",
        columns: 4,
        products,
      },
      pdp: {
        ratingAttribution: `${brandName} verified ratings`,
        assurances: [
          "1-year manufacturer warranty",
          "Free delivery in 2–4 days",
          "7-day easy replacement",
          "GST invoice available",
        ],
        relatedTitle: "You may also like",
        promoBadge: "SALE",
      },
      footer: {
        columns: [
          {
            heading: "Shop",
            links: brand.nav.items.slice(0, 4).map((n) => n.label),
          },
          { heading: "Help", links: ["Contact Us", "FAQs", "Shipping Policy", "Returns"] },
          { heading: "Company", links: ["About Us", "Careers", "Press"] },
        ],
        legalEntity: brandName,
        copyrightYear: new Date().getFullYear(),
      },
      razorpay: {
        ctaLabel: "Buy Now",
        addToCartLabel: "Add to Cart",
        checkout: {
          prefill: { contact: "8888888888", email: "demo@example.com" },
          notes: { magic_mirror_demo: "true", mirrored_from: sourceHost },
        },
        sidecart: {
          milestones: [
            { thresholdPaise: roundToNiceRupees(1.2 * median), label: "Free Shipping", type: "free_shipping" },
            { thresholdPaise: roundToNiceRupees(2 * median), label: "Free Gift", type: "free_gift" },
            { thresholdPaise: roundToNiceRupees(3.5 * median), label: "Extra 10% Off", type: "discount" },
          ],
          upsellSlugs: cheapest4,
        },
        login: {
          placement: "header",
          heading: `Welcome to ${brandName} \nLogin for exclusive offers`,
          carousel: [
            { icon: "🚚", text: "Track orders in one place" },
            { icon: "🎁", text: "Unlock member-only offers" },
            { icon: "⚡", text: "Faster checkout every time" },
          ],
          autoOpenSeconds: 12,
        },
      },
      provenance: {
        sourceHost,
        aliasHosts: [sourceHost, `www.${sourceHost}`],
        capturedAt: new Date().toISOString().slice(0, 10),
      },
      assetManifest,
      meta: {
        title: `${brandName} — Magic Mirror`,
        description: brand.description.slice(0, 200),
      },
    };
  });

  // ---- mock branding ---------------------------------------------------------
  // The mock merges this into /v2/preferences while the mirror is active, so
  // the real SSO login widget + checkout show the merchant's own logo and name
  // in a 32x32 rounded tile. Prefer the favicon/apple-touch-icon — it's square,
  // the header logo usually isn't — then the logo, else drop the block entirely
  // rather than write null. The URL must load from the checkout iframe's origin
  // (localhost:8000), so point at the cloner-served copy whenever the asset is
  // downloaded, and keep the remote URL only when it isn't.
  const localAssetUrl = (rel) => `http://localhost:4600/sites/${slug}/${rel}`;
  const brandingCandidates = [
    ...(faviconPath ? [{ rel: faviconPath, remote: brand.favicon }] : []),
    ...(logoPath ? [{ rel: logoPath, remote: brand.logo.url }] : []),
  ];
  const brandingPick =
    brandingCandidates.find((c) => assetOk(c.rel)) ?? brandingCandidates[0];
  const branding = brandingPick
    ? {
        name: brand.name.display,
        logoUrl: assetOk(brandingPick.rel) ? localAssetUrl(brandingPick.rel) : brandingPick.remote,
      }
    : undefined;

  // ---- mock API JSON ---------------------------------------------------------
  const mockJson = {
    site: slug,
    sourceHost,
    ...(branding ? { branding } : {}),
    orders: Object.fromEntries(
      selected.map((p) => [
        p.orderId,
        {
          name: p.title,
          price: p.pricePaise,
          image_url: p.image ? shopifySize(p.image, 200) : "",
        },
      ]),
    ),
  };

  // ---- config.ts source --------------------------------------------------------
  const configTs =
    `// Generated by scripts/clone-site.mjs on ${new Date().toISOString().slice(0, 10)} from ${finalUrl}\n` +
    `import type { SiteConfig } from "../schema";\n\n` +
    `const config: SiteConfig = ${JSON.stringify(config, null, 2)};\n\n` +
    `export default config;\n`;

  // ---- write / dry-run -----------------------------------------------------------
  const configPath = path.join(MIRRORS_SRC_DIR, slug, "config.ts");
  const mockPath = path.join(MOCK_API_MIRRORS_DIR, `${slug}.json`);
  let registryResult;
  let newSiteDir = false;

  if (args.dryRun) {
    registryResult = await timed("registry (dry-run)", () => appendToRegistry(slug, true));
  } else {
    await timed("write files", async () => {
      try {
        await access(path.join(MIRRORS_SRC_DIR, slug));
      } catch {
        newSiteDir = true;
      }
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, configTs);
      await mkdir(MOCK_API_MIRRORS_DIR, { recursive: true });
      await writeFile(mockPath, JSON.stringify(mockJson, null, 2) + "\n");
      registryResult = await appendToRegistry(slug, false);
    });
  }

  // ---- report ----------------------------------------------------------------------
  const totalMs = Math.round(performance.now() - t0);
  log("");
  log("=== Extraction ===");
  log(`Brand name:   ${config.brandName}  (og:site_name/title: "${brand.name.full}")`);
  log(`Logo:         ${brand.logo?.url ?? "none (wordmark fallback)"}  [${config.header.logoWidth}x${config.header.logoHeight}]`);
  log(`Favicon:      ${brand.favicon ?? "none"}`);
  log(`Branding:     ${branding ? `"${branding.name}" · ${branding.logoUrl}` : "omitted (no favicon/logo candidate)"}  -> mock /v2/preferences`);
  log(`Font:         ${brand.sourceFont ?? "unknown"} -> ${brand.renderFont}`);
  log(`Primary:      ${brand.primary.color}  (${brand.primary.source})`);
  log(`Surface:      ${brand.surface}`);
  log(`Announcement: "${config.announcement.text}"  (${brand.announcement.source})`);
  log(`Nav (${config.header.nav.length}):     ${config.header.nav.map((n) => n.label).join(" | ")}  (${brand.nav.source})`);
  log(`Hero:         ${brand.heroSrc ?? "none"}  aspect ${brand.heroAspect.join("x")}`);
  log(`Degraded:     ${degraded}`);
  log("");
  log(`=== Products (${selected.length} of ${rawProducts.length} extracted) ===`);
  for (const p of config.catalogue.products) {
    const mrp = p.mrpPaise ? `  MRP ₹${(p.mrpPaise / 100).toLocaleString("en-IN")}` : "";
    log(`  ${p.orderId}  ₹${(p.pricePaise / 100).toLocaleString("en-IN")}${mrp}  ★${p.rating}  ${p.title.slice(0, 60)}`);
  }
  log("");
  log("=== Outputs ===");
  if (args.dryRun) {
    log(`[dry-run] would write: ${configPath}`);
    log(`[dry-run] would write: ${mockPath}`);
    log(`[dry-run] would download ${Object.keys(assetManifest).length} assets -> ${siteAssetDir}/`);
    for (const [rel, src] of Object.entries(assetManifest)) log(`    ${rel}  <-  ${src.slice(0, 110)}`);
    for (const rel of Object.keys(localSvgs)) log(`    ${rel}  <-  (generated gradient SVG)`);
    if (registryResult.ok && registryResult.skipped) log(`[dry-run] registry: entry for "${slug}" already present — would skip`);
    else if (registryResult.ok) log(`[dry-run] registry: would append\n    ${registryResult.importLine}\n    ${registryResult.entryLine}`);
    else log(`[dry-run] registry: WOULD FAIL — ${registryResult.error}`);
    log("");
    log("=== config.ts preview (first 40 lines) ===");
    log(configTs.split("\n").slice(0, 40).join("\n"));
    log("  ...");
  } else {
    const okCount = [...assetResults.values()].filter((r) => r.ok).length;
    const failed = [...assetResults.entries()].filter(([, r]) => !r.ok);
    log(`wrote ${configPath}`);
    log(`wrote ${mockPath}`);
    log(`assets: ${okCount} ok, ${failed.length} failed -> ${siteAssetDir}/`);
    for (const [rel, r] of failed) log(`    FAILED ${rel}: ${r.error} (config falls back to remote URL)`);
    if (registryResult.ok && registryResult.skipped) log(`registry: "${slug}" already registered — skipped`);
    else if (registryResult.ok) log(`registry: appended import + entry to src/mirrors/registry.ts`);
    else log(`registry: FAILED — ${registryResult.error}`);
  }
  log("");
  log("=== Timings ===");
  for (const t of timings) log(`  ${t.label.padEnd(20)} ${String(t.ms).padStart(6)} ms`);
  log(`  ${"TOTAL".padEnd(20)} ${String(totalMs).padStart(6)} ms`);
  log("");
  log(`Summary: platform=${platform} degraded=${degraded} products=${selected.length} branding=${branding ? "included" : "omitted"}` +
    (args.dryRun ? " (dry-run, nothing written)" : ` assets=${[...assetResults.values()].filter((r) => r.ok).length}/${assetResults.size}`));
  if (!args.dryRun) {
    if (newSiteDir) log("Reminder: restart the cloner dev server — a new site dir changed registry imports.");
    log("Reminder: mock API picks up mirrors/<slug>.json automatically (hot loader).");
  }
  if (!args.dryRun && registryResult && !registryResult.ok) process.exit(1);
}

main().catch((err) => {
  console.error(`FATAL: ${err?.stack || err}`);
  process.exit(1);
});
