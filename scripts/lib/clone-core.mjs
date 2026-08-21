/**
 * clone-core.mjs — the storefront → SiteConfig extraction core.
 *
 * Shared by two callers with very different lifetimes:
 *   1. scripts/clone-site.mjs   — the CLI. Writes src/mirrors/<slug>/config.ts,
 *      appends to the registry, downloads assets into public/sites/<slug>/.
 *      That is the "permanent / grandfathered site" path.
 *   2. src/app/api/mirrors/clone/route.ts — the runtime path. A merchant pastes
 *      a URL on the landing app and gets a live mirror inside a minute. It keeps
 *      the config in the runtime store and never touches src/ or public/.
 *
 * Because (2) is bundled by Turbopack into .next/, this module obeys hard rules:
 *   - NO fs writes, NO process.exit, NO console.* anywhere in the extraction
 *     path. cloneStorefront() returns a `report`; the caller decides how to
 *     print it. (downloadAssets() is the single exception — it exists for the
 *     CLI path and only writes when a caller explicitly calls it.)
 *   - NO import.meta.url, and no REPO_ROOT / MOCK_API_MIRRORS_DIR constants.
 *     Turbopack relocates import.meta.url into .next/, so a path derived from
 *     it would silently point at the build output. Every path is an argument.
 *   - Plain .mjs (the installed Node is v22, so no TS type-stripping) with zero
 *     npm dependencies on the STATIC extraction path: global fetch + regex
 *     parsing only. Types for TS callers live in the hand-written
 *     clone-core.d.mts next to this file. The one exception is the
 *     measure_render stage, which dynamically imports Playwright (Next
 *     externalises it server-side) to measure the RENDERED page — and which is
 *     failure-tolerant by contract: if Playwright is missing, crashes or times
 *     out, the clone falls back to static extraction with a warning. The clone
 *     never fails because measurement failed.
 *
 * Every fetch takes the caller's AbortSignal, so a route can cap total wall
 * time and abandon a slow storefront mid-clone.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { getCACertificates } from "node:tls";
import path from "node:path";
import { enrichExtraction, CANDIDATE_LIMITS } from "./ai-enrich.mjs";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Per-attempt HTML/JSON fetch budget.
 *
 * 20s, not 8s, because 8s was MEASURED to sit inside the response-time
 * distribution of the very storefronts we demo rather than beyond it. Repeated
 * TTFB samples on one office network: moxiebeauty.in 5.9s then 14.1s,
 * bluetokaicoffee.com 7.3s then 8.8s — same hosts, same minute. An 8s cap
 * therefore failed or passed at random, and because `fetchGuarded` deliberately
 * does NOT retry a TimeoutError (unlike a socket reset), one unlucky sample
 * aborted the entire clone with "taking too long to load".
 *
 * These are big Shopify homepages (0.4–0.8MB of HTML) reached over a corporate
 * link; slow is their normal, not their failure. The cap exists to bound a
 * genuinely dead host, so it belongs past the tail of the healthy distribution.
 * The caller's own AbortSignal still bounds total wall time, so raising this
 * cannot extend a clone beyond the route's budget.
 */
export const FETCH_TIMEOUT_MS = 20_000;
export const ASSET_TIMEOUT_MS = 10_000;
export const ASSET_CONCURRENCY = 8;
export const MAX_PRODUCTS = 8;

/** measure_render stage (spec §2b): the homepage is loaded in headless
 *  Chromium at this viewport and measured AFTER hydration. The stage runs
 *  concurrently with AI enrichment + the catalogue fetch, so its wall-time
 *  cost mostly hides behind the clone's existing long pole. */
export const MEASURE_VIEWPORT = { width: 1440, height: 900 };
/** Post-navigation settle before measuring — SPA storefronts paint their real
 *  chrome (marquee, drawer nav, webfonts) seconds after domcontentloaded. */
export const MEASURE_HYDRATE_MS = 3_500;
/** Hard wall-clock cap on the whole measure stage (launch → measure → close).
 *  Must stay under the route's 25s clone budget with room for the fallback. */
export const MEASURE_BUDGET_MS = 20_000;

/** measure_pdps stage: the merchant's own PRODUCT pages, rendered and measured
 *  for the facts a catalogue payload cannot know — the review count, the option
 *  pills, the gallery layout, the price fine print, the next-section heading.
 *
 *  BUDGET DISCIPLINE (spec §5: per-product screens do not need pixel parity, so
 *  do not spend the budget there). ONE browser session for the whole pass, a
 *  few pages open at a time, a short hydrate, and a hard wall-clock cap. The
 *  pass is failure-tolerant exactly like measure_render: a page that times out
 *  contributes nothing and the clone carries on. MEASURED on moxiebeauty.in:
 *  8 PDPs at concurrency 4 = 8.7s wall, at concurrency 8 = 6.6s, one page alone
 *  = 3.6s — the pass is latency-bound, not CPU-bound, which is why it is
 *  concurrent rather than capped at a small product count. */
export const MEASURE_PDP_MAX = MAX_PRODUCTS;
export const MEASURE_PDP_CONCURRENCY = 8;
export const MEASURE_PDP_HYDRATE_MS = 1_200;
export const MEASURE_PDP_NAV_TIMEOUT_MS = 10_000;
export const MEASURE_PDP_BUDGET_MS = 12_000;

const UA_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "accept-language": "en-IN,en;q=0.9",
};

/** Google-font allowlist mirrored from src/mirrors/schema.ts MirrorFont. */
export const MIRROR_FONTS = [
  "Inter", "Montserrat", "Open Sans", "Roboto", "Noto Sans", "Merriweather",
  "Roboto Slab", "Rokkitt", "Space Grotesk", "Syne", "Familjen Grotesk",
  "Playfair Display", "Poppins",
];

/** Honest substitutions for common storefront faces not on the allowlist. */
const FONT_ALIASES = {
  jost: "Poppins",
  geist: "Inter",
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
  // Icon fonts. thesouledstore ships no first-party CSS but does inline an
  // @font-face for FontAwesome, which used to be read as its display face.
  "fontawesome", "font awesome", "fontawesome5free", "material icons",
  "material symbols outlined", "glyphicons halflings", "ionicons", "icomoon",
  "themify", "dashicons", "linearicons", "eleganticons", "feather",
  "swiper-icons", "slick", "pswp__icons", "boat-icons", "shopify-icons",
]);

/** Fixed placeholder catalogue prices in rupees (degraded / OG-only mode). */
const PLACEHOLDER_PRICES_RUPEES = [999, 1299, 1499, 1999, 2499, 2999, 3999, 4999];

/**
 * CSS custom-property prefixes belonging to third-party storefront APPS
 * (reviews, search, chat, loyalty). MEASURED: on non-Dawn Shopify themes these
 * are frequently the ONLY vars whose name mentions primary|button|accent|brand,
 * so without this denylist 3 of 4 Shopify sites take their "brand colour" from
 * a review widget (chumbak → --jdgm-primary-color, beminimalist →
 * --wizzy-primary, sugarcosmetics → --rf-color-primary).
 */
const APP_VAR_PREFIX =
  /^(?:jdgm|judgeme|judge-me|wizzy|rf|ryviu|okendo|yotpo|loox|swym|klaviyo|app-widget|tidio|gorgias|stamped|junip|fera|opinew|rivyo|growave|smile|revy|reamaze|zendesk|intercom|freshchat|trustpilot|reviewsio|st|searchtap|instafeed|tolstoy|videowise|limespot|rebuy|privy|omnisend|attentive|postscript|gsr|pn|pswp|shopify-app|shopify-pay|pickrr|fastrr|shiprocket|razorpay|gokwik|simpl|snapmint)(?:-|_)/i;

/** Selector fragments that mark a CSS rule as belonging to a third-party app
 *  widget rather than the merchant's own theme. */
const APP_SELECTOR =
  /jdgm|judgeme|wizzy|ryviu|okendo|yotpo|loox|swym|klaviyo|tidio|gorgias|stamped|junip|opinew|rivyo|growave|reamaze|zendesk|intercom|freshchat|trustpilot|\bst-search|\bst-input|\bst-results|\bst-autocomplete|\brf-|searchtap|instafeed|tolstoy|videowise|limespot|rebuy|privy|omnisend|shiprocket|pickrr|fastrr|gokwik|razorpay|shopify-challenge|pswp/i;

/** Var names that never carry the brand's primary CTA ground. */
const NON_BRAND_VAR =
  /secondary|tertiary|sale|sold|out-of-stock|error|danger|warn|success|info|disabled|inactive|muted|placeholder|link|badge|overlay|backdrop|scrollbar|skeleton/i;

/** Hero/banner candidates must not be chrome. `sticky` catches the pinned
 *  header logo variants (thesouledstore's og:image is `newlogosticky.png`);
 *  `mobile|msite|mweb` keeps the desktop mirror off a phone-sized crop
 *  (boAt's widest tagged image is `mobile_Artboard_1_…`). */
const HERO_REJECT_URL =
  /logo|icon|favicon|sticky|sprite|placeholder|payment|badge|avatar|wordmark|thumbnail|mobile|msite|mweb|_mob[_.-]/i;

/**
 * Framework default palettes. A storefront that merely ships Bootstrap picks up
 * `.btn-outline-primary{color:#0275d8}` for free, which is not a brand colour —
 * thesouledstore.com has no first-party CSS at all and used to answer with
 * Bootstrap blue. Only screened out of the RULE and FREQUENCY passes: a value a
 * merchant set on a custom property is deliberate (bewakoof's Tailwind-app
 * `--color-primary: #fdd835` is the real brand yellow).
 */
const FRAMEWORK_DEFAULT_HEX = new Set([
  "#0275d8", "#007bff", "#0d6efd", "#337ab7", "#5bc0de", "#5cb85c", "#d9534f",
  "#f0ad4e", "#28a745", "#dc3545", "#ffc107", "#17a2b8", "#6c757d", "#20c997",
  "#e83e8c", "#6610f2", "#6f42c1", "#fd7e14", "#343a40", "#212529", "#02b875",
]);
const IMAGE_EXT = /\.(?:jpe?g|png|webp|avif|gif)$/i;

/** Slider/banner wrappers, for the "is this img inside a hero?" ancestor test. */
const HERO_ANCESTOR = /slideshow|banner__media|banner-|banner_|hero|carousel|slider/i;

/** Collection handles that hold MERCHANDISED picks, tried before the bare
 *  /products.json (which is creation order — beminimalist's first product is
 *  "Free Surprise Gift", mamaearth's are ₹75 sachets). MEASURED live: chumbak
 *  best-seller=32, mamaearth best-seller=32, beminimalist best-sellers=32,
 *  sugarcosmetics bestsellers=15, boat-lifestyle best-sellers=32. All four
 *  spellings are needed; the bare fallback must stay for stores with none. */
const MERCH_COLLECTION_HANDLES = ["best-sellers", "best-seller", "bestsellers", "frontpage"];

/** Where the CLI serves downloaded assets from. Only used to build the mock's
 *  absolute branding logo URL in "download" mode; overridable per call. */
export const DEFAULT_LOCAL_ASSET_BASE = "http://localhost:4600/sites";

// ---------------------------------------------------------------------------
// Errors — the core throws, it never exits. Callers map `code` to exit codes
// (CLI) or HTTP statuses (route).
// ---------------------------------------------------------------------------

/** code: "BAD_URL" | "FETCH_FAILED" | "TIMEOUT" */
export class CloneError extends Error {
  constructor(message, code, options) {
    super(message, options);
    this.name = "CloneError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Target URL
// ---------------------------------------------------------------------------

const MAX_REDIRECTS = 8;

/** Local targets are useful when developing the cloner, but must never become
 * an accidental production SSRF escape hatch. Both conditions are required. */
function localTargetsExplicitlyAllowed() {
  return process.env.NODE_ENV !== "production" &&
    process.env.MAGIC_MIRROR_ALLOW_LOCALHOST === "1";
}

function ipv4Number(address) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return undefined;
  }
  return (((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3]) >>> 0;
}

function ipv4InCidr(address, base, bits) {
  const value = ipv4Number(address);
  const network = ipv4Number(base);
  if (value === undefined || network === undefined) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (network & mask);
}

function isLoopbackAddress(address) {
  const raw = String(address ?? "").trim().toLowerCase().split("%")[0];
  return raw === "::1" || ipv4InCidr(raw, "127.0.0.0", 8);
}

function ipv6Bytes(address) {
  let raw = String(address ?? "").trim().toLowerCase().split("%")[0];
  if (isIP(raw) !== 6) return null;
  const dotted = raw.match(/(?:^|:)(\d{1,3}(?:\.\d{1,3}){3})$/)?.[1];
  if (dotted) {
    const value = ipv4Number(dotted);
    if (value === undefined) return null;
    raw = raw.slice(0, raw.length - dotted.length) +
      `${((value >>> 16) & 0xffff).toString(16)}:${(value & 0xffff).toString(16)}`;
  }
  const halves = raw.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const zeros = halves.length === 2 ? 8 - left.length - right.length : 0;
  const words = [...left, ...Array(Math.max(0, zeros)).fill("0"), ...right];
  if (words.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let index = 0; index < words.length; index++) {
    const word = Number.parseInt(words[index] || "0", 16);
    if (!Number.isFinite(word) || word < 0 || word > 0xffff) return null;
    bytes[index * 2] = word >>> 8;
    bytes[index * 2 + 1] = word & 0xff;
  }
  return bytes;
}

function embeddedIpv4(bytes, offset = 12) {
  return `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`;
}

/** True for addresses that must not be reached by a merchant-controlled URL.
 * Includes private, loopback, link-local, multicast, unspecified and reserved
 * ranges. IPv4-mapped IPv6 is reduced to IPv4 before checking. */
export function isBlockedNetworkAddress(address) {
  const raw = String(address ?? "").trim().toLowerCase().split("%")[0];
  const mapped = raw.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/)?.[1];
  if (mapped) return isBlockedNetworkAddress(mapped);

  if (isIP(raw) === 4) {
    return [
      ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10],
      ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
      ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16],
      ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
      ["224.0.0.0", 4], ["240.0.0.0", 4],
    ].some(([base, bits]) => ipv4InCidr(raw, base, bits));
  }
  if (isIP(raw) === 6) {
    const bytes = ipv6Bytes(raw);
    if (!bytes) return true;
    const firstTwelveZero = bytes.slice(0, 12).every((byte) => byte === 0);
    const mapped = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
    if (mapped || firstTwelveZero) return isBlockedNetworkAddress(embeddedIpv4(bytes));
    return (bytes[0] & 0xfe) === 0xfc || // unique-local fc00::/7
      (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) || // link-local fe80::/10
      (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) || // site-local fec0::/10
      bytes[0] === 0xff || // multicast ff00::/8
      (bytes[0] === 0x01 && bytes[1] === 0x00) || // discard-only 100::/64
      (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) || // docs
      (bytes[0] === 0x20 && bytes[1] === 0x02) || // 6to4 embeds an IPv4 target
      (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes.slice(2, 12).every((byte) => byte === 0xff)); // NAT64
  }
  return true;
}

/** Parse and resolve a remote HTTP URL before a network request. This blocks
 * literal-IP tricks as well as public-looking names that resolve internally. */
export async function assertSafeRemoteUrl(rawUrl, { lookupFn = lookup } = {}) {
  return (await resolveSafeRemoteTarget(rawUrl, { lookupFn })).url;
}

async function resolveSafeRemoteTarget(rawUrl, { lookupFn = lookup } = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CloneError(`Unsafe destination URL: ${rawUrl}`, "BAD_URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CloneError("Only http and https storefronts are supported.", "BAD_URL");
  }
  if (parsed.username || parsed.password) {
    throw new CloneError("Storefront URLs cannot include credentials.", "BAD_URL");
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isLocalName = hostname === "localhost" || hostname.endsWith(".localhost");
  if (isLocalName) {
    if (localTargetsExplicitlyAllowed()) {
      const addresses = await lookupFn(hostname, { all: true, verbatim: true });
      return { url: parsed, addresses };
    }
    throw new CloneError("Local storefront addresses are disabled.", "BAD_URL");
  }

  if (isIP(hostname)) {
    const permittedLoopback = localTargetsExplicitlyAllowed() && isLoopbackAddress(hostname);
    if (isBlockedNetworkAddress(hostname) && !permittedLoopback) {
      throw new CloneError("Private and local storefront addresses are disabled.", "BAD_URL");
    }
    return { url: parsed, addresses: [{ address: hostname, family: isIP(hostname) }] };
  }

  let addresses;
  try {
    addresses = await lookupFn(hostname, { all: true, verbatim: true });
  } catch (err) {
    throw new CloneError(`Could not resolve ${hostname}.`, "FETCH_FAILED", { cause: err });
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new CloneError(`Could not resolve ${hostname}.`, "FETCH_FAILED");
  }
  const permittedLoopback = localTargetsExplicitlyAllowed() &&
    addresses.every(({ address }) => isLoopbackAddress(address));
  if (addresses.some(({ address }) => isBlockedNetworkAddress(address)) && !permittedLoopback) {
    throw new CloneError("The storefront resolves to a private or local network.", "BAD_URL");
  }
  return { url: parsed, addresses };
}

function fetchPinned(target, { headers, signal }) {
  const selected = target.addresses[0];
  return new Promise((resolve, reject) => {
    const request = (target.url.protocol === "https:" ? httpsRequest : httpRequest)(target.url, {
      method: "GET",
      headers,
      signal,
      servername: target.url.hostname,
      ...(target.url.protocol === "https:"
        ? { ca: [...getCACertificates("default"), ...getCACertificates("system")] }
        : {}),
      lookup(_hostname, options, callback) {
        if (options?.all) callback(null, [selected]);
        else callback(null, selected.address, selected.family);
      },
    }, (incoming) => {
      const chunks = [];
      let size = 0;
      incoming.on("data", (chunk) => {
        size += chunk.length;
        if (size > 25 * 1024 * 1024) {
          request.destroy(new CloneError("The storefront response is too large.", "FETCH_FAILED"));
          return;
        }
        chunks.push(chunk);
      });
      incoming.on("end", () => {
        const responseHeaders = new Headers();
        for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
          responseHeaders.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1]);
        }
        const response = new Response(Buffer.concat(chunks), {
          status: incoming.statusCode || 500,
          statusText: incoming.statusMessage,
          headers: responseHeaders,
        });
        Object.defineProperty(response, "url", { value: target.url.toString() });
        resolve(response);
      });
      incoming.on("error", reject);
    });
    request.on("error", reject);
    request.end();
  });
}

/** Compare redirect destinations for UX/provenance reporting. This is not an
 * access-control boundary; it prevents an unrelated brand being presented as
 * if it were the merchant's original domain. */
export function redirectPreservesSiteIdentity(fromHost, toHost) {
  const clean = (host) => String(host ?? "").toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  const a = clean(fromHost);
  const b = clean(toHost);
  if (!a || !b) return false;
  if (a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`)) return true;
  // Without a complete Public Suffix List, comparing the last two labels is
  // unsafe (`one.com.br` and `two.com.br` are different merchants). Limit the
  // alias rule to conventional storefront prefixes; everything else requires
  // explicit merchant confirmation.
  const stripAlias = (host) => host.replace(/^(?:www|shop|store|checkout)\./, "");
  return stripAlias(a) === stripAlias(b);
}

/**
 * Reduce whatever the user pasted to the storefront origin.
 * Throws CloneError("BAD_URL") — never exits, never logs.
 */
export function normaliseTargetUrl(input) {
  if (typeof input !== "string" || input.trim() === "") {
    throw new CloneError("No URL given.", "BAD_URL");
  }
  // Users paste whatever their address bar holds — a PDP link with a path,
  // query params, a hash, trailing punctuation from a chat message. The clone
  // always starts from the storefront ROOT, so comprehend the link and reduce
  // it to its origin rather than rejecting it or cloning a product page as if
  // it were the homepage.
  const cleaned = input.trim().replace(/[),.;。]+$/, "");
  const withScheme = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new CloneError(`"${input}" is not a URL I can understand.`, "BAD_URL");
  }
  // `URL.origin` deliberately drops credentials. Reject them before reducing
  // the pasted URL or the safety gate would never see that they were present.
  if (parsed.username || parsed.password) {
    throw new CloneError("Storefront URLs cannot include credentials.", "BAD_URL");
  }
  const reduced = parsed.pathname !== "/" || Boolean(parsed.search) || Boolean(parsed.hash);
  return {
    url: `${parsed.origin}/`,
    origin: parsed.origin,
    host: parsed.hostname,
    input: withScheme,
    reduced,
    ...(reduced
      ? { note: `${withScheme} → cloning the storefront at its root, ${parsed.origin}` }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

/** Transport-level failures worth one retry: a storefront that resets the TLS
 *  handshake on first contact and serves 200 on the second attempt
 *  (MEASURED on thesouledstore.com). A caller abort is never retried. */
function isRetriableNetworkError(err, signal) {
  if (!err) return false;
  if (signal?.aborted) return false;
  if (err.name === "AbortError" || err.name === "TimeoutError") return false;
  const text = `${err.code || ""} ${err.message || ""} ${err.cause?.code || ""} ${err.cause?.message || ""}`;
  return /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|socket (?:hang up|disconnected)|other side closed|terminated|fetch failed/i
    .test(text);
}

/** Fetch with browser UA, per-attempt timeout, caller abort, one retry on
 *  429/430 AND one retry on a thrown transport error. Redirects are followed
 *  manually so every destination is DNS/IP validated before it is contacted. */
export async function fetchGuarded(url, { timeout = FETCH_TIMEOUT_MS, headers = {}, signal } = {}) {
  const doFetch = async (initialUrl) => {
    let current = String(initialUrl);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const target = await resolveSafeRemoteTarget(current);
      const perAttempt = AbortSignal.timeout(timeout);
      const response = await fetchPinned(target, {
        headers: { ...UA_HEADERS, ...headers },
        signal: signal ? AbortSignal.any([perAttempt, signal]) : perAttempt,
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) {
        return response;
      }
      const location = response.headers.get("location");
      if (!location) return response;
      if (hop === MAX_REDIRECTS) {
        throw new CloneError("The storefront redirected too many times.", "FETCH_FAILED");
      }
      current = new URL(location, current).toString();
    }
    throw new CloneError("The storefront redirected too many times.", "FETCH_FAILED");
  };
  let res;
  try {
    res = await doFetch(url);
  } catch (err) {
    // A single TLS/socket reset used to kill the whole run (pilgrim.in resets
    // consistently, thesouledstore.com once). Retry once, then let it throw.
    if (!isRetriableNetworkError(err, signal)) throw err;
    await new Promise((r) => setTimeout(r, 600));
    res = await doFetch(url);
  }
  if (res.status === 429 || res.status === 430) {
    await new Promise((r) => setTimeout(r, 600));
    try {
      res = await doFetch(url);
    } catch (err) {
      if (!isRetriableNetworkError(err, signal)) throw err;
    }
  }
  return res;
}

export function slugify(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "site";
}

export function defaultSlugForHost(hostname) {
  let h = hostname.replace(/^www\./, "");
  h = h.replace(/\.(com|in|co\.in|net|org|shop|store|io|co|xyz|me|life)$/i, "");
  return slugify(h);
}

export function camelIdent(slug) {
  const parts = slug.split(/[^a-zA-Z0-9]+/).filter(Boolean);
  let ident = parts
    .map((p, i) => (i === 0 ? p.toLowerCase() : p[0].toUpperCase() + p.slice(1).toLowerCase()))
    .join("");
  if (/^[0-9]/.test(ident)) ident = `site${ident}`;
  return `${ident}Config`;
}

export function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h;
}

export function stripTags(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function decodeEntities(s) {
  return stripTags(s); // safe for attribute values too
}

export function absUrl(href, base) {
  try {
    return new URL(href, base).toString();
  } catch {
    return undefined;
  }
}

/**
 * Upgrade an extracted asset URL from http: to https:.
 *
 * Shopify writes og:image with a literal `http://` scheme even on
 * https-only stores (MEASURED on chumbak, beminimalist, boat-lifestyle), which
 * makes every hero a mixed-content block in the mirror. Only upgrade when the
 * page itself came over https AND the asset lives on the page's own host (or a
 * CDN that is https-only anyway) — never blind-upgrade a foreign http host.
 */
export function upgradeScheme(url, pageUrl) {
  if (!url || !/^http:\/\//i.test(url)) return url;
  try {
    const u = new URL(url);
    const page = pageUrl ? new URL(pageUrl) : undefined;
    const sameSite =
      page?.protocol === "https:" &&
      (u.hostname === page.hostname ||
        u.hostname === `www.${page.hostname}` ||
        `www.${u.hostname}` === page.hostname ||
        u.hostname.endsWith(`.${page.hostname.replace(/^www\./, "")}`));
    const httpsOnlyCdn = /(?:^|\.)(?:shopify|shopifycdn|myshopify|cloudfront|akamaized|fastly|speedsize|cloudinary|imgix|gumlet|shopifyapps)\.(?:com|net|io)$/i
      .test(u.hostname) || /^cdn\./i.test(u.hostname);
    if (!sameSite && !httpsOnlyCdn) return url;
    u.protocol = "https:";
    return u.toString();
  } catch {
    return url;
  }
}

export function extFromUrl(url, fallback) {
  try {
    const p = new URL(url).pathname.toLowerCase();
    const m = p.match(/\.(svg|png|jpe?g|webp|gif|avif|ico)$/);
    if (m) return m[0] === ".jpeg" ? ".jpg" : m[0];
  } catch { /* ignore */ }
  return fallback;
}

/** Set/replace width param on a Shopify CDN image URL; pass-through otherwise. */
export function shopifySize(url, width) {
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

export function roundToNiceRupees(paise) {
  // round to nearest ₹100, floor at ₹100
  return Math.max(10_000, Math.round(paise / 10_000) * 10_000);
}

// ---------------------------------------------------------------------------
// Color helpers
// ---------------------------------------------------------------------------

export function normalizeHex(raw) {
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

export function hexToHsl(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let s = 0;
  if (max !== min) s = l > 0.5 ? (max - min) / (2 - max - min) : (max - min) / (max + min);
  return { s, l };
}

export function isNearWhiteOrBlack(hex) {
  const { l } = hexToHsl(hex);
  return l >= 0.92 || l <= 0.08;
}

export function isSaturatedOrDark(hex) {
  const { s, l } = hexToHsl(hex);
  return l < 0.75 && (s >= 0.15 || l < 0.35);
}

// ---------------------------------------------------------------------------
// Checkout theme colour guard.
//
// MIRROR TWIN of src/razorpay-magic/brand.ts::checkoutThemeColor (agent C2's
// file — TypeScript, so this .mjs cannot import it; keep the two in lockstep).
// Checkout renders WHITE text on the theme colour, so any colour handed to it
// must hold >= 3:1 contrast against white or the CTA label disappears. Order:
//   1. the site's primary/ink, when it carries white text;
//   2. the measured accent, when the primary is too light but the accent isn't;
//   3. a dark ink fallback (#1c1c1c) — readable anywhere, brand-neutral, and
//      NOT Razorpay blue.
// ---------------------------------------------------------------------------

export const CHECKOUT_MIN_CONTRAST_ON_WHITE = 3;
export const CHECKOUT_INK_FALLBACK = "#1c1c1c";

/** WCAG relative luminance of a #rrggbb hex. */
function relLuminanceHex(hex) {
  const chan = (i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * chan(1) + 0.7152 * chan(3) + 0.0722 * chan(5);
}

/** WCAG contrast ratio between two hex colours, 1..21. */
export function contrastRatioHex(a, b) {
  const la = relLuminanceHex(a);
  const lb = relLuminanceHex(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

export function checkoutThemeColor({ primary, accent } = {}) {
  const p = normalizeHex(primary);
  if (p && contrastRatioHex(p, "#ffffff") >= CHECKOUT_MIN_CONTRAST_ON_WHITE) return p;
  const a = normalizeHex(accent);
  if (a && contrastRatioHex(a, "#ffffff") >= CHECKOUT_MIN_CONTRAST_ON_WHITE) return a;
  return CHECKOUT_INK_FALLBACK;
}

// ---------------------------------------------------------------------------
// HTML extraction helpers (regex, no DOM)
// ---------------------------------------------------------------------------

/**
 * One attribute value, quoted OR BARE — three alternatives, three groups.
 *
 * Minified SPA shells omit quotes entirely: thesouledstore.com serves
 * `<meta property=og:image content=https://…png id=ogimage>`. Every matcher
 * that required content=["']…["'] saw nothing there, so og:image, og:site_name
 * and the favicon link were all invisible on that site.
 */
const ATTR_VAL = `(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`;

/**
 * An attribute NAME is always preceded by whitespace inside a tag. Required,
 * because once quotes became optional a query parameter inside another
 * attribute's value started matching: mamaearth's logo is
 * `<img src="…Logo.png?…&width=328" width="164" height="24">`, and a bare
 * `width=328"` from the URL beat the real width="164".
 */
const ATTR_PREFIX = `(?<=[\\s\\r\\n])`;

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Value of whichever of the three ATTR_VAL alternatives participated. Keeps ""
 *  (an explicitly empty attribute) distinct from "absent". */
function attrValueAt(m, i) {
  const v = m[i] ?? m[i + 1] ?? m[i + 2];
  return v === undefined ? undefined : v;
}

export function getMeta(html, key) {
  // matches <meta property="key" content="..."> and reversed attribute order,
  // property= or name=, single quotes, double quotes, or no quotes at all.
  // The lookahead keeps key="og:image" from matching "og:image:width".
  const k = escapeRe(key);
  const patterns = [
    new RegExp(`<meta\\b[^>]*?\\s(?:property|name)\\s*=\\s*["']?${k}["']?(?=[\\s"'>])[^>]*?\\scontent\\s*=\\s*${ATTR_VAL}`, "i"),
    new RegExp(`<meta\\b[^>]*?\\scontent\\s*=\\s*${ATTR_VAL}[^>]*?\\s(?:property|name)\\s*=\\s*["']?${k}["']?(?=[\\s"'>])`, "i"),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (!m) continue;
    const raw = attrValueAt(m, 1);
    if (raw === undefined) continue;
    const value = decodeEntities(raw);
    // An empty content= (thesouledstore ships og:site_name content="") is not
    // an answer — let the caller fall through to its next source.
    if (value) return value;
  }
  return undefined;
}

export function getTitleTag(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? stripTags(m[1]) : undefined;
}

/** Every <link> tag, in document order. */
export function findAllLinkTags(html) {
  return html.match(/<link\b[^>]*>/gi) || [];
}

export function getLinkHref(html, relPattern) {
  // Attribute order is free and quotes are optional (thesouledstore ships
  // `<link rel="shortcut icon" href=https://…/fevicon.png hreflang=en>`).
  const relRe = new RegExp(
    `${ATTR_PREFIX}rel\\s*=\\s*(?:["'][^"']*${relPattern}[^"']*["']|[^\\s>"']*${relPattern}[^\\s>"']*)`,
    "i",
  );
  for (const tag of findAllLinkTags(html)) {
    if (!relRe.test(tag)) continue;
    const href = attrOf(tag, "href");
    if (href) return href;
  }
  return undefined;
}

export function findAllImgTags(html) {
  return html.match(/<img\b[^>]*>/gi) || [];
}

export function attrOf(tag, name) {
  // (?<![\w-]) so attrOf(tag, "src") stops matching data-src / width stops
  // matching min-width, and the value may be bare.
  const m = tag.match(new RegExp(`${ATTR_PREFIX}${escapeRe(name)}\\s*=\\s*${ATTR_VAL}`, "i"));
  if (!m) return undefined;
  const raw = attrValueAt(m, 1);
  return raw === undefined ? undefined : decodeEntities(raw);
}

/**
 * Largest NUMERIC value of a repeated dimension attribute on one tag.
 *
 * Real themes emit the attribute twice with junk first — boAt's slideshow
 * images are `<img width="100%" … height="720" width="1080">`, so a
 * first-match parseInt yields 100 and every banner looks tiny. Percentages and
 * other non-numeric values are skipped.
 */
export function dimAttr(tag, name) {
  const re = new RegExp(`${ATTR_PREFIX}${escapeRe(name)}\\s*=\\s*${ATTR_VAL}`, "gi");
  let m;
  let best = 0;
  while ((m = re.exec(tag))) {
    const raw = attrValueAt(m, 1);
    if (raw === undefined || /%/.test(raw)) continue;
    const n = parseInt(String(raw).trim(), 10);
    if (Number.isFinite(n) && n > best) best = n;
  }
  return best;
}

/** Pick the real image candidate from a static <img> tag.
 *
 * Lazy loaders commonly leave a transparent pixel in `src` and put the logo
 * in `data-src` or `srcset`. Choosing `src` merely because it exists produced a
 * valid download with the wrong pixels — the hardest logo failure to notice.
 */
export function imageSourceFromTag(tag) {
  const direct = [attrOf(tag, "data-src"), attrOf(tag, "data-lazy-src"), attrOf(tag, "src")]
    .find((value) => value && !/^data:/i.test(value) && !/transparent|spacer|blank(?:\.|-)/i.test(value));
  if (direct) return direct;

  const srcset = attrOf(tag, "data-srcset") || attrOf(tag, "srcset");
  if (!srcset) return undefined;
  const candidates = srcset
    .split(",")
    .map((entry) => {
      const [url, descriptor = ""] = entry.trim().split(/\s+/, 2);
      const score = descriptor.endsWith("w") || descriptor.endsWith("x") ? parseFloat(descriptor) : 1;
      return { url, score: Number.isFinite(score) ? score : 1 };
    })
    .filter((candidate) => candidate.url && !/^data:/i.test(candidate.url));
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.url;
}

export function pickLogo(html, baseUrl) {
  const imgs = findAllImgTags(html);
  let best = null;
  for (const tag of imgs) {
    const cls = (attrOf(tag, "class") || "").toLowerCase();
    const alt = (attrOf(tag, "alt") || "").toLowerCase();
    const src = imageSourceFromTag(tag) || "";
    const srcL = src.toLowerCase();
    const hasLogo = cls.includes("logo") || alt.includes("logo") || srcL.includes("logo");
    if (!hasLogo || !src || src.startsWith("data:")) continue;
    let score = 1;
    if (cls.includes("logo")) score += 2;
    if (cls.includes("header")) score += 4; // e.g. boAt header__logo-image
    if (srcL.includes("logo")) score += 1;
    if (!best || score > best.score) {
      const width = dimAttr(tag, "width");
      const height = dimAttr(tag, "height");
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

/** Strong static fallback for the page ground when rendered measurement is
 * unavailable. An explicit body/html paint is a better signal than
 * theme-color (which often describes browser chrome), and may legitimately be
 * dark. Only literal colours are accepted; unresolved vars/gradients fall back.
 */
export function extractPageSurface(cssText, html) {
  const candidates = [];
  const ruleRe = /([^{}]{1,300})\{([^{}]{1,3000})\}/g;
  let match;
  while ((match = ruleRe.exec(cssText))) {
    const selectors = match[1].split(",").map((selector) => selector.trim().toLowerCase());
    if (!selectors.some((selector) => selector === "body" || selector === "html" || selector === ":root")) continue;
    const declarations = [...match[2].matchAll(/(?:^|;)\s*background(?:-color)?\s*:\s*(#[0-9a-f]{3,8}|rgba?\([^)]+\))/gi)];
    const colour = declarations.length ? normalizeHex(declarations[declarations.length - 1][1]) : undefined;
    if (colour) candidates.push(colour);
  }
  if (candidates.length) return candidates[candidates.length - 1];

  const themeColor = normalizeHex(getMeta(html, "theme-color"));
  return themeColor && hexToHsl(themeColor).l >= 0.92 ? themeColor : "#ffffff";
}

export function pickFavicon(html, baseUrl) {
  const apple = getLinkHref(html, "apple-touch-icon");
  const icon = getLinkHref(html, "icon");
  const href = apple || icon;
  if (href) return absUrl(href.startsWith("//") ? `https:${href}` : href, baseUrl);
  return absUrl("/favicon.ico", baseUrl);
}

export function extractInlineCss(html) {
  const blocks = html.match(/<style[^>]*>([\s\S]*?)<\/style>/gi) || [];
  return blocks.map((b) => b.replace(/<\/?style[^>]*>/gi, "")).join("\n");
}

/**
 * First-party stylesheets, best first.
 *
 * Taking the literally-first <link rel=stylesheet> was the upstream cause of
 * the brand-colour failure on chumbak: its first two stylesheets are
 * pickrr's and Judge.me's, and the real theme.css is fifth — so every colour
 * and font came out of a third-party widget's CSS. Rank instead:
 *   + the merchant's own theme asset  (/cdn/shop/t/<n>/assets/…, same origin)
 *   + a theme-ish basename            (theme, base, main, styles, app, global)
 *   − Shopify app-extension CSS       (cdn.shopify.com/extensions/…)
 *   − known app / vendor / widget CSS and slider-library CSS
 */
export function rankStylesheetUrls(html, baseUrl) {
  const origin = new URL(baseUrl).origin;
  const scored = [];
  const seen = new Set();
  for (const tag of findAllLinkTags(html)) {
    if (!/(?<=[\s\r\n])rel\s*=\s*(?:["'][^"']*stylesheet[^"']*["']|[^\s>"']*stylesheet[^\s>"']*)/i.test(tag)) continue;
    const href = attrOf(tag, "href");
    if (!href) continue;
    const abs = absUrl(href.startsWith("//") ? `https:${href}` : href, baseUrl);
    if (!abs || seen.has(abs)) continue;
    let u;
    try {
      u = new URL(abs);
    } catch {
      continue;
    }
    const firstParty = u.origin === origin || /cdn\.shopify\.com|\/cdn\/shop\//.test(abs);
    if (!firstParty) continue;
    const p = u.pathname.toLowerCase();
    let score = 0;
    if (/\/cdn\/shop\/t\/\d+\/assets\//.test(p)) score += 6;
    if (u.origin === origin) score += 3;
    if (/\/extensions\//.test(p)) score -= 20;
    if (APP_SELECTOR.test(p) || /judgeme|okendo|reelfy|otp-login|eosh|login-with-phone/.test(p)) score -= 20;
    if (/\/(?:theme|base|main|styles?|app|global)(?:[-.][\w-]*)?\.css$/.test(p)) score += 4;
    if (/(?:slick|splide|swiper|glide|flickity|font-?awesome|noscript|print|animate)/.test(p)) score -= 6;
    seen.add(abs);
    scored.push({ url: abs, score, order: scored.length });
  }
  return scored
    .filter((s) => s.score > -10)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map((s) => s.url);
}

export function firstStylesheetUrl(html, baseUrl) {
  return rankStylesheetUrls(html, baseUrl)[0];
}

/**
 * The storefront's own display face.
 *
 * @param cssText  concatenated first-party CSS
 * @param html     optional page HTML — only consulted as a LAST resort, for the
 *                 Google-Fonts <link> an SPA shell with no CSS of its own still
 *                 carries (thesouledstore.com ships zero first-party CSS but
 *                 links family=Montserrat).
 */
/** A family name that carries no typographic intent: CSS generics, system
 *  stacks, and icon fonts. */
function isNoiseFamily(family) {
  const f = String(family).trim().toLowerCase();
  if (!f) return true;
  if (GENERIC_FAMILIES.has(f)) return true;
  return /icon|awesome|glyph|symbols|dashicons|themify|linearicons|eleganticons|swiper|slick|pswp|fontello|entypo/i.test(f);
}

export function extractFontFamily(cssText, html) {
  // 1) @font-face declarations first — the brand's own faces.
  const faceRe = /@font-face\s*{[^}]*font-family\s*:\s*["']?([^;"'}]+)["']?/gi;
  let m;
  while ((m = faceRe.exec(cssText))) {
    const fam = m[1].trim();
    if (!isNoiseFamily(fam)) return fam;
  }
  // 2) any font-family declaration, first non-generic family in the stack
  const famRe = /font-family\s*:\s*([^;}{]+)[;}]/gi;
  while ((m = famRe.exec(cssText))) {
    const stack = m[1].split(",").map((f) => f.trim().replace(/^["']|["']$/g, ""));
    for (const f of stack) {
      if (f && !f.startsWith("var(") && !isNoiseFamily(f)) return f;
    }
  }
  // 3) Google Fonts link (quotes optional — see ATTR_VAL). Last resort, for the
  //    SPA shell that ships no first-party CSS: thesouledstore.com links
  //    family=Montserrat and nothing else names a face.
  if (html) {
    for (const tag of findAllLinkTags(html)) {
      const href = attrOf(tag, "href");
      if (!href || !/fonts\.googleapis\.com/i.test(href)) continue;
      const fam = href.match(/[?&]family=([^&:;]+)/i)?.[1];
      if (!fam) continue;
      const name = decodeURIComponent(fam).replace(/\+/g, " ").trim();
      if (!isNoiseFamily(name)) return name;
    }
  }
  return undefined;
}

/** Whole-word containment: does `words` contain `needle`'s words in order?
 *  Word-level so "Interstate" never matches "Inter". */
function containsWords(words, needle) {
  const n = needle.split(/[^a-z0-9]+/).filter(Boolean);
  if (n.length === 0) return false;
  for (let i = 0; i + n.length <= words.length; i++) {
    let hit = true;
    for (let j = 0; j < n.length; j++) if (words[i + j] !== n[j]) { hit = false; break; }
    if (hit) return true;
  }
  return false;
}

export function matchMirrorFont(sourceFamily) {
  if (!sourceFamily) return "Inter";
  // Next.js / Nuxt localFont mangling: `__montserrat_ddbc74`. Montserrat IS on
  // the allowlist but was only ever compared by EXACT equality, so bewakoof's
  // mangled name matched nothing and fell through to Inter.
  const key = String(sourceFamily)
    .toLowerCase()
    .trim()
    .replace(/^_+/, "")
    .replace(/_[0-9a-f]{6,}$/, "")
    .replace(/_fallback$/, "")
    .trim();
  const words = key.split(/[^a-z0-9]+/).filter(Boolean);
  for (const f of MIRROR_FONTS) if (f.toLowerCase() === key) return f;
  // Substring (word-level) against the allowlist BEFORE the alias table.
  for (const f of MIRROR_FONTS) if (containsWords(words, f.toLowerCase())) return f;
  if (FONT_ALIASES[key]) return FONT_ALIASES[key];
  for (const alias of Object.keys(FONT_ALIASES)) {
    if (containsWords(words, alias)) return FONT_ALIASES[alias];
  }
  return "Inter";
}

/** Is this custom property owned by a third-party app rather than the theme? */
export function isAppVarName(name) {
  return APP_VAR_PREFIX.test(String(name));
}

/**
 * How brand-central is a custom property name? Higher wins; ties break on
 * saturation. Ranking by saturation ALONE would hand boAt `#ff0000` from
 * `--secondary-button-background` / `--product-on-sale-accent` instead of the
 * real `--primary-button-background: #1a2024`, so role beats saturation and
 * non-brand roles are dropped outright.
 */
function brandVarTier(name) {
  if (NON_BRAND_VAR.test(name)) return 0;
  if (/primary|brand|\bcta\b|cta-/i.test(name)) return 3;
  if (/accent/i.test(name)) return 2;
  return 1; // plain button/btn
}

export function extractPrimaryColor(cssText, html) {
  // 1. CSS custom properties whose name mentions primary|button|btn|accent|
  //    brand|cta. Values may be hex, rgb(), or Dawn-style bare "R, G, B".
  //    Skip text/dimension vars (--primary-button-TEXT-color, --button-HEIGHT…):
  //    we want the button GROUND, not its label color. Skip third-party app
  //    vars entirely — see APP_VAR_PREFIX.
  const varRe = /--([\w-]*(?:primary|button|btn|accent|brand|cta)[\w-]*)\s*:\s*(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\)|\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?!\d|\s*,))/g;
  const SKIP_VAR = /text|height|width|radius|border|padding|margin|font|shadow|hover|outline|spacing|letter|opacity|blur|offset|gradient|image/i;
  let m;
  const varCandidates = [];
  while ((m = varRe.exec(cssText))) {
    if (SKIP_VAR.test(m[1])) continue;
    if (isAppVarName(m[1])) continue;
    const hex = normalizeHex(m[2]);
    // Near-WHITE only: a black CTA ground is a real answer for the many
    // monochrome storefronts (SUGAR sets --atc-button-bg: #000000), and role
    // ranking below still prefers a saturated --primary-* when one exists.
    if (!hex || hexToHsl(hex).l >= 0.92) continue;
    const tier = brandVarTier(m[1]);
    if (tier === 0) continue;
    varCandidates.push({ name: m[1], hex, tier, sat: hexToHsl(hex).s });
  }
  if (varCandidates.length > 0) {
    // role first, then SATURATION — the old "prefer background/bg-named vars"
    // rule picked SUGAR's #161616 over a saturated brand colour.
    varCandidates.sort((a, b) => b.tier - a.tier || b.sat - a.sat);
    const pick = varCandidates[0];
    return { color: pick.hex, source: `css var --${pick.name}` };
  }
  // 2. hex/rgb inside rules whose selector mentions btn|button|primary|cta.
  //    Third-party widget selectors are skipped for the same reason their vars
  //    are, and the most saturated CTA-ish rule wins rather than the first one.
  const ruleRe = /([^{}]{1,300})\{([^{}]{1,2000})\}/g;
  const ruleCandidates = [];
  while ((m = ruleRe.exec(cssText))) {
    const selector = m[1];
    if (!/btn|button|primary|\bcta\b/i.test(selector)) continue;
    if (APP_SELECTOR.test(selector)) continue;
    if (/disabled|:hover|secondary|sold|out-of-stock/i.test(selector)) continue;
    const colorMatch = m[2].match(/(?:background(?:-color)?|color)\s*:\s*(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\))/i);
    if (!colorMatch) continue;
    const hex = normalizeHex(colorMatch[1]);
    if (!hex || isNearWhiteOrBlack(hex) || FRAMEWORK_DEFAULT_HEX.has(hex)) continue;
    ruleCandidates.push({
      hex,
      selector: selector.trim().replace(/\s+/g, " "),
      tier: /primary|\bcta\b|checkout|add-to-cart|\batc\b/i.test(selector) ? 2 : 1,
      sat: hexToHsl(hex).s,
    });
  }
  if (ruleCandidates.length > 0) {
    ruleCandidates.sort((a, b) => b.tier - a.tier || b.sat - a.sat);
    const pick = ruleCandidates[0];
    return { color: pick.hex, source: `rule "${pick.selector.slice(0, 60)}"` };
  }
  // 3. theme-color meta if not near white/black
  const themeColor = normalizeHex(getMeta(html, "theme-color"));
  if (themeColor && !isNearWhiteOrBlack(themeColor)) return { color: themeColor, source: "theme-color meta" };
  // 4. most frequent saturated/dark hex across all CSS (count >= 20), most
  //    saturated first so a real brand hue beats a grey of the same frequency.
  const counts = new Map();
  const hexRe = /#[0-9a-fA-F]{3,8}\b/g;
  while ((m = hexRe.exec(cssText))) {
    const hex = normalizeHex(m[0]);
    if (!hex) continue;
    counts.set(hex, (counts.get(hex) || 0) + 1);
  }
  const frequent = [...counts.entries()]
    .filter(([hex, count]) => count >= 20 && isSaturatedOrDark(hex) && !FRAMEWORK_DEFAULT_HEX.has(hex))
    .map(([hex, count]) => ({ hex, count, sat: hexToHsl(hex).s }))
    .sort((a, b) => b.sat - a.sat || b.count - a.count);
  if (frequent.length > 0) {
    return { color: frequent[0].hex, source: `most frequent css hex (x${frequent[0].count})` };
  }
  return { color: "#1a2024", source: "default" };
}

/**
 * Is this URL usable as a hero banner at all?
 *
 * Rejects chrome (logo/icon/favicon/sticky) and anything without an image file
 * extension. That last guard alone kills buywow.in, whose og:image is
 * `https://www.buywow.in/` — an HTML DOCUMENT that download mode happily saved
 * as hero-1.jpg.
 */
export function isPlausibleHeroUrl(url) {
  if (!url) return false;
  let pathname;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return false;
  }
  if (!IMAGE_EXT.test(pathname)) return false;
  return !HERO_REJECT_URL.test(url);
}

/**
 * The real hero banner, from the served HTML.
 *
 * og:image is a SHARE CARD, not a banner: MEASURED it is the logo on bewakoof /
 * nykaafashion / beminimalist, a WhatsApp thumbnail on sugarcosmetics, a
 * 439x126 file literally named test.png on chumbak, and an HTML document on
 * buywow. The actual banners are right there in the markup with explicit
 * dimensions (chumbak 2016x1000, mamaearth 1600x427, sugar 3200x1200,
 * beminimalist 2500x600) inside slideshow/banner/hero-classed ancestors.
 *
 * Keeps <img> tags that are wide (>= 1000px) and banner-shaped (aspect 1.8–6.5;
 * the upper bound rejects boAt's 57:1 marquee strips), preferring the ones
 * inside a slider, then document order.
 *
 * @returns {{url: string, width: number, height: number, inSlideshow: boolean}|undefined}
 */
export function pickHero(html, baseUrl) {
  const tags = findAllImgTags(html);
  const candidates = [];
  let cursor = 0;
  for (const tag of tags) {
    const at = html.indexOf(tag, cursor);
    if (at >= 0) cursor = at + tag.length;
    const width = dimAttr(tag, "width");
    const height = dimAttr(tag, "height");
    if (width < 1000 || height <= 0) continue;
    const aspect = width / height;
    if (aspect < 1.8 || aspect > 6.5) continue;
    const raw = attrOf(tag, "src") || attrOf(tag, "data-src") || "";
    if (!raw || raw.startsWith("data:")) continue;
    const abs = absUrl(raw.startsWith("//") ? `https:${raw}` : raw, baseUrl);
    if (!abs || !isPlausibleHeroUrl(abs)) continue;
    const ancestry = at > 0 ? html.slice(Math.max(0, at - 1500), at) : "";
    candidates.push({
      url: abs,
      width,
      height,
      inSlideshow: HERO_ANCESTOR.test(ancestry),
      order: candidates.length,
    });
  }
  if (candidates.length === 0) return undefined;
  candidates.sort(
    (a, b) => Number(b.inSlideshow) - Number(a.inSlideshow) || a.order - b.order,
  );
  const { url, width, height, inSlideshow } = candidates[0];
  return { url, width, height, inSlideshow };
}

/** Slider controls that sit in the announcement bar's own markup. */
const ANN_CONTROL = /^(?:previous|prev|next|close|skip|menu|pause|play|[×✕✖x<>»«])$/i;
const ANN_BAD = /cookie|consent|privacy|gdpr|terms of (?:use|service)|we use/i;
/** A leaked CSS/JS text node — the forward window may cut a <style> short. */
const ANN_CODE = /[{}]|:root|@media|function\s*\(|var\s+[\w$]+\s*=|;\s*$/;

export function extractAnnouncement(html) {
  // Locate the OPENING tag by class/id, then read a fixed forward window.
  // The old backreference regex had no nesting awareness and an 800-char cap:
  // SUGAR's bar matched at the class level but its closing tag is far past 800
  // chars and the first </div> closes an inner node, so every candidate blew
  // the 8–160 length test.
  const openRe =
    /<(\w+)[^>]*(?:class|id)\s*=\s*["']?[^"'>]*(?:announcement|promo(?!tion-code)|top-bar|topbar|marquee)[^"'>]*/gi;
  let m;
  let examined = 0;
  while ((m = openRe.exec(html)) && examined < 12) {
    examined++;
    let window = html.slice(m.index, m.index + 2_000);
    // Drop paired <style>/<script>, then truncate at any UNCLOSED one so its
    // source cannot leak into the text (MEASURED on mamaearth and chumbak).
    window = window
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .split(/<(?:style|script)\b/i)[0];
    // Segment on BLOCK boundaries: flattening the whole window glues the
    // slider's "Previous" control and every slide into one 300-char string,
    // while splitting on every tag would cut a bar apart at its own inline
    // markup (boAt's bar is "…| Code: <span>BOATHEAD</span> | Shop Now!").
    window = window
      .replace(/<\/?(?:span|strong|b|em|i|u|s|small|mark|sup|sub|font|label|abbr|time|bdi|wbr|noscript)\b[^>]*>/gi, "")
      .replace(/<br\s*\/?>/gi, " ");
    for (const seg of window.split(/<[^>]*>/)) {
      const text = decodeEntities(seg);
      if (text.length < 8 || text.length > 160) continue;
      if (ANN_CONTROL.test(text) || ANN_BAD.test(text) || ANN_CODE.test(text)) continue;
      if (!/[a-z]/i.test(text)) continue;
      return { text, source: "extracted" };
    }
  }
  return { text: "Free shipping on all orders | COD available", source: "synthesized" };
}

const NAV_LABEL_NOISE =
  /^(?:(?:view|shop|see|browse|explore)\s+all\b|all products\b|show (?:more|less)\b|more$|new$|sale$|home$|previous$|next$|close$|menu$|search$|log ?in$|sign ?(?:in|up)$|cart\b|account$|wishlist$|track order$|help$|blog$|offers?$)/i;

/**
 * Candidate scopes for nav extraction, most-likely-the-real-navigation first,
 * ending with the whole document.
 *
 * A single "the header starts here" guess is not enough: mamaearth ships a tiny
 * 484-byte <header> with only "Hello Beautiful / Download App / Cart" in it,
 * hundreds of KB before its real menu. Callers try each scope in turn and keep
 * the first that yields a usable nav.
 */
export function headerRegions(html) {
  const regions = [];
  const add = (re, limit) => {
    const g = new RegExp(re.source, "gi");
    let m;
    let n = 0;
    while ((m = g.exec(html)) && n < limit) {
      n++;
      regions.push({ text: html.slice(m.index, m.index + 120_000), at: m.index });
    }
  };
  add(/<(?:div|section)[^>]*id\s*=\s*["']?shopify-section-(?:sections--\d+__)?header["']?/, 2);
  add(/<nav\b/, 3);
  add(/<header\b/, 2);
  regions.push({ text: html, at: 0 });
  return regions;
}

/** First (or only) plausible nav scope — kept for callers that want one. */
export function headerRegion(html) {
  return headerRegions(html)[0];
}

/** Nesting depth of `<details>` (Shopify's disclosure menus) at `index`. */
function detailsDepthAt(text, index) {
  const before = text.slice(0, index);
  const open = (before.match(/<details\b/gi) || []).length;
  const close = (before.match(/<\/details>/gi) || []).length;
  return open - close;
}

export function extractNav(html, baseUrl) {
  const collect = () => {
    const seenHref = new Set();
    const seenLabel = new Set();
    const items = [];
    return {
      items,
      push(label, href) {
        if (items.length >= 6) return;
        if (!label || label.length < 2 || label.length > 28) return;
        if (NAV_LABEL_NOISE.test(label)) return;
        const labelKey = label.toLowerCase();
        if (seenLabel.has(labelKey)) return;
        if (href && seenHref.has(href)) return;
        if (href) seenHref.add(href);
        seenLabel.add(labelKey);
        items.push({ label, href: href || "#catalogue" });
      },
    };
  };

  for (const region of headerRegions(html)) {
    // 1. <summary> labels — the TOP level of a Shopify disclosure nav. Taking
    //    /collections/ anchors in document order returned one mega-menu panel's
    //    CHILDREN as the whole site nav (SUGAR emitted six kinds of lipstick
    //    instead of LIPS|EYES|FACE|SKIN|GIFTING|SUGAR POP; chumbak emitted six
    //    things filed under Dining). Keeping only the SHALLOWEST <details> tier
    //    drops the nested panels. These labels also feed the footer "Shop"
    //    column, so the error propagated twice.
    const summaries = [];
    const sumRe = /<summary\b[^>]*>([\s\S]*?)<\/summary>/gi;
    let m;
    while ((m = sumRe.exec(region.text))) {
      const label = stripTags(m[1]);
      if (!label) continue;
      summaries.push({ label, depth: detailsDepthAt(region.text, m.index), at: m.index });
    }
    if (summaries.length >= 3) {
      const minDepth = Math.min(...summaries.map((s) => s.depth));
      const top = summaries.filter((s) => s.depth === minDepth);
      if (top.length >= 3) {
        const out = collect();
        for (const s of top) {
          // A <summary> has no href of its own; borrow the first /collections/
          // link inside its own panel so the label still points somewhere real
          // (and so product extraction can reuse the handle).
          const panel = region.text.slice(s.at, s.at + 4_000);
          const href = panel.match(/href\s*=\s*["']?(\/collections\/[^"'\s#?>]+)/i)?.[1];
          out.push(s.label, href);
        }
        if (out.items.length >= 3) return { items: out.items, source: "header summary labels" };
      }
    }

    // 2. /collections/ anchors within this scope.
    const out = collect();
    const re = /<a\b[^>]*href\s*=\s*["']?(\/collections\/[^"'\s#?>]+)["']?[^>]*>([\s\S]*?)<\/a>/gi;
    while ((m = re.exec(region.text)) && out.items.length < 6) {
      out.push(stripTags(m[2]), m[1]);
    }
    if (out.items.length >= 3) return { items: out.items, source: "collections anchors" };
  }

  // 3. fallback: anchors inside <nav>/<header>. MEASURED to BEAT the
  //    /collections path on the SPA storefronts (bewakoof → Men|Women|
  //    Accessories, nykaafashion → Women|Men|Kids|Home|All Brands).
  const out = collect();
  const navBlocks = html.match(/<(?:nav|header)\b[\s\S]*?<\/(?:nav|header)>/gi) || [];
  for (const block of navBlocks) {
    const aRe = /<a\b[^>]*href\s*=\s*["']?([^"'\s#>]+)["']?[^>]*>([\s\S]*?)<\/a>/gi;
    let a;
    while ((a = aRe.exec(block)) && out.items.length < 6) {
      if (/^(?:javascript:|mailto:|tel:)/i.test(a[1])) continue;
      out.push(stripTags(a[2]), a[1]);
    }
    if (out.items.length >= 6) break;
  }
  if (out.items.length >= 3) return { items: out.items, source: "nav/header anchors" };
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

/**
 * Collection handles worth asking for products.json, best merchandising first:
 * the site's own top-level nav, then the conventional bestseller handles.
 */
export function collectionHandlesFromNav(nav) {
  const handles = [];
  for (const item of nav?.items || []) {
    const h = String(item.href || "").match(/^\/collections\/([^/?#]+)/)?.[1];
    if (h && h !== "all" && !handles.includes(h)) handles.push(h);
  }
  return handles;
}

/** An SEO sentence masquerading as a brand name. */
const NOT_A_BRAND_NAME = /online shopping|buy\s.*\sonline|^shop\s|^best\s|free (?:shipping|delivery)|official (?:website|online)/i;
const MAX_BRAND_NAME_CHARS = 32;

/**
 * Recover a readable brand name from the hostname.
 *
 * `thesouledstore` → "The Souled Store": the word boundaries are unknowable
 * from the host alone, so look the de-spaced label up INSIDE the page's own
 * title and return that slice with its original casing and spacing. Falls back
 * to title-casing the hyphenated label.
 */
export function brandNameFromHost(hostname, html) {
  const label = hostname.replace(/^www\./, "").split(".")[0];
  const flat = label.replace(/[^a-z0-9]/gi, "").toLowerCase();
  const haystacks = [getTitleTag(html) || "", getMeta(html, "og:title") || ""];
  for (const text of haystacks) {
    if (!text) continue;
    // Map each alphanumeric char back to its index in the original string, then
    // find `flat` in the alphanumeric-only projection.
    const idx = [];
    let flatText = "";
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (/[a-z0-9]/i.test(c)) {
        flatText += c.toLowerCase();
        idx.push(i);
      }
    }
    const at = flatText.indexOf(flat);
    if (at < 0 || flat.length === 0) continue;
    const slice = text.slice(idx[at], idx[at + flat.length - 1] + 1).trim();
    if (slice && slice.length <= MAX_BRAND_NAME_CHARS) return slice;
  }
  return label
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ") || label;
}

export function extractBrandName(html, hostname) {
  let name = getMeta(html, "og:site_name");
  if (!name) {
    const title = getTitleTag(html);
    if (title) name = title.split(/[|–—-]/)[0].trim();
  }
  if (!name) name = hostname.replace(/^www\./, "").split(".")[0];
  // Sanity check. thesouledstore ships og:site_name content="" and a <title>
  // with no separator, so the "brand name" became the 69-char sentence "Online
  // Shopping for Men & Women Clothing, Accessories at The Souled Store" — which
  // then propagated into all 8 product titles, the search placeholder,
  // footer.legalEntity, the login heading AND the checkout branding tile.
  if (name.length > MAX_BRAND_NAME_CHARS || NOT_A_BRAND_NAME.test(name)) {
    name = brandNameFromHost(hostname, html);
  }
  const display = name.replace(/\s+(lifestyle|official store|official site|india)\s*$/i, "").trim() || name;
  return { full: name, display };
}

// ---------------------------------------------------------------------------
// Platform detection + product extraction
// ---------------------------------------------------------------------------

export function detectPlatform(html) {
  if (/Shopify\.shop|cdn\.shopify\.com|\/cdn\/shop\//.test(html)) return "shopify";
  if (/wp-content|woocommerce/i.test(html)) return "woocommerce";
  if (/<script[^>]+type=["']application\/ld\+json["']/i.test(html)) return "ldjson";
  return "og-only";
}

export function paiseFromRupeeString(s) {
  const n = parseFloat(String(s));
  return Number.isFinite(n) ? Math.round(n * 100) : undefined;
}

export function currencyMinorUnit(code) {
  if (["JPY", "KRW", "VND"].includes(String(code).toUpperCase())) return 0;
  if (["BHD", "JOD", "KWD", "OMR"].includes(String(code).toUpperCase())) return 3;
  return 2;
}

function minorFromMajorString(value, code) {
  const major = Number.parseFloat(String(value));
  return Number.isFinite(major) ? Math.round(major * (10 ** currencyMinorUnit(code))) : undefined;
}

export function extractCurrencyEvidence(html) {
  const source = String(html);
  const iso = (
    source.match(/["'](?:priceCurrency|currency_code|currencyCode)["']\s*:\s*["']([A-Z]{3})["']/i)?.[1] ||
    source.match(/(?:itemprop|property)=["'](?:priceCurrency|currency_code|currencyCode)["'][^>]*content=["']([A-Z]{3})["']/i)?.[1] ||
    source.match(/\b(?:priceCurrency|currency_code|currencyCode)\s*[:=]\s*["']?([A-Z]{3})\b/i)?.[1]
  )?.toUpperCase();
  const symbolByCode = { INR: "₹", USD: "$", EUR: "€", GBP: "£", JPY: "¥", KRW: "₩", VND: "₫" };
  if (iso) return { code: iso, symbol: symbolByCode[iso] || iso, minorUnit: currencyMinorUnit(iso) };
  for (const [symbol, code] of [["₹", "INR"], ["€", "EUR"], ["£", "GBP"], ["₩", "KRW"], ["₫", "VND"]]) {
    if (source.includes(symbol)) return { code, symbol, minorUnit: currencyMinorUnit(code) };
  }
  return null;
}

/**
 * Shopify products.json — the whole catalogue, or one collection's.
 *
 * @param origin
 * @param opts.signal
 * @param opts.collection  handle; requests /collections/<handle>/products.json
 */
export async function fetchShopifyProducts(origin, { signal, collection } = {}) {
  const url = collection
    ? `${origin}/collections/${encodeURIComponent(collection)}/products.json?limit=32`
    : `${origin}/products.json?limit=32`;
  const res = await fetchGuarded(url, { signal });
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
      // The merchant's own description and gallery, kept verbatim for
      // descriptionFromHtml / per-product pdp content. `body_html` is exactly
      // what the PDP paints (verified on moxiebeauty.in), so this is the
      // cheapest honest source for a fact that used to be leaked from one
      // product onto all of them.
      descriptionHtml: p.body_html || undefined,
      images: (p.images || []).map((im) => im?.src).filter(Boolean),
    };
  });
  return { products };
}

/**
 * The best 8 products a Shopify store has to show, not the first 8 it created.
 *
 * The bare /products.json is CREATION order: beminimalist's first product is
 * "Free Surprise Gift" and mamaearth's picks are 100ml sachets at ₹75. Probe
 * the merchandised collections first (all in parallel — every measured run has
 * ~20x headroom inside the 60s budget) and keep the bare catalogue as the
 * fallback, which is load-bearing: chumbak has no /collections/best-sellers.
 *
 * @returns {{products, reason?, source?}}
 */
export async function fetchShopifyCatalogue(origin, { signal, navHandles = [] } = {}) {
  const handles = [
    ...MERCH_COLLECTION_HANDLES,
    ...navHandles.filter((h) => !MERCH_COLLECTION_HANDLES.includes(h)).slice(0, 3),
  ];
  const attempts = [
    ...handles.map((h) => ({ label: `collection ${h}`, collection: h })),
    { label: "products.json", collection: undefined },
  ];
  const settled = await Promise.all(
    attempts.map(async (a) => {
      try {
        const r = await fetchShopifyProducts(origin, { signal, collection: a.collection });
        return { ...a, ...r };
      } catch (err) {
        return { ...a, products: [], reason: err?.message || String(err) };
      }
    }),
  );
  // First attempt, in priority order, with enough usable products to fill a row.
  const usable = (r) => selectProducts(r.products || []).length;
  for (const r of settled) {
    if (usable(r) >= 4) return { products: r.products, source: r.label };
  }
  for (const r of settled) {
    if ((r.products || []).length > 0) return { products: r.products, source: r.label };
  }
  const bare = settled[settled.length - 1];
  return { products: [], reason: bare?.reason || "no products in any collection" };
}

export async function fetchWooProducts(origin, { signal } = {}) {
  const url = `${origin}/wp-json/wc/store/v1/products?per_page=32`;
  const res = await fetchGuarded(url, { signal });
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
      descriptionHtml: p.description || p.short_description || undefined,
      images: (p.images || []).map((im) => im?.src).filter(Boolean),
      // The Store API's own permalink — the only address of a Woo PDP we can
      // trust, since the product base slug is a per-site setting.
      url: p.permalink || undefined,
      currencyCode: typeof prices.currency_code === "string" ? prices.currency_code.toUpperCase() : undefined,
      currencySymbol: typeof prices.currency_symbol === "string" ? stripTags(prices.currency_symbol) : undefined,
      currencyMinorUnit: Number.isInteger(Number(prices.currency_minor_unit))
        ? Number(prices.currency_minor_unit)
        : undefined,
    };
  });
  return { products };
}

export function extractLdJsonProducts(html) {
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
    const currencyCode = String(offers?.priceCurrency || "").toUpperCase() || undefined;
    const pricePaise = currencyCode ? minorFromMajorString(price, currencyCode) : paiseFromRupeeString(price);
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
        descriptionHtml: n.description ? String(n.description) : undefined,
        images: (Array.isArray(n.image) ? n.image : [n.image])
          .map((im) => (typeof im === "string" ? im : im?.url))
          .filter(Boolean),
        url: typeof n.url === "string" ? n.url : undefined,
        currencyCode,
        currencySymbol: currencyCode ? (extractCurrencyEvidence(`priceCurrency:${currencyCode}`)?.symbol || currencyCode) : undefined,
        currencyMinorUnit: currencyCode ? currencyMinorUnit(currencyCode) : undefined,
      });
    }
  }
  // dedup by slug
  const seen = new Set();
  return products.filter((p) => (seen.has(p.slug) ? false : (seen.add(p.slug), true)));
}

/** Convert cards observed together on the painted homepage into the common
 * catalogue shape. Every accepted record has a visible title, destination,
 * image and price; incomplete cards are ignored instead of being guessed. */
export function productsFromRenderedMeasurement(measurement, expectedOrigin) {
  const rows = Array.isArray(measurement?.renderedProducts) ? measurement.renderedProducts : [];
  const seen = new Set();
  const products = [];
  for (const row of rows) {
    const title = typeof row?.title === "string" ? row.title.replace(/\s+/g, " ").trim() : "";
    const image = typeof row?.image === "string" ? row.image.trim() : "";
    const url = typeof row?.href === "string" ? row.href.trim() : "";
    const pricePaise = Number(row?.priceMinor);
    if (!title || !image || !url || !Number.isFinite(pricePaise) || pricePaise <= 0) continue;
    let slug;
    try {
      const parsed = new URL(url);
      if (expectedOrigin && parsed.origin !== expectedOrigin) continue;
      slug = slugify(parsed.pathname.split("/").filter(Boolean).pop() || title);
    } catch {
      continue;
    }
    const key = `${slug}|${title.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    products.push({
      slug,
      title,
      pricePaise: Math.round(pricePaise),
      image,
      available: true,
      feature: "",
      url,
    });
  }
  return products;
}

/**
 * The merchant's REAL product copy, as { paragraphs, bullets }.
 *
 * This is not synthesis and not a summary: it is the same string the product
 * page paints. MEASURED on moxiebeauty.in — the rendered
 * `.product__description` innerHTML is identical to the catalogue payload's
 * `body_html` — so parsing it here gives EVERY product its own description for
 * the price of a fetch the clone already makes, instead of one browser page per
 * product. The rendered pass (measureProductPages) then adds only what
 * `body_html` genuinely cannot know.
 *
 * Why this matters: `pdp.content` used to be one product's description shown on
 * all eight PDPs. Wrong product information is worse than none, and the fix has
 * to be per-product for every product, not for the three we had budget to
 * render.
 *
 * Block boundaries become line breaks BEFORE the tags are stripped, because the
 * merchant's bullets are prose ("- Lasting moisture") or `<li>` — both end up as
 * one line each and are classified by their marker. Returns null when there is
 * nothing to show; never invents a line.
 */
export function descriptionFromHtml(html) {
  if (!html || typeof html !== "string") return null;
  const lines = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    // <li> is the only list marker that would not survive tag-stripping, so
    // mark it now and let the marker rule below treat it like prose bullets.
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/(?:p|div|li|ul|ol|tr|table|section|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .split("\n")
    // decodeEntities also collapses runs of whitespace and trims, which is what
    // we want per line — the newlines have already done their job.
    .map((line) => decodeEntities(line))
    .filter((line) => line && /[A-Za-z0-9]/.test(line));

  const paragraphs = [];
  const bullets = [];
  for (const line of lines) {
    const bullet = /^(?:[-–—•*·])\s+(.+)$/.exec(line);
    if (bullet) {
      if (bullets.length < 8) bullets.push(bullet[1].slice(0, 200));
    } else if (paragraphs.length < 8) {
      paragraphs.push(line.slice(0, 300));
    }
  }
  if (!paragraphs.length && !bullets.length) return null;
  return { paragraphs, bullets };
}

/**
 * The merchant's own product-page URL, or null when we have no address we can
 * trust. Shopify's `handle` IS the path segment (`/products/<handle>`); Woo and
 * JSON-LD hand us a permalink outright. A platform with neither gets no
 * rendered measurement rather than a guessed URL — a 404 measured as "this
 * product has no review count" would be a fact we invented.
 */
export function productPageUrl(product, { origin, platform } = {}) {
  if (!product || !origin) return null;
  if (product.url) {
    const resolved = absUrl(product.url, origin);
    if (resolved) return resolved;
  }
  if (platform === "shopify" && product.slug) return `${origin}/products/${product.slug}`;
  return null;
}

/** keep available + has image + discounted first, pad with available-only, top 8 */
export function selectProducts(all) {
  const ok = all.filter((p) => p.available && p.image && Number.isFinite(p.pricePaise) && p.pricePaise > 0);
  const discounted = ok.filter((p) => p.mrpPaise && p.mrpPaise > p.pricePaise);
  const rest = ok.filter((p) => !discounted.includes(p));
  return [...discounted, ...rest].slice(0, MAX_PRODUCTS);
}

export function placeholderProducts(brandDisplay, primaryColor) {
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

export function gradientSvg(primary, i) {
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

/** A stable 2-char base36 digest of the WHOLE slug, uppercased.
 *
 *  FNV-1a rather than anything fancier because the only property that matters is
 *  determinism across runs and processes: the id this feeds is written into both
 *  a site config and a mock-order file, and those two must still agree months
 *  later without either side re-deriving it from the other. */
function slugDigest(slug) {
  let h = 0x811c9dc5;
  for (let i = 0; i < slug.length; i += 1) {
    h ^= slug.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // 1296 = 36^2, so the modulo lands inside two base36 digits exactly.
  return (h % 1296).toString(36).padStart(2, "0").toUpperCase();
}

/** The 5-character field that separates one mirror's order ids from another's.
 *
 *  `order_` + 14 chars is Razorpay's real order-id shape, and this budget is
 *  spent MIRROR(6) + code(5) + sequence(3) = 14. The mock API on :8000 merges
 *  every `mirrors/*.json` into ONE table keyed on the order id alone, so this
 *  field is the only thing keeping two mirrors' orders apart.
 *
 *  It used to be the slug's first five alnum characters, which is not injective:
 *  `moxiebeauty` and `moxiebeauty-2` both reduce to `MOXIE`. Whichever file the
 *  mock loaded last won the id, so a mirror could open checkout branded as a
 *  DIFFERENT merchant — 16 colliding ids were measured on this machine, and
 *  re-cloning could not fix it because a re-clone reproduced the same ids.
 *
 *  Three leading letters keep an id traceable to its store by eye; the digest of
 *  the full slug is what makes it unique, including across the `-2`/`-3` suffix
 *  family, which shares every leading letter with its base. */
export function siteCode(slug) {
  const alnum = slug.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return (alnum + "XXX").slice(0, 3) + slugDigest(slug);
}

export function orderIdsFor(slug, count) {
  if (slug === "boat-lifestyle") {
    // grandfathered legacy ids — never regenerate
    return Array.from({ length: count }, (_, i) => `order_MIRRORBOAT${String(i + 1).padStart(3, "0")}`);
  }
  const code = siteCode(slug);
  return Array.from({ length: count }, (_, i) => `order_MIRROR${code}${String(i + 1).padStart(3, "0")}`);
}

// ---------------------------------------------------------------------------
// Asset download pool — the ONLY fs-touching function in this module, kept
// here for the CLI path. cloneStorefront() never calls it; a caller that wants
// local copies passes an onAssets hook (see below) that does.
// ---------------------------------------------------------------------------

export async function downloadAssets(manifest, destRoot, { signal, concurrency = ASSET_CONCURRENCY, timeout = ASSET_TIMEOUT_MS } = {}) {
  const entries = Object.entries(manifest);
  const results = new Map(); // path -> { ok, error? }
  let idx = 0;
  async function worker() {
    while (idx < entries.length) {
      const [rel, src] = entries[idx++];
      try {
        const res = await fetchGuarded(src, { timeout, headers: { accept: "*/*" }, signal });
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
  await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, worker));
  return results;
}

// ---------------------------------------------------------------------------
// Assembly — the blocks that used to be inline in the CLI's main().
// ---------------------------------------------------------------------------

/** Everything the config needs about the brand, from HTML + CSS. Pure. */
/** Assemble the evidence bundle for the optional AI pass.
 *
 *  Deliberately NOT the raw HTML: sending a 900 KB page would be slow, costly
 *  and would hand a stranger's markup straight to the model as instructions.
 *  Instead this ships the same shortlists the deterministic heuristics chose
 *  between, so the model's whole job is re-ranking OUR candidates — which is
 *  also what makes its output safe to apply (see ai-enrich.mjs).
 *
 *  Caps come from CANDIDATE_LIMITS so the request stays a few KB. */
export function buildAiCandidates(html, brand, { hostname, platform, cssText = "" } = {}) {
  const lim = (k, fallback) => CANDIDATE_LIMITS?.[k] ?? fallback;
  const cssAll = extractInlineCss(html) + "\n" + cssText;

  // Colour candidates keep the VAR NAME, which is the whole point: the model
  // needs to see that `--jdgm-primary-color` belongs to a reviews app while
  // `--primary-button-background` is the theme's own.
  const colorCandidates = [];
  const seenVar = new Set();
  const varRe = /--([a-z0-9-]*(?:primary|brand|accent|button|btn|cta)[a-z0-9-]*)\s*:\s*([^;}]+)/gi;
  for (const m of cssAll.matchAll(varRe)) {
    const name = `--${m[1]}`;
    const hex = normalizeHex(m[2].trim());
    if (!hex || seenVar.has(name)) continue;
    seenVar.add(name);
    colorCandidates.push({ name, value: hex, source: "css var" });
    if (colorCandidates.length >= lim("colorCandidates", 24)) break;
  }
  // Always include what the deterministic pass concluded, so the model can
  // simply agree — and so an empty var sweep still yields one valid choice.
  if (!colorCandidates.some((c) => c.value === brand.primary.color)) {
    colorCandidates.unshift({ name: "(heuristic pick)", value: brand.primary.color, source: brand.primary.source });
  }

  const heroCandidates = [];
  for (const tag of findAllImgTags(html)) {
    const raw = attrOf(tag, "src") || attrOf(tag, "data-src");
    if (!raw) continue;
    const url = upgradeScheme(absUrl(raw, finalUrlOf(hostname, raw)), `https://${hostname}/`);
    if (!url || !isPlausibleHeroUrl(url)) continue;
    const width = dimAttr(tag, "width");
    const height = dimAttr(tag, "height");
    if (!(width >= 1000)) continue;
    heroCandidates.push({
      src: url,
      width,
      height,
      alt: (attrOf(tag, "alt") || "").slice(0, 80),
      ancestorClass: (attrOf(tag, "class") || "").slice(0, 80),
    });
    if (heroCandidates.length >= lim("heroCandidates", 12)) break;
  }
  if (brand.heroSrc && !heroCandidates.some((h) => h.src === brand.heroSrc)) {
    heroCandidates.unshift({
      src: brand.heroSrc,
      width: brand.heroAspect?.[0],
      height: brand.heroAspect?.[1],
      alt: "",
      ancestorClass: "(heuristic pick)",
    });
  }

  const brandNameCandidates = [
    getMeta(html, "og:site_name"),
    brand.name.display,
    getTitleTag(html),
    hostname.replace(/^www\./, "").split(".")[0],
  ].filter(Boolean).slice(0, lim("brandNameCandidates", 6));

  return {
    host: hostname,
    platform,
    brandNameCandidates,
    colorCandidates,
    heroCandidates,
    navCandidates: (brand.nav?.items || []).slice(0, lim("navCandidates", 30))
      .map((item) => ({ label: item.label, href: item.href, depth: 0 })),
    announcementCandidates: brand.announcement?.text ? [brand.announcement.text] : [],
  };
}

/** Resolve a possibly-relative asset URL against the storefront we're reading.
 *  Kept tiny and local: buildAiCandidates only needs enough to dedupe and to
 *  hand the model the exact string that would land in an <img src>. */
function finalUrlOf(hostname, raw) {
  return /^https?:\/\//i.test(raw) ? raw : `https://${hostname}/`;
}

export function extractBrand(html, { finalUrl, hostname, cssText = "" } = {}) {
  const cssAll = extractInlineCss(html) + "\n" + cssText;
  const name = extractBrandName(html, hostname);
  const logoPick = pickLogo(html, finalUrl);
  const logo = logoPick ? { ...logoPick, url: upgradeScheme(logoPick.url, finalUrl) } : logoPick;
  const favicon = upgradeScheme(pickFavicon(html, finalUrl), finalUrl);
  const sourceFont = extractFontFamily(cssAll, html);
  const renderFont = matchMirrorFont(sourceFont);
  const primary = extractPrimaryColor(cssAll, html);
  // Rendered measurement still wins later. This is the capture-failure path,
  // so honour an explicit body/html paint before consulting browser chrome.
  const surface = extractPageSurface(cssAll, html);
  const announcement = extractAnnouncement(html);
  const nav = extractNav(html, finalUrl);

  // Hero: the real banner in the markup first, og:image only as a fallback and
  // only when it isn't a logo / a bare document URL.
  const ogImageRaw = getMeta(html, "og:image");
  const ogImage = ogImageRaw
    ? upgradeScheme(absUrl(ogImageRaw.startsWith("//") ? `https:${ogImageRaw}` : ogImageRaw, finalUrl), finalUrl)
    : undefined;
  const heroW = parseInt(getMeta(html, "og:image:width") || "", 10);
  const heroH = parseInt(getMeta(html, "og:image:height") || "", 10);
  const banner = pickHero(html, finalUrl);
  let heroSrc, heroAspect, heroSource;
  if (banner) {
    heroSrc = banner.url;
    heroAspect = [banner.width, banner.height];
    heroSource = `html banner ${banner.width}x${banner.height}${banner.inSlideshow ? " (slideshow)" : ""}`;
  } else if (ogImage && isPlausibleHeroUrl(ogImage)) {
    heroSrc = ogImage;
    heroAspect =
      Number.isFinite(heroW) && Number.isFinite(heroH) && heroW > 0 && heroH > 0
        ? [heroW, heroH]
        : [1280, 535];
    heroSource = "og:image";
  } else {
    heroAspect = [1280, 535];
    heroSource = ogImage ? "none (og:image rejected: logo/icon or not an image file)" : "none";
  }

  const description =
    getMeta(html, "description") || getMeta(html, "og:description") ||
    `${name.display} — mirrored demo storefront.`;
  return {
    name, logo, favicon, sourceFont, renderFont, primary, surface,
    announcement, nav, heroSrc, heroAspect, heroSource,
    // Kept for the degraded-catalogue fallback in remote mode, where a
    // generated gradient SVG has nowhere to be served from.
    ogImage,
    headline: getMeta(html, "og:title") || getTitleTag(html) || name.display,
    description,
  };
}

/**
 * rel-path → remote URL for every downloadable asset, plus the generated
 * placeholder SVGs. Returns products with `imageRel` attached (no mutation of
 * the input array).
 */
export function buildAssetManifest(brand, products) {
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
  const withRel = products.map((p) => {
    if (p.image) {
      const rel = `products/${p.slug}${extFromUrl(p.image, ".jpg")}`;
      assetManifest[rel] = shopifySize(p.image, 600);
      return { ...p, imageRel: rel };
    }
    if (p.placeholderSvg) {
      const rel = `products/${p.slug}.svg`;
      localSvgs[rel] = p.placeholderSvg;
      return { ...p, imageRel: rel };
    }
    return { ...p };
  });
  return { assetManifest, localSvgs, logoPath, faviconPath, heroPath, products: withRel };
}

/**
 * The SiteConfig itself. Pure.
 *
 * mode "download": image fields are rel paths under assetRoot, falling back to
 *   the remote URL for any asset the caller reports as failed (assetOk).
 * mode "remote":   header.logo, hero.slides[].src and every product image stay
 *   ABSOLUTE remote CDN URLs — nothing is downloaded, so nothing local exists
 *   to point at. Every <img> in the mirror is a plain tag (no next/image), so
 *   arbitrary hosts need no config.
 *
 * `measured` is the measure_render result (measure-render.mjs RenderMeasurement)
 * or null. WHERE IT OVERLAPS STATIC EXTRACTION, MEASURED WINS — a colour read
 * off the painted page beats a colour guessed from a CSS variable name, always.
 * With `measured` null every field below falls back to exactly what it was
 * before the stage existed, which is the failure-tolerance contract.
 *
 * `pdpSite` is foldPdpSiteFacts() over the measure_pdps result, i.e. the PDP
 * facts that every measured product page agreed on. Per-product facts ride on
 * the product records themselves (`descriptionHtml`, `images`, `pdp`).
 */
export function buildSiteConfig({
  slug,
  sourceHost,
  brand,
  products,
  assetManifest,
  logoPath,
  heroPath,
  mode = "remote",
  assetOk = () => true,
  warnings = [],
  measured = null,
  pdpSite = null,
  currencyEvidence = null,
}) {
  const remote = mode === "remote";
  const brandName = brand.name.display;
  const prices = products.map((p) => p.pricePaise).sort((a, b) => a - b);
  const median = prices[Math.floor(prices.length / 2)] || 99_900;
  const cheapest4 = [...products].sort((a, b) => a.pricePaise - b.pricePaise).slice(0, 4).map((p) => p.slug);

  const imageFor = (p) => {
    if (remote) {
      if (p.image) return shopifySize(p.image, 600);
      // Degraded catalogue: the gradient SVG only exists as a string. With no
      // local write there is nothing to serve it from, so borrow the hero (or
      // the raw og:image, even when it was too logo-like to BE the hero) and
      // keep the rel path only as a last resort.
      return brand.heroSrc ?? brand.ogImage ?? p.imageRel;
    }
    return p.imageRel && assetOk(p.imageRel) ? p.imageRel : (p.image ?? p.imageRel);
  };

  const logoFor = () => {
    if (remote) {
      if (brand.logo?.url) return brand.logo.url;
      if (brand.favicon) return brand.favicon;
      return "brand/logo.svg";
    }
    return logoPath && assetOk(logoPath) ? logoPath : (brand.logo?.url ?? "brand/logo.svg");
  };
  const logoSubstituted = remote && !brand.logo?.url && Boolean(brand.favicon);
  if (logoSubstituted) warnings.push("No header logo found — using the favicon as the wordmark.");

  // --- measured overrides (spec §0: "never synthesise a fact we did not
  //     measure"). Each `??`/`||` below is the fallback to static extraction.
  const roles = measured?.roles ?? null;
  const measuredChrome = measured?.chrome ?? null;
  const measuredAnnounce = measuredChrome?.announcement ?? null;
  const measuredWebfont = measured?.webfont ?? null;

  const tokens = {
    // roles.ink is the dominant TEXT colour at >=3:1 against the surface — the
    // CTA/heading ground the mirror paints. roles.surface is the page ground by
    // painted area. Both are painted facts; brand.primary/surface are guesses.
    primary: roles?.ink || brand.primary.color,
    surface: roles?.surface || brand.surface,
  };
  // The brand accent (Moxie's #ebfc68) exists ONLY as a measured fact: it is
  // the largest saturated non-neutral painted area, which no CSS-variable name
  // ranking can find.
  if (roles?.accent) tokens.accent = roles.accent;
  if (measuredAnnounce?.bg) tokens.announcementBg = measuredAnnounce.bg;

  const typography = {
    sourceStack: brand.sourceFont
      ? `${brand.sourceFont}, ${brand.renderFont}, sans-serif`
      : `${brand.renderFont}, sans-serif`,
    // DELIBERATELY still the Google-allowlist substitute, computed the old way:
    // typography.render feeds the checkout widgets' font allowlist and they
    // reject anything else. typography.webfont below is what the PAGE renders.
    // The two coexist by design (spec §2a) — do not collapse them.
    render: brand.renderFont,
    weights: ["400", "500", "600", "700"],
    ...(measuredWebfont ? { webfont: measuredWebfont } : {}),
  };

  // Legacy single-line announcement, kept coherent with the measured band so
  // renderers that predate chrome.announcement show the real first message
  // instead of a stale static-extraction string.
  const announcement = {
    text: measuredAnnounce?.messages?.[0] ?? brand.announcement.text,
    heightPx: measuredAnnounce?.heightPx ?? 37,
  };

  /**
   * PER-PRODUCT measured content (schema MirrorProduct.content).
   *
   * The description and gallery come from the merchant's OWN catalogue payload,
   * so every product has its own — which is the whole point: `pdp.content` used
   * to carry one product's page and paint it on all eight. The rendered pass
   * adds the theme-level facts on top for the pages it managed to measure.
   *
   * A field the site-wide fold already carries (priceNote, galleryLayout) is NOT
   * repeated here — renderers fall back to `site.pdp.content` field by field, so
   * duplicating it would just be two copies of one fact drifting apart.
   *
   * Thumbnails stay REMOTE in both modes: they are not in the asset manifest, so
   * there is no local copy to point at. Every mirror <img> is a plain tag with
   * referrerPolicy="no-referrer", which is what makes hotlinking work.
   */
  const contentFor = (p) => {
    const content = {};
    const description = descriptionFromHtml(p.descriptionHtml);
    if (description) content.description = description;
    const thumbs = (p.images ?? [])
      .map((src) => (typeof src === "string" && src ? src : null))
      .filter(Boolean)
      // Shopify's JS endpoints hand back protocol-relative CDN URLs, which are
      // a dead <img src> once the mirror is the page.
      .map((src) => shopifySize(upgradeScheme(src.startsWith("//") ? `https:${src}` : src), 600))
      .slice(0, 8);
    // One image is just the main product shot — a rail of one is not a rail.
    if (thumbs.length > 1) content.thumbnails = thumbs;

    const rendered = p.pdp ?? null;
    if (rendered?.options?.length) content.options = rendered.options;
    if (Number.isFinite(rendered?.reviewCount)) content.reviewCount = rendered.reviewCount;
    if (rendered?.priceNote && rendered.priceNote !== pdpSite?.content?.priceNote) {
      content.priceNote = rendered.priceNote;
    }
    if (rendered?.galleryLayout && rendered.galleryLayout !== pdpSite?.content?.galleryLayout) {
      content.galleryLayout = rendered.galleryLayout;
    }
    return Object.keys(content).length ? content : undefined;
  };

  const configProducts = products.map((p) => {
    const content = contentFor(p);
    return {
      slug: p.slug,
      title: p.title,
      ...(p.title.length > 40
        ? { shortTitle: p.title.split(/[|(]/)[0].trim().slice(0, 40) }
        : {}),
      feature: p.feature,
      ...(p.rating != null ? { rating: p.rating } : {}),
      pricePaise: p.pricePaise,
      ...(p.mrpPaise ? { mrpPaise: p.mrpPaise } : {}),
      image: imageFor(p),
      ...(content ? { content } : {}),
      orderId: p.orderId,
    };
  });

  // Checkout accepts a deliberately small locale set. Preserve a measured
  // supported language (including Razorpay's aliases), otherwise use English.
  const measuredLang = String(measured?.locale?.htmlLang || "").toLowerCase().split("-")[0];
  const localeAliases = { bn: "ben", mr: "mar", gu: "guj", ta: "tam", te: "tel", kn: "kan" };
  const localeCandidate = localeAliases[measuredLang] || measuredLang;
  const locale = ["en", "ben", "hi", "mar", "guj", "tam", "tel", "kan"].includes(localeCandidate)
    ? localeCandidate
    : "en";
  // Currency is carried only when the browser observed it on actual product
  // cards. Consumers that do not yet support the code still retain the symbol
  // and number locale, rather than silently changing the merchant's formatting.
  const productCurrency = products.find((product) => product.currencyCode)?.currencyCode;
  const evidence = measured?.locale?.currencyCode
    ? {
        code: measured.locale.currencyCode,
        symbol: measured.locale.currencySymbol || measured.locale.currencyCode,
        minorUnit: measured.locale.currencyMinorUnit ?? currencyMinorUnit(measured.locale.currencyCode),
      }
    : productCurrency
      ? {
          code: productCurrency,
          symbol: products.find((product) => product.currencyCode === productCurrency)?.currencySymbol || productCurrency,
          minorUnit: products.find((product) => product.currencyCode === productCurrency)?.currencyMinorUnit ?? currencyMinorUnit(productCurrency),
        }
      : currencyEvidence;
  const currency = evidence?.code && evidence?.symbol
    ? {
        code: evidence.code,
        symbol: evidence.symbol,
        numberLocale: measured?.locale?.numberLocale || "en-IN",
        minorUnit: evidence.minorUnit ?? currencyMinorUnit(evidence.code),
      }
    : { code: "INR", symbol: "₹", numberLocale: "en-IN", minorUnit: 2 };

  return {
    slug,
    namespace: slug,
    brandName,
    locale,
    currency,
    tokens,
    typography,
    // Measured chrome, verbatim — the shape already matches schema.ts
    // MirrorChrome, and runtime-store's coerceChrome re-validates it. Absent
    // means "not measured", which renderers must degrade on, never invent.
    ...(measuredChrome ? { chrome: measuredChrome } : {}),
    announcement,
    header: {
      logo: logoFor(),
      logoWidth: logoSubstituted ? 40 : (brand.logo?.width ?? 120),
      logoHeight: logoSubstituted ? 40 : (brand.logo?.height ?? 40),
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
                src: remote
                  ? (assetManifest[heroPath] ?? brand.heroSrc)
                  : (assetOk(heroPath) ? heroPath : brand.heroSrc),
                alt: brand.headline,
              },
            ],
            aspect: brand.heroAspect,
            autoplayMs: 5000,
          },
        }
      : {}),
    // NO trustStrip. It used to be four invented promises — "Ships within 24
    // hours", "7-day hassle-free returns", "Invoice on every order" — printed
    // under the merchant's own name. Same class of fabrication as the
    // assurances below, so the generator does not write it either. A static
    // config may still carry an authored strip; the schema field is optional
    // and the home page only renders it when present.
    catalogue: {
      sectionTitle: `Best of ${brandName}`,
      sectionId: "catalogue",
      viewAllLabel: "View all",
      columns: 4,
      products: configProducts,
    },
    pdp: {
      ratingAttribution: `${brandName} verified ratings`,
      // NO `assurances`. The generator used to emit "1-year manufacturer
      // warranty", "Free delivery in 2–4 days", "7-day easy replacement" and
      // "GST invoice available" on EVERY clone — invented promises about
      // warranty, delivery and returns, printed on a page that carries a real
      // brand's name. Nothing measured them, so nothing emits them; the field
      // is omitted entirely rather than filled with different generic copy. A
      // human authoring a static config may still set it (see
      // src/mirrors/boat-lifestyle/config.ts) — that is their claim to make.
      //
      // `relatedTitle` was "You may also like", which no merchant wrote either.
      // It now comes from the real page's own next-section heading, measured,
      // and the rail simply does not render when we did not measure one.
      ...(pdpSite?.relatedTitle ? { relatedTitle: pdpSite.relatedTitle } : {}),
      // SITE-WIDE PDP conventions only (price fine print, gallery layout), and
      // only where every measured product page agreed. Per-product facts live
      // on the products; this is the field-by-field fallback under them.
      ...(pdpSite?.content ? { content: pdpSite.content } : {}),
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
        // Checkout paints WHITE text on this ground, so it goes through the
        // contrast guard (mirror twin of src/razorpay-magic/brand.ts —
        // see checkoutThemeColor above) rather than straight from tokens: a
        // measured accent can legitimately be a pale yellow, and Moxie's
        // #ebfc68 would swallow the CTA label whole. Only written when the
        // page was measured — an unmeasured clone keeps its previous shape and
        // lets resolve.ts fall back to tokens.primary exactly as before.
        ...(measured
          ? { themeColor: checkoutThemeColor({ primary: tokens.primary, accent: tokens.accent }) }
          : {}),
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
}

/**
 * Branding for the mock's /v2/preferences merge.
 *
 * The mock merges this while the mirror is active, so the real SSO login widget
 * + checkout show the merchant's own logo and name in a 32x32 rounded tile.
 * Prefer the favicon/apple-touch-icon — it's square, the header logo usually
 * isn't — then the logo, else drop the block entirely rather than write null.
 * The URL must load from the checkout iframe's origin (localhost:8000), so it
 * is always ABSOLUTE: the cloner-served copy when the asset was downloaded,
 * the remote URL otherwise (always, in "remote" mode).
 */
export function buildBranding({
  brand,
  slug,
  logoPath,
  faviconPath,
  mode = "remote",
  assetOk = () => true,
  localAssetBase = DEFAULT_LOCAL_ASSET_BASE,
}) {
  const candidates = [
    ...(faviconPath ? [{ rel: faviconPath, remote: brand.favicon }] : []),
    ...(logoPath ? [{ rel: logoPath, remote: brand.logo.url }] : []),
  ];
  const pick = candidates.find((c) => assetOk(c.rel)) ?? candidates[0];
  if (!pick) return undefined;
  const local = `${localAssetBase}/${slug}/${pick.rel}`;
  return {
    name: brand.name.display,
    logoUrl: mode === "remote" ? pick.remote : (assetOk(pick.rel) ? local : pick.remote),
  };
}

/** The mock-api/mirrors/<slug>.json payload (Contract 4). Pure.
 *
 *  Carries no theme colour — only the order rows and the branding name/logo —
 *  so there is nothing here to route through the white-contrast guard. The
 *  colour the checkout actually renders travels on
 *  config.razorpay.checkout.themeColor, guarded in buildSiteConfig. */
export function buildMockJson({ slug, sourceHost, branding, products }) {
  return {
    site: slug,
    sourceHost,
    ...(branding ? { branding } : {}),
    orders: Object.fromEntries(
      products.map((p) => [
        p.orderId,
        {
          name: p.title,
          price: p.pricePaise,
          image_url: p.image ? shopifySize(p.image, 200) : "",
        },
      ]),
    ),
  };
}

// ---------------------------------------------------------------------------
// measure_render — the rendered-page measurement stage (spec §0 + §2b).
//
// WHY THIS EXISTS: everything above reads static CSS/HTML text. That is how
// moxiebeauty.in answered `#334fb4` — a blue painted NOWHERE on the real page —
// because the true brand colour is a plain background-color on
// `.ct-announcement-inner` rather than a brand-named custom property. The only
// cure is to look at the painted page, so this stage renders the homepage in
// headless Chromium and hands it to measure-render.mjs (agent A2's module,
// which is pure measurement: no schema, no writes, no browser lifecycle).
//
// FAILURE TOLERANCE IS THE CONTRACT. Playwright may be missing, its browsers
// unpatched, the storefront may hang or bot-block us. Every one of those is a
// WARNING plus a fallback to static extraction — never a failed clone. So:
//   - never throws: returns { measurement: null, reason } instead;
//   - its own wall-clock budget, independent of the caller's, so a page that
//     never settles cannot eat the route's 25s clone budget;
//   - the browser is always closed, including on the timeout path.
// ---------------------------------------------------------------------------

/**
 * Dynamic, bundler-opaque Playwright import.
 *
 * Static `import { chromium } from "playwright"` is impossible here: this
 * module is bundled by Turbopack into the /api/mirrors/clone route, and
 * Playwright must stay an external runtime require. The ignore comments keep
 * both bundlers' resolvers off it; node then resolves "playwright" by walking
 * up from the bundle inside .next/ to the repo's own node_modules.
 */
async function loadChromium() {
  const mod = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ "playwright");
  const chromium = mod?.chromium ?? mod?.default?.chromium;
  if (!chromium) throw new Error("playwright resolved without a chromium export");
  return chromium;
}

/** Chromium flags mirrored from scripts/lib/capture.mjs::withBrowser, so the
 *  measured render matches what the capture/gate pipeline screenshots. */
const MEASURE_BROWSER_ARGS = [
  "--disable-blink-features=AutomationControlled",
  "--disable-dev-shm-usage",
  "--no-sandbox",
  "--font-render-hinting=none",
];

/** How long the browser gets to close before we stop waiting on it. Bounded so
 *  a wedged Chromium cannot hold the CLI's process exit open, but awaited so
 *  the CLI does not leave an orphan behind either. */
const MEASURE_CLOSE_MS = 2_000;

/** Close any Playwright handle without ever throwing and without waiting on a
 *  wedged one forever. Used for browsers and contexts alike. */
function closeQuietly(handle) {
  return Promise.race([
    Promise.resolve()
      .then(() => handle.close())
      .catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, MEASURE_CLOSE_MS)),
  ]);
}

/**
 * A cleanup ledger that survives abandonment.
 *
 * Both measure stages race their real work against a wall-clock guard, so the
 * `finally` can run while the abandoned work is still between `launch()` and
 * the assignment of its result — and the ORIGINAL code leaked exactly there: a
 * guard that fired during `chromium.launch()` left `browser === null`, closed
 * nothing, and the launch then completed into a headless Chromium nobody owned.
 * (Not theoretical: an already-aborted `signal` rejects the guard on the first
 * turn, i.e. always inside that window.)
 *
 * `track()` therefore closes a handle IMMEDIATELY when it arrives after
 * `dispose()`, instead of parking it in a list nobody reads again.
 */
function cleanupLedger() {
  let disposed = false;
  const open = [];
  return {
    /** Register a handle we own, or close it now if we are already past
     *  cleanup. Returns the handle so it can wrap an `await`. */
    track(handle) {
      if (disposed) void closeQuietly(handle);
      else open.push(handle);
      return handle;
    },
    /** Close everything registered, newest first (a context before the browser
     *  that owns it), and arm `track` to self-close late arrivals. */
    async dispose() {
      disposed = true;
      for (const handle of open.splice(0).reverse()) await closeQuietly(handle);
    },
  };
}

/** Launch one headless Chromium with the measure flags. */
async function launchMeasureChromium() {
  const chromium = await loadChromium();
  return chromium.launch({ headless: true, args: MEASURE_BROWSER_ARGS });
}

/**
 * A shared, single-owner headless-Chromium handle.
 *
 * WHY: measure_render and measure_pdps each called `chromium.launch()`, so one
 * clone paid for TWO browsers and a pre-warm run over N brands paid for 2N.
 * MEASURED on this machine against mamaearth.in, with nothing else running:
 * launch 280-490ms in a fresh process and 62-96ms once warm, plus 779ms for the
 * FIRST `newPage()` in a process against 40ms for every one after. So the second
 * browser is ~0.3-1.1s of pure overhead that buys nothing, and one lease across
 * a twelve-brand pre-warm run turns 24 launches into one.
 *
 * Do NOT read the "browser launch" phase in report.timings as that number: run
 * concurrently with the homepage fetch it reports 2.9-3.5s, because spawning
 * Chromium and its helper processes contends with the fetch (MEASURED: the same
 * fetch is 3.1s alone and 3.8s alongside a launch). In four paired fresh-process
 * runs the launch still finished BEFORE the HTML every time, so it costs the
 * pipeline nothing — but the eager start is a wash rather than a saving for a
 * single clone. It is the pre-warm run that it is really for.
 *
 * OWNERSHIP IS THE WHOLE POINT. A lease has exactly ONE owner: whoever called
 * `openMeasureBrowser()` closes it, in a `finally`, and nobody else ever does.
 * The measure stages close only what THEY created — their own context, and a
 * browser only when no lease was handed in. `close()` is idempotent and,
 * critically, AWAITS an in-flight launch before closing it, because closing
 * during the launch window is the other way to orphan a Chromium.
 */
export function openMeasureBrowser() {
  let launch = null;
  let closing = null;
  let launchMs = null;

  const start = () => {
    if (launch) return launch;
    const startedAt = performance.now();
    launch = launchMeasureChromium().then((browser) => {
      launchMs = Math.round(performance.now() - startedAt);
      return browser;
    });
    // The lease is deliberately created BEFORE anything awaits it — that is
    // what buys the overlap with the homepage fetch — so a launch failure
    // would otherwise surface as an unhandled rejection seconds before its
    // consumer exists. Swallow it here; `browser()` awaits the same promise and
    // still sees the real error.
    launch.catch(() => {});
    return launch;
  };

  return {
    /** Begin launching now, without waiting. The whole reason the lease exists
     *  before the first fetch. */
    prewarm() {
      start();
    },
    /** The browser, launching on first use. Rejects only if the launch failed,
     *  which every caller already treats as "no measurement". */
    browser() {
      if (closing) return Promise.reject(new Error("measure browser lease is closed"));
      return start();
    },
    /** How long the launch took, or null if it has not finished. Reported as a
     *  phase so the timing table shows the overlap rather than hiding it. */
    launchMs() {
      return launchMs;
    },
    /** Idempotent, and safe at any point in the launch's lifetime. */
    close() {
      if (closing) return closing;
      closing = (async () => {
        if (!launch) return; // never launched — nothing to close
        const browser = await launch.catch(() => null);
        if (browser) await closeQuietly(browser);
      })();
      return closing;
    },
  };
}

/**
 * Render `url` at `viewport`, let it hydrate, and measure the painted page.
 * NEVER THROWS — see the contract above.
 *
 * @param {string} url absolute storefront URL (the post-redirect finalUrl)
 * @param {object} [opts]
 *   viewport   default MEASURE_VIEWPORT (1440x900, the spec's ground truth)
 *   hydrateMs  settle time after domcontentloaded (default MEASURE_HYDRATE_MS)
 *   budgetMs   hard cap on launch -> measure (default MEASURE_BUDGET_MS)
 *   signal     the clone's AbortSignal; aborting abandons the measurement
 *   browser    a Playwright Browser owned by the CALLER (openMeasureBrowser).
 *              Supplied: this call launches nothing and closes only its own
 *              context. Omitted: it launches and closes its own browser, which
 *              is what a standalone caller wants.
 * @returns {Promise<{measurement: object|null, reason?: string, detail?: string}>}
 */
export async function measureStorefront(url, opts = {}) {
  const {
    viewport = MEASURE_VIEWPORT,
    hydrateMs = MEASURE_HYDRATE_MS,
    budgetMs = MEASURE_BUDGET_MS,
    signal,
    browser: leasedBrowser,
  } = opts;

  if (signal?.aborted) return { measurement: null, reason: "aborted" };

  const owned = cleanupLedger();
  let timer = null;
  let onAbort = null;
  try {
    const run = (async () => {
      const [browser, { measureRendered }] = await Promise.all([
        // A leased browser is NOT tracked: its owner closes it. Ours is.
        leasedBrowser ?? launchMeasureChromium().then((b) => owned.track(b)),
        import("./measure-render.mjs"),
      ]);
      const context = owned.track(
        await browser.newContext({
          viewport,
          userAgent: UA_HEADERS["user-agent"],
          locale: "en-IN",
          timezoneId: "Asia/Kolkata",
          deviceScaleFactor: 1,
          ignoreHTTPSErrors: true,
          colorScheme: "light",
          extraHTTPHeaders: { "accept-language": UA_HEADERS["accept-language"] },
        }),
      );
      const page = await context.newPage();
      // Navigation in two non-fatal steps, because neither "load" nor even
      // "domcontentloaded" is a promise a storefront reliably keeps: "load"
      // waits on chat widgets and pixels for tens of seconds, and MEASURED on
      // moxiebeauty.in a goto({waitUntil:"domcontentloaded"}) intermittently
      // blew a 14s timeout while a bare commit + DCL wait on the same page
      // took 2.1s. So: commit (response started) is the only hard gate, DCL is
      // awaited but forgiven, and the hydrate wait is what actually earns the
      // measurement — the marquee, drawer nav and webfonts all land after DCL.
      const navTimeout = Math.max(5_000, budgetMs - hydrateMs - 4_000);
      await page.goto(url, { waitUntil: "commit", timeout: navTimeout });
      await page.waitForLoadState("domcontentloaded", { timeout: navTimeout }).catch(() => {});
      await page.waitForTimeout(hydrateMs);
      return measureRendered(page, { viewport });
    })();

    // The budget/abort guard. Promise.race attaches a handler to BOTH sides, so
    // whichever loses is already handled — no unhandled rejection either way.
    const guard = new Promise((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`measure budget of ${budgetMs}ms exceeded`)),
        budgetMs,
      );
      if (signal) {
        onAbort = () => reject(new Error("clone aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    const measurement = await Promise.race([run, guard]);
    return { measurement };
  } catch (err) {
    const detail = String(err?.message ?? err ?? "").slice(0, 200);
    const code = err?.code ?? err?.cause?.code;
    // A bare "Error" name says nothing to whoever reads the warning, so fall
    // through to the message's first line ("measure budget of 20000ms
    // exceeded", "page.goto: net::ERR_NAME_NOT_RESOLVED", …). Playwright's own
    // named errors (TimeoutError) keep their name.
    const name = err?.name && err.name !== "Error" ? err.name : null;
    const firstLine = detail.split("\n")[0].trim().slice(0, 120);
    return {
      measurement: null,
      reason: String(code || name || firstLine || "measure_failed"),
      ...(detail ? { detail } : {}),
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    // Closes our context (and our browser, if we launched one) — including a
    // handle the abandoned `run` only produces after this line.
    await owned.dispose();
  }
}

// ---------------------------------------------------------------------------
// measure_pdps — the merchant's own PRODUCT pages.
//
// WHY: `pdp.content` used to hold ONE product's page and render it on all eight
// PDPs, so seven products showed another product's description, thumbnails and
// options. Wrong product information is worse than none. Description and
// gallery now come per-product from the catalogue payload (descriptionFromHtml,
// free), and this pass measures only what that payload cannot know: the review
// count and option pills the theme paints, the gallery layout, the price fine
// print, and the real heading over the next section (Moxie's "Upgrade your
// routine" — the generator used to write "You may also like", which no merchant
// wrote).
//
// SAME FAILURE CONTRACT AS measure_render: never throws, its own wall-clock
// budget, browser always closed, and a page that fails simply contributes
// nothing. A product with no measurement gets no measured fields and the PDP
// renders the honest minimal path. Never a generic substitute.
// ---------------------------------------------------------------------------

/**
 * Runs INSIDE the browser on a product page. Measures the painted PDP; returns
 * only fields it actually found. Structure over vocabulary: an option group is
 * recognised by a "Label:" leaf whose siblings are the values, never by
 * matching "Size" or "For", so one merchant's wording is not baked in.
 */
const PDP_PROBE = () => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05;
  };
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + scrollX, y: r.y + scrollY, w: r.width, h: r.height };
  };
  const txt = (el) => (el.innerText ?? el.textContent ?? "").replace(/\s+/g, " ").trim();
  const vw = document.documentElement.clientWidth || innerWidth;

  const h1 = [...document.querySelectorAll("h1")].filter(vis)[0] || null;
  if (!h1) return { ok: false, reason: "no visible h1" };
  const h1Rect = rect(h1);

  // The info COLUMN: walk up from the product title while the ancestor is still
  // a column (<=55% of the viewport width). The first ancestor wider than that
  // is the page grid, which would drag the whole page into scope.
  let info = h1;
  for (let el = h1.parentElement, i = 0; el && i < 8; el = el.parentElement, i += 1) {
    if (rect(el).w > vw * 0.55) break;
    info = el;
  }
  const infoRect = rect(info);
  const leaves = [...info.querySelectorAll("*")].filter(
    (el) => el.children.length === 0 && vis(el) && txt(el),
  );

  // Review count, as painted: "122 Reviews".
  let reviewCount = null;
  for (const el of leaves) {
    const m = /^([\d,]{1,9})\s*reviews?$/i.exec(txt(el));
    if (!m) continue;
    const n = parseInt(m[1].replace(/,/g, ""), 10);
    if (Number.isFinite(n)) { reviewCount = n; break; }
  }

  // Price fine print: the short parenthesised line under the price
  // ("(MRP inclusive of all taxes)"). It must read as WORDS: MEASURED on
  // sleepyowl.co, the parenthesised leaf in the info column is the review count
  // "(1,254)", and painting that under the price would be a number presented as
  // a price qualifier — wrong information, not merely missing information.
  let priceNote = null;
  for (const el of leaves) {
    const t = txt(el);
    if (!/^\(.{3,58}\)$/.test(t)) continue;
    const words = t.slice(1, -1).trim().split(/\s+/).filter((w) => /[A-Za-z]/.test(w));
    if (words.length < 2) continue;
    priceNote = t;
    break;
  }

  // The heading the merchant actually puts over its related-products rail
  // (Moxie's "Upgrade your routine"), identified by what the section CONTAINS —
  // two or more links to other product pages — not by its words.
  //
  // "First h2 below the title" is not enough: MEASURED on moxiebeauty.in, the
  // accordion tabs "Benefits", "Ingredients", "How To Use" and "FAQs" are all
  // h2s in the same column, and whichever painted first won. They hold no
  // product links, so the containment test rejects them and a page whose rail
  // has not painted yet reports NOTHING rather than a wrong heading. Only h2:
  // the cards' own titles are h3, and a card's container is full of product
  // links.
  const titleText = txt(h1).toLowerCase();
  const headings = [...document.querySelectorAll("h2")]
    .filter(vis)
    .map((h) => ({ h, r: rect(h), t: txt(h) }))
    .filter(
      (c) =>
        c.r.y > h1Rect.y + h1Rect.h &&
        c.t.length >= 3 &&
        c.t.length <= 60 &&
        !/^[\d%.,\s]+$/.test(c.t) && // stat blocks ("97%")
        c.t.toLowerCase() !== titleText,
    )
    .sort((a, b) => a.r.y - b.r.y);
  let relatedTitle = null;
  for (const candidate of headings) {
    let box = candidate.h.parentElement;
    for (let depth = 0; box && depth < 4; box = box.parentElement, depth += 1) {
      // Reaching the title's own container means we have climbed out of the
      // section and into the page, where every link would count.
      if (box.contains(h1)) break;
      if (box.querySelectorAll('a[href*="/products/"], a[href*="/product/"]').length >= 2) {
        relatedTitle = candidate.t;
        break;
      }
    }
    if (relatedTitle) break;
  }

  // Option groups: a leaf whose whole text is "Label:", with its siblings as
  // the values.
  const options = [];
  const seenLabels = new Set();
  for (const el of leaves) {
    const m = /^([A-Za-z][A-Za-z0-9 /&'-]{0,22}):$/.exec(txt(el));
    if (!m) continue;
    const label = m[1].trim();
    if (/price|quantity|qty|total|share|sku/i.test(label)) continue;
    if (seenLabels.has(label.toLowerCase())) continue;
    const parent = el.parentElement;
    if (!parent) continue;
    const values = [];
    for (const child of parent.children) {
      if (child === el || child.contains(el) || !vis(child)) continue;
      const v = txt(child);
      if (!v || v.length > 40 || values.includes(v)) continue;
      values.push(v);
    }
    if (!values.length) continue;
    seenLabels.add(label.toLowerCase());
    options.push({ label, values: values.slice(0, 12), y: rect(el).y });
    if (options.length >= 4) break;
  }
  options.sort((a, b) => a.y - b.y);

  // Gallery: images painted in the product area, left of the info column. The
  // header logo qualifies on geometry alone (it is above and to the left), so
  // page chrome is excluded by ancestry and by a floor under the title's y —
  // without both, the logo lands in the thumbnail rail and the layout reads
  // "single".
  const inChrome = (el) =>
    !!el.closest("header, nav, footer, [class*=header], [class*=Header], [class*=announcement]");
  const media = [...document.querySelectorAll("img")]
    .filter((im) => vis(im) && !inChrome(im))
    .map((im) => ({ r: rect(im), src: im.currentSrc || im.src || "" }))
    .filter(
      (c) =>
        c.src &&
        c.r.y > h1Rect.y - 120 &&
        c.r.y < infoRect.y + Math.max(infoRect.h, 900) &&
        c.r.x + c.r.w <= infoRect.x + 12,
    );
  let galleryLayout = null;
  let thumbnails = [];
  if (media.length) {
    const main = media.reduce((a, b) => (a.r.w * a.r.h >= b.r.w * b.r.h ? a : b));
    const mainArea = main.r.w * main.r.h;
    const thumbs = media
      .filter((c) => c !== main && c.r.w * c.r.h <= mainArea * 0.3)
      .sort((a, b) => a.r.y - b.r.y || a.r.x - b.r.x);
    if (!thumbs.length) galleryLayout = "single";
    else if (thumbs.every((c) => c.r.x + c.r.w / 2 < main.r.x)) galleryLayout = "thumb-rail-left";
    else if (thumbs.every((c) => c.r.y > main.r.y + main.r.h * 0.7)) galleryLayout = "thumb-row-below";
    else galleryLayout = "single";
    thumbnails = [main.src, ...thumbs.map((c) => c.src)];
  }

  return {
    ok: true,
    ...(reviewCount != null ? { reviewCount } : {}),
    ...(priceNote ? { priceNote } : {}),
    ...(relatedTitle ? { relatedTitle } : {}),
    ...(options.length ? { options: options.map(({ label, values }) => ({ label, values })) } : {}),
    ...(galleryLayout ? { galleryLayout } : {}),
    ...(thumbnails.length ? { thumbnails } : {}),
  };
};

/**
 * Render up to `urls.length` product pages in ONE browser session and measure
 * each. NEVER THROWS — on a budget overrun it returns whatever landed, because
 * a partial set of real measurements is still real.
 *
 * @param {string[]} urls product-page URLs, already capped by the caller
 * @param {object} [opts] viewport / hydrateMs / budgetMs / concurrency /
 *                        navTimeoutMs / signal, plus `browser`: a Playwright
 *                        Browser owned by the CALLER, exactly as in
 *                        measureStorefront. Supplied, this shares the clone's
 *                        one Chromium instead of launching a second.
 * @returns {Promise<{pages: Record<string, object>, reason?: string, detail?: string}>}
 */
export async function measureProductPages(urls, opts = {}) {
  const {
    viewport = MEASURE_VIEWPORT,
    hydrateMs = MEASURE_PDP_HYDRATE_MS,
    budgetMs = MEASURE_PDP_BUDGET_MS,
    concurrency = MEASURE_PDP_CONCURRENCY,
    navTimeoutMs = MEASURE_PDP_NAV_TIMEOUT_MS,
    signal,
    browser: leasedBrowser,
  } = opts;

  /** url -> measured facts. Mutated by the workers so a timeout still returns
   *  the pages that finished. */
  const pages = {};
  if (!Array.isArray(urls) || urls.length === 0) return { pages, reason: "no product urls" };
  if (signal?.aborted) return { pages, reason: "aborted" };

  const owned = cleanupLedger();
  let timer = null;
  let onAbort = null;
  try {
    const run = (async () => {
      const browser = leasedBrowser ?? owned.track(await launchMeasureChromium());
      const context = owned.track(
        await browser.newContext({
          viewport,
          userAgent: UA_HEADERS["user-agent"],
          locale: "en-IN",
          timezoneId: "Asia/Kolkata",
          deviceScaleFactor: 1,
          ignoreHTTPSErrors: true,
          colorScheme: "light",
          extraHTTPHeaders: { "accept-language": UA_HEADERS["accept-language"] },
        }),
      );
      let next = 0;
      const worker = async () => {
        while (next < urls.length) {
          const url = urls[next++];
          const page = await context.newPage();
          try {
            // Same two-step navigation as measure_render, and for the same
            // reason: "load" waits on chat widgets, DCL is forgiven, and the
            // short hydrate is what earns the measurement.
            await page.goto(url, { waitUntil: "commit", timeout: navTimeoutMs });
            await page.waitForLoadState("domcontentloaded", { timeout: navTimeoutMs }).catch(() => {});
            await page.waitForTimeout(hydrateMs);
            const facts = await page.evaluate(PDP_PROBE);
            if (facts?.ok) pages[url] = facts;
          } catch {
            // One page's failure is one page's business — no content for that
            // product, and the clone does not care.
          } finally {
            await page.close().catch(() => {});
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.max(1, Math.min(concurrency, urls.length)) }, worker),
      );
      return pages;
    })();

    const guard = new Promise((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`pdp measure budget of ${budgetMs}ms exceeded`)),
        budgetMs,
      );
      if (signal) {
        onAbort = () => reject(new Error("clone aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    await Promise.race([run, guard]);
    return { pages };
  } catch (err) {
    const detail = String(err?.message ?? err ?? "").slice(0, 200);
    const name = err?.name && err.name !== "Error" ? err.name : null;
    const firstLine = detail.split("\n")[0].trim().slice(0, 120);
    return {
      pages,
      reason: String(err?.code || name || firstLine || "pdp_measure_failed"),
      ...(detail ? { detail } : {}),
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    // Closing the context also kills the pages any abandoned worker still
    // holds; on a leased browser nothing else ever would.
    await owned.dispose();
  }
}

/**
 * Fold the per-PDP measurements into the facts that are genuinely SITE-WIDE.
 *
 * A price note and a gallery layout belong to the theme, not to a product, and
 * so does the heading over the next section. Each is emitted only when a strict
 * MAJORITY of the pages that reported it reported the same value — never on the
 * strength of one page, which is exactly the leak this change exists to remove.
 *
 * Majority rather than unanimity, because the minority is usually a timing
 * artefact rather than a real difference. MEASURED on moxiebeauty.in: 6 of 8
 * PDPs report "Upgrade your routine" and 2 report "Benefits", because the
 * accordion section that carries the real heading had not painted yet on those
 * two runs. Under unanimity the site would emit no heading at all and the
 * related rail would vanish from a page that has one. Products whose OWN
 * measurement disagrees keep their own value: buildSiteConfig writes a
 * per-product override whenever the measured field differs from the fold.
 *
 * @param {Record<string, object>} pages measureProductPages().pages
 * @returns {{content?: {priceNote?: string, galleryLayout?: string}, relatedTitle?: string}}
 */
export function foldPdpSiteFacts(pages) {
  const measured = Object.values(pages ?? {});
  const dominant = (field) => {
    const values = measured.map((m) => m?.[field]).filter((v) => v != null && v !== "");
    if (!values.length) return undefined;
    const counts = new Map();
    for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
    let best;
    let bestCount = 0;
    let tied = false;
    for (const [value, count] of counts) {
      if (count > bestCount) { best = value; bestCount = count; tied = false; }
      else if (count === bestCount) tied = true;
    }
    // Strict majority, and never a tie: a 4/4 split is two conventions, i.e.
    // no convention.
    return !tied && bestCount * 2 > values.length ? best : undefined;
  };
  const content = {};
  const priceNote = dominant("priceNote");
  if (priceNote) content.priceNote = priceNote;
  const galleryLayout = dominant("galleryLayout");
  if (galleryLayout) content.galleryLayout = galleryLayout;
  const relatedTitle = dominant("relatedTitle");
  return {
    ...(Object.keys(content).length ? { content } : {}),
    ...(relatedTitle ? { relatedTitle } : {}),
  };
}

// ---------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------

/**
 * Fetch a storefront and turn it into a SiteConfig + mock orders payload.
 *
 * @param {string} rawUrl  anything the user pasted; reduced to its origin
 * @param {object} [opts]
 *   slug            explicit slug (slugified); default defaultSlugForHost(final host)
 *   mode            "remote" (default, sub-minute, no downloads) | "download"
 *   signal          AbortSignal capping total wall time
 *   timeoutMs       per-request timeout (default FETCH_TIMEOUT_MS)
 *   localAssetBase  base URL the CLI serves downloaded assets from
 *   onAssets        ({ assetManifest, localSvgs, slug }) => Promise<Map<rel,{ok}>>
 *                   "download" mode only: the caller writes the files and
 *                   reports what landed, so failed assets fall back to remote.
 *   measure         false skips the measure_render stage entirely (the clone
 *                   then behaves exactly as it did before the stage existed)
 *   measureViewport / measureHydrateMs / measureBudgetMs
 *                   overrides for MEASURE_VIEWPORT / _HYDRATE_MS / _BUDGET_MS
 *   browser         a lease from openMeasureBrowser(), owned and closed by the
 *                   CALLER. Both measure stages then share the caller's one
 *                   Chromium — which is what makes a multi-URL pre-warm run pay
 *                   for a single launch instead of 2N. Omitted, this function
 *                   opens its own lease and closes it in a finally.
 *   onStage         ({ phase, label, state, ms?, meta? }) => void
 *                   Optional progress tap, fired as each phase STARTS and
 *                   COMPLETES. See the stage contract below. Purely additive:
 *                   with no onStage the clone behaves exactly as before, and a
 *                   throwing onStage can never fail a clone.
 * @returns {Promise<{config, mockJson, assetManifest, localSvgs, report}>}
 * @throws {CloneError} BAD_URL | FETCH_FAILED | TIMEOUT
 */
/**
 * ---------------------------------------------------------------------------
 * STAGE CONTRACT (what an onStage consumer — e.g. a voice narrator — may rely
 * on). Every phase fires exactly one `start` and exactly one `done`, even when
 * the phase throws (a failed phase reports `state:"done"` with
 * `meta.ok === false` plus `meta.reason`; the clone then rejects). `state` is a
 * closed set: "start" | "done".
 *
 * `phase` is derived mechanically from the timed() label (lowercase, non
 * alphanumerics collapsed to "_") so the ids cannot drift away from the
 * measurements in report.timings.
 *
 *   phase                 always?  meta on done
 *   browser_launch        yes*     { ok } or { ok:false, reason }
 *   fetch_homepage        yes      { status, finalUrl, redirected }
 *   detect_platform       yes      { platform }
 *   fetch_stylesheet      yes      { stylesheets, cssBytes }
 *   extract_brand         yes      { brandName, primaryColor, primarySource,
 *                                    sourceFont, renderFont, navItems, hasHero }
 *   ai_enrichment         yes      { applied, fields[], reason }
 *   fetch_products        yes      { productCount, source?, reason? }
 *   measure_render        yes*     { ok, surface, ink, accent, logoPosition,
 *                                    navMode, announcement, webfont }
 *                                  or { ok:false, reason, detail? }
 *   measure_pdps          no       { ok, requested, measured, reason? }
 *   probe_products_json   no       { productCount, source?, reason? }
 *   download_assets       no       { requested, ok, failed }
 *   build_config          yes      { slug, brandName, productCount, degraded,
 *                                    measured, productsWithContent,
 *                                    pdpsMeasured }
 *
 * Ordering notes a narrator MUST respect:
 *  - `browser_launch` (*) is the FIRST phase and `start`s before
 *    `fetch_homepage`, because the launch needs nothing but a filesystem. It is
 *    emitted whenever the clone measures anything (i.e. not under
 *    `measure: false`), including when the caller supplied its own lease — in
 *    which case an already-warm browser makes it a near-zero phase, which is
 *    the point. Like the measure phases it is allowed to fail: `ok:false` here
 *    means both measure stages will fall back to static extraction.
 *  - `measure_pdps` `start`s only once `fetch_products` has `done`, and then
 *    runs CONCURRENTLY with `measure_render` and `ai_enrichment`. It is skipped
 *    entirely under `measure: false`, `measurePdpMax: 0`, or when the catalogue
 *    yielded no addressable product pages. Like `measure_render` it may report
 *    `ok:false` and the clone CONTINUES — a partial set of measured pages is
 *    kept, and unmeasured products simply carry no measured PDP facts.
 *  - `measure_render` `start`s immediately after `detect_platform` and runs
 *    CONCURRENTLY with everything after it — `fetch_stylesheet`,
 *    `extract_brand`, `ai_enrichment`, `fetch_products`. It is the only phase
 *    whose `start` is not adjacent to its `done`, and any of those four may
 *    `done` inside it. Do not read the stream as a sequence.
 *  - `ai_enrichment` and `fetch_products` likewise run CONCURRENTLY with each
 *    other; either may `done` first.
 *  - `measure_render` (*) is emitted on every clone EXCEPT one the caller
 *    opted out of with `measure: false`.
 *  - `measure_render` reports `state:"done"` with `meta.ok === false` on
 *    failure and the clone CONTINUES (unlike the other phases, where
 *    `ok:false` precedes a rejection). It is the one phase that is allowed to
 *    fail: a clone must never die because a browser did.
 *  - `probe_products_json` fires only when the primary catalogue path returned
 *    nothing on a non-Shopify platform.
 *  - `download_assets` fires only in mode:"download" with an onAssets hook.
 *  - `detect_platform` is emitted but deliberately NOT pushed into
 *    report.timings — adding a timing entry would change existing output.
 * ---------------------------------------------------------------------------
 */
export async function cloneStorefront(rawUrl, opts = {}) {
  // The browser's ONE owner, decided here and nowhere else. A caller that
  // passed a lease keeps it (a pre-warm run reuses it across every brand); a
  // caller that did not gets one for the duration of this clone and we close it
  // in the finally below, on every path including a throw from the very first
  // fetch. Under `measure: false` no browser is ever opened.
  const ownLease = opts.measure === false || opts.browser ? null : openMeasureBrowser();
  // Start the launch NOW: it depends on nothing, and MEASURED on mamaearth.in
  // the homepage fetch alone is 3.3-4.4s, which is more than enough to hide it.
  ownLease?.prewarm();
  try {
    return await runClonePipeline(rawUrl, opts, opts.browser ?? ownLease);
  } finally {
    await ownLease?.close();
  }
}

/** The pipeline itself. Split from cloneStorefront only so the browser lease has
 *  an unambiguous owner and a single `finally`, rather than one buried 500 lines
 *  down inside the stage graph. */
async function runClonePipeline(rawUrl, opts, browserLease) {
  const {
    slug: slugOverride,
    mode = "remote",
    signal,
    timeoutMs = FETCH_TIMEOUT_MS,
    localAssetBase = DEFAULT_LOCAL_ASSET_BASE,
    onAssets,
    onStage,
    // measure_render knobs. Defaults are the spec's ground-truth conditions;
    // they exist as options so a caller can tighten the cap (or a test can
    // force the fallback path) without editing the constants.
    measure = true,
    measureViewport = MEASURE_VIEWPORT,
    measureHydrateMs = MEASURE_HYDRATE_MS,
    measureBudgetMs = MEASURE_BUDGET_MS,
    // measure_pdps knobs. `measurePdpMax: 0` turns the pass off; products then
    // keep the catalogue-derived description/thumbnails and lose only the
    // theme-level facts, which is the honest degradation.
    measurePdpMax = MEASURE_PDP_MAX,
    measurePdpConcurrency = MEASURE_PDP_CONCURRENCY,
    measurePdpHydrateMs = MEASURE_PDP_HYDRATE_MS,
    measurePdpBudgetMs = MEASURE_PDP_BUDGET_MS,
  } = opts;

  const t0 = performance.now();
  const timings = [];
  const warnings = [];

  // --- stage emission -------------------------------------------------------
  // One place, wrapping timed(), rather than onStage calls sprinkled through
  // the pipeline: the stages a caller sees are then the same events that get
  // measured, and cannot silently diverge from report.timings.
  const stageSink = typeof onStage === "function" ? onStage : null;
  const emit = (event) => {
    if (!stageSink) return;
    try {
      stageSink(event);
    } catch {
      // A progress listener is a spectator. It must never fail a clone.
    }
  };
  /** "fetch products" -> "fetch_products". Derived, so ids track the labels. */
  const phaseId = (label) =>
    String(label).trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  /** A failed phase still reports `done` — the phase boundary is real either
   *  way — but says so. `reason` is the machine-ish label (CloneError code, or
   *  the undici errno hiding in err.cause) and `detail` the raw sentence. */
  const failMeta = (err) => {
    const code = err?.code ?? err?.cause?.code;
    const detail = String(err?.message ?? err ?? "").slice(0, 200);
    return {
      ok: false,
      reason: String(code || err?.name || detail || "failed"),
      ...(detail ? { detail } : {}),
    };
  };
  const safeMeta = (metaOf, value) => {
    if (typeof metaOf !== "function") return undefined;
    try {
      return metaOf(value);
    } catch {
      return undefined; // never let meta derivation break the clone
    }
  };

  const timed = async (label, fn, metaOf) => {
    const start = performance.now();
    const phase = stageSink ? phaseId(label) : "";
    if (stageSink) emit({ phase, label, state: "start" });
    let value;
    let error;
    try {
      value = await fn();
      return value;
    } catch (err) {
      error = err ?? new Error("failed");
      throw err;
    } finally {
      const ms = Math.round(performance.now() - start);
      timings.push({ label, ms });
      if (stageSink) {
        const meta = error ? failMeta(error) : safeMeta(metaOf, value);
        emit({ phase, label, state: "done", ms, ...(meta ? { meta } : {}) });
      }
    }
  };

  /** Announce a synchronous phase. Unlike timed() this does NOT touch
   *  `timings` — the existing report must stay byte-identical — so it is only
   *  for work that was never measured before. */
  const staged = (label, fn, metaOf) => {
    if (!stageSink) return fn();
    const phase = phaseId(label);
    emit({ phase, label, state: "start" });
    const start = performance.now();
    let value;
    let error;
    try {
      value = fn();
      return value;
    } catch (err) {
      error = err ?? new Error("failed");
      throw err;
    } finally {
      const ms = Math.round(performance.now() - start);
      const meta = error ? failMeta(error) : safeMeta(metaOf, value);
      emit({ phase, label, state: "done", ms, ...(meta ? { meta } : {}) });
    }
  };

  /** Shared by fetch_products and its products.json probe. */
  const catalogueMeta = (r) => ({
    productCount: (r?.products ?? []).length,
    ...(r?.source ? { source: r.source } : {}),
    ...(r?.reason ? { reason: r.reason } : {}),
  });

  const target = normaliseTargetUrl(rawUrl);

  // ---- browser launch (concurrent with EVERYTHING below) -------------------
  // Deliberately the first phase and deliberately not awaited here: Chromium's
  // launch needs no network and no HTML. MEASURED on mamaearth.in over four
  // paired fresh-process runs, the launch always completed before the 3.4-5.7s
  // homepage fetch did, so it never delays the pipeline — though see
  // openMeasureBrowser for why that is a wash rather than a saving on a single
  // clone. Both measure stages then await THIS promise instead of launching
  // their own browser, which is the change that actually pays.
  //
  // A failed launch is not a failed clone (same contract as measure_render), so
  // the failure resolves to null and each stage falls back — to a self-launch
  // first, and to static extraction if that fails too.
  const browserPromise =
    browserLease === null || browserLease === undefined
      ? Promise.resolve(null)
      : timed(
          "browser launch",
          async () => browserLease.browser(),
          () => ({ ok: true }),
        ).catch((err) => {
          warnings.push(
            `Headless browser unavailable (${String(err?.message ?? err).slice(0, 120)}) — ` +
              `the measure stages will retry once and then fall back to static extraction.`,
          );
          return null;
        });

  // ---- fetch homepage ------------------------------------------------------
  let html, finalUrl;
  try {
    const res = await timed(
      "fetch homepage",
      async () => {
        const r = await fetchGuarded(target.url, { timeout: timeoutMs, signal });
        if (!r.ok) throw new CloneError(`HTTP ${r.status}`, "FETCH_FAILED");
        return r;
      },
      (r) => ({ status: r.status, finalUrl: r.url, redirected: r.url !== target.url }),
    );
    finalUrl = res.url;
    html = await res.text();
  } catch (err) {
    if (err instanceof CloneError) throw err;
    const aborted = err?.name === "TimeoutError" || err?.name === "AbortError";
    // undici's bare "fetch failed" hides the reason a storefront refused us
    // (pilgrim.in resets the TLS handshake on every attempt, retry included).
    const detail = err?.cause?.code || err?.cause?.message;
    const message = detail && !String(err?.message).includes(String(detail))
      ? `${err.message} (${detail})`
      : (err?.message || String(err));
    throw new CloneError(message, aborted ? "TIMEOUT" : "FETCH_FAILED", { cause: err });
  }

  const origin = new URL(finalUrl).origin;
  const hostname = new URL(finalUrl).hostname;
  const sourceHost = hostname.replace(/^www\./, "");
  const slug = slugOverride ? slugify(slugOverride) : defaultSlugForHost(hostname);

  // ---- detect platform -----------------------------------------------------
  const platform = staged("detect platform", () => detectPlatform(html), (p) => ({ platform: p }));

  // ---- measure the RENDERED page (concurrent with EVERYTHING below) --------
  // The whole reason this pipeline stopped painting moxiebeauty blue: static
  // CSS text said #334fb4, the painted page says #ebfc68 / #fffbe3 / #1c1c1c.
  //
  // Started HERE, the moment finalUrl is known, rather than next to the AI pass
  // that consumes its result: the measurement needs nothing but the URL, and
  // MEASURED on a slow moxiebeauty fetch the stylesheet stage alone ran 11.2s,
  // which the browser can spend in parallel instead of after. Its ~6s then
  // hides almost entirely behind the fetch/AI/catalogue long poles.
  //
  // Never rejects: measureStorefront resolves { measurement: null, reason } on
  // any failure and the clone carries on with static extraction.
  const measureMeta = (r) =>
    r?.measurement
      ? {
          ok: true,
          surface: r.measurement.roles?.surface,
          ink: r.measurement.roles?.ink,
          accent: r.measurement.roles?.accent,
          logoPosition: r.measurement.chrome?.header?.logoPosition,
          navMode: r.measurement.chrome?.header?.navMode,
          announcement: Boolean(r.measurement.chrome?.announcement),
          webfont: r.measurement.webfont?.family ?? null,
          htmlLang: r.measurement.locale?.htmlLang ?? null,
          currencyCode: r.measurement.locale?.currencyCode ?? null,
          renderedProductCount: r.measurement.renderedProducts?.length ?? 0,
        }
      : { ok: false, reason: r?.reason ?? "unavailable", ...(r?.detail ? { detail: r.detail } : {}) };

  const measurePromise =
    measure === false
      ? Promise.resolve({ measurement: null, reason: "disabled" })
      : timed(
          "measure render",
          async () => {
            // Already resolved by now on any real storefront — the launch ran
            // under the homepage fetch. `null` means the shared launch failed,
            // and measureStorefront then launches (and closes) its own.
            const browser = await browserPromise;
            return measureStorefront(finalUrl, {
              signal,
              viewport: measureViewport,
              hydrateMs: measureHydrateMs,
              budgetMs: measureBudgetMs,
              ...(browser ? { browser } : {}),
            });
          },
          measureMeta,
        )
          // Belt and braces. measureStorefront cannot reject, so this cannot
          // fire today — but this promise is created long before it is awaited,
          // and a rejection in that window would surface as an unhandled
          // rejection (or worse, a crashed dev server) rather than as the
          // fallback the contract promises.
          .catch((err) => ({
            measurement: null,
            reason: String(err?.name || err?.message || "measure_failed").slice(0, 120),
          }));


  // ---- brand inputs (stylesheets) -----------------------------------------
  // The site's OWN theme CSS, not whichever <link> happens to come first: on
  // chumbak the first two stylesheets are pickrr's and Judge.me's, so every
  // colour and font used to be read out of a third-party widget. Take the top
  // few ranked first-party sheets (theme.css + custom.css, etc.) in parallel.
  const cssUrls = rankStylesheetUrls(html, finalUrl).slice(0, 3);
  const cssText = await timed(
    "fetch stylesheet",
    async () => {
      const parts = await Promise.all(
        cssUrls.map(async (u) => {
          try {
            const r = await fetchGuarded(u, { timeout: timeoutMs, headers: { accept: "text/css,*/*" }, signal });
            return r.ok ? await r.text() : "";
          } catch {
            return "";
          }
        }),
      );
      return parts.join("\n");
    },
    (text) => ({ stylesheets: cssUrls.length, cssBytes: text.length }),
  );

  // ---- extract brand -------------------------------------------------------
  // Brand first now: its nav supplies the collection handles that decide WHICH
  // products get pulled.
  const brand = await timed(
    "extract brand",
    async () => extractBrand(html, { finalUrl, hostname, cssText }),
    (b) => ({
      brandName: b?.name?.display,
      primaryColor: b?.primary?.color,
      primarySource: b?.primary?.source,
      sourceFont: b?.sourceFont,
      renderFont: b?.renderFont,
      navItems: b?.nav?.items?.length ?? 0,
      hasHero: Boolean(b?.heroSrc),
    }),
  );

  // ---- AI enrichment ------------------------------------------------------
  // Everything above is a heuristic, and heuristics lose on the JUDGMENT calls:
  // which of two dozen CSS vars is the brand's colour (three of four audited
  // Shopify sites had only review-app vars to choose from), which of ~200 <img>
  // tags is the hero, which anchors are the real top-level nav. A model reading
  // the same evidence decides per-site instead of pattern-matching.
  //
  // Strictly optional and strictly additive: with no gateway key configured
  // this is a no-op and the clone is fully deterministic. It runs CONCURRENTLY
  // with the catalogue fetch — measured gateway latency swings 2-8s, the
  // clone's long pole, so serializing it (as this originally did, to let a
  // corrected nav improve the collection handles) bought a marginal nav win at
  // the price of doubling the clone time. The handles now come from the
  // deterministic nav, which the fidelity pass made good enough for that job.
  // Every returned field has already been validated against the
  // candidates we supplied — the model can only ever re-rank our own evidence,
  // never introduce a value (the HTML is a stranger's, so an invented <img src>
  // would be a prompt-injection foothold).
  const aiPromise = timed(
    "ai enrichment",
    async () =>
      enrichExtraction(buildAiCandidates(html, brand, { hostname, platform, cssText }), { signal }),
    (ai) => ({
      applied: Boolean(ai?.applied),
      // The field names the model was allowed to change — the honest answer to
      // "what did the AI actually do", not a claim that it ran.
      fields: Object.keys(ai?.patch ?? {}).filter((k) => k !== "confidence" && k !== "rationale"),
      ...(ai?.reason ? { reason: ai.reason } : {}),
    }),
  );

  // ---- products (concurrent with the AI pass) ------------------------------
  const navHandles = collectionHandlesFromNav(brand.nav);
  const productPromise = timed(
    "fetch products",
    async () => {
      try {
        if (platform === "shopify") return await fetchShopifyCatalogue(origin, { signal, navHandles });
        if (platform === "woocommerce") return await fetchWooProducts(origin, { signal });
        if (platform === "ldjson") return { products: extractLdJsonProducts(html) };
        return { products: [], reason: "og-only page" };
      } catch (err) {
        return { products: [], reason: err?.message || String(err) };
      }
    },
    catalogueMeta,
  );

  // ---- measure the merchant's PRODUCT pages (concurrent with the rest) -----
  // Chained off the catalogue rather than awaited after it, so the browser's
  // wall-time overlaps measure_render and the AI pass instead of following
  // them. MEASURED on moxiebeauty.in: the pass costs ~7s of browser time but
  // only ~1.5-3s of clone time, because measure_render is spending 6s of its
  // own at the same moment.
  //
  // The candidate list is recomputed with selectProducts (pure) rather than
  // waiting for `selected` below, which is what buys the overlap. A catalogue
  // that only materialises via the later products.json probe therefore gets no
  // rendered PDP facts — it keeps its catalogue-derived description and
  // thumbnails, which is the honest degradation, not a failure.
  const pdpPromise =
    measure === false || measurePdpMax <= 0
      ? Promise.resolve({ pages: {}, reason: "disabled" })
      : productPromise
          .then((r) => {
            const urls = selectProducts(r?.products || [])
              .slice(0, measurePdpMax)
              .map((p) => productPageUrl(p, { origin, platform }))
              .filter(Boolean);
            if (!urls.length) return { pages: {}, reason: "no addressable product pages" };
            return timed(
              "measure pdps",
              async () => {
                // Same shared browser measure_render is using: one Chromium,
                // two contexts, which is what removed the second launch.
                const browser = await browserPromise;
                return measureProductPages(urls, {
                  signal,
                  viewport: measureViewport,
                  hydrateMs: measurePdpHydrateMs,
                  budgetMs: measurePdpBudgetMs,
                  concurrency: measurePdpConcurrency,
                  ...(browser ? { browser } : {}),
                });
              },
              (out) => ({
                ok: Object.keys(out?.pages ?? {}).length > 0,
                requested: urls.length,
                measured: Object.keys(out?.pages ?? {}).length,
                ...(out?.reason ? { reason: out.reason } : {}),
              }),
            );
          })
          // measureProductPages cannot reject, but this promise is created long
          // before it is awaited and a rejection in that window would surface
          // as an unhandled rejection rather than as the fallback.
          .catch((err) => ({
            pages: {},
            reason: String(err?.name || err?.message || "pdp_measure_failed").slice(0, 120),
          }));

  const [ai, productResultInitial, measureOutcome, pdpOutcome] = await Promise.all([
    aiPromise,
    productPromise,
    measurePromise,
    pdpPromise,
  ]);
  let productResult = productResultInitial;

  // MEASURED FACTS WIN. Established before the AI patch is applied so the
  // guards below can consult them: a model re-ranking CSS variables must not
  // overwrite a colour we watched the page paint.
  const measured = measureOutcome?.measurement ?? null;
  if (!measured) {
    warnings.push(
      `Rendered-page measurement unavailable (${measureOutcome?.reason ?? "unknown"}) — ` +
        `colour, chrome and type fall back to static extraction.`,
    );
  }

  // MEASURED HERO WINS, and it is applied to `brand` HERE — before the asset
  // manifest is built — so the downloader, the remote fallback and the aspect
  // all flow from the painted fact through the existing hero path instead of
  // being patched on afterwards.
  //
  // pickHero() scans the static HTML with a regex and on moxiebeauty.in picked
  // the stale founder-story banner ("MoxieBanners_1.jpg") while the page
  // actually paints the current campaign hero. measureRendered resolves the
  // hero AFTER hydration, so it sees what a visitor sees.
  //
  // Only `src` and the rect's w/h are trusted. `rect.x` is deliberately
  // ignored: it is a carousel-slide offset, measured as 1440 on a run where the
  // carousel had advanced. The w/h is the hero's PAINTED box (1440x720 = 2:1),
  // which is what makes the mirror letterbox the same way — the static guess
  // said 2227x950 (2.34:1) and cropped differently.
  const measuredHero = measured?.hero?.src ? measured.hero : null;
  if (measuredHero) {
    brand.heroSrc = measuredHero.src;
    brand.heroSource = "measured (painted hero)";
    const w = Math.round(measuredHero.rect?.w ?? 0);
    const h = Math.round(measuredHero.rect?.h ?? 0);
    if (w > 0 && h > 0) brand.heroAspect = [w, h];
  }

  // The rendered asset wins over a static placeholder/lazy `src`. This also
  // covers <picture>, inline SVG and CSS-background wordmarks resolved by the
  // browser probe. Geometry is painted size, and therefore safer than guessing
  // intrinsic dimensions that an inline mark does not expose.
  if (/^https?:\/\//i.test(measured?.logo?.src || "")) {
    brand.logo = {
      score: 100,
      url: measured.logo.src,
      width: Math.round(measured.logo.rect?.w || brand.logo?.width || 120),
      height: Math.round(measured.logo.rect?.h || brand.logo?.height || 40),
    };
  }

  if (ai.applied) {
    const p = ai.patch;
    if (p.brandName) brand.name = { ...brand.name, display: p.brandName };
    // Measured colour beats the AI's re-ranked CSS variable. Skipped entirely
    // rather than assigned-then-overwritten, so brand.primary.source (and the
    // report) never claims "ai" for a value the measurement decided.
    if (p.primaryColor && !measured?.roles?.ink) {
      brand.primary = { color: p.primaryColor, source: `ai (${brand.primary.source})` };
    }
    // Same rule as primaryColor: a model re-ranking <img> tags in the static
    // HTML must not overwrite the hero we watched the page paint.
    if (p.heroSrc && p.heroSrc !== brand.heroSrc && !measuredHero) {
      brand.heroSrc = p.heroSrc;
      brand.heroSource = "ai-selected banner";
    }
    if (p.navLabels?.length) {
      // Keep each label's existing href where we already had one: the model
      // re-ranks labels, it does not invent destinations.
      const byLabel = new Map(brand.nav.items.map((item) => [item.label.toLowerCase(), item]));
      brand.nav = {
        items: p.navLabels.map((label) => byLabel.get(label.toLowerCase()) ?? { label }),
        source: `ai (${brand.nav.source})`,
      };
    }
    if (p.announcement && brand.announcement) {
      brand.announcement = { ...brand.announcement, text: p.announcement };
    }
  }

  if (!brand.heroSrc) {
    warnings.push(
      `No hero banner found — ${brand.heroSource}. The mirror renders without a hero slide.`,
    );
  }

  // Headless Shopify / Hydrogen storefronts carry no cdn.shopify.com marker, so
  // detectPlatform calls them og-only — but they still answer /products.json.
  // Probe it unconditionally whenever the primary path came up empty.
  if ((productResult.products || []).length === 0 && platform !== "shopify") {
    const probe = await timed(
      "probe products.json",
      async () => {
        try {
          return await fetchShopifyCatalogue(origin, { signal, navHandles });
        } catch (err) {
          return { products: [], reason: err?.message || String(err) };
        }
      },
      catalogueMeta,
    );
    if ((probe.products || []).length > 0) {
      productResult = { ...probe, source: `${probe.source} (unconditional probe)` };
    }
  }


  // Custom/headless sites often have neither a public catalogue endpoint nor
  // JSON-LD, while still painting complete product cards. Prefer those measured
  // facts to fabricated placeholders. Keep the original failure reason in the
  // report only when measurement also found nothing.
  if ((productResult.products || []).length === 0) {
    const renderedProducts = productsFromRenderedMeasurement(measured, origin);
    if (renderedProducts.length > 0) {
      productResult = { products: renderedProducts, source: "rendered product cards" };
    }
  }

  let degraded = false;
  const rawProducts = productResult.products || [];
  let selected = selectProducts(rawProducts);
  if (selected.length === 0) {
    degraded = true;
    warnings.push(`No usable products (${productResult.reason || "none extracted"}) — placeholder mode.`);
    selected = placeholderProducts(brand.name.display, brand.primary.color);
  }
  const orderIds = orderIdsFor(slug, selected.length);
  selected = selected.map((p, i) => ({ ...p, orderId: orderIds[i] }));
  const currencyEvidence = extractCurrencyEvidence(html);
  if (!measured?.locale?.currencyCode && !selected.some((product) => product.currencyCode) && !currencyEvidence) {
    degraded = true;
    warnings.push("Currency could not be verified; checkout remains preview-only until the merchant confirms it.");
  }

  // ---- attach each product's OWN measured PDP facts ------------------------
  // Keyed by the product page URL the pass was given, so a product whose page
  // failed or was never requested simply has no `pdp` — and therefore no
  // measured options or review count. It never inherits another product's.
  const pdpPages = pdpOutcome?.pages ?? {};
  const pdpMeasuredCount = Object.keys(pdpPages).length;
  selected = selected.map((p) => {
    const url = productPageUrl(p, { origin, platform });
    const facts = url ? pdpPages[url] : undefined;
    return facts ? { ...p, pdp: facts } : p;
  });
  const pdpSite = foldPdpSiteFacts(pdpPages);
  if (measure !== false && measurePdpMax > 0 && pdpMeasuredCount === 0) {
    warnings.push(
      `No product page could be measured (${pdpOutcome?.reason ?? "unknown"}) — PDPs render ` +
        `the merchant's own description and gallery without the theme's review count or option rows.`,
    );
  }

  // ---- asset manifest ------------------------------------------------------
  const { assetManifest, localSvgs, logoPath, faviconPath, heroPath, products } =
    buildAssetManifest(brand, selected);

  // ---- let a "download" caller fetch the assets before the config is built,
  //      so anything that failed can fall back to its remote URL -------------
  let assetResults = new Map();
  if (mode === "download" && typeof onAssets === "function") {
    assetResults = await timed(
      "download assets",
      async () => (await onAssets({ assetManifest, localSvgs, slug })) ?? new Map(),
      (results) => {
        let ok = 0;
        let failed = 0;
        for (const r of results?.values?.() ?? []) {
          if (r?.ok === false) failed += 1;
          else ok += 1;
        }
        return { requested: Object.keys(assetManifest ?? {}).length, ok, failed };
      },
    );
  }
  const assetOk = (rel) => assetResults.get(rel)?.ok !== false;

  // ---- config + mock -------------------------------------------------------
  const config = await timed(
    "build config",
    async () =>
      buildSiteConfig({
        slug, sourceHost, brand, products, assetManifest, logoPath, heroPath,
        mode, assetOk, warnings, measured, pdpSite, currencyEvidence,
      }),
    (c) => ({
      slug: c?.slug,
      brandName: c?.brandName,
      productCount: products.length,
      degraded,
      measured: Boolean(measured),
      productsWithContent: (c?.catalogue?.products ?? []).filter((p) => p.content).length,
      pdpsMeasured: pdpMeasuredCount,
    }),
  );

  const branding = buildBranding({
    brand, slug, logoPath, faviconPath, mode, assetOk, localAssetBase,
  });
  const mockJson = buildMockJson({ slug, sourceHost, branding, products });

  const report = {
    // Contract 2 surface
    platform,
    degraded,
    brandName: config.brandName,
    sourceHost,
    productCount: products.length,
    timings,
    warnings,
    ...(target.note ? { note: target.note } : {}),
    // extras the CLI report + the API response want
    slug,
    mode,
    finalUrl,
    htmlBytes: html.length,
    rawProductCount: rawProducts.length,
    productReason: productResult.reason,
    totalMs: Math.round(performance.now() - t0),
    assetResults,
    extraction: {
      brandFullName: brand.name.full,
      logoUrl: brand.logo?.url,
      faviconUrl: brand.favicon,
      sourceFont: brand.sourceFont,
      renderFont: brand.renderFont,
      primaryColor: brand.primary.color,
      primarySource: brand.primary.source,
      surface: brand.surface,
      // What the measure_render stage actually decided, so a caller can see
      // which values in the config are painted facts and which are guesses.
      measured: measured
        ? {
            ok: true,
            roles: measured.roles,
            chromeHeader: measured.chrome?.header,
            announcement: measured.chrome?.announcement
              ? {
                  ...measured.chrome.announcement,
                  messageCount: measured.chrome.announcement.messages?.length ?? 0,
                }
              : null,
            pageBg: measured.chrome?.pageBg ?? null,
            webfont: measured.webfont,
            navLinkCount: measured.nav?.links?.length ?? 0,
            hero: measured.hero?.src ?? null,
          }
        : { ok: false, reason: measureOutcome?.reason ?? "unavailable" },
      // What the measure_pdps stage decided: how many product pages were
      // measured, the site-wide conventions they agreed on, and how many
      // products ended up with content of their own.
      measuredPdps: {
        measured: pdpMeasuredCount,
        productsWithContent: config.catalogue.products.filter((p) => p.content).length,
        siteFacts: pdpSite,
        ...(pdpOutcome?.reason ? { reason: pdpOutcome.reason } : {}),
      },
      announcementSource: brand.announcement.source,
      navSource: brand.nav.source,
      heroSrc: brand.heroSrc,
      heroAspect: brand.heroAspect,
      heroSource: brand.heroSource,
      ogImage: brand.ogImage,
      cssUrls,
      productSource: productResult.source,
      branding,
    },
  };

  return { config, mockJson, assetManifest, localSvgs, report };
}
