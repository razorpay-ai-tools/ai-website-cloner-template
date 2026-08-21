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
  /** Measured brand accent as #rrggbb, when the site has one distinct from the
   *  ink (e.g. Moxie's #ebfc68 on ink #1c1c1c). Only ever used as a CTA colour
   *  when the primary fails the white-text contrast guard AND the accent
   *  passes it — never invented. */
  accentColor?: string;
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
    //
    // The alpha must be matched as the FOURTH component, anchored to the full
    // function. Matching "the last number before )" instead reads the BLUE
    // channel of a three-component rgb() as its alpha, which silently rejected
    // every colour whose blue is 0 — pure red, and the ink of any warm brand.
    const alpha = value.match(
      /^rgba?\(\s*-?[\d.]+[\s,]+-?[\d.]+[\s,]+-?[\d.]+\s*[,/]\s*([\d.]+%?)\s*\)$/i
    );
    if (alpha && Number.parseFloat(alpha[1]) === 0) return null;

    const channels = [rgb[1], rgb[2], rgb[3]].map((channel) =>
      Math.max(0, Math.min(255, Math.round(Number(channel))))
    );
    return `#${channels.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
  }

  // Named colours, 8-digit hex, colour functions (oklch/color-mix/…) and
  // var() references land here. Unparseable is the honest answer: every caller
  // treats null as "no signal" and tries its next candidate.
  return null;
}

/** Relative luminance, for deciding light vs dark treatment.
 *
 *  An unparseable colour is treated as black rather than throwing: the callers
 *  are all "which of these two treatments" decisions, and black biases them
 *  towards white text, which is the readable choice on the dark grounds a
 *  failed parse most often hides (gradients, images, colour functions). */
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

/** WCAG contrast ratio between two colours, 1..21. */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/** Checkout renders WHITE text on the theme/CTA colour, so any colour we hand
 *  it must hold at least 3:1 against white or the CTA label disappears (this
 *  is exactly how Moxie's light #ebfc68 accent cannot be the theme colour even
 *  though it IS the brand's loudest colour). Order of preference:
 *   1. the site's primary/ink, when it carries white text;
 *   2. the measured accent, when the primary is too light but the accent isn't;
 *   3. a dark ink fallback (#1c1c1c) — readable on anything, brand-neutral,
 *      and NOT Razorpay blue, so a failed extraction never dresses a merchant
 *      in someone else's colour. */
export const CHECKOUT_MIN_CONTRAST_ON_WHITE = 3;
export const CHECKOUT_INK_FALLBACK = "#1c1c1c";

export function checkoutThemeColor(tokens: {
  primary?: string | null;
  accent?: string | null;
}): string {
  const primary = toHexColor(tokens.primary);
  if (primary && contrastRatio(primary, "#ffffff") >= CHECKOUT_MIN_CONTRAST_ON_WHITE) {
    return primary;
  }
  const accent = toHexColor(tokens.accent);
  if (accent && contrastRatio(accent, "#ffffff") >= CHECKOUT_MIN_CONTRAST_ON_WHITE) {
    return accent;
  }
  return CHECKOUT_INK_FALLBACK;
}

/** The single CTA colour every widget is dressed in. All four mappers below
 *  paint white-on-colour labels, so they must ask the same guarded question:
 *  if they derived it separately they could disagree, and a page whose checkout
 *  and sidecart are different colours reads as two different brands. */
function widgetCtaColor(brand: BrandTokens): string {
  return checkoutThemeColor({ primary: brand.primaryColor, accent: brand.accentColor });
}

/** Resolves a possibly-relative asset reference against the current page.
 *  Browser-only (reads window.location) — an unparseable reference is dropped,
 *  because a broken logo URL renders a broken image inside the widget. */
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
  //
  // The leading boundary is deliberately NOT \b: it must exclude "-" so that
  // the near-universal "sans-serif" tail of a font stack is not read as a
  // request for a serif face.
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
  // ONE source for the checkout colour: the site's tokens, contrast-guarded.
  // Never the raw primary and never a Razorpay-blue fallback.
  const primary = widgetCtaColor(brand);
  const surface = toHexColor(brand.backgroundColor) ?? undefined;
  const headingFont = matchAllowlistedFont(brand.fontFamily);
  const locale = normaliseLocale(brand.locale);

  // A wide logo is letterboxed into checkout's 32x32 `image` slot, so it goes
  // into `wordmark` instead — that slot renders at free width. The two slots
  // are mutually exclusive; the widget auto-monochromes a wordmark for
  // contrast.
  const asWordmark = Boolean(brand.logoUrl && options.wideLogo);
  const logo: { image?: string; wordmark?: string } = {};
  if (brand.logoUrl) {
    if (asWordmark) logo.wordmark = brand.logoUrl;
    else logo.image = brand.logoUrl;
  }

  const theme: Record<string, unknown> = {
    color: primary,
    cta_color: primary,
  };

  if (surface) theme.surface = surface;
  if (asWordmark) theme.title_style = "wordmark";

  if (headingFont) {
    theme.font_family = { heading: headingFont, body: headingFont === "Playfair Display" ? "Inter" : headingFont };
  }

  // A dark storefront ground reads better with the top bar suppressed, since the
  // widget's own bar assumes a light page.
  if (surface && isDark(surface)) theme.hide_topbar = false;

  return {
    name: brand.name,
    ...logo,
    ...(locale ? { locale } : {}),
    theme,
  };
}

/** Sidecart accepts exactly one themeable value: a single colour. No font, no
 *  border radius, no logo. */
export function toSidecartTheme(brand: BrandTokens): { theme: { color: string } } {
  // Sidecart also paints white text on this colour, so the same guard applies.
  return { theme: { color: widgetCtaColor(brand) } };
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
  // Same guarded single source as checkout — the widget's CTA also has to
  // carry its label, and a failed extraction must not paint Razorpay blue.
  const primary = widgetCtaColor(brand);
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
  const primary = widgetCtaColor(brand);
  return {
    background_color: primary,
    // The button sits ON the background colour, so it takes the readable ink.
    button_color: readableTextOn(primary),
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
