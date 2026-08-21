import type { SupportedLocale } from "@/razorpay-magic/brand";

/**
 * SiteConfig — the single contract that turns any storefront into a Magic
 * Mirror. One module per site under src/mirrors/<slug>/config.ts, registered
 * in src/mirrors/registry.ts. Everything here is PLAIN SERIALISABLE DATA —
 * no functions, no JSX, no component references — so Server Components can
 * pass any slice across the client boundary as props. Keep it that way.
 *
 * A new site costs: 1 config module + 1 registry import line + downloaded
 * assets + 1 mock-api/mirrors/<slug>.json. Zero new components.
 * scripts/clone-site.mjs generates all four from a storefront URL.
 */

/** Fonts the mirror may render: the intersection of Google Fonts and the
 *  checkout widget font allowlist (razorpay-magic/brand.ts), so the page and
 *  the widgets can never silently disagree. Every face listed here must have
 *  a loader declared in src/mirrors/fonts.ts (next/font requires static
 *  call sites, so the map is hand-maintained). */
export type MirrorFont =
  | "Inter"
  | "Montserrat"
  | "Open Sans"
  | "Roboto"
  | "Noto Sans"
  | "Merriweather"
  | "Roboto Slab"
  | "Rokkitt"
  | "Space Grotesk"
  | "Syne"
  | "Familjen Grotesk"
  | "Playfair Display"
  | "Poppins";

// ---------------------------------------------------------------------------
// Design tokens — emitted as --mirror-* CSS custom properties on the route
// wrapper; components reference var(--mirror-ink) etc., never literal hex.
// ---------------------------------------------------------------------------

export interface MirrorTokens {
  /** Primary/ink. Buttons, headings, footer ground, checkout accent. */
  primary: string;
  /** Page ground. Decides light vs dark treatment. */
  surface: string;
  /** Muted panel behind product imagery / search pill. Default: #f4f5f7 */
  surfaceMuted?: string;
  /** Sale/urgency accent (badges, cart count). Default: primary */
  accentSale?: string;
  /** Savings/positive accent (discount %, rating star). Default: #04ae4b */
  accentSave?: string;
  /** Secondary text. Default: 60% mix of primary on surface. */
  textMuted?: string;
  /** Softest text: search placeholder, trust-strip captions, fine print.
   *  Default: textMuted */
  textSubtle?: string;
  /** Announcement-bar ground. Default: surfaceMuted */
  announcementBg?: string;
  /** Footer ground / text. Default: primary / #c9ced2 */
  footerBg?: string;
  footerText?: string;
  /** Footer legal-line text. Default: footerText */
  footerTextMuted?: string;
  /** Corner radius scale in px for cards and buttons. Default: 8 */
  radius?: number;
  /** Brand accent, MEASURED as the largest-area painted saturated non-neutral
   *  on the rendered page — distinct from primary, which stays the ink/CTA
   *  ground. Absent means "not measured"; never invent one. */
  accent?: string;
}

/** The merchant's REAL webfont, MEASURED from the rendered page (computed
 *  font-family of visible headings, resolved against the site's @font-face
 *  rules). This is what the PAGE renders; typography.render remains the
 *  widget-safe substitute. Both coexist deliberately. */
export interface MirrorWebfont {
  /** The computed family name as the site declares it, e.g. "master". */
  family: string;
  /** Absolute URLs to the real font files, by weight. Loaded via @font-face
   *  so the mirror renders the merchant's ACTUAL type, not a substitute. */
  sources: Array<{ weight: string; url: string; style?: "normal" | "italic" }>;
}

export interface MirrorTypography {
  /** The merchant's real stack, verbatim (for the record + font matching),
   *  e.g. "Metropolis, Montserrat, sans-serif" */
  sourceStack: string;
  /** The Google font actually rendered — the honest substitute. */
  render: MirrorFont;
  weights?: Array<"300" | "400" | "500" | "600" | "700" | "800">;
  /** The merchant's real face, MEASURED from the rendered page. When present
   *  the page loads and renders it via @font-face; render stays the
   *  widget-safe substitute for the checkout widgets. */
  webfont?: MirrorWebfont;
}

// ---------------------------------------------------------------------------
// Chrome
// ---------------------------------------------------------------------------

/** Measured chrome facts. Every field is MEASURED from the rendered page;
 *  a field absent means "not measured", and renderers must degrade, never
 *  invent. */
export interface MirrorChrome {
  header: {
    /** Horizontal placement of the logo, from its measured centre vs the
     *  viewport centre (tolerance ±8% of vw). */
    logoPosition: "left" | "center" | "right";
    /** How primary nav is reachable. "drawer" = off-canvas behind a
     *  hamburger (measured: nav links resolve outside the viewport).
     *  "inline" = links painted in the header band. */
    navMode: "inline" | "drawer";
    /** Hamburger present, and on which side. */
    burger?: { side: "left" | "right"; sizePx: number };
    /** Measured order of the right-hand icon cluster, left to right. */
    actions: Array<"search" | "account" | "cart" | "wishlist">;
    /** Measured band background. Falls back to tokens.surface. */
    bg?: string;
    /** Measured band height in px at 1440. */
    heightPx?: number;
    /** Measured CSS position of the header element. */
    sticky: boolean;
    /** True when a search input/pill is painted IN the header band (not an
     *  icon that opens an overlay). */
    inlineSearch: boolean;
  };
  announcement?: {
    /** Distinct messages in rotation order. */
    messages: string[];
    /** Measured: the content element is animated. */
    marquee: boolean;
    /** Seconds for one full loop. Only meaningful when marquee. */
    durationSec?: number;
    bg: string;
    color: string;
    heightPx: number;
    separator?: string;
  };
  /** Measured page ground — body background-color. */
  pageBg?: string;
}

export interface MirrorAnnouncement {
  text: string;
  /** Rendered <strong> — coupon code etc. */
  emphasis?: string;
  textAfter?: string;
  cta?: { label: string; href: string };
  /** Rendered height in px — feeds the header's sticky offset. */
  heightPx: number;
}

export interface MirrorNavItem {
  label: string;
  /** Renders a caret glyph (dropdown affordance, not implemented). */
  hasDropdown?: boolean;
  href?: string;
}

export interface MirrorHeader {
  /** Path under assetRoot, e.g. "brand/boat-logo.svg" */
  logo: string;
  /** Intrinsic px of the logo file. aspect > 2 → checkout gets it as a
   *  wordmark (wideLogo) instead of the 32px square slot. */
  logoWidth: number;
  logoHeight: number;
  /** Rendered logo height in px. Default: 28 */
  logoRenderHeight?: number;
  nav: MirrorNavItem[];
  search?: { placeholder: string };
  showAccount: boolean;
  showCart: boolean;
}

export interface MirrorHeroSlide {
  /** Path under assetRoot. */
  src: string;
  alt: string;
}

export interface MirrorHero {
  slides: MirrorHeroSlide[];
  /** Intrinsic ratio of the slide assets, e.g. [1280, 535]. */
  aspect: [number, number];
  /** ms between slides; 0 disables autoplay. Default: 5000 */
  autoplayMs?: number;
}

export interface MirrorTrustItem {
  primary: string;
  secondary: string;
}

export interface MirrorFooterColumn {
  heading: string;
  links: string[];
}

export interface MirrorFooter {
  columns: MirrorFooterColumn[];
  /** Legal line, excluding the mirror disclosure — the shell appends that
   *  from provenance and it is not author-suppressible. */
  legalEntity: string;
  copyrightYear?: number;
}

// ---------------------------------------------------------------------------
// Catalogue
// ---------------------------------------------------------------------------

export interface MirrorProduct {
  slug: string;
  title: string;
  /** Display name when title is long (replaces title.split("|") hacks). */
  shortTitle?: string;
  /** One-line differentiator: card eyebrow + PDP bullet. */
  feature: string;
  rating?: number;
  /** Paise. Selling price — cards, cart, and the mock order total. */
  pricePaise: number;
  /** Paise. Strikethrough MRP; omit for no-discount merchants. */
  mrpPaise?: number;
  /** Path under assetRoot, e.g. "products/airdopes-181-pro.png" */
  image: string;
  gallery?: string[];
  /** Extra PDP bullets for this product, above the shared assurances. */
  bullets?: string[];
  /** MEASURED PDP content for THIS product.
   *
   *  Description, thumbnails, option groups and review count are per-product
   *  facts: the leave-in conditioner's copy on the shampoo's page is WRONG
   *  information, which is worse than none. So they live here, never on
   *  `pdp.content`.
   *
   *  PRECEDENCE (renderers must implement exactly this):
   *   1. `product.content.<field>` — measured from THIS product's own page.
   *   2. `site.pdp.content.<field>` — the site-wide convention (a theme's
   *      price note, its gallery layout), used only for fields this product
   *      did not measure.
   *  Field-by-field, never whole-object: a product that measured a
   *  description but no gallery layout still inherits the site's layout.
   *
   *  Absent means "this product's page was not measured" — the renderer then
   *  shows the minimal honest PDP, never another product's content and never a
   *  generic substitute. */
  content?: MirrorPdpContent;
  /** Mock-API order id — must match the site's mock-api/mirrors/<slug>.json.
   *  New sites: order_MIRROR{SITECODE:5}{NNN:3}. boAt keeps its legacy
   *  order_MIRRORBOAT001..008 ids. */
  orderId: string;
}

export interface MirrorCatalogue {
  /** Grid section heading, e.g. "Best of boAt". */
  sectionTitle: string;
  /** Anchor id (announcement CTA target). Default: "catalogue" */
  sectionId?: string;
  viewAllLabel?: string;
  /** Cards per row at lg. Default: 4 */
  columns?: 3 | 4 | 5;
  products: MirrorProduct[];
}

/** Real PDP structure, MEASURED from the merchant's rendered product page —
 *  never invented. If a field was not measured, renderers render nothing,
 *  never a generic substitute. */
export interface MirrorPdpContent {
  /** The merchant's real description, as measured paragraphs/bullets. */
  description?: { paragraphs: string[]; bullets: string[] };
  /** Real option groups, e.g. { label:"Size", values:["500ml"] } and
   *  { label:"For", values:["Frizzy","Dry","Wavy","Curly"] }. */
  options?: Array<{ label: string; values: string[] }>;
  /** Real review count when painted, e.g. 122. */
  reviewCount?: number;
  /** Real fine print, e.g. "(MRP inclusive of all taxes)". */
  priceNote?: string;
  /** Gallery thumbnails when a rail is measured. */
  thumbnails?: string[];
  /** Measured layout of the gallery rail. */
  galleryLayout?: "thumb-rail-left" | "thumb-row-below" | "single";
}

/** Copy shown on every PDP, independent of product. */
export interface MirrorPdpCopy {
  /** e.g. "boAt verified ratings" */
  ratingAttribution?: string;
  /** Merchant policy bullets: warranty, delivery, returns, billing.
   *
   *  AUTHORED ONLY. These are promises about warranty, delivery and returns
   *  made on a page that carries the merchant's name, so the generator is
   *  forbidden from writing them: clone-core.mjs emits this field only if it
   *  measured a real trust/benefit row, and otherwise omits it entirely. A
   *  human writing a static config may still set it — that is their claim to
   *  make, not the machine's. */
  assurances?: string[];
  /** Heading over the related-products rail, MEASURED from the real page's own
   *  next-section heading (Moxie's is "Upgrade your routine"). Absent means it
   *  was not measured; the rail then does not render, because "You may also
   *  like" is copy no merchant wrote. */
  relatedTitle?: string;
  /** Discount flag over product imagery on cards and PDP. */
  promoBadge?: string;
  /** SITE-WIDE PDP conventions, MEASURED from the real product pages: the
   *  theme's price fine print, its gallery layout. Per-product facts
   *  (description, thumbnails, options, review count) do NOT belong here —
   *  they live on `MirrorProduct.content`, which overrides this field by
   *  field. See the precedence note there.
   *
   *  A field is emitted only when every measured PDP agreed on it, so this
   *  really is a convention rather than one product's page generalised. */
  content?: MirrorPdpContent;
}

// ---------------------------------------------------------------------------
// Razorpay knobs
// ---------------------------------------------------------------------------

export interface MirrorMilestone {
  /** Cart-value threshold in PAISE. Milestones must be ascending; the drawer
   *  renders at most the first 3. */
  thresholdPaise: number;
  /** Reward label, e.g. "Free Shipping", "Free Tote Bag", "10% off". */
  label: string;
  /** Dashboard-side metadata; does not change drawer rendering. */
  type?: "free_shipping" | "free_gift" | "discount";
}

export interface MirrorSidecartConfig {
  /** Accent. Default: tokens.primary */
  themeColor?: string;
  /** Milestone progress bar config (≤3, ascending, paise). */
  milestones?: MirrorMilestone[];
  /** Helper template. Placeholders: {{remaining}}, {{reward}}.
   *  Default: "Add products worth {{remaining}} to unlock {{reward}}" */
  milestoneHelperText?: string;
  milestoneBackgroundColor?: string;
  milestoneTextColor?: string;
  /** Upsell rail: product slugs from this site's catalogue. */
  upsellSlugs?: string[];
  /** Default: "🔥 Top deals of the day" */
  upsellHeading?: string;
  /** Banner strip inside the drawer, e.g. free-delivery promise. */
  messageBanner?: { message: string; color?: string; textColor?: string };
  giftCards?: boolean;
  orderInstructions?: boolean;
}

export interface MirrorCheckoutConfig {
  /** Overrides the derived theme color when the merchant's accent differs
   *  from the page ink. */
  themeColor?: string;
  /** Forced wordmark treatment. Default: derived from header logo aspect. */
  wideLogo?: boolean;
  locale?: SupportedLocale;
  /** Demo prefill, per-site so locales/countries stay plausible. */
  prefill?: { contact?: string; email?: string };
  /** Extra notes merged with the mandatory provenance notes. */
  notes?: Record<string, string>;
}

/** Login with Razorpay — rendered as the header profile icon. Uses the
 *  RazorpaySSO widget whose widget_theme constructor options override
 *  merchant prefs, so all branding here is client-side only. */
export interface MirrorLoginConfig {
  /** "header" renders the profile icon; "none" hides the account area. */
  placement: "header" | "none";
  /** Widget heading. "\n" honoured. Default: "Welcome to {brandName}". */
  heading?: string;
  /** Emoji + line carousel, max 3 (widget hard cap). */
  carousel?: Array<{ icon: string; text: string }>;
  /** Widget panel background. Default: tokens.surfaceMuted */
  backgroundColor?: string;
  /** Widget CTA color. Default: tokens.primary */
  buttonColor?: string;
  /** Auto-open the login widget N seconds after first landing, once per
   *  browser session. 0/undefined disables the nudge. */
  autoOpenSeconds?: number;
}

export interface MirrorRazorpay {
  /** Primary CTA wording (Buy Now / Shop Now / Order Now). */
  ctaLabel: string;
  addToCartLabel: string;
  checkout: MirrorCheckoutConfig;
  sidecart: MirrorSidecartConfig;
  login: MirrorLoginConfig;
}

// ---------------------------------------------------------------------------
// Provenance — not author-optional. The shell renders the MIRROR badge and
// footer disclosure from this; configs cannot turn them off.
// ---------------------------------------------------------------------------

export interface MirrorProvenance {
  /** The real storefront host, e.g. "boat-lifestyle.com". */
  sourceHost: string;
  /** Hosts that resolve to this mirror in the landing registry (include www). */
  aliasHosts?: string[];
  /** ISO date the catalogue and tokens were extracted. */
  capturedAt: string;
  /** Recorded authorisation for the clone. */
  authorisedBy?: string;
}

// ---------------------------------------------------------------------------
// Root
// ---------------------------------------------------------------------------

export interface SiteConfig {
  /** Route segment: /mirror/<slug>. Also the mock-API filename stem. */
  slug: string;
  /** Asset namespace under public/sites/. Pipeline-generated sites use the
   *  slug; legacy clone-website sites keep their site-key/page-key path. */
  namespace: string;
  /** Merchant display name — checkout heading, metadata, aria labels. */
  brandName: string;
  locale: SupportedLocale;
  /** Measured ISO currency + number locale. Amounts remain stored in the
   *  mirror's historical 1/100 major-unit representation (`pricePaise`). */
  currency: { code: string; symbol: string; numberLocale: string; minorUnit?: number };

  tokens: MirrorTokens;
  typography: MirrorTypography;

  /** MEASURED chrome facts from the rendered page. Absent means "not
   *  measured" — renderers degrade to the legacy header/announcement fields,
   *  never invent structure. */
  chrome?: MirrorChrome;

  announcement?: MirrorAnnouncement;
  header: MirrorHeader;
  hero?: MirrorHero;
  trustStrip?: MirrorTrustItem[];
  catalogue: MirrorCatalogue;
  pdp: MirrorPdpCopy;
  footer: MirrorFooter;

  razorpay: MirrorRazorpay;
  provenance: MirrorProvenance;

  /** Asset manifest for the downloader: path-under-assetRoot → source URL. */
  assetManifest: Record<string, string>;

  /** Route metadata (always rendered with robots noindex). */
  meta: { title: string; description: string };
}
