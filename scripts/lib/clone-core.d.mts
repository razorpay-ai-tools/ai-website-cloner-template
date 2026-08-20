/**
 * Hand-written declarations for clone-core.mjs.
 *
 * The implementation is plain .mjs (the installed Node is v22 — no TS
 * type-stripping) and lives outside tsconfig's `include`, so TypeScript would
 * otherwise see `any`. The clone API route
 * (src/app/api/mirrors/clone/route.ts) is TypeScript and needs the real shapes,
 * above all that `config` really is a SiteConfig before it reaches
 * putRuntimeSite().
 *
 * Keep this file in sync by hand when the core's exported API changes.
 */

import type { SiteConfig } from "../../src/mirrors/schema";

export type CloneMode = "remote" | "download";
export type ClonePlatform = "shopify" | "woocommerce" | "ldjson" | "og-only";
export type CloneErrorCode = "BAD_URL" | "FETCH_FAILED" | "TIMEOUT";

export declare const FETCH_TIMEOUT_MS: number;
export declare const ASSET_TIMEOUT_MS: number;
export declare const ASSET_CONCURRENCY: number;
export declare const MAX_PRODUCTS: number;
export declare const MIRROR_FONTS: string[];
export declare const DEFAULT_LOCAL_ASSET_BASE: string;

/** Thrown by the core instead of exiting. Map `code` to an HTTP status:
 *  BAD_URL → 400, FETCH_FAILED → 502, TIMEOUT → 504. */
export declare class CloneError extends Error {
  constructor(message: string, code: CloneErrorCode, options?: ErrorOptions);
  code: CloneErrorCode;
}

export interface NormalisedTarget {
  /** `${origin}/` — always the storefront root. */
  url: string;
  origin: string;
  /** Hostname as pasted (may still carry `www.`). */
  host: string;
  /** The pasted link with a scheme forced on. */
  input: string;
  /** True when a path/query/hash was discarded to get to the origin. */
  reduced: boolean;
  /** Human-readable explanation, present only when `reduced`. */
  note?: string;
}

/** Reduce anything a merchant pasted to the storefront origin.
 *  @throws {CloneError} code "BAD_URL" */
export declare function normaliseTargetUrl(input: string): NormalisedTarget;

export interface CloneTiming {
  label: string;
  ms: number;
}

export interface CloneBranding {
  name: string;
  /** Always absolute — the checkout iframe renders on another origin. */
  logoUrl: string;
}

/** Contract 4 payload: mock-api/mirrors/<slug>.json */
export interface MockOrdersJson {
  site: string;
  sourceHost: string;
  branding?: CloneBranding;
  orders: Record<string, { name: string; price: number; image_url: string }>;
}

export interface CloneAssetResult {
  ok: boolean;
  bytes?: number;
  error?: string;
  generated?: boolean;
}

export interface CloneReport {
  platform: ClonePlatform;
  degraded: boolean;
  brandName: string;
  sourceHost: string;
  productCount: number;
  timings: CloneTiming[];
  warnings: string[];
  /** Set when the pasted link was reduced to its origin. */
  note?: string;
  slug: string;
  mode: CloneMode;
  /** Post-redirect URL actually fetched. */
  finalUrl: string;
  htmlBytes: number;
  rawProductCount: number;
  /** Why product extraction came up empty, when it did. */
  productReason?: string;
  totalMs: number;
  assetResults: Map<string, CloneAssetResult>;
  extraction: {
    brandFullName: string;
    logoUrl?: string;
    faviconUrl?: string;
    sourceFont?: string;
    renderFont: string;
    primaryColor: string;
    primarySource: string;
    surface: string;
    announcementSource: string;
    navSource: string;
    heroSrc?: string;
    heroAspect: number[];
    /** Where the hero came from, or why there isn't one. */
    heroSource?: string;
    /** Raw og:image, even when rejected as the hero. */
    ogImage?: string;
    /** First-party stylesheets actually fetched, best-ranked first. */
    cssUrls?: string[];
    /** Which products.json answered: "collection best-sellers", "products.json"… */
    productSource?: string;
    branding?: CloneBranding;
  };
}

export interface CloneResult {
  /** In "remote" mode every image field is an absolute remote CDN URL. */
  config: SiteConfig;
  mockJson: MockOrdersJson;
  /** rel path under assetRoot → remote source URL. */
  assetManifest: Record<string, string>;
  /** rel path → generated placeholder SVG source (degraded catalogues only). */
  localSvgs: Record<string, string>;
  report: CloneReport;
}

export interface CloneOptions {
  /** Explicit slug; slugified. Default: defaultSlugForHost(final host). */
  slug?: string;
  /** "remote" (default): no downloads, absolute CDN URLs — the sub-minute path.
   *  "download": rel asset paths, with an onAssets hook doing the fetching. */
  mode?: CloneMode;
  /** Caps total wall time across every request the clone makes. */
  signal?: AbortSignal;
  /** Per-request timeout. Default FETCH_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Base URL the CLI serves downloaded assets from, for the mock's absolute
   *  branding logo URL. Default DEFAULT_LOCAL_ASSET_BASE. */
  localAssetBase?: string;
  /** "download" mode only. Called after the manifest is built and before the
   *  config, so failed assets can fall back to their remote URLs. */
  onAssets?: (ctx: {
    assetManifest: Record<string, string>;
    localSvgs: Record<string, string>;
    slug: string;
  }) => Promise<Map<string, CloneAssetResult> | undefined>;
}

/** Fetch a storefront and build its SiteConfig + mock orders payload.
 *  Performs no fs writes, never exits, never logs.
 *  @throws {CloneError} BAD_URL | FETCH_FAILED | TIMEOUT */
export declare function cloneStorefront(rawUrl: string, opts?: CloneOptions): Promise<CloneResult>;

/** The one fs-touching export, for the CLI path. Downloads a manifest into
 *  destRoot with a bounded worker pool; never throws for a single failure. */
export declare function downloadAssets(
  manifest: Record<string, string>,
  destRoot: string,
  opts?: { signal?: AbortSignal; concurrency?: number; timeout?: number },
): Promise<Map<string, CloneAssetResult>>;

// --- helpers the callers reuse ---------------------------------------------

export declare function fetchGuarded(
  url: string,
  opts?: { timeout?: number; headers?: Record<string, string>; signal?: AbortSignal },
): Promise<Response>;

export declare function slugify(s: string): string;
export declare function defaultSlugForHost(hostname: string): string;
export declare function camelIdent(slug: string): string;
export declare function hashStr(s: string): number;
export declare function stripTags(html: string): string;
export declare function decodeEntities(s: string): string;
export declare function absUrl(href: string, base: string): string | undefined;
export declare function extFromUrl(url: string, fallback: string): string;
export declare function shopifySize(url: string, width: number): string;
/** http: → https: for an asset on the page's own host or an https-only CDN.
 *  Shopify writes og:image with a literal http scheme even on https stores. */
export declare function upgradeScheme(url: string, pageUrl?: string): string;
export declare function upgradeScheme(url: undefined, pageUrl?: string): undefined;
export declare function roundToNiceRupees(paise: number): number;

export declare function normalizeHex(raw: string | undefined): string | undefined;
export declare function hexToHsl(hex: string): { s: number; l: number };
export declare function isNearWhiteOrBlack(hex: string): boolean;
export declare function isSaturatedOrDark(hex: string): boolean;

export declare function getMeta(html: string, key: string): string | undefined;
export declare function getTitleTag(html: string): string | undefined;
export declare function getLinkHref(html: string, relPattern: string): string | undefined;
export declare function findAllImgTags(html: string): string[];
export declare function findAllLinkTags(html: string): string[];
/** Attribute value, quoted or bare (minified SPA shells omit quotes). */
export declare function attrOf(tag: string, name: string): string | undefined;
/** Largest NUMERIC value of a repeated dimension attribute; 0 when absent.
 *  Themes emit `width="100%" … width="1080"` and a first-match parse gets 100. */
export declare function dimAttr(tag: string, name: string): number;
export declare function pickLogo(
  html: string,
  baseUrl: string,
): { score: number; url?: string; width?: number; height?: number } | null;
export declare function pickFavicon(html: string, baseUrl: string): string | undefined;

/** Is this URL usable as a hero banner (not chrome, and an actual image file)? */
export declare function isPlausibleHeroUrl(url: string | undefined): boolean;

/** The real hero banner from the served markup: a wide (>= 1000px),
 *  banner-shaped (aspect 1.8–6.5) <img>, preferring slideshow ancestors.
 *  Used BEFORE the og:image fallback, which is a share card rather than a
 *  banner (logo, WhatsApp thumbnail, or even an HTML document). */
export declare function pickHero(
  html: string,
  baseUrl: string,
): { url: string; width: number; height: number; inSlideshow: boolean } | undefined;

export declare function extractInlineCss(html: string): string;
/** First-party stylesheets, best first: the merchant's own theme asset ahead of
 *  Shopify app-extension CSS. Taking the literally-first <link> read colours and
 *  fonts out of a review widget on several measured storefronts. */
export declare function rankStylesheetUrls(html: string, baseUrl: string): string[];
export declare function firstStylesheetUrl(html: string, baseUrl: string): string | undefined;
/** @param html optional; consulted only as a last resort, for the Google-Fonts
 *  <link> on an SPA shell that ships no first-party CSS. */
export declare function extractFontFamily(cssText: string, html?: string): string | undefined;
export declare function matchMirrorFont(sourceFamily: string | undefined): string;
/** True for custom properties owned by third-party apps (reviews, search, chat)
 *  rather than the merchant's theme. */
export declare function isAppVarName(name: string): boolean;
export declare function extractPrimaryColor(
  cssText: string,
  html: string,
): { color: string; source: string };
export declare function extractAnnouncement(html: string): { text: string; source: string };

export interface HeaderRegion {
  /** Slice of the document believed to contain the site navigation. */
  text: string;
  /** Offset of that slice within the original html. */
  at: number;
}
/** Candidate nav scopes, most likely first, ending with the whole document. */
export declare function headerRegions(html: string): HeaderRegion[];
export declare function headerRegion(html: string): HeaderRegion;

export interface ExtractedNav {
  items: Array<{ label: string; href: string }>;
  source: string;
}
export declare function extractNav(html: string, baseUrl: string): ExtractedNav;
/** Collection handles implied by the extracted nav, for merchandised product
 *  probing. */
export declare function collectionHandlesFromNav(nav: ExtractedNav | undefined): string[];

/** Readable brand name recovered from the hostname, using the page title to
 *  restore word boundaries (thesouledstore → "The Souled Store"). */
export declare function brandNameFromHost(hostname: string, html: string): string;
export declare function extractBrandName(
  html: string,
  hostname: string,
): { full: string; display: string };

export declare function detectPlatform(html: string): ClonePlatform;
export declare function paiseFromRupeeString(s: unknown): number | undefined;

/** A product as extracted, before it becomes a MirrorProduct. */
export interface RawProduct {
  slug: string;
  title: string;
  pricePaise?: number;
  mrpPaise?: number;
  image?: string;
  imageRel?: string;
  placeholderSvg?: string;
  available?: boolean;
  rating?: number;
  feature: string;
  orderId?: string;
}

export declare function fetchShopifyProducts(
  origin: string,
  /** `collection`: request /collections/<handle>/products.json instead of the
   *  whole catalogue. */
  opts?: { signal?: AbortSignal; collection?: string },
): Promise<{ products: RawProduct[]; reason?: string }>;

/** The best 8 products a Shopify store has to show rather than the first 8 it
 *  created: probes the merchandised collections (bestsellers, frontpage, the
 *  site's own nav handles) in parallel, keeping the bare catalogue as fallback.
 *  `source` names whichever endpoint answered. */
export declare function fetchShopifyCatalogue(
  origin: string,
  opts?: { signal?: AbortSignal; navHandles?: string[] },
): Promise<{ products: RawProduct[]; reason?: string; source?: string }>;
export declare function fetchWooProducts(
  origin: string,
  opts?: { signal?: AbortSignal },
): Promise<{ products: RawProduct[]; reason?: string }>;
export declare function extractLdJsonProducts(html: string): RawProduct[];
export declare function selectProducts(all: RawProduct[]): RawProduct[];
export declare function placeholderProducts(
  brandDisplay: string,
  primaryColor: string,
): RawProduct[];
export declare function gradientSvg(primary: string, i: number): string;

export declare function siteCode(slug: string): string;
export declare function orderIdsFor(slug: string, count: number): string[];

/** Everything the config needs about the brand. */
export interface ExtractedBrand {
  name: { full: string; display: string };
  logo: { score: number; url?: string; width?: number; height?: number } | null;
  favicon?: string;
  sourceFont?: string;
  renderFont: string;
  primary: { color: string; source: string };
  surface: string;
  announcement: { text: string; source: string };
  nav: ExtractedNav;
  heroSrc?: string;
  heroAspect: number[];
  /** Where the hero came from, or why there isn't one. */
  heroSource?: string;
  /** Raw og:image, kept even when it was too logo-like to be the hero — the
   *  degraded catalogue borrows it in "remote" mode. */
  ogImage?: string;
  headline: string;
  description: string;
}

export declare function extractBrand(
  html: string,
  ctx: { finalUrl: string; hostname: string; cssText?: string },
): ExtractedBrand;

export declare function buildAssetManifest(
  brand: ExtractedBrand,
  products: RawProduct[],
): {
  assetManifest: Record<string, string>;
  localSvgs: Record<string, string>;
  logoPath?: string;
  faviconPath?: string;
  heroPath?: string;
  products: RawProduct[];
};

export declare function buildSiteConfig(args: {
  slug: string;
  sourceHost: string;
  brand: ExtractedBrand;
  products: RawProduct[];
  assetManifest: Record<string, string>;
  logoPath?: string;
  heroPath?: string;
  mode?: CloneMode;
  assetOk?: (rel: string) => boolean;
  warnings?: string[];
}): SiteConfig;

export declare function buildBranding(args: {
  brand: ExtractedBrand;
  slug: string;
  logoPath?: string;
  faviconPath?: string;
  mode?: CloneMode;
  assetOk?: (rel: string) => boolean;
  localAssetBase?: string;
}): CloneBranding | undefined;

export declare function buildMockJson(args: {
  slug: string;
  sourceHost: string;
  branding?: CloneBranding;
  products: RawProduct[];
}): MockOrdersJson;
