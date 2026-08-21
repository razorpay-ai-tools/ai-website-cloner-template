"use client";

import { useEffect, useState } from "react";
import { SOURCES, sdkUrl, type MagicConfig, type MagicSource } from "./config";

type SdkKind = "magicCheckout" | "sidecart" | "razorpayId" | "sso";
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
  const w = window as unknown as Record<string, unknown>;

  /**
   * Seeding is a ONE-TIME, pre-script act, and the guard below is what makes it
   * one-time. Once the bundle has run, the global IS the constructor; assigning
   * an object literal over it — even one spread from the constructor's own
   * enumerable props — turns `new Razorpay(...)` into
   * "Razorpay is not a constructor" and every checkout button dies.
   *
   * That is not hypothetical: `loadScript` memoises by URL, so a client-side
   * navigation (home → PDP) re-runs this effect WITHOUT re-adding the script.
   * Unguarded, the second mount clobbered the loaded constructor and the PDP's
   * Add to Cart / Buy Now both failed while the home page had worked seconds
   * earlier — MEASURED: `typeof window.Razorpay` went "function" → "object"
   * across one product-card click.
   *
   * Skipping the reseed is safe because the SDK reads this config once at
   * script init and keeps its own copy; the live constructor needs nothing
   * from us. (A `source` switch mid-session would want a fresh config, but it
   * also needs a different bundle, which a reload provides — we must not trade
   * a working checkout for that edge.)
   */
  const seed = (globalName: string, config: unknown): void => {
    if (typeof w[globalName] === "function") return;
    const current = (w[globalName] ?? {}) as Record<string, unknown>;
    w[globalName] = { ...current, config };
  };

  if (kind === "magicCheckout") {
    seed("Razorpay", { api: cfg.api, frameApi: cfg.api, frame: cfg.checkoutFrame });
  } else if (kind === "sidecart") {
    // api must be the MOCK base (origin + /api), not the bare origin: the
    // sidecart bundle honours this config, and the drawer's iframe blocks on
    // its own /v2/preferences + /v1/magic/sidecart/config calls — pointed at
    // the bare origin they 404 and the drawer never paints.
    seed("RazorpayCart", { api: cfg.api.replace(/\/$/, ""), frame: `${cfg.origin}/sidecart.html` });
  }
  // razorpayId and sso derive their frames from their own config modules (the
  // dev builds hardcode localhost:8000) and need no seed.
}

const loaded = new Map<string, Promise<void>>();

/** A dev-server hiccup can leave a <script> request hanging forever without
 *  firing EITHER onload or onerror — which would strand every button on
 *  "Loading…" with nothing actionable shown. Cap the wait so the failure is
 *  visible instead of silent. */
const LOAD_TIMEOUT_MS = 20_000;

function loadScript(url: string): Promise<void> {
  const existing = loaded.get(url);
  if (existing) return existing;

  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");

    const timer = window.setTimeout(() => {
      fail(new Error(`${url} did not load within ${LOAD_TIMEOUT_MS / 1000}s. Refresh the page; if it persists, restart the checkout dev server on :8000.`));
    }, LOAD_TIMEOUT_MS);

    function fail(cause: Error) {
      window.clearTimeout(timer);
      script.remove();
      // Evict so the next mount retries with a fresh <script> tag rather than
      // being handed this same dead promise.
      loaded.delete(url);
      reject(cause);
    }

    script.src = url;
    script.async = true;
    script.onload = () => {
      window.clearTimeout(timer);
      resolve();
    };
    script.onerror = () =>
      fail(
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
