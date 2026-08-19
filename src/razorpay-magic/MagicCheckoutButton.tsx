"use client";

import { useCallback, useRef, useState } from "react";
import { FALLBACK_BRAND, toCheckoutTheme, type BrandTokens } from "./brand";
import { resolveConfig, SOURCES, type MagicConfig } from "./config";

import { useRazorpaySdk } from "./useRazorpaySdk";

export interface CartLineItem {
  name: string;
  quantity: number;
  /** Per-unit price in paise. */
  pricePaise: number;
  imageUrl?: string;
}

export interface MagicCheckoutButtonProps {
  /** Cart contents scraped from the cloned page. Drives the checkout total. */
  lineItems?: CartLineItem[];
  amountPaise?: number;
  label?: string;
  className?: string;
  config?: Partial<MagicConfig>;
  /** The merchant's identity, lifted from the clone, so the checkout carries
   *  their name, logo and colour instead of Razorpay's defaults. */
  brand?: BrandTokens;
}

interface RazorpayInstance {
  open: () => void;
  on: (event: string, handler: (payload: unknown) => void) => void;
}

export function MagicCheckoutButton({
  lineItems,
  amountPaise,
  label,
  className,
  config: overrides,
  brand = FALLBACK_BRAND,
}: MagicCheckoutButtonProps) {
  const config = resolveConfig(overrides);
  const { status, error } = useRazorpaySdk("magicCheckout", config);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  const total =
    amountPaise ??
    (lineItems?.length
      ? lineItems.reduce((sum, item) => sum + item.pricePaise * item.quantity, 0)
      : config.amountPaise);

  // One instance, reused. The SDK owns a single shared checkout frame, so a new
  // instance per click leaves several fighting over it — the first click opens
  // and every later one silently leaves the frame collapsed to 0×0.
  const instanceRef = useRef<RazorpayInstance | null>(null);

  const open = useCallback(() => {
    setRuntimeError(null);

    if (instanceRef.current) {
      instanceRef.current.open();
      return;
    }

    const Razorpay = (window as unknown as { Razorpay?: new (o: unknown) => RazorpayInstance }).Razorpay;
    if (!Razorpay) {
      setRuntimeError("Razorpay SDK is not on the page yet.");
      return;
    }

    const source = SOURCES[config.source];
    try {
      const instance = new Razorpay({
        key: config.keyId,
        amount: total,
        currency: "INR",
        // Merchant identity and full theme surface: name, logo, locale, colours,
        // fonts. Unknown or mistyped option keys are dropped silently by the
        // SDK, so this mapping only emits keys it actually honours.
        ...toCheckoutTheme(brand),
        // Magic needs an order carrying line items. Only the local mock API can
        // serve one without a backend, so this is attached for that source only;
        // hosted would reject an order id it has never issued.
        ...(source.supportsMagic
          ? { order_id: config.demoOrderId, one_click_checkout: true, show_address: true }
          : {}),
        prefill: { contact: "8888888888", email: "demo@example.com" },
        notes: { magic_mirror_demo: "true" },
      });

      instance.on("payment.failed", () => setRuntimeError("Payment failed (demo environment)."));
      instanceRef.current = instance;
      instance.open();
    } catch (cause) {
      setRuntimeError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [config, total, brand]);

  const blocked = status !== "ready";
  const message = error ?? runtimeError;

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        onClick={open}
        disabled={blocked}
        className={
          className ??
          "w-full rounded-lg bg-[#3395ff] px-6 py-3.5 text-sm font-bold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
        }
      >
        {status === "loading" ? "Loading Magic Checkout…" : (label ?? "Buy now with Magic Checkout")}
      </button>

      {message ? (
        <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900">
          {message}
        </p>
      ) : null}

      {status === "ready" && !SOURCES[config.source].supportsMagic ? (
        <p className="text-xs text-neutral-500">
          Hosted source renders Razorpay checkout, but not Magic — one-click needs the
          <code className="mx-1">one_click_checkout</code>
          feature flag and a line-items order from the API.
        </p>
      ) : null}
    </div>
  );
}
