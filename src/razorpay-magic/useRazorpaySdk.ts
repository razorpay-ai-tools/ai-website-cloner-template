"use client";

import { useEffect, useState } from "react";
import { SOURCES, sdkUrl, type MagicConfig, type MagicSource } from "./config";

type SdkKind = "magicCheckout" | "sidecart" | "razorpayId";
type Status = "loading" | "ready" | "error";

/** Each SDK reads its config off a global exactly once, at script init. So the
 *  global must exist BEFORE the script tag is appended — setting it afterwards
 *  is silently ignored and the widget talks to production instead.
 *
 *  Note the SDK then replaces that global with its own constructor, so
 *  `window.Razorpay.config` reading null afterwards is expected, not a failure.
 *  Confirm the config landed by checking where the iframe points. */
function seedConfig(kind: SdkKind, source: MagicSource): void {
  const cfg = SOURCES[source];
  const w = window as unknown as Record<string, { config?: unknown }>;

  if (kind === "magicCheckout") {
    w.Razorpay = {
      ...(w.Razorpay ?? {}),
      config: { api: cfg.api, frameApi: cfg.api, frame: cfg.checkoutFrame },
    };
  } else if (kind === "sidecart") {
    w.RazorpayCart = {
      ...(w.RazorpayCart ?? {}),
      config: { api: cfg.origin, frame: `${cfg.origin}/sidecart.html` },
    };
  }
  // razorpayId derives its frame from its own config module and needs no seed.
}

const loaded = new Map<string, Promise<void>>();

function loadScript(url: string): Promise<void> {
  const existing = loaded.get(url);
  if (existing) return existing;

  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = url;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () =>
      reject(
        new Error(
          `Could not load ${url}. If this is the local source, start the razorpay/checkout repo with PORT=8000 pnpm start (and no CHECKOUT_VERSION).`
        )
      );
    document.head.appendChild(script);
  });

  loaded.set(url, promise);
  return promise;
}

const NO_KEY_MESSAGE = "No Razorpay key id set. Add NEXT_PUBLIC_RAZORPAY_KEY_ID to .env.local.";

/** Loads one Razorpay SDK, seeding its config first.
 *
 *  Status is derived rather than assigned inside the effect: the only writes
 *  happen in the load callbacks, which keeps this free of the cascading
 *  re-render that a synchronous setState in an effect causes. */
export function useRazorpaySdk(kind: SdkKind, config: MagicConfig): { status: Status; error: string | null } {
  const url = config.keyId ? sdkUrl(kind, config.source) : null;
  const [result, setResult] = useState<{ url: string; error: string | null } | null>(null);

  useEffect(() => {
    if (!url) return;

    let cancelled = false;
    seedConfig(kind, config.source);

    loadScript(url)
      .then(() => {
        if (!cancelled) setResult({ url, error: null });
      })
      .catch((cause: Error) => {
        if (!cancelled) setResult({ url, error: cause.message });
      });

    return () => {
      cancelled = true;
    };
  }, [url, kind, config.source]);

  if (!url) return { status: "error", error: NO_KEY_MESSAGE };
  // A stale result belongs to a previous source; treat it as still loading.
  if (!result || result.url !== url) return { status: "loading", error: null };
  return result.error ? { status: "error", error: result.error } : { status: "ready", error: null };
}
