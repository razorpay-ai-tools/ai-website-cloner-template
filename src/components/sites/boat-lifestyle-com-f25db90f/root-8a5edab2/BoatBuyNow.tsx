"use client";

import { useCallback, useState } from "react";
import { toCheckoutTheme } from "@/razorpay-magic/brand";
import { resolveConfig, SOURCES } from "@/razorpay-magic/config";
import { useRazorpaySdk } from "@/razorpay-magic/useRazorpaySdk";
import { BOAT_BRAND, type BoatProduct } from "./data";

interface RazorpayInstance {
  open: () => void;
  on: (event: string, handler: (payload: unknown) => void) => void;
}

// One instance PER PRODUCT, module-scoped and shared across renders: the order
// (and so the total) is fixed at construction, so switching products needs a
// fresh instance — but re-clicking the same product must reuse its existing one
// rather than pile up instances on the SDK's checkout frame.
const instances = new Map<string, RazorpayInstance>();

export function BoatBuyNow({ product, className }: { product: BoatProduct; className?: string }) {
  const config = resolveConfig();
  const { status, error } = useRazorpaySdk("magicCheckout", config);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  const open = useCallback(() => {
    setRuntimeError(null);
    const existing = instances.get(product.slug);
    if (existing) {
      existing.open();
      return;
    }
    const Razorpay = (window as unknown as { Razorpay?: new (o: unknown) => RazorpayInstance }).Razorpay;
    if (!Razorpay) {
      setRuntimeError("Magic Checkout is still loading.");
      return;
    }
    const source = SOURCES[config.source];
    try {
      const instance = new Razorpay({
        key: config.keyId,
        // Total and line item come from the order the mock API serves for this
        // product's order id (MIRROR_ORDERS in mock-api/router.cjs), so the
        // checkout shows exactly the card the buyer clicked.
        amount: product.pricePaise,
        currency: "INR",
        // The boAt logo is 300x123 — letterboxed into checkout's 32px square it
        // becomes unreadable, so it goes in as a wordmark (free width, widget
        // auto-monochromes it). Must be absolute: the widget renders on the
        // checkout origin, where a relative path would 404.
        ...toCheckoutTheme(
          { ...BOAT_BRAND, logoUrl: `${window.location.origin}/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/brand/boat-logo.svg` },
          { wideLogo: true },
        ),
        ...(source.supportsMagic
          ? { order_id: product.orderId, one_click_checkout: true, show_address: true }
          : {}),
        prefill: { contact: "8888888888", email: "demo@example.com" },
        notes: { magic_mirror_demo: "true", mirrored_from: "boat-lifestyle.com", product: product.slug },
      });
      instance.on("payment.failed", () => setRuntimeError("Payment failed (demo environment)."));
      instances.set(product.slug, instance);
      instance.open();
    } catch (cause) {
      setRuntimeError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [config, product]);

  return (
    <>
      <button type="button" onClick={open} disabled={status !== "ready"} className={className}>
        {status === "loading" ? "Loading…" : "Buy Now"}
      </button>
      {(error ?? runtimeError) ? (
        <p className="mt-1 text-[10px] leading-tight text-amber-700">{error ?? runtimeError}</p>
      ) : null}
    </>
  );
}
