import type { BrandTokens } from "@/razorpay-magic/brand";
import type { MirrorProduct, MirrorTokens, SiteConfig } from "./schema";
import { formatCurrencyMinor } from "../../scripts/lib/currency-format.mjs";

/**
 * resolveSite — turns an authored SiteConfig into everything the generic
 * mirror components consume: token defaults filled in, --mirror-* CSS custom
 * properties built, BrandTokens for the Razorpay widgets derived, products
 * indexed by slug. Pure data in, pure data out: a ResolvedSite is still plain
 * serialisable data, so Server Components can pass it (or any slice of it)
 * straight to client components as props.
 */

export interface ResolvedTokens extends MirrorTokens {
  surfaceMuted: string;
  accentSale: string;
  accentSave: string;
  textMuted: string;
  textSubtle: string;
  announcementBg: string;
  footerBg: string;
  footerText: string;
  footerTextMuted: string;
  radius: number;
}

export interface ResolvedSite extends Omit<SiteConfig, "tokens"> {
  tokens: ResolvedTokens;
  // NOTE: `chrome?: MirrorChrome` and `typography.webfont` flow through
  // verbatim from SiteConfig via the spread below — server components read
  // site.chrome / site.typography.webfont directly. Absent means "not
  // measured"; renderers degrade, never invent.
  /** Public path prefix for this site's assets: /sites/<namespace> */
  assetRoot: string;
  /** --mirror-* custom properties, applied inline on the route wrapper. */
  cssVars: Record<string, string>;
  /** Brand identity for the Razorpay widgets (logoUrl is added client-side —
   *  it must be absolute against the page origin, unknowable at build). */
  brand: BrandTokens;
  /** Checkout logo treatment: wordmark when the logo is wider than 2:1. */
  wideLogo: boolean;
  productsBySlug: Record<string, MirrorProduct>;
}

/** #rgb / #rrggbb -> [r, g, b] 0-255, or null when unparseable. */
function parseHex(hex: string): [number, number, number] | null {
  const s = String(hex ?? "").trim().toLowerCase();
  const m3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(s);
  if (m3) return [m3[1], m3[2], m3[3]].map((c) => parseInt(c + c, 16)) as [number, number, number];
  const m6 = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(s);
  if (m6) return [m6[1], m6[2], m6[3]].map((c) => parseInt(c, 16)) as [number, number, number];
  return null;
}

/** [r,g,b] 0-255 -> { h: 0-360, s: 0-1, l: 0-1 }. */
function rgbToHsl([r0, g0, b0]: [number, number, number]): { h: number; s: number; l: number } {
  const r = r0 / 255, g = g0 / 255, b = b0 / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return { h: h < 0 ? h + 360 : h, s, l };
}

/** { h, s, l } -> #rrggbb. */
function hslToHex(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const [r1, g1, b1] =
    hp < 1 ? [c, x, 0] :
    hp < 2 ? [x, c, 0] :
    hp < 3 ? [0, c, x] :
    hp < 4 ? [0, x, c] :
    hp < 5 ? [x, 0, c] : [c, 0, x];
  const m = l - c / 2;
  const to2 = (v: number) =>
    Math.max(0, Math.min(255, Math.round((v + m) * 255))).toString(16).padStart(2, "0");
  return `#${to2(r1)}${to2(g1)}${to2(b1)}`;
}

/**
 * Muted panel ground DERIVED from the measured surface: a small luminance step
 * that keeps the surface's own hue and saturation.
 *
 * The old hardcoded default was `#f4f5f7` — a blue-grey (hue 220). On a cream
 * site like moxiebeauty.in that painted ~770 Kpx of a hue that exists NOWHERE
 * on the real page, which is exactly what the gate's `no-foreign-hue` check is
 * built to catch. Stepping the surface instead means:
 *   - cream `#fffbe3` -> a slightly deeper cream, same hue
 *   - white `#ffffff` -> `#f5f5f5`, a NEUTRAL grey (saturation 0, so hue-free),
 *     the same weight of separation the blue-grey used to give without the hue
 *   - a dark surface steps UP, so the panel stays visible against its ground
 * An explicitly authored `tokens.surfaceMuted` always wins over this.
 */
function deriveSurfaceMuted(surface: string): string {
  const rgb = parseHex(surface);
  // Unparseable surface (a gradient, a var(), a named colour): a neutral grey
  // is the safe answer — never re-introduce a hue the page may not paint.
  if (!rgb) return "#f4f4f4";
  const { h, s, l } = rgbToHsl(rgb);
  // Light grounds go darker, dark grounds go lighter; the step is small enough
  // to read as "the same colour, one notch" at any hue.
  const nextL = l >= 0.5 ? Math.max(0, l - 0.04) : Math.min(1, l + 0.05);
  return hslToHex(h, s, nextL);
}

/**
 * Linear sRGB-channel mix of two colours; ratio is the fg share.
 *
 * Both sides go through parseHex rather than being sliced channel by channel,
 * because slicing a shorthand `#abc` (legal in an authored config, whose token
 * type is a bare string) yields NaN and emits `--mirror-text-muted:#NaNNaNNaN`
 * — an invalid custom property, so every consumer of it loses its colour. When
 * either side is unparseable the honest answer is the unmixed fg: it is the
 * colour the caller was muting, and it is at least a value the browser can use.
 */
function mixHex(fg: string, bg: string, ratio: number): string {
  const from = parseHex(fg);
  const to = parseHex(bg);
  if (!from || !to) return fg;
  const mix = (a: number, b: number) =>
    Math.round(a * ratio + b * (1 - ratio)).toString(16).padStart(2, "0");
  return `#${mix(from[0], to[0])}${mix(from[1], to[1])}${mix(from[2], to[2])}`;
}

export function resolveSite(config: SiteConfig): ResolvedSite {
  const t = config.tokens;
  // Precedence: an explicit human-authored token wins; otherwise DERIVE the
  // muted panel from the measured surface (never a hardcoded blue-grey).
  const surfaceMuted = t.surfaceMuted ?? deriveSurfaceMuted(t.surface);
  const textMuted = t.textMuted ?? mixHex(t.primary, t.surface, 0.6);
  const footerText = t.footerText ?? "#c9ced2";

  const tokens: ResolvedTokens = {
    ...t,
    surfaceMuted,
    accentSale: t.accentSale ?? t.primary,
    accentSave: t.accentSave ?? "#04ae4b",
    textMuted,
    textSubtle: t.textSubtle ?? textMuted,
    // Precedence: an explicit human-authored token wins, then the MEASURED
    // chrome.announcement.bg, then the surface-derived surfaceMuted.
    announcementBg: t.announcementBg ?? config.chrome?.announcement?.bg ?? surfaceMuted,
    footerBg: t.footerBg ?? t.primary,
    footerText,
    footerTextMuted: t.footerTextMuted ?? footerText,
    radius: t.radius ?? 8,
  };

  const cssVars: Record<string, string> = {
    "--mirror-ink": tokens.primary,
    "--mirror-surface": tokens.surface,
    "--mirror-surface-muted": tokens.surfaceMuted,
    // MEASURED brand accent; falls back to primary so var() consumers always
    // resolve. --mirror-surface stays the single surface source of truth;
    // --mirror-page-bg is the explicit measured page ground for renderers
    // that want it (chrome.pageBg when measured, else surface).
    "--mirror-accent": tokens.accent ?? tokens.primary,
    "--mirror-page-bg": config.chrome?.pageBg ?? tokens.surface,
    "--mirror-sale": tokens.accentSale,
    "--mirror-save": tokens.accentSave,
    "--mirror-text-muted": tokens.textMuted,
    "--mirror-text-subtle": tokens.textSubtle,
    "--mirror-announce-bg": tokens.announcementBg,
    "--mirror-footer-bg": tokens.footerBg,
    "--mirror-footer-text": tokens.footerText,
    "--mirror-footer-text-muted": tokens.footerTextMuted,
    "--mirror-radius": `${tokens.radius}px`,
  };

  const brand: BrandTokens = {
    name: config.brandName,
    primaryColor: config.razorpay.checkout.themeColor ?? tokens.primary,
    backgroundColor: tokens.surface,
    fontFamily: config.typography.sourceStack,
    locale: config.razorpay.checkout.locale ?? config.locale,
    ctaLabel: config.razorpay.ctaLabel,
  };

  const wideLogo =
    config.razorpay.checkout.wideLogo ??
    config.header.logoWidth / config.header.logoHeight > 2;

  const productsBySlug: Record<string, MirrorProduct> = {};
  for (const product of config.catalogue.products) productsBySlug[product.slug] = product;

  return {
    ...config,
    tokens,
    assetRoot: `/sites/${config.namespace}`,
    cssVars,
    brand,
    wideLogo,
    productsBySlug,
  };
}

// ---------------------------------------------------------------------------
// Shared helpers — the route strings and money format used to be duplicated
// across four components; they live here exactly once.
// ---------------------------------------------------------------------------

/** Home route of a mirror. */
export function mirrorHref(siteSlug: string): string {
  return `/mirror/${siteSlug}`;
}

/** PDP route of a product within a mirror. */
export function pdpHref(siteSlug: string, productSlug: string): string {
  return `/mirror/${siteSlug}/products/${productSlug}`;
}

/** True for an asset reference that is already a fully-qualified http(s) URL. */
function isAbsoluteAsset(path: string): boolean {
  return /^https?:\/\//i.test(path);
}

/**
 * True for an asset reference that names its own transport and therefore has no
 * file under assetRoot: http(s), protocol-relative `//cdn/…`, and inline forms
 * like `data:` and `blob:`.
 *
 * Broader than isAbsoluteAsset on purpose, and NOT a substitute for it — this
 * one answers "could a local file exist for this?", which is a different
 * question from assetUrl's "should I prefix assetRoot?". A scraped storefront
 * really does yield `data:,` and `data:image/gif;base64,…` placeholders for
 * lazy-loaded images (example.com's capture holds a bare `data:,`), and
 * treating one as a relative path made every cache lookup for that site fail
 * an existence check it could never pass, so it re-cloned on every request.
 */
function isSelfContainedAsset(path: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path);
}

/**
 * The assetRoot-relative asset paths a render of this config will actually
 * request, most load-bearing first.
 *
 * Self-contained references are excluded, because nothing LOCAL can be missing
 * about them: a runtime clone keeps the source CDN's absolute URLs (see
 * assetUrl below), so for those sites this list is empty and a caller's
 * existence check costs zero syscalls. Authored/downloaded sites —
 * boat-lifestyle, mamaearth — are the case that matters: their bytes live under
 * public/sites/<namespace> and CAN be cleaned up independently of the config,
 * leaving something that parses perfectly and renders as a page of broken
 * images.
 *
 * Order is deliberate. Logo first, then hero, then the catalogue, then PDP
 * detail: a caller that probes only a prefix of this list still checks the
 * assets a viewer notices first. Deduped, because a hero image reused as a
 * product shot must not cost two checks.
 */
export function localAssetPaths(config: SiteConfig): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | undefined) => {
    const path = String(value ?? "").trim();
    if (!path || isSelfContainedAsset(path) || seen.has(path)) return;
    seen.add(path);
    out.push(path);
  };

  add(config.header.logo);
  for (const slide of config.hero?.slides ?? []) add(slide.src);
  for (const product of config.catalogue.products) add(product.image);
  for (const thumbnail of config.pdp.content?.thumbnails ?? []) add(thumbnail);
  for (const product of config.catalogue.products) {
    for (const image of product.gallery ?? []) add(image);
    for (const thumbnail of product.content?.thumbnails ?? []) add(thumbnail);
  }
  return out;
}

/**
 * Public URL of a site asset.
 *
 * Two shapes coexist and both must work:
 *  - authored/downloaded sites (boat-lifestyle) declare a path relative to
 *    assetRoot, e.g. "products/airdopes.png" -> "/sites/boat-lifestyle/products/…"
 *  - runtime-cloned sites keep the source CDN's ABSOLUTE URL, because nothing
 *    downloaded the bytes. Those pass through untouched — prefixing assetRoot
 *    would produce "/sites/foo/https://cdn…" and 404 every image.
 */
export function assetUrl(site: Pick<ResolvedSite, "assetRoot">, path: string): string {
  return isAbsoluteAsset(path) ? path : `${site.assetRoot}/${path}`;
}

/**
 * Absolute URL of a site asset, for consumers that render on a DIFFERENT origin
 * than the mirror — the Razorpay checkout/sidecart widgets, whose iframes live
 * on the checkout origin where a root-relative path 404s.
 *
 * Callers must NOT hand-build `origin + assetRoot + path`: that double-prefixes
 * a remote CDN URL on a runtime-cloned site.
 */
export function absoluteAssetUrl(
  site: Pick<ResolvedSite, "assetRoot">,
  path: string,
  origin: string,
): string {
  return isAbsoluteAsset(path) ? path : `${origin}${assetUrl(site, path)}`;
}

/** Whole-unit money in the site's own currency and number locale. */
export function formatMoney(site: Pick<ResolvedSite, "currency">, paise: number): string {
  return formatCurrencyMinor(site.currency, paise);
}
