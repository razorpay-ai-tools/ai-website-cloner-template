"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { toCheckoutTheme } from "@/razorpay-magic/brand";
import { resolveConfig, SOURCES, type MagicConfig } from "@/razorpay-magic/config";
import { useRazorpaySdk } from "@/razorpay-magic/useRazorpaySdk";
import { assetUrl, pdpHref, type ResolvedSite } from "@/mirrors/resolve";
import type { MirrorProduct } from "@/mirrors/schema";

// ---- Real cart state driving the real Sidecart -----------------------------
//
// The Sidecart SDK accepts a full cart on open(): open('default', { cart }) →
// set_cart_data. The shape (RzpCartDetails) mirrors Shopify's /cart.js, so the
// drawer renders OUR products — names, images, quantities, savings — instead of
// its fixture. All shared state is keyed by SITE SLUG: module scope survives
// client-side navigation between mirrors, so a flat module singleton would
// leak one site's cart (and SDK instance) into another.

interface SidecartInstance {
  open: (mode: "default" | "floating", options: { source: string; cart?: unknown }) => void;
  /** Register a handler for events the iframe posts to the host page
   *  (razorpay-cart.ts `on`: every message with source:'sidecart' is fanned out
   *  to handlers by eventType via executeEventHandlerCb, payload only). */
  on: (eventType: string, handler: (payload?: unknown) => void) => void;
  /** Post a message into the drawer iframe (razorpay-cart.ts public method). */
  sendMessageToIframe: (message: unknown) => void;
}

interface CartStore {
  quantities: Map<string, number>; // product slug -> qty
  instance: SidecartInstance | null;
  listeners: Set<() => void>;
  frameReady: boolean;
  pendingOpens: Array<() => void>;
  /** True while a checkout_click is being turned into an open checkout —
   *  the event can fire twice in quick succession, and two checkout frames
   *  stacked on each other is worse than ignoring the echo. */
  checkoutInFlight: boolean;
  /** Last checkout-hop failure, surfaced inline by the buttons. Lives on the
   *  store because the checkout_click handler runs in module scope, far from
   *  any component's setState — the listener fan-out re-renders the readers. */
  checkoutError: string | null;
}

const stores = new Map<string, CartStore>();

function storeFor(siteSlug: string): CartStore {
  let store = stores.get(siteSlug);
  if (!store) {
    store = {
      quantities: new Map(),
      instance: null,
      listeners: new Set(),
      frameReady: false,
      pendingOpens: [],
      checkoutInFlight: false,
      checkoutError: null,
    };
    stores.set(siteSlug, store);
  }
  return store;
}

function cartCount(store: CartStore): number {
  let count = 0;
  for (const qty of store.quantities.values()) count += qty;
  return count;
}

/** Build RzpCartDetails from the current cart. Shopify semantics, which the
 *  drawer follows: original_total_price is the SELLING-price total (the drawer
 *  renders it directly as Cart total/Grand Total), while per-line
 *  original_line_price carries MRP and drives the item strikethrough. */
export function buildCartDetails(site: ResolvedSite, quantities: Map<string, number>) {
  const origin = window.location.origin;
  const products = site.catalogue.products;
  const line_items = products
    .map((product, index) => ({ product, index }))
    .filter(({ product }) => quantities.has(product.slug))
    .map(({ product, index }) => {
      const quantity = quantities.get(product.slug) ?? 1;
      const mrpPaise = product.mrpPaise ?? product.pricePaise;
      return {
        sku: product.slug,
        name: product.title,
        type: "physical",
        price: product.pricePaise,
        line_price: product.pricePaise * quantity,
        original_line_price: mrpPaise * quantity,
        final_line_price: product.pricePaise * quantity,
        weight: 0,
        quantity,
        image_url: origin + assetUrl(site, product.image),
        variant_id: index + 1,
        variant_labels: [],
        product_id: index + 1,
        description: product.feature,
        offer_price: product.pricePaise,
        product_url: origin + pdpHref(site.slug, product.slug),
        key: product.slug,
        line_level_discount_allocations: [],
      };
    });
  const total_price = line_items.reduce((sum, item) => sum + item.final_line_price, 0);
  return {
    original_total_price: total_price,
    total_price,
    items_subtotal_price: total_price,
    total_discount: 0,
    item_count: cartCount(storeFor(site.slug)),
    cart_level_discount_applications: [],
    line_items,
    token: undefined,
    note: "",
  };
}

// The drawer's iframe app boots asynchronously and silently drops any message
// sent before its listeners attach — an 'open' fired too early shows only the
// backdrop, never the drawer. The frame announces readiness by posting
// {source:'sidecart', eventType:'frame_loaded'}, so: construct the instance
// eagerly (SDK-ready time, not click time), watch for frame_loaded, and hold
// the first open until it has arrived.
function watchFrameLoaded(store: CartStore) {
  window.addEventListener("message", (event: MessageEvent) => {
    let data: { source?: string; eventType?: string } | undefined;
    try {
      data = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
    } catch {
      return;
    }
    if (data?.source === "sidecart" && data.eventType === "frame_loaded" && !store.frameReady) {
      store.frameReady = true;
      store.pendingOpens.splice(0).forEach((fn) => fn());
    }
  });
}

/** Static upsell rail (isRuleBased:false) built from this site's own
 *  catalogue: zero network, and item/variant ids line up with the ids
 *  buildCartDetails assigns (catalogue index + 1), so the add_to_cart
 *  host handler below maps them straight back to products. */
function upsellRecommendations(site: ResolvedSite) {
  const slugs = site.razorpay.sidecart.upsellSlugs ?? [];
  const origin = window.location.origin;
  const products = site.catalogue.products;
  return slugs
    .map((slug) => site.productsBySlug[slug])
    .filter((product): product is MirrorProduct => Boolean(product))
    .map((product) => {
      const id = products.findIndex((p) => p.slug === product.slug) + 1;
      const image = origin + assetUrl(site, product.image);
      const compareAt = product.mrpPaise ?? product.pricePaise;
      return {
        id,
        title: product.shortTitle ?? product.title,
        image,
        price: product.pricePaise,
        compare_at_price: compareAt,
        price_min: product.pricePaise,
        price_max: product.pricePaise,
        url: origin + pdpHref(site.slug, product.slug),
        // Stock filter: integration mode checks `available`, rule-based mode
        // checks the inventory fields — set BOTH or items vanish silently.
        variants: [
          {
            id,
            title: "Default",
            price: product.pricePaise,
            compare_at_price: compareAt,
            image,
            available: true,
            inventory: 10,
            inventory_tracked: true,
            inventory_policy: "DENY",
          },
        ],
      };
    });
}

function ensureInstance(site: ResolvedSite, config: MagicConfig): boolean {
  const store = storeFor(site.slug);
  if (store.instance) return true;
  const RazorpayCart = (window as unknown as { RazorpayCart?: new (o: unknown) => SidecartInstance }).RazorpayCart;
  if (!RazorpayCart) return false;
  watchFrameLoaded(store);

  const sidecart = site.razorpay.sidecart;
  const milestones = sidecart.milestones ?? [];
  const banner = sidecart.messageBanner;
  const recommendations = upsellRecommendations(site);

  // floatingWidget is not optional in practice: setCartData dereferences
  // options.floatingWidget.isEnabled and throws without it. Feature flags read
  // constructor options FIRST (?? fallback to the sidecart config API), so
  // everything the site config declares is wired here.
  store.instance = new RazorpayCart({
    key: config.keyId,
    theme: { color: sidecart.themeColor ?? site.tokens.primary },
    floatingWidget: { isEnabled: false },
    ...(sidecart.giftCards ? { isGiftCardEnabled: true } : {}),
    ...(sidecart.orderInstructions ? { orderInstructions: { isEnabled: true } } : {}),
    ...(banner
      ? {
          messageBanner: {
            isEnabled: true,
            message: banner.message,
            ...(banner.color ? { color: banner.color } : {}),
            ...(banner.textColor ? { textColor: banner.textColor } : {}),
          },
        }
      : {}),
    ...(milestones.length
      ? {
          milestoneWidget: {
            isEnabled: true,
            ...(sidecart.milestoneBackgroundColor ? { backgroundColor: sidecart.milestoneBackgroundColor } : {}),
            ...(sidecart.milestoneTextColor ? { textColor: sidecart.milestoneTextColor } : {}),
            // Only milestoneConfig[0] is read; actions max 3, ascending, paise.
            milestoneConfig: [
              {
                fact: "cart_value",
                helper_text_enabled: true,
                actions: milestones.map((milestone) => ({
                  type: milestone.type ?? "discount",
                  text: milestone.label,
                  value: milestone.thresholdPaise,
                  helper_text:
                    sidecart.milestoneHelperText ?? "Add products worth {{remaining}} to unlock {{reward}}",
                })),
              },
            ],
          },
        }
      : {}),
    ...(recommendations.length
      ? {
          upsellWidgetConfig: {
            isEnabled: true,
            isRuleBased: false, // static recommendations, zero network
            widgetHeading: sidecart.upsellHeading ?? "🔥 Top deals of the day",
            recommendations,
          },
        }
      : {}),
  });
  wireAsyncEvents(site, store);
  wireCheckoutClick(site, store, config);
  return true;
}

// ---- Host side of the drawer's async_event protocol -------------------------
//
// The iframe requests cart mutations FROM THE HOST PAGE via postMessage:
//   {source:'sidecart', eventType:'async_event', payload:{messageId, name, data}}
// (sidecart-iframe/bridge/index.ts `sendAsyncEvent`). The SDK surfaces it as
// RazorpayCart.on('async_event', handler) with the payload, and the reply goes
// back through sendMessageToIframe as
//   {source:'sidecart', eventType:'async_event:response',
//    payload:{messageId, success:true, data}}
// which the iframe's `handleAsyncEventResponse` matches by messageId to resolve
// the pending promise. An unanswered event leaves the drawer's
// isManipulatingCart spinner pending forever, so EVERY event gets a reply.
function wireAsyncEvents(site: ResolvedSite, store: CartStore) {
  const instance = store.instance;
  if (!instance) return;

  const reply = (messageId: string, data: unknown) => {
    instance.sendMessageToIframe({
      source: "sidecart",
      eventType: "async_event:response",
      payload: { messageId, success: true, data },
    });
  };
  const notify = () => store.listeners.forEach((fn) => fn());

  instance.on("async_event", (raw?: unknown) => {
    const event = raw as { messageId?: string; name?: string; data?: unknown } | undefined;
    if (!event?.messageId) return;

    switch (event.name) {
      case "add_to_cart": {
        // Upsell "Add" (Recommendations/index.svelte): data = {items:[{id, quantity}]}
        // where id is the VARIANT id as a string ("variant.id.toString()") —
        // catalogue index + 1 by our invariant. Response shape is WRAPPED:
        // {updated_cart: RzpCartDetails} (AsyncEventResponseMap['add_to_cart']).
        const items =
          (event.data as { items?: Array<{ id: string | number; quantity?: number }> })?.items ?? [];
        for (const item of items) {
          const product = site.catalogue.products[Number(item.id) - 1];
          if (!product) continue;
          const qty = Math.max(1, Math.floor(Number(item.quantity)) || 1);
          store.quantities.set(product.slug, (store.quantities.get(product.slug) ?? 0) + qty);
        }
        notify();
        reply(event.messageId, { updated_cart: buildCartDetails(site, store.quantities) });
        break;
      }
      case "update_cart": {
        // Line-item stepper/delete (CartItems.svelte handleCounterClick):
        // data = {method:'CHANGE', itemId: line item `key` (our product slug),
        // quantity: ABSOLUTE new quantity, 0 = remove}. Response is the bare
        // RzpCartDetails (unwrapped).
        const data = event.data as { itemId?: string; quantity?: number } | undefined;
        if (data?.itemId) {
          const quantity = Math.max(0, Math.floor(Number(data.quantity)) || 0);
          if (quantity === 0) store.quantities.delete(data.itemId);
          else store.quantities.set(data.itemId, quantity);
          notify();
        }
        reply(event.messageId, buildCartDetails(site, store.quantities));
        break;
      }
      case "get_recommendations":
        // Never fires while options carry non-empty static recommendations
        // (helpers/recommendations.ts short-circuits before sendAsyncEvent),
        // but answered anyway so the rail can't hang in integration mode.
        // Response: Recommendation[].
        reply(event.messageId, upsellRecommendations(site));
        break;
      default:
        // update_cart_note (order instructions) and anything future: echo the
        // current cart — the note event's response type is bare RzpCartDetails,
        // and settling the promise keeps the drawer unstuck.
        reply(event.messageId, buildCartDetails(site, store.quantities));
        break;
    }
  });
}

// ---- The checkout hop: Sidecart -> Magic Checkout ----------------------------
//
// Unlike the async_event mutations above, checkout_click is fire-and-forget BY
// DESIGN: the iframe posts {source:'sidecart', eventType:'checkout_click',
// payload:{sidecartTrackingId, isRedirectToNativeCheckout, contact?, email?}}
// with no messageId and expects no response — then dismisses the drawer on its
// own (~300ms later it also emits 'close'). The SDK deliberately does NOT open
// checkout: in production the storefront's own integration snippet owns that
// hop, minting an order for whatever is in the cart and launching checkout
// itself. The mirror IS that snippet, so the same work happens here — POST the
// live cart to the mock API's order-mint route, then open Magic Checkout on
// the minted order the way MirrorBuyNow opens its per-product ones.

interface MagicCheckoutInstance {
  open: () => void;
  on: (event: string, handler: (payload: unknown) => void) => void;
}

/** Mock API route (added alongside this handler) that mints an order whose
 *  amount and line_items mirror the RzpCartDetails body it is sent. */
const ORDER_MINT_PATH = "/v1/magic/demo/order";

async function openMagicCheckout(
  site: ResolvedSite,
  store: CartStore,
  config: MagicConfig,
  hint: { contact?: string; email?: string } | undefined,
) {
  const source = SOURCES[config.source];
  // Snapshot the cart NOW: by the time checkout paints, the drawer is gone and
  // nothing stops the quantities from changing underneath.
  const cart = buildCartDetails(site, store.quantities);

  // Magic engages off the one_click_checkout feature plus an order carrying
  // line_items — only the local mock API can mint such an order on demand.
  // Hosted degrades to standard checkout on the cart total, the same
  // supportsMagic split MirrorBuyNow makes.
  let orderId: string | undefined;
  let amountPaise = cart.total_price;
  if (source.supportsMagic) {
    const response = await fetch(source.api.replace(/\/$/, "") + ORDER_MINT_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cart),
    });
    if (!response.ok) {
      throw new Error(
        `Could not create the demo order (HTTP ${response.status}). Restart the checkout dev server so ${ORDER_MINT_PATH} is served.`,
      );
    }
    const minted = (await response.json()) as { order_id: string; amount?: number };
    orderId = minted.order_id;
    // The order's amount is what checkout will charge; trust it over our sum.
    if (typeof minted.amount === "number") amountPaise = minted.amount;
  }

  const Razorpay = (window as unknown as { Razorpay?: new (o: unknown) => MagicCheckoutInstance }).Razorpay;
  if (!Razorpay) throw new Error("Magic Checkout is still loading.");

  const checkout = site.razorpay.checkout;
  // Same reasoning as MirrorBuyNow: the logo renders on the checkout origin,
  // where a relative path would 404, so it must go in absolute.
  const logoUrl = `${window.location.origin}${site.assetRoot}/${site.header.logo}`;
  // Anything the drawer collected (contact/email ride on the checkout_click
  // payload) beats the site's static demo prefill — it is what the buyer just
  // typed, seconds ago.
  const prefill = {
    ...(checkout.prefill ?? {}),
    ...(hint?.contact ? { contact: hint.contact } : {}),
    ...(hint?.email ? { email: hint.email } : {}),
  };

  // A fresh instance per hop, unlike MirrorBuyNow's per-product cache: the
  // order id is fixed at construction and every checkout_click mints a new
  // order for a new cart, so there is nothing stable to key a cache on.
  const instance = new Razorpay({
    key: config.keyId,
    amount: amountPaise,
    currency: site.currency.code,
    ...toCheckoutTheme({ ...site.brand, logoUrl }, { wideLogo: site.wideLogo }),
    ...(orderId ? { order_id: orderId, one_click_checkout: true, show_address: true } : {}),
    ...(Object.keys(prefill).length ? { prefill } : {}),
    // Provenance notes are mandatory and win over author notes.
    notes: {
      ...checkout.notes,
      magic_mirror_demo: "true",
      mirrored_from: site.provenance.sourceHost,
      checkout_source: "sidecart",
    },
  });
  instance.on("payment.failed", () => {
    store.checkoutError = "Payment failed (demo environment).";
    store.listeners.forEach((fn) => fn());
  });

  // The drawer dismisses itself right after emitting checkout_click; opening
  // under its close animation leaves two backdrops fighting, so wait it out.
  await new Promise((resolve) => window.setTimeout(resolve, 350));
  instance.open();
}

function wireCheckoutClick(site: ResolvedSite, store: CartStore, config: MagicConfig) {
  const instance = store.instance;
  if (!instance) return;
  const notify = () => store.listeners.forEach((fn) => fn());

  instance.on("checkout_click", (raw?: unknown) => {
    const payload = raw as { contact?: string; email?: string } | undefined;
    if (store.checkoutInFlight) return;
    store.checkoutInFlight = true;
    store.checkoutError = null;
    notify();
    openMagicCheckout(site, store, config, payload)
      .catch((cause: unknown) => {
        // Mock down or the mint route not restarted in yet: report inline like
        // every other sidecart failure — never a crash, never a silent no-op.
        store.checkoutError = cause instanceof Error ? cause.message : String(cause);
      })
      .finally(() => {
        store.checkoutInFlight = false;
        notify();
      });
  });
}

function openSidecart(
  site: ResolvedSite,
  config: MagicConfig,
  source: string,
  setError: (message: string) => void,
) {
  const store = storeFor(site.slug);
  if (!ensureInstance(site, config)) {
    setError("Sidecart is still loading.");
    return;
  }
  try {
    const doOpen = () => {
      store.instance?.open("default", { source, cart: buildCartDetails(site, store.quantities) });
    };
    if (store.frameReady) {
      doOpen();
    } else {
      // Queue on frame_loaded, with a fallback in case that event fired before
      // our listener existed (then the frame is loaded and opening is safe).
      store.pendingOpens.push(doOpen);
      window.setTimeout(() => {
        if (!store.frameReady && store.pendingOpens.length) {
          store.pendingOpens.splice(0);
          doOpen();
        }
      }, 1500);
    }
    store.listeners.forEach((notify) => notify());
  } catch (cause) {
    setError(cause instanceof Error ? cause.message : String(cause));
  }
}

/** Construct the SDK instance as soon as sidecart.js is ready, so the iframe's
 *  frame_loaded handshake completes long before the first human click. */
function useEagerSidecart(site: ResolvedSite, status: string, config: MagicConfig) {
  const { keyId, source } = config;
  useEffect(() => {
    // Rebuilt from primitives: resolveConfig() returns a fresh object every
    // render, and depending on it directly would re-run this each time.
    if (status === "ready") ensureInstance(site, resolveConfig({ keyId, source }));
  }, [site, status, keyId, source]);
}

/** Subscribes a component to the store's checkout-hop error, reusing the same
 *  listener fan-out the cart badge uses. */
function useCheckoutError(siteSlug: string): string | null {
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    const store = storeFor(siteSlug);
    const notify = () => setMessage(store.checkoutError);
    store.listeners.add(notify);
    notify();
    return () => {
      store.listeners.delete(notify);
    };
  }, [siteSlug]);
  return message;
}

// ---- Buttons ----------------------------------------------------------------

export function MirrorAddToCart({
  site,
  product,
  className,
}: {
  site: ResolvedSite;
  product: MirrorProduct;
  className?: string;
}) {
  const config = resolveConfig();
  const { status, error } = useRazorpaySdk("sidecart", config);
  // The checkout hop needs magic-checkout.js too — loaded here, ahead of the
  // click, so window.Razorpay exists by the time the drawer fires
  // checkout_click (cheap: loadScript caches by URL).
  useRazorpaySdk("magicCheckout", config);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const checkoutError = useCheckoutError(site.slug);
  useEagerSidecart(site, status, config);

  const add = useCallback(() => {
    setRuntimeError(null);
    const store = storeFor(site.slug);
    store.quantities.set(product.slug, (store.quantities.get(product.slug) ?? 0) + 1);
    openSidecart(site, config, "add_to_cart", setRuntimeError);
  }, [site, config, product.slug]);

  const message = error ?? runtimeError ?? checkoutError;
  return (
    <>
      <button type="button" onClick={add} disabled={status !== "ready"} className={className}>
        {status === "loading" ? "Loading…" : site.razorpay.addToCartLabel}
      </button>
      {message ? <p className="mt-1 text-[10px] leading-tight text-amber-700">{message}</p> : null}
    </>
  );
}

export function MirrorCartIcon({
  site,
  className,
  children,
}: {
  site: ResolvedSite;
  className?: string;
  children: ReactNode;
}) {
  const config = resolveConfig();
  const { status } = useRazorpaySdk("sidecart", config);
  // Same eager magic-checkout.js load as MirrorAddToCart: the header icon can
  // be the only cart entry point on a page, and the drawer's Checkout button
  // must find window.Razorpay ready.
  useRazorpaySdk("magicCheckout", config);
  const [, setError] = useState<string | null>(null);
  const [count, setCount] = useState(0);
  useEagerSidecart(site, status, config);

  // Re-render the badge when any Add to Cart changes this site's shared cart.
  useEffect(() => {
    const store = storeFor(site.slug);
    const notify = () => setCount(cartCount(store));
    store.listeners.add(notify);
    notify();
    return () => {
      store.listeners.delete(notify);
    };
  }, [site.slug]);

  const open = useCallback(() => openSidecart(site, config, "cart_icon", setError), [site, config]);

  return (
    <button
      type="button"
      onClick={open}
      disabled={status !== "ready"}
      aria-label="Open cart"
      className={className}
    >
      {children}
      {count > 0 ? (
        <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--mirror-sale)] px-1 text-[10px] font-bold text-white">
          {count}
        </span>
      ) : null}
    </button>
  );
}
