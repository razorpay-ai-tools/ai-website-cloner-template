// Brand tokens lifted from the cloned storefront, so the injected Razorpay
// widgets wear the merchant's identity rather than Razorpay's defaults.
//
// Two ways to fill these in, in order of preference:
//
//  1. From the clone's own research artifacts. `/clone-website` already extracts
//     design tokens into docs/research/<site-key>/<page-key>/. Reading those is
//     better than re-deriving: it is what the builder agents themselves used, so
//     the widget and the page cannot disagree.
//  2. From the live DOM via `extractBrandTokens()`, for a page we did not clone
//     or when the artifacts are missing.

export interface BrandTokens {
  /** Merchant name, shown as the checkout heading. */
  name: string;
  /** Absolute logo URL. Must be absolute — the widget renders on a different
   *  origin, so a relative path would resolve against Razorpay's host. */
  logoUrl?: string;
  /** Primary brand colour as #rrggbb. Drives the widget accent. */
  primaryColor: string;
  /** Page background, used to decide whether the widget reads light or dark. */
  backgroundColor?: string;
  /** The store's own body font stack, for the surfaces that accept one. */
  fontFamily?: string;
  /** BCP-47 tag from <html lang>, passed through as the widget locale. */
  locale?: string;
  /** The store's own primary CTA wording, so our button does not say something
   *  in a different voice from every other button on the page. */
  ctaLabel?: string;
}

export const FALLBACK_BRAND: BrandTokens = {
  name: "Demo store",
  primaryColor: "#3395ff",
};

/** Razorpay validates theme.color as a hex string, so everything must be
 *  normalised to #rrggbb. Browsers hand back `rgb()` / `rgba()` from computed
 *  styles, and shorthand hex appears in author CSS. */
export function toHexColor(input: string | null | undefined): string | null {
  if (!input) return null;
  const value = input.trim();

  const hex = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const digits = hex[1];
    if (digits.length === 3) {
      return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`.toLowerCase();
    }
    return `#${digits.toLowerCase()}`;
  }

  // The minus sign is accepted so out-of-range channels clamp rather than
  // failing to parse at all — otherwise clamping only ever applied above 255.
  const rgb = value.match(/^rgba?\(\s*(-?[\d.]+)[\s,]+(-?[\d.]+)[\s,]+(-?[\d.]+)/i);
  if (rgb) {
    // A fully transparent colour is not a brand colour — reject rather than
    // returning black, which is what naive parsing produces.
    const alpha = value.match(/[\s,]\/?\s*([\d.]+)\s*\)$/);
    if (alpha && Number(alpha[1]) === 0) return null;

    const channels = [rgb[1], rgb[2], rgb[3]].map((channel) =>
      Math.max(0, Math.min(255, Math.round(Number(channel))))
    );
    return `#${channels.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
  }

  return null;
}

/** Relative luminance, for deciding light vs dark treatment. */
export function luminance(hexColor: string): number {
  const hex = toHexColor(hexColor) ?? "#000000";
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const linear = [r, g, b].map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  );
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

export function isDark(hexColor: string): boolean {
  return luminance(hexColor) < 0.5;
}

/** Text colour that stays readable on the given background. */
export function readableTextOn(hexColor: string): "#ffffff" | "#111111" {
  return isDark(hexColor) ? "#ffffff" : "#111111";
}

function absoluteUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw, window.location.href).href;
  } catch {
    return undefined;
  }
}

/** Reads brand tokens off the rendered page. Runs in the browser only. */
export function extractBrandTokens(): BrandTokens {
  const meta = (selector: string) =>
    document.querySelector<HTMLMetaElement>(selector)?.content?.trim() || null;

  const name =
    meta('meta[property="og:site_name"]') ||
    meta('meta[name="application-name"]') ||
    document.querySelector("header a[aria-label]")?.getAttribute("aria-label")?.trim() ||
    document.title.split(/[|–—-]/)[0].trim() ||
    FALLBACK_BRAND.name;

  // Prefer a real logo image; fall back to the touch icon, which is usually the
  // mark on a solid ground and reads well at widget size.
  const logoEl = document.querySelector<HTMLImageElement>(
    'header img[alt*="logo" i], img[class*="logo" i], a[href="/"] img, header img'
  );
  const logoUrl =
    absoluteUrl(logoEl?.currentSrc || logoEl?.src) ||
    absoluteUrl(document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')?.href) ||
    undefined;

  const primaryColor =
    // The store's own declared brand colour is the most reliable signal.
    toHexColor(meta('meta[name="theme-color"]')) ||
    toHexColor(readCssVariable(["--brand", "--primary", "--color-primary", "--accent"])) ||
    toHexColor(dominantCtaColor()) ||
    FALLBACK_BRAND.primaryColor;

  const body = getComputedStyle(document.body);

  return {
    name,
    logoUrl,
    primaryColor,
    backgroundColor: toHexColor(body.backgroundColor) ?? undefined,
    fontFamily: body.fontFamily || undefined,
    locale: document.documentElement.lang?.trim() || undefined,
    ctaLabel: primaryCtaLabel() ?? undefined,
  };
}

function readCssVariable(names: string[]): string | null {
  const root = getComputedStyle(document.documentElement);
  for (const name of names) {
    const value = root.getPropertyValue(name).trim();
    if (value) return value;
  }
  return null;
}

/** The background colour of the page's most prominent action, which in practice
 *  is the closest thing to a brand colour a storefront exposes. */
function dominantCtaColor(): string | null {
  const candidates = [
    ...document.querySelectorAll<HTMLElement>(
      'form[action*="/cart/add"] button, button[name="add"], [data-add-to-cart], button[type="submit"], .btn, a[class*="button" i]'
    ),
  ];

  for (const element of candidates) {
    const color = toHexColor(getComputedStyle(element).backgroundColor);
    // Skip near-white and near-black: those are page furniture, not brand.
    if (!color) continue;
    const lum = luminance(color);
    if (lum > 0.03 && lum < 0.93) return color;
  }
  return null;
}

function primaryCtaLabel(): string | null {
  const cta = document.querySelector<HTMLElement>(
    'form[action*="/cart/add"] button, button[name="add"], [data-add-to-cart]'
  );
  const text = cta?.textContent?.trim();
  return text && text.length <= 40 ? text : null;
}

// ---------------------------------------------------------------------------
// Brand -> widget theme mapping
//
// Kept in this module rather than a separate one so there is no intra-package
// import: that lets the pure logic below be unit-tested directly under Node's
// type stripping, which cannot resolve extensionless TypeScript specifiers.
// ---------------------------------------------------------------------------

/** Checkout resolves any font outside this list to Tasa (heading) / Inter
 *  (body) — silently. Passing the merchant's real typeface when it is not on
 *  the list looks like it worked and does nothing. */
export const CHECKOUT_FONT_ALLOWLIST = [
  "Inter",
  "Montserrat",
  "Open Sans",
  "Roboto",
  "Noto Sans",
  "Merriweather",
  "Roboto Slab",
  "Rokkitt",
  "Tasa",
  "Space Grotesk",
  "Syne",
  "Familjen Grotesk",
  "Playfair Display",
  "Poppins",
] as const;

/** The only locales checkout and razorpay-id accept. Anything else falls back
 *  to English. */
export const SUPPORTED_LOCALES = ["en", "ben", "hi", "mar", "guj", "tam", "tel", "kan"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

/** Picks the closest allowlisted font to the storefront's own stack.
 *  Returns undefined when there is no honest match, so the widget keeps its
 *  default rather than us pretending a substitution is the brand font. */
export function matchAllowlistedFont(fontStack: string | undefined): string | undefined {
  if (!fontStack) return undefined;

  const families = fontStack
    .split(",")
    .map((part) => part.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);

  for (const family of families) {
    const exact = CHECKOUT_FONT_ALLOWLIST.find((allowed) => allowed.toLowerCase() === family.toLowerCase());
    if (exact) return exact;
  }

  // No exact match: fall back by classification, which at least preserves
  // whether the store reads as a serif or a sans.
  const stack = fontStack.toLowerCase();
  if (/(^|[\s,"'])(serif|georgia|times|garamond|playfair|merriweather)/.test(stack)) {
    return "Playfair Display";
  }
  return undefined;
}

/** Normalises <html lang> to a locale the widgets accept. */
export function normaliseLocale(lang: string | undefined): SupportedLocale | undefined {
  if (!lang) return undefined;
  const base = lang.toLowerCase().split("-")[0];
  const direct = SUPPORTED_LOCALES.find((locale) => locale === base);
  if (direct) return direct;
  // Razorpay uses non-ISO codes for several Indian languages.
  const aliases: Record<string, SupportedLocale> = {
    bn: "ben",
    mr: "mar",
    gu: "guj",
    ta: "tam",
    te: "tel",
    kn: "kan",
  };
  return aliases[base];
}

export interface CheckoutThemeOptions {
  name: string;
  image?: string;
  wordmark?: string;
  locale?: SupportedLocale;
  theme: Record<string, unknown>;
}

/**
 * Maps brand tokens onto checkout's option surface.
 *
 * Two traps encoded here:
 *  - checkout's option setter only accepts a value whose `typeof` matches the
 *    default's, so `font_size` must be a string even though it is a number;
 *  - unknown or mistyped keys are dropped silently, with no warning, so only
 *    real keys are emitted and optional ones are omitted rather than sent
 *    as undefined.
 */
export function toCheckoutTheme(brand: BrandTokens, options: { wideLogo?: boolean } = {}): CheckoutThemeOptions {
  const primary = toHexColor(brand.primaryColor) ?? "#3395ff";
  const surface = toHexColor(brand.backgroundColor ?? "") ?? undefined;
  const headingFont = matchAllowlistedFont(brand.fontFamily);
  const locale = normaliseLocale(brand.locale);

  const theme: Record<string, unknown> = {
    color: primary,
    cta_color: primary,
  };

  if (surface) theme.surface = surface;

  // A wide logo is letterboxed into checkout's 32x32 square, so it is passed as
  // a wordmark instead — which renders at free width. Note the widget then
  // auto-monochromes it for contrast.
  if (brand.logoUrl && options.wideLogo) {
    theme.title_style = "wordmark";
  }

  if (headingFont) {
    theme.font_family = { heading: headingFont, body: headingFont === "Playfair Display" ? "Inter" : headingFont };
  }

  // A dark storefront ground reads better with the top bar suppressed, since the
  // widget's own bar assumes a light page.
  if (surface && isDark(surface)) theme.hide_topbar = false;

  return {
    name: brand.name,
    ...(brand.logoUrl && !options.wideLogo ? { image: brand.logoUrl } : {}),
    ...(brand.logoUrl && options.wideLogo ? { wordmark: brand.logoUrl } : {}),
    ...(locale ? { locale } : {}),
    theme,
  };
}

/** Sidecart accepts exactly one themeable value: a single colour. No font, no
 *  border radius, no logo. */
export function toSidecartTheme(brand: BrandTokens): { theme: { color: string } } {
  return { theme: { color: toHexColor(brand.primaryColor) ?? "#3395ff" } };
}

/**
 * razorpay-id's rich theme (background, button colour, heading and carousel
 * copy) is NOT reachable through the public SDK — `buildIframeOptions` forwards
 * only key, mode, platform, locale and callback_url. It is only settable over
 * the dashboard's MessageChannel `init_sso`/`open` handshake.
 *
 * What a merchant page CAN influence is these custom properties, which cross
 * the widget's shadow boundary. `--rzp-id-on-cta` is deliberately absent: the
 * widget computes it from contrast and ignores any value we set.
 */
export function toRazorpayIdCssVars(brand: BrandTokens): Record<string, string> {
  const primary = toHexColor(brand.primaryColor) ?? "#3395ff";
  return {
    "--rzp-id-cta": primary,
    "--rzp-id-border-radius": "8px",
    "--rzp-id-muted-text": isDark(primary) ? "#8b96a8" : "#5a6b8c",
  };
}

/** The full razorpay-id theme, for callers that drive the MessageChannel
 *  handshake directly (the Chrome extension does; the clone kit does not). */
export function toRazorpayIdWidgetTheme(brand: BrandTokens): {
  background_color: string;
  button_color: string;
  font_family: string;
  display_text: { heading: string; carousel: Array<{ icon: string; text: string }> };
} {
  const primary = toHexColor(brand.primaryColor) ?? "#3395ff";
  return {
    background_color: primary,
    button_color: readableTextOn(primary) === "#ffffff" ? "#ffffff" : "#111111",
    // Heading font only — the body font always comes from checkout preferences.
    font_family: matchAllowlistedFont(brand.fontFamily) ?? "Inter",
    display_text: {
      // Truncated to two lines by the widget, so keep it short.
      heading: `Sign in to ${brand.name}`,
      // Icons render as text, not images — emoji only. Capped at three entries.
      carousel: [
        { icon: "⚡", text: "Checkout in one tap" },
        { icon: "📦", text: "Track every order" },
        { icon: "🛡️", text: "Your details stay protected" },
      ],
    },
  };
}
