"use client";

import { useCallback, useState } from "react";
import { toCheckoutTheme } from "@/razorpay-magic/brand";
import { resolveConfig, SOURCES } from "@/razorpay-magic/config";
import { useRazorpaySdk } from "@/razorpay-magic/useRazorpaySdk";
import { absoluteAssetUrl, type ResolvedSite } from "@/mirrors/resolve";
import type { MirrorProduct } from "@/mirrors/schema";

interface RazorpayInstance {
  open: () => void;
  close?: () => void;
  on: (event: string, handler: (payload: unknown) => void) => void;
}

// One instance PER SITE+PRODUCT, module-scoped and shared across renders: the
// order (and so the total) is fixed at construction, so switching products
// needs a fresh instance — but re-clicking the same product must reuse its
// existing one rather than pile up instances on the SDK's checkout frame.
// Keyed `${site.slug}:${product.slug}` because module scope survives
// client-side navigation between mirrors.
const instances = new Map<string, RazorpayInstance>();

/** Used only by the guided parent tour to retire the surface it opened. */
export function closeMirrorCheckouts(): void {
  for (const instance of instances.values()) instance.close?.();
}

export function MirrorBuyNow({
  site,
  product,
  className,
}: {
  site: ResolvedSite;
  product: MirrorProduct;
  className?: string;
}) {
  const config = resolveConfig();
  const { status, error } = useRazorpaySdk("magicCheckout", config);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  const open = useCallback(() => {
    setRuntimeError(null);
    const instanceKey = `${site.slug}:${product.slug}`;
    const existing = instances.get(instanceKey);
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
    const checkout = site.razorpay.checkout;
    // A wide logo (aspect > 2, e.g. boAt's 300x123 wordmark) is letterboxed
    // into checkout's 32px square and becomes unreadable, so it goes in as a
    // wordmark instead (free width, widget auto-monochromes it). Must be
    // absolute: the widget renders on the checkout origin, where a relative
    // path would 404. A runtime clone's logo is already an absolute remote URL,
    // so absoluteAssetUrl passes it through instead of double-prefixing.
    const logoUrl = absoluteAssetUrl(site, site.header.logo, window.location.origin);
    try {
      const instance = new Razorpay({
        key: config.keyId,
        // Total and line item come from the order the mock API serves for this
        // product's order id (MIRROR_ORDERS in mock-api/router.cjs), so the
        // checkout shows exactly the card the buyer clicked.
        amount: product.pricePaise,
        currency: site.currency.code,
        // theme.color flows from ONE source — the site's tokens — through the
        // white-contrast guard in brand.ts (checkoutThemeColor): primary when
        // it holds 3:1 against white, else the measured accent, else ink.
        ...toCheckoutTheme(
          { ...site.brand, logoUrl, accentColor: site.tokens.accent },
          { wideLogo: site.wideLogo }
        ),
        ...(source.supportsMagic
          ? { order_id: product.orderId, one_click_checkout: true, show_address: true }
          : {}),
        ...(checkout.prefill ? { prefill: checkout.prefill } : {}),
        // Provenance notes are mandatory and win over author notes.
        notes: {
          ...checkout.notes,
          magic_mirror_demo: "true",
          mirrored_from: site.provenance.sourceHost,
          product: product.slug,
        },
      });
      instance.on("payment.failed", () => setRuntimeError("Payment failed (demo environment)."));
      instances.set(instanceKey, instance);
      instance.open();
    } catch (cause) {
      setRuntimeError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [site, config, product]);

  return (
    <>
      {/* `data-mm-entry` is the STABLE hook the agent panel points at when it
          introduces this widget (see MirrorBridge). Matching on the visible
          label instead would break the moment a merchant's ctaLabel differs
          from "Buy Now", which it already does across the cloned registry. */}
      <button
        type="button"
        onClick={open}
        disabled={status !== "ready"}
        className={className}
        data-mm-entry="checkout"
      >
        {status === "loading" ? "Loading…" : site.razorpay.ctaLabel}
      </button>
      {(error ?? runtimeError) ? (
        <p className="mt-1 text-[10px] leading-tight text-amber-700">{error ?? runtimeError}</p>
      ) : null}
    </>
  );
}
