"use client";

import { useCallback, useEffect, useState } from "react";
import { resolveConfig } from "@/razorpay-magic/config";
import { useRazorpaySdk } from "@/razorpay-magic/useRazorpaySdk";
import type { ResolvedSite } from "@/mirrors/resolve";
import { UserIcon } from "./icons";

// ---- The real Login with Razorpay widget, worn as the merchant's own -------
//
// The header renders a merchant-native profile icon (styled like the cart icon
// beside it); clicking it opens Razorpay's genuine SSO login widget. We use
// RazorpaySSO (sso.js) rather than its razorpay-id successor because only the
// sso constructor accepts a full widget_theme — and its constructor options
// WIN over whatever GET /v1/magic/sso_preferences returns (the SDK reads
// getOption(...) || getSSOPreferences(...)), so each mirror brands the panel
// entirely client-side with zero API stubbing.
//
// Like the Sidecart (see MirrorCart), instances are cached per SITE SLUG:
// module scope survives client-side navigation between mirrors, so a flat
// singleton would leak one site's branding into another.

interface SsoWidgetTheme {
  background_color: string;
  button_color: string;
  font_family: string;
  display_text: {
    heading: string;
    carousel: Array<{ icon: string; text: string }>;
  };
}

interface SsoInstance {
  open: () => void;
  close: () => void;
  on: (event: string, handler: (payload?: unknown) => void) => void;
}

type SsoConstructor = new (options: { key: string; widget_theme: SsoWidgetTheme }) => SsoInstance;

/** Fonts sso.js actually honours (checkout app/v2/sso). Anything else falls
 *  back silently inside the widget, so we send Inter explicitly instead of
 *  pretending. Note the asymmetry with the page fonts: Poppins is a valid
 *  MirrorFont and on the checkout allowlist, but NOT on the sso one. */
const SSO_FONT_ALLOWLIST = new Set([
  "Inter",
  "Montserrat",
  "Open Sans",
  "Roboto",
  "Noto Sans",
  "Merriweather",
  "Roboto Slab",
  "Rokkitt",
  "Tasa",
  "Space Grotesk",
  "Syne",
  "Familjen Grotesk",
  "Playfair Display",
]);

/** Benefit rows for sites that don't author their own. Emoji only — the
 *  widget renders `icon` as text, not an image. Hard cap of 3 is the widget's. */
const DEFAULT_CAROUSEL = [
  { icon: "⚡", text: "One-tap checkout with saved details" },
  { icon: "📦", text: "Track all your orders in one place" },
  { icon: "🎁", text: "Member-only offers, applied automatically" },
];

function buildOptions(site: ResolvedSite, keyId: string): { key: string; widget_theme: SsoWidgetTheme } {
  const login = site.razorpay.login;
  return {
    key: keyId,
    widget_theme: {
      background_color: login.backgroundColor ?? site.tokens.surfaceMuted,
      button_color: login.buttonColor ?? site.tokens.primary,
      font_family: SSO_FONT_ALLOWLIST.has(site.typography.render) ? site.typography.render : "Inter",
      display_text: {
        // "\n" is honoured by the widget for a two-line heading.
        heading: login.heading ?? `Welcome to ${site.brandName}`,
        carousel: (login.carousel ?? DEFAULT_CAROUSEL).slice(0, 3),
      },
    },
  };
}

/** Once-per-browser-session guard for the auto-open nudge. Any value present
 *  means "do not nudge again": "auto" (nudge fired), "manual" (user opened it
 *  themselves), "done" (a login completed). */
function nudgeKey(siteSlug: string): string {
  return `mirror-login-nudged:${siteSlug}`;
}

const instances = new Map<string, SsoInstance>();

/** Construct (or reuse) this site's widget. Throws when the browser lacks Web
 *  Crypto (the SDK constructor requires crypto.subtle — plain-http non-localhost
 *  hosts). Returns null while sso.js hasn't exposed the global yet.
 *
 *  No pendingOpen dance is needed here (unlike the Sidecart): the SDK talks to
 *  its iframe over a MessageChannel, whose ports queue messages until the far
 *  side attaches, and open() meanwhile shows the SDK's own loader backdrop. */
function ensureInstance(site: ResolvedSite, keyId: string): SsoInstance | null {
  const existing = instances.get(site.slug);
  if (existing) return existing;

  const RazorpaySSO = (window as unknown as { RazorpaySSO?: SsoConstructor }).RazorpaySSO;
  if (!RazorpaySSO) return null;

  const instance = new RazorpaySSO(buildOptions(site, keyId));
  // The widget's iframe reports a completed login as
  // customer_credentials_generated (checkout app/v2/sso/helpers/events.ts) —
  // the strongest "stop nudging this person" signal it emits. app_closed needs
  // no handling: the SDK hides itself, and dismissal alone shouldn't renew the
  // nudge.
  instance.on("customer_credentials_generated", () => {
    sessionStorage.setItem(nudgeKey(site.slug), "done");
  });
  instances.set(site.slug, instance);
  return instance;
}

/** The header account affordance: a round profile-icon button anchored exactly
 *  where the merchant's own "My Account" lives, opening the fully-branded
 *  Razorpay login widget. Mounted on every mirror page via SiteShell, so it
 *  also owns the auto-open nudge timer (the SDK itself never auto-opens —
 *  trigger_source is hardcoded 'manual'; production does this from an injected
 *  storefront snippet, and here the host page is ours). */
export function MirrorProfile({ site, className }: { site: ResolvedSite; className?: string }) {
  const config = resolveConfig();
  const { status, error } = useRazorpaySdk("sso", config);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  // Construct eagerly at SDK-ready, not first click, so the widget's iframe
  // warms up before any human interaction — same reasoning as useEagerSidecart.
  useEffect(() => {
    if (status !== "ready") return;
    try {
      ensureInstance(site, config.keyId);
    } catch (cause) {
      setRuntimeError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [site, status, config.keyId]);

  const open = useCallback(() => {
    setRuntimeError(null);
    try {
      const instance = ensureInstance(site, config.keyId);
      if (!instance) {
        setRuntimeError("Login is still loading. Try again in a moment.");
        return;
      }
      // A deliberate open satisfies the nudge's purpose for this session.
      sessionStorage.setItem(nudgeKey(site.slug), "manual");
      instance.open();
    } catch (cause) {
      setRuntimeError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [site, config.keyId]);

  // Auto-open nudge: N seconds after landing, once per browser session even
  // across reloads (sessionStorage, keyed per site).
  useEffect(() => {
    const seconds = site.razorpay.login.autoOpenSeconds ?? 0;
    if (seconds <= 0 || status !== "ready") return;
    if (sessionStorage.getItem(nudgeKey(site.slug))) return;

    const timer = window.setTimeout(() => {
      // Re-check at fire time: the user may have opened it manually (or logged
      // in) while the timer ran.
      if (sessionStorage.getItem(nudgeKey(site.slug))) return;
      // Written BEFORE opening: if open() throws, the nudge must still count
      // as spent — a broken nudge that retries on every reload is worse than
      // no nudge.
      sessionStorage.setItem(nudgeKey(site.slug), "auto");
      try {
        ensureInstance(site, config.keyId)?.open();
      } catch {
        // Best-effort by design; the click path surfaces real errors.
      }
    }, seconds * 1000);

    return () => window.clearTimeout(timer);
  }, [site, status, config.keyId]);

  const message = error ?? runtimeError;

  return (
    <>
      <button
        type="button"
        onClick={open}
        disabled={status !== "ready"}
        aria-label={`Sign in to ${site.brandName}`}
        className={className}
      >
        <UserIcon className="h-5 w-5" />
      </button>
      {message ? <p className="mt-1 max-w-40 text-[10px] leading-tight text-amber-700">{message}</p> : null}
    </>
  );
}
