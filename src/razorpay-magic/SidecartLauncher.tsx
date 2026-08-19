"use client";

import { useCallback, useRef, useState, type ReactNode } from "react";
import { FALLBACK_BRAND, readableTextOn, type BrandTokens } from "./brand";
import { resolveConfig, type MagicConfig } from "./config";
import { useRazorpaySdk } from "./useRazorpaySdk";

interface RazorpayCartInstance {
  /** The SDK exposes only open(); theme is fixed at construction. */
  open: () => void;
}

export interface SidecartLauncherProps {
  className?: string;
  config?: Partial<MagicConfig>;
  /** Merchant identity from the clone, so the drawer's accent matches the shop. */
  brand?: BrandTokens;
  /** Button content. Defaults to the cart glyph for the floating FAB; pass text
   *  (e.g. "Add to Cart") when the launcher stands in for a store's own CTA. */
  label?: ReactNode;
}

/** Floating launcher for Razorpay's real Sidecart. */
export function SidecartLauncher({ className, config: overrides, brand = FALLBACK_BRAND, label = "🛒" }: SidecartLauncherProps) {
  const config = resolveConfig(overrides);
  const { status, error } = useRazorpaySdk("sidecart", config);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  // One instance: the SDK owns a single shared drawer iframe, so constructing a
  // new one per click leaves several competing for it.
  const instanceRef = useRef<RazorpayCartInstance | null>(null);

  const open = useCallback(() => {
    setRuntimeError(null);

    if (instanceRef.current) {
      instanceRef.current.open();
      return;
    }

    const RazorpayCart = (window as unknown as { RazorpayCart?: new (o: unknown) => RazorpayCartInstance })
      .RazorpayCart;
    if (!RazorpayCart) {
      setRuntimeError("Sidecart SDK is not on the page yet.");
      return;
    }
    try {
      // sidecart.js builds its iframe at script load, so instantiating here is
      // cheap — this just opens the drawer.
      const instance = new RazorpayCart({ key: config.keyId, theme: { color: brand.primaryColor } });
      instanceRef.current = instance;
      instance.open();
    } catch (cause) {
      setRuntimeError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [config.keyId, brand.primaryColor]);

  const message = error ?? runtimeError;

  return (
    <>
      <button
        type="button"
        onClick={open}
        disabled={status !== "ready"}
        aria-label="Open Razorpay Sidecart"
        className={
          className ??
          "fixed bottom-5 right-5 z-50 flex h-14 w-14 items-center justify-center rounded-full text-2xl shadow-lg transition hover:brightness-110 disabled:opacity-50"
        }
        // The launcher sits on the merchant's page, so it takes the merchant's
        // colour, with a foreground chosen for contrast against it.
        style={
          className
            ? undefined
            : { backgroundColor: brand.primaryColor, color: readableTextOn(brand.primaryColor) }
        }
      >
        {label}
      </button>
      {message ? (
        <p className="fixed bottom-24 right-5 z-50 max-w-xs rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          {message}
        </p>
      ) : null}
    </>
  );
}
