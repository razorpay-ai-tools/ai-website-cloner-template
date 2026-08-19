"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { resolveConfig } from "@/razorpay-magic/config";
import { useRazorpaySdk } from "@/razorpay-magic/useRazorpaySdk";
import { BOAT_PRODUCTS, type BoatProduct } from "./data";

// ---- Real cart state driving the real Sidecart -----------------------------
//
// The Sidecart SDK accepts a full cart on open(): open('default', { cart }) →
// set_cart_data. The shape (RzpCartDetails) mirrors Shopify's /cart.js, so the
// drawer renders OUR products — names, images, quantities, savings — instead of
// its fixture. Module-scoped so every Add to Cart button and the header icon
// share one cart and one SDK instance.

interface SidecartInstance {
  open: (mode: "default" | "floating", options: { source: string; cart?: unknown }) => void;
}

const quantities = new Map<string, number>(); // slug -> qty
let cartInstance: SidecartInstance | null = null;
const listeners = new Set<() => void>();

function cartCount(): number {
  let count = 0;
  for (const qty of quantities.values()) count += qty;
  return count;
}

/** Build RzpCartDetails from the current cart. Shopify semantics, which the
 *  drawer follows: original_total_price is the SELLING-price total (the drawer
 *  renders it directly as Cart total/Grand Total), while per-line
 *  original_line_price carries MRP and drives the item strikethrough. */
function buildCartDetails() {
  const origin = window.location.origin;
  const inCart = BOAT_PRODUCTS.filter((product) => quantities.has(product.slug));
  const line_items = inCart.map((product, index) => {
    const quantity = quantities.get(product.slug) ?? 1;
    return {
      sku: product.slug,
      name: product.title,
      type: "physical",
      price: product.pricePaise,
      line_price: product.pricePaise * quantity,
      original_line_price: product.mrpPaise * quantity,
      final_line_price: product.pricePaise * quantity,
      weight: 0,
      quantity,
      image_url: origin + product.image,
      variant_id: index + 1,
      variant_labels: [],
      product_id: index + 1,
      description: product.feature,
      offer_price: product.pricePaise,
      product_url: `${origin}/mirror/boat-lifestyle/products/${product.slug}`,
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
    item_count: cartCount(),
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
let frameReady = false;
const pendingOpens: Array<() => void> = [];

function watchFrameLoaded() {
  window.addEventListener("message", (event: MessageEvent) => {
    let data: { source?: string; eventType?: string } | undefined;
    try {
      data = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
    } catch {
      return;
    }
    if (data?.source === "sidecart" && data.eventType === "frame_loaded" && !frameReady) {
      frameReady = true;
      pendingOpens.splice(0).forEach((fn) => fn());
    }
  });
}

function ensureInstance(config: { keyId: string }): boolean {
  if (cartInstance) return true;
  const RazorpayCart = (window as unknown as { RazorpayCart?: new (o: unknown) => SidecartInstance }).RazorpayCart;
  if (!RazorpayCart) return false;
  watchFrameLoaded();
  // floatingWidget is not optional in practice: setCartData dereferences
  // options.floatingWidget.isEnabled and throws without it.
  cartInstance = new RazorpayCart({
    key: config.keyId,
    theme: { color: "#1a2024" },
    floatingWidget: { isEnabled: false },
  });
  return true;
}

function openSidecart(config: { keyId: string }, source: string, setError: (message: string) => void) {
  if (!ensureInstance(config)) {
    setError("Sidecart is still loading.");
    return;
  }
  try {
    const doOpen = () => {
      cartInstance?.open("default", { source, cart: buildCartDetails() });
    };
    if (frameReady) {
      doOpen();
    } else {
      // Queue on frame_loaded, with a fallback in case that event fired before
      // our listener existed (then the frame is loaded and opening is safe).
      pendingOpens.push(doOpen);
      window.setTimeout(() => {
        if (!frameReady && pendingOpens.length) {
          pendingOpens.splice(0);
          doOpen();
        }
      }, 1500);
    }
    listeners.forEach((notify) => notify());
  } catch (cause) {
    setError(cause instanceof Error ? cause.message : String(cause));
  }
}

/** Construct the SDK instance as soon as sidecart.js is ready, so the iframe's
 *  frame_loaded handshake completes long before the first human click. */
function useEagerSidecart(status: string, keyId: string) {
  useEffect(() => {
    if (status === "ready") ensureInstance({ keyId });
  }, [status, keyId]);
}

// ---- Buttons ----------------------------------------------------------------

export function BoatAddToCart({ product, className }: { product: BoatProduct; className?: string }) {
  const config = resolveConfig();
  const { status, error } = useRazorpaySdk("sidecart", config);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  useEagerSidecart(status, config.keyId);

  const add = useCallback(() => {
    setRuntimeError(null);
    quantities.set(product.slug, (quantities.get(product.slug) ?? 0) + 1);
    openSidecart(config, "add_to_cart", setRuntimeError);
  }, [config, product.slug]);

  return (
    <>
      <button type="button" onClick={add} disabled={status !== "ready"} className={className}>
        {status === "loading" ? "Loading…" : "Add to Cart"}
      </button>
      {(error ?? runtimeError) ? (
        <p className="mt-1 text-[10px] leading-tight text-amber-700">{error ?? runtimeError}</p>
      ) : null}
    </>
  );
}

export function BoatCartIcon({ className, children }: { className?: string; children: ReactNode }) {
  const config = resolveConfig();
  const { status } = useRazorpaySdk("sidecart", config);
  const [, setError] = useState<string | null>(null);
  const [count, setCount] = useState(0);
  useEagerSidecart(status, config.keyId);

  // Re-render the badge when any Add to Cart changes the shared cart.
  useEffect(() => {
    const notify = () => setCount(cartCount());
    listeners.add(notify);
    notify();
    return () => {
      listeners.delete(notify);
    };
  }, []);

  const open = useCallback(() => openSidecart(config, "cart_icon", setError), [config]);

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
        <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[#ff0000] px-1 text-[10px] font-bold text-white">
          {count}
        </span>
      ) : null}
    </button>
  );
}
