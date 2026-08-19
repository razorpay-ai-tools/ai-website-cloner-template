"use client";

import { useCallback, useState } from "react";
import { toCheckoutTheme } from "@/razorpay-magic/brand";
import { resolveConfig, SOURCES } from "@/razorpay-magic/config";
import { useRazorpaySdk } from "@/razorpay-magic/useRazorpaySdk";
import { BOAT_BRAND } from "./data";

interface RazorpayInstance {
  open: () => void;
  on: (event: string, handler: (payload: unknown) => void) => void;
}

// Eight product cards each render a Buy Now, but the SDK owns a single shared
// checkout frame — one instance per card would leave seven fighting over it.
// So the instance is module-scoped: whichever card is clicked first constructs
// it, every card thereafter reuses it. (The demo total comes from the mock
// order, not the card, so reuse across products is faithful to what renders.)
let sharedInstance: RazorpayInstance | null = null;

export function BoatBuyNow({ className }: { className?: string }) {
  const config = resolveConfig();
  const { status, error } = useRazorpaySdk("magicCheckout", config);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  const open = useCallback(() => {
    setRuntimeError(null);
    if (sharedInstance) {
      sharedInstance.open();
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
        amount: config.amountPaise,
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
          ? { order_id: config.demoOrderId, one_click_checkout: true, show_address: true }
          : {}),
        prefill: { contact: "8888888888", email: "demo@example.com" },
        notes: { magic_mirror_demo: "true", mirrored_from: "boat-lifestyle.com" },
      });
      instance.on("payment.failed", () => setRuntimeError("Payment failed (demo environment)."));
      sharedInstance = instance;
      instance.open();
    } catch (cause) {
      setRuntimeError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [config]);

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
