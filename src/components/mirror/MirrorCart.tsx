"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { toCheckoutTheme } from "@/razorpay-magic/brand";
import { resolveConfig, SOURCES, type MagicConfig } from "@/razorpay-magic/config";
import { useRazorpaySdk } from "@/razorpay-magic/useRazorpaySdk";
import { absoluteAssetUrl, pdpHref, type ResolvedSite } from "@/mirrors/resolve";
import type { MirrorMilestone, MirrorProduct } from "@/mirrors/schema";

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
  close?: () => void;
  /** Push a full RzpCartDetails into the drawer (razorpay-cart.ts public
   *  method): posts set_cart_data AND snapshots the cart into the SDK's
   *  options, so a later publish_init_data handshake (iframe reload) replays
   *  the same cart instead of an empty fixture. */
  setCartData: (cart: unknown) => void;
  /** Register a handler for events the iframe posts to the host page
   *  (razorpay-cart.ts `on`: every message with source:'sidecart' is fanned out
   *  to handlers by eventType via executeEventHandlerCb, payload only). */
  on: (eventType: string, handler: (payload?: unknown) => void) => void;
  /** Post a message into the drawer iframe (razorpay-cart.ts public method). */
  sendMessageToIframe: (message: unknown) => void;
}

interface CartStore {
  quantities: Map<string, number>; // product slug -> qty
  /** The gift line is DERIVED from the milestone, so it has no entry in
   *  `quantities` — but the drawer still renders a bin and a stepper next to it
   *  and a shopper will click them. Without this flag those controls are dead
   *  (verified: the line simply stayed). Set when the gift's own
   *  stepper/delete asks for quantity 0, cleared the moment the cart falls back
   *  under the gift threshold, so re-crossing re-offers the gift. */
  giftDismissed: boolean;
  instance: SidecartInstance | null;
  listeners: Set<() => void>;
  frameReady: boolean;
  /** Work that must not reach the iframe before it announces frame_loaded —
   *  both cart pushes and opens, flushed in the order it was queued. */
  pendingFrameTasks: Array<() => void>;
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
      giftDismissed: false,
      instance: null,
      listeners: new Set(),
      frameReady: false,
      pendingFrameTasks: [],
      checkoutInFlight: false,
      checkoutError: null,
    };
    stores.set(siteSlug, store);
  }
  return store;
}

/** Wake every React reader of this store (cart badge, inline error lines).
 *  Module-scope handlers mutate the store far from any component's setState,
 *  so this fan-out is the only thing that re-renders them. */
function notifyListeners(store: CartStore): void {
  store.listeners.forEach((listener) => listener());
}

/** Badge count: real products only, so it deliberately ignores the derived
 *  free-gift line (which is not in `quantities`). */
function cartCount(store: CartStore): number {
  let count = 0;
  for (const qty of store.quantities.values()) count += qty;
  return count;
}

// ---- Milestone rewards the host has to make real ----------------------------
//
// The drawer's milestone bar is DISPLAY ONLY: it announces "Free Gift" or
// "Extra 10% Off" as unlocked, but nothing in the iframe adds a gift line or a
// discount — that is the storefront integration's job, i.e. ours. So every
// unlock decision below goes through isMilestoneUnlocked(), which measures the
// same total the bar itself does.

/** Synthetic free-gift line identity: a key no catalogue slug can collide with,
 *  and numeric ids far above any catalogueItemId. */
const FREE_GIFT_KEY = "__magic_free_gift__";
const FREE_GIFT_ID = 900001;

/** THE id invariant: a drawer item/variant id is its catalogue index + 1 (ids
 *  start at 1 because 0 is not a usable Shopify variant id). Written once
 *  because three places depend on it — the cart lines, the upsell rail, and the
 *  add_to_cart handler that maps a clicked upsell id BACK to a product. */
function catalogueItemId(index: number): number {
  return index + 1;
}

function productForCatalogueItemId(site: ResolvedSite, id: number): MirrorProduct | undefined {
  return site.catalogue.products[id - 1];
}

/**
 * Has the cart crossed this milestone?
 *
 * The yardstick is the MRP subtotal — `original_total_price` — because that is
 * the exact number the drawer's own bar measures (sidecart-iframe's
 * getCurrentValueFromCart reads cart_value off it). Comparing the selling
 * subtotal here instead would make the bar say "unlocked" while the cart
 * disagreed.
 *
 * KNOWN CONSEQUENCE, deliberately kept: on a discounted cart the MRP subtotal
 * is the LARGER number, so a milestone can unlock while the selling total is
 * still under the stated threshold (e.g. "Extra 10% Off above ₹1,499" firing at
 * a ₹1,349 selling total). The discount arithmetic itself is correct; only the
 * unlock point is generous. Changing it would desync us from the bar.
 */
function isMilestoneUnlocked(milestone: MirrorMilestone, mrpSubtotalPaise: number): boolean {
  return mrpSubtotalPaise >= milestone.thresholdPaise;
}

interface RzpLineItem {
  sku: string;
  name: string;
  type: string;
  price: number;
  line_price: number;
  original_line_price: number;
  final_line_price: number;
  weight: number;
  quantity: number;
  image_url: string;
  variant_id: number;
  variant_labels: string[];
  product_id: number;
  description: string;
  offer_price: number;
  product_url: string;
  key: string;
  line_level_discount_allocations: Array<{ title: string; amount: number }>;
  /** Aliases for the mock order-mint route, which maps item.title/item.image/
   *  item.id into the checkout order's line items. Extra keys are inert in the
   *  drawer. */
  id: number;
  title: string;
  image: string;
  /** Stock fields — see IN_STOCK. */
  available: boolean;
  inventory: number;
  inventory_tracked: boolean;
  inventory_policy: string;
}

/** The drawer filters items on stock, and the two rendering modes read
 *  DIFFERENT fields: integration mode checks `available`, rule-based mode checks
 *  the inventory trio. Set both or items vanish with no warning at all — the
 *  line simply never renders. Spread into every line item and upsell variant. */
const IN_STOCK = {
  available: true,
  inventory: 10,
  inventory_tracked: true,
  inventory_policy: "DENY",
} as const;

/** Rupee amount a milestone label promises, in paise. "Extra 10% Off" → 10% of
 *  the selling subtotal; "₹500 off" → flat 50000. Unparseable labels yield 0 —
 *  a missing discount beats an invented one. */
function milestoneDiscountPaise(label: string, sellingSubtotalPaise: number): number {
  const percent = label.match(/(\d+(?:\.\d+)?)\s*%/);
  if (percent) return Math.round((Number(percent[1]) / 100) * sellingSubtotalPaise);
  const flat = label.match(/(?:₹|rs\.?|inr)\s*([\d,]+)/i);
  if (flat) return Math.min(sellingSubtotalPaise, Math.round(Number(flat[1].replace(/,/g, "")) * 100));
  return 0;
}

/** The product whose MRP the free gift wears: first upsell product (already a
 *  curated hero for this site), else the first catalogue product. */
function freeGiftSourceProduct(site: ResolvedSite): MirrorProduct | undefined {
  const slug = site.razorpay.sidecart.upsellSlugs?.[0];
  return (slug ? site.productsBySlug[slug] : undefined) ?? site.catalogue.products[0];
}

/** One cart line for a real catalogue product, at `index` in the catalogue. */
function productLineItem(
  site: ResolvedSite,
  product: MirrorProduct,
  index: number,
  quantity: number,
  origin: string,
): RzpLineItem {
  const mrpPaise = product.mrpPaise ?? product.pricePaise;
  const lineDiscount = (mrpPaise - product.pricePaise) * quantity;
  // Absolute for the drawer iframe, but a runtime clone's image is ALREADY an
  // absolute CDN URL — absoluteAssetUrl won't double-prefix it.
  const image = absoluteAssetUrl(site, product.image, origin);
  const id = catalogueItemId(index);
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
    image_url: image,
    variant_id: id,
    variant_labels: [],
    product_id: id,
    description: product.feature ?? "",
    offer_price: product.pricePaise,
    product_url: origin + pdpHref(site.slug, product.slug),
    key: product.slug,
    // MRP-vs-selling gap as a per-line allocation: the drawer's amount library
    // needs it to walk original_total_price (MRP) back down to the selling
    // subtotal, and CartItems renders it as the green savings tag.
    line_level_discount_allocations:
      lineDiscount > 0 ? [{ title: "Sale discount", amount: lineDiscount }] : [],
    id,
    title: product.title,
    image,
    ...IN_STOCK,
  };
}

/** The synthetic ₹0 gift line, wearing `giftProduct`'s MRP so the drawer paints
 *  the struck-through price (it strikes whenever price ≠ original_line_price).
 *  Its own identity is FREE_GIFT_*, never a catalogue id. */
function freeGiftLineItem(
  site: ResolvedSite,
  giftProduct: MirrorProduct,
  milestone: MirrorMilestone,
  origin: string,
): RzpLineItem {
  // Full title, not shortTitle: a clone truncates shortTitle to 40 chars, which
  // leaves the gift reading "…Refill Pack 500" with the unit lopped off. The
  // drawer line-clamps to two lines anyway.
  const title = `Free Gift — ${giftProduct.title}`;
  const image = absoluteAssetUrl(site, giftProduct.image, origin);
  return {
    sku: FREE_GIFT_KEY,
    name: title,
    type: "physical",
    price: 0,
    line_price: 0,
    original_line_price: giftProduct.mrpPaise ?? giftProduct.pricePaise,
    final_line_price: 0,
    weight: 0,
    quantity: 1,
    image_url: image,
    variant_id: FREE_GIFT_ID,
    variant_labels: [milestone.label],
    product_id: FREE_GIFT_ID,
    description: milestone.label,
    offer_price: 0,
    product_url: origin + pdpHref(site.slug, giftProduct.slug),
    key: FREE_GIFT_KEY,
    line_level_discount_allocations: [],
    id: FREE_GIFT_ID,
    title,
    image,
    ...IN_STOCK,
  };
}

/** Build RzpCartDetails from the current cart. Shopify semantics, which the
 *  drawer follows: original_total_price is the MRP total — the amount library
 *  initialises from it and subtracts every line-level and cart-level deduction
 *  to reach the grand total, and the milestone bar reads it as cart_value.
 *  total_price mirrors that grand total for the order mint, so the drawer and
 *  the checkout order can never disagree. */
export function buildCartDetails(
  site: ResolvedSite,
  quantities: Map<string, number>,
  options: { giftDismissed?: boolean } = {},
) {
  const origin = window.location.origin;
  const line_items: RzpLineItem[] = site.catalogue.products.flatMap((product, index) => {
    const quantity = quantities.get(product.slug);
    return quantity === undefined ? [] : [productLineItem(site, product, index, quantity, origin)];
  });

  const mrpSubtotal = line_items.reduce((sum, item) => sum + item.original_line_price, 0);
  const sellingSubtotal = line_items.reduce((sum, item) => sum + item.final_line_price, 0);
  let item_count = line_items.reduce((sum, item) => sum + item.quantity, 0);

  const milestones = site.razorpay.sidecart.milestones ?? [];

  // Free gift: crossed ⇒ a synthetic ₹0 line, dropped again the moment the cart
  // dips back under. EXCLUDED from every total on purpose: including its MRP in
  // original_total_price would inflate the milestone bar's own progress (a gift
  // that keeps its own milestone unlocked), and a matching allocation would
  // then be needed just to cancel it back out.
  const giftMilestone = options.giftDismissed
    ? undefined
    : milestones.find((m) => m.type === "free_gift" && isMilestoneUnlocked(m, mrpSubtotal));
  const giftProduct = giftMilestone && line_items.length > 0 ? freeGiftSourceProduct(site) : undefined;
  if (giftMilestone && giftProduct) {
    line_items.push(freeGiftLineItem(site, giftProduct, giftMilestone, origin));
    item_count += 1;
  }

  // Discount milestone: the highest crossed one becomes a cart-level
  // application ({title, amount} — the shape initializeAmountLibraryWith-
  // PreDiscount reads) AND comes off total_price, so the minted order charges
  // exactly what the drawer's grand total shows.
  const crossedDiscount = milestones
    .filter((m) => m.type === "discount" && isMilestoneUnlocked(m, mrpSubtotal))
    .at(-1);
  const cartDiscount = crossedDiscount
    ? milestoneDiscountPaise(crossedDiscount.label, sellingSubtotal)
    : 0;

  const total_price = sellingSubtotal - cartDiscount;
  return {
    original_total_price: mrpSubtotal,
    total_price,
    items_subtotal_price: sellingSubtotal,
    total_discount: mrpSubtotal - sellingSubtotal + cartDiscount,
    item_count,
    cart_level_discount_applications:
      cartDiscount > 0 && crossedDiscount
        ? [{ title: crossedDiscount.label, amount: cartDiscount }]
        : [],
    line_items,
    token: undefined,
    note: "",
  };
}

/** MRP subtotal of the current cart, the number every milestone threshold is
 *  measured against (see buildCartDetails). Cheap enough to recompute. */
function mrpSubtotalOf(site: ResolvedSite, quantities: Map<string, number>): number {
  let total = 0;
  for (const [slug, quantity] of quantities) {
    const product = site.productsBySlug[slug];
    if (product) total += (product.mrpPaise ?? product.pricePaise) * quantity;
  }
  return total;
}

/** THE store-aware cart builder — every caller goes through this, never
 *  buildCartDetails directly, so the dismissed-gift flag can never be read by
 *  one code path and ignored by another. Clearing it here (rather than at the
 *  moment of some mutation) means "cart fell back under the gift threshold" is
 *  evaluated on the same numbers the gift decision itself uses. */
function cartFor(site: ResolvedSite, store: CartStore) {
  if (store.giftDismissed) {
    const giftMilestone = (site.razorpay.sidecart.milestones ?? []).find((m) => m.type === "free_gift");
    if (!giftMilestone || !isMilestoneUnlocked(giftMilestone, mrpSubtotalOf(site, store.quantities))) {
      store.giftDismissed = false;
    }
  }
  return buildCartDetails(site, store.quantities, { giftDismissed: store.giftDismissed });
}

/** THE one path that moves host-side cart mutations into the drawer: rebuild
 *  RzpCartDetails from the store and push it via the SDK's setCartData
 *  (set_cart_data + options snapshot). The iframe silently drops messages
 *  posted before its listeners attach, so pre-ready pushes queue behind the
 *  frame_loaded handshake instead of vanishing. Also fans out to the React
 *  listeners so badges re-render on the same beat. */
function pushCartToDrawer(site: ResolvedSite, store: CartStore) {
  notifyListeners(store);
  const instance = store.instance;
  if (!instance) return;
  const push = () => instance.setCartData(cartFor(site, store));
  if (store.frameReady) push();
  else store.pendingFrameTasks.push(push);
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
      store.pendingFrameTasks.splice(0).forEach((task) => task());
    }
  });
}

/** Static upsell rail (isRuleBased:false) built from this site's own
 *  catalogue: zero network, and its ids are the same catalogueItemId values the
 *  cart lines carry, so the add_to_cart host handler below maps a clicked
 *  upsell straight back to a product. */
function upsellRecommendations(site: ResolvedSite) {
  const slugs = site.razorpay.sidecart.upsellSlugs ?? [];
  const origin = window.location.origin;
  const products = site.catalogue.products;
  // Iterated in the ORDER THE CONFIG DECLARES, which is the order the rail
  // renders; slugs that name nothing in this catalogue are dropped.
  return slugs
    .map((slug) => products.findIndex((product) => product.slug === slug))
    .filter((index) => index >= 0)
    .map((index) => {
      const product = products[index];
      const id = catalogueItemId(index);
      const image = absoluteAssetUrl(site, product.image, origin);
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
        variants: [
          {
            id,
            title: "Default",
            price: product.pricePaise,
            compare_at_price: compareAt,
            image,
            ...IN_STOCK,
          },
        ],
      };
    });
}

/** The site's Sidecart instance, constructed on first use. Returns null only
 *  when sidecart.js has not finished loading (window.RazorpayCart missing), so
 *  callers can say so instead of failing silently. */
function ensureInstance(site: ResolvedSite, config: MagicConfig): SidecartInstance | null {
  const store = storeFor(site.slug);
  if (store.instance) return store.instance;
  const RazorpayCart = (window as unknown as { RazorpayCart?: new (o: unknown) => SidecartInstance }).RazorpayCart;
  if (!RazorpayCart) return null;
  watchFrameLoaded(store);

  const sidecart = site.razorpay.sidecart;
  const milestones = sidecart.milestones ?? [];
  const banner = sidecart.messageBanner;
  const recommendations = upsellRecommendations(site);

  // floatingWidget is not optional in practice: setCartData dereferences
  // options.floatingWidget.isEnabled and throws without it. Feature flags read
  // constructor options FIRST (?? fallback to the sidecart config API), so
  // everything the site config declares is wired here.
  const instance = new RazorpayCart({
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
  store.instance = instance;
  wireAsyncEvents(site, store, instance);
  wireCheckoutClick(site, store, config, instance);
  return instance;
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
function wireAsyncEvents(site: ResolvedSite, store: CartStore, instance: SidecartInstance) {
  const reply = (messageId: string, data: unknown) => {
    instance.sendMessageToIframe({
      source: "sidecart",
      eventType: "async_event:response",
      payload: { messageId, success: true, data },
    });
  };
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
          const product = productForCatalogueItemId(site, Number(item.id));
          if (!product) continue;
          const qty = Math.max(1, Math.floor(Number(item.quantity)) || 1);
          store.quantities.set(product.slug, (store.quantities.get(product.slug) ?? 0) + qty);
        }
        reply(event.messageId, { updated_cart: cartFor(site, store) });
        // Belt-and-braces set_cart_data on top of the reply: the reply settles
        // the drawer's pending promise, the push guarantees the rendered cart
        // converges on the store even if a response is mis-shaped or dropped.
        pushCartToDrawer(site, store);
        break;
      }
      case "update_cart": {
        // Line-item stepper/delete (CartItems.svelte handleCounterClick):
        // data = {method:'CHANGE', itemId: line item `key` (our product slug),
        // quantity: ABSOLUTE new quantity, 0 = remove}. Response is the bare
        // RzpCartDetails (unwrapped). Only REAL products mutate `quantities`:
        // __magic_free_gift__ must never leak in there — the gift exists purely
        // as a function of the milestone threshold, recomputed on every
        // rebuild. Its bin/stepper instead flips the dismissal flag, so the
        // control does something visible rather than nothing; a "+" on a gift
        // is ignored outright (one gift is one gift).
        const data = event.data as { itemId?: string; quantity?: number } | undefined;
        const quantity = Math.max(0, Math.floor(Number(data?.quantity)) || 0);
        if (data?.itemId === FREE_GIFT_KEY) {
          if (quantity === 0) store.giftDismissed = true;
        } else if (data?.itemId && site.productsBySlug[data.itemId]) {
          if (quantity === 0) store.quantities.delete(data.itemId);
          else store.quantities.set(data.itemId, quantity);
        }
        reply(event.messageId, cartFor(site, store));
        pushCartToDrawer(site, store);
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
        reply(event.messageId, cartFor(site, store));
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
  close?: () => void;
  on: (event: string, handler: (payload: unknown) => void) => void;
}

const activeCartCheckouts = new Set<MagicCheckoutInstance>();

/** Used only by the guided parent tour to retire whichever cart surface it opened. */
export function closeMirrorCarts(): void {
  for (const store of stores.values()) store.instance?.close?.();
  for (const instance of activeCartCheckouts) instance.close?.();
  activeCartCheckouts.clear();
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
  const cart = cartFor(site, store);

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
  // where a relative path would 404, so it must go in absolute. A runtime
  // clone's logo is already an absolute remote URL and passes through as-is.
  const logoUrl = absoluteAssetUrl(site, site.header.logo, window.location.origin);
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
  activeCartCheckouts.add(instance);
  instance.on("payment.failed", () => {
    store.checkoutError = "Payment failed (demo environment).";
    notifyListeners(store);
  });

  // The drawer dismisses itself right after emitting checkout_click; opening
  // under its close animation leaves two backdrops fighting, so wait it out.
  await new Promise((resolve) => window.setTimeout(resolve, 350));
  instance.open();
}

function wireCheckoutClick(
  site: ResolvedSite,
  store: CartStore,
  config: MagicConfig,
  instance: SidecartInstance,
) {
  instance.on("checkout_click", (raw?: unknown) => {
    const payload = raw as { contact?: string; email?: string } | undefined;
    if (store.checkoutInFlight) return;
    store.checkoutInFlight = true;
    store.checkoutError = null;
    notifyListeners(store);
    openMagicCheckout(site, store, config, payload)
      .catch((cause: unknown) => {
        // Mock down or the mint route not restarted in yet: report inline like
        // every other sidecart failure — never a crash, never a silent no-op.
        store.checkoutError = cause instanceof Error ? cause.message : String(cause);
      })
      .finally(() => {
        store.checkoutInFlight = false;
        notifyListeners(store);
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
  const instance = ensureInstance(site, config);
  if (!instance) {
    setError("Sidecart is still loading.");
    return;
  }
  try {
    const doOpen = () => {
      // Data and visibility as SEPARATE steps, both rebuilt at flush time:
      // setCartData is the same single push path every mutation uses (an
      // open() that is already open still refreshes its numbers), then a
      // cart-less open() just shows the frame.
      instance.setCartData(cartFor(site, store));
      instance.open("default", { source });
    };
    if (store.frameReady) {
      doOpen();
    } else {
      // Queue on frame_loaded, with a fallback in case that event fired before
      // our listener existed (then the frame is loaded and opening is safe).
      store.pendingFrameTasks.push(doOpen);
      window.setTimeout(() => {
        if (!store.frameReady && store.pendingFrameTasks.length) {
          store.pendingFrameTasks.splice(0);
          doOpen();
        }
      }, 1500);
    }
    notifyListeners(store);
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
      {/* THE primary sidecart entry point. The agent panel introduces the
          drawer by pointing at the button that opens it, not at the header
          icon — a merchant watching the tour is looking at the CTA column, and
          on a product grid this is the one nearest whatever they scrolled to.
          Matching on the visible label instead would break the moment a
          merchant's addToCartLabel differs, which it already does across the
          cloned registry. */}
      <button
        type="button"
        onClick={add}
        disabled={status !== "ready"}
        className={className}
        data-mm-entry="sidecart"
      >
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

  // This icon is a bare glyph in the header: it has nowhere to paint the inline
  // failure line the CTA buttons use, and a header that grows text would shift
  // the whole page. So an open failure goes to the console instead of being
  // dropped on the floor — the button is already disabled until the SDK is
  // ready, so in practice only a broken sidecart.js can reach it.
  const open = useCallback(
    () =>
      openSidecart(site, config, "cart_icon", (message) =>
        console.warn(`[mirror] cart icon could not open the sidecart: ${message}`),
      ),
    [site, config],
  );

  return (
    <button
      type="button"
      onClick={open}
      disabled={status !== "ready"}
      aria-label="Open cart"
      className={className}
      // Stable hook for the agent panel's spotlight — see MirrorBridge.
      data-mm-entry="sidecart"
      // SECONDARY, because this icon is sticky: it is permanently near the
      // viewport centre and would win the nearest-to-centre contest against
      // every real Add to Cart on the page. It carries the mark only when a
      // page offers no Add to Cart at all.
      data-mm-entry-role="secondary"
      // "This is wired" marker, and only while the corner is free: the count
      // badge below sits in the same top-right spot and is the stronger signal
      // once the buyer has actually added something.
      data-mm-hot={status === "ready" && count === 0 ? "" : undefined}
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
