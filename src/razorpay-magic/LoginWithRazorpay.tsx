"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { resolveConfig, type MagicConfig } from "./config";
import { useRazorpaySdk } from "./useRazorpaySdk";

interface RazorpayIdWidget {
  open: () => void;
  destroy: () => void;
  on: (event: string, handler: (payload: unknown) => void) => void;
}

type RazorpayIdFactory = (options: {
  key: string;
  mode: "widget" | "headless";
  platform?: string;
}) => RazorpayIdWidget;

export interface LoginWithRazorpayProps {
  className?: string;
  config?: Partial<MagicConfig>;
}

/** Razorpay's real "Login with Razorpay" widget — the razorpay-id SDK, not the
 *  older sso one. It validates only a publishable key, so it needs no backend. */
export function LoginWithRazorpay({ className, config: overrides }: LoginWithRazorpayProps) {
  const config = resolveConfig(overrides);
  const { status, error } = useRazorpaySdk("razorpayId", config);
  const widgetRef = useRef<RazorpayIdWidget | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  useEffect(() => {
    if (status !== "ready" || widgetRef.current) return;

    let cancelled = false;

    // Construction is deferred to a microtask so no setState runs synchronously
    // inside the effect. Constructing eagerly (rather than on first click) is
    // deliberate: the SDK warms a hidden iframe, so the widget opens instantly.
    void Promise.resolve()
      .then(() => {
        const RazorpayId = (window as unknown as { RazorpayId?: RazorpayIdFactory }).RazorpayId;
        if (!RazorpayId) throw new Error("razorpay-id SDK did not expose RazorpayId.");
        if (cancelled) return;

        const widget = RazorpayId({ key: config.keyId, mode: "widget", platform: "native" });
        widget.on("login.success", () => setSignedIn(true));

        // The widget probes for an existing one-click session on init, and that
        // probe fails when there is none. Only report failures the user actually
        // caused, otherwise a perfectly working widget looks broken.
        let attempted = false;
        widget.on("login.attempt", () => {
          attempted = true;
        });
        widget.on("login.failure", () => {
          if (attempted) setRuntimeError("Sign-in did not complete in this demo environment.");
        });

        widgetRef.current = widget;
      })
      .catch((cause: unknown) => {
        if (!cancelled) setRuntimeError(cause instanceof Error ? cause.message : String(cause));
      });

    return () => {
      cancelled = true;
      widgetRef.current?.destroy();
      widgetRef.current = null;
    };
  }, [status, config.keyId]);

  const open = useCallback(() => widgetRef.current?.open(), []);
  const message = error ?? runtimeError;

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={open}
        disabled={status !== "ready"}
        className={
          className ??
          "rounded-lg bg-[#0c2651] px-4 py-2.5 text-sm font-bold text-white transition hover:brightness-125 disabled:opacity-50"
        }
      >
        {signedIn ? "Signed in with Razorpay" : "Login with Razorpay"}
      </button>
      {message ? (
        <p className="max-w-xs rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          {message}
        </p>
      ) : null}
    </div>
  );
}
