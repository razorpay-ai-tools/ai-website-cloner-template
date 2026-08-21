// Where the real Razorpay widgets are loaded from.
//
// Unlike the Chrome extension — which injects into a merchant's own origin and
// therefore has to hand-roll postMessage bridges — a cloned storefront is *our*
// page. That means we can load Razorpay's genuine public SDKs the same way a
// real merchant integration does, which is both simpler and more faithful.

export type MagicSource = "local" | "hosted";

export interface SourceConfig {
  /** Origin serving the SDK bundles and iframe HTML. */
  origin: string;
  /** Absolute iframe URL for checkout. Must be absolute: a relative path would
   *  resolve against the cloned site's own host and 404. */
  checkoutFrame: string;
  /** API base. Its origin must match the frame origin, or Razorpay's parent-side
   *  code silently drops every message coming back from the frame. */
  api: string;
  /** Magic (one-click) can only engage when the API reports the
   *  `one_click_checkout` feature and an order carrying line items. Production
   *  cannot be made to do that from the client, so hosted renders the standard
   *  checkout; the local repo's mock API supplies both. */
  supportsMagic: boolean;
}

export const SOURCES: Record<MagicSource, SourceConfig> = {
  // The razorpay/checkout dev server. Port 8000 is load-bearing: the dev builds
  // of sidecart, sso and razorpay-id hardcode localhost:8000 and ignore config
  // overrides. Run it WITHOUT CHECKOUT_VERSION or those bundles are not built.
  local: {
    origin: "http://localhost:8000",
    // hide_dev_tools=1 suppresses the checkout dev build's kitchen-sink overlay
    // ("V2 Docs" / "show Theme Tokens"), which otherwise floats over the mirror
    // and breaks the illusion that this is a production storefront.
    checkoutFrame: "http://localhost:8000/checkout-v2.html?force_checkout_v2=1&hide_dev_tools=1",
    api: "http://localhost:8000/api/",
    supportsMagic: true,
  },
  hosted: {
    origin: "https://checkout.razorpay.com",
    checkoutFrame: "https://api.razorpay.com/v1/checkout/public",
    api: "https://api.razorpay.com/",
    supportsMagic: false,
  },
};

/** Script paths, relative to the source origin. */
export const SDK_PATHS = {
  /** checkout-1cc.js in production; magic-checkout.js is the dev filename. */
  magicCheckout: { local: "/magic-checkout.js", hosted: "/v1/checkout-1cc.js" },
  sidecart: { local: "/sidecart.js", hosted: "/v1/sidecart.js" },
  razorpayId: { local: "/razorpay-id.js", hosted: "/v1/razorpay-id.js" },
  /** The legacy-but-fully-themeable login widget. razorpay-id.js is its
   *  successor, but that SDK exposes no widget_theme at all — sso.js's
   *  constructor options override merchant prefs, which is what lets every
   *  mirror brand the login panel client-side. */
  sso: { local: "/sso.js", hosted: "/v1/sso.js" },
} as const;

export interface MagicConfig {
  /** Publishable key id (rzp_test_…). Never a secret — this ships to the browser. */
  keyId: string;
  source: MagicSource;
  /** A demo order id. Only meaningful against the local mock API, which is the
   *  only source that can serve a line-items order without a backend. */
  demoOrderId?: string;
  /** Amount in paise, used when no order drives the total. */
  amountPaise?: number;
}

export function resolveConfig(overrides: Partial<MagicConfig> = {}): MagicConfig {
  const source = (overrides.source ??
    (process.env.NEXT_PUBLIC_RAZORPAY_SOURCE as MagicSource | undefined) ??
    "local") as MagicSource;

  return {
    keyId: overrides.keyId ?? process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID ?? "",
    source,
    demoOrderId: overrides.demoOrderId ?? process.env.NEXT_PUBLIC_RAZORPAY_DEMO_ORDER_ID ?? "order_LOCALDEMO000001",
    amountPaise: overrides.amountPaise ?? 600000,
  };
}

export function sdkUrl(kind: keyof typeof SDK_PATHS, source: MagicSource): string {
  return SOURCES[source].origin + SDK_PATHS[kind][source];
}
