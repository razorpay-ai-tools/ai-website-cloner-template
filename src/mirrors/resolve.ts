import type { BrandTokens } from "@/razorpay-magic/brand";
import type { MirrorProduct, MirrorTokens, SiteConfig } from "./schema";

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

/** Linear sRGB-channel mix of two #rrggbb colours; ratio is the fg share. */
function mixHex(fg: string, bg: string, ratio: number): string {
  const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const [fr, fg2, fb] = channels(fg);
  const [br, bg2, bb] = channels(bg);
  const mix = (a: number, b: number) =>
    Math.round(a * ratio + b * (1 - ratio)).toString(16).padStart(2, "0");
  return `#${mix(fr, br)}${mix(fg2, bg2)}${mix(fb, bb)}`;
}

export function resolveSite(config: SiteConfig): ResolvedSite {
  const t = config.tokens;
  const surfaceMuted = t.surfaceMuted ?? "#f4f5f7";
  const textMuted = t.textMuted ?? mixHex(t.primary, t.surface, 0.6);
  const footerText = t.footerText ?? "#c9ced2";

  const tokens: ResolvedTokens = {
    ...t,
    surfaceMuted,
    accentSale: t.accentSale ?? t.primary,
    accentSave: t.accentSave ?? "#04ae4b",
    textMuted,
    textSubtle: t.textSubtle ?? textMuted,
    announcementBg: t.announcementBg ?? surfaceMuted,
    footerBg: t.footerBg ?? t.primary,
    footerText,
    footerTextMuted: t.footerTextMuted ?? footerText,
    radius: t.radius ?? 8,
  };

  const cssVars: Record<string, string> = {
    "--mirror-ink": tokens.primary,
    "--mirror-surface": tokens.surface,
    "--mirror-surface-muted": tokens.surfaceMuted,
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

/** Public URL (relative) of a site asset declared as a path under assetRoot. */
export function assetUrl(site: Pick<ResolvedSite, "assetRoot">, path: string): string {
  return `${site.assetRoot}/${path}`;
}

/** Whole-unit money in the site's own currency and number locale. */
export function formatMoney(site: Pick<ResolvedSite, "currency">, paise: number): string {
  return site.currency.symbol + Math.round(paise / 100).toLocaleString(site.currency.numberLocale);
}
