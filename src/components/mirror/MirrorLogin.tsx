"use client";

import { useCallback, useEffect, useState } from "react";
import { resolveConfig, SOURCES, type MagicSource } from "@/razorpay-magic/config";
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

/** Only the members the mirror actually calls. The widget's surface is wider
 *  (close, loginFailed, …); typing what we do not use would claim a dependency
 *  we have not verified against the SDK we load. */
interface SsoInstance {
  open: () => void;
  close?: () => void;
  on: (event: string, handler: (payload?: unknown) => void) => void;
  loginSuccess: () => void;
}

type SsoConstructor = new (options: { key: string; widget_theme: SsoWidgetTheme }) => SsoInstance;

/** The SDK-loading states this component branches on, taken from the loader
 *  rather than restated, so the two cannot drift. */
type SdkStatus = ReturnType<typeof useRazorpaySdk>["status"];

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

/** Used only by the guided parent tour to retire the surface it opened. */
export function closeMirrorLogins(): void {
  for (const instance of instances.values()) instance.close?.();
}

/** Last slug announced to the mock API — module scope for the same reason as
 *  the instance cache: it must survive client-side navigation, and re-mounting
 *  the same mirror shouldn't re-announce it. */
let beaconedSlug: string | null = null;

/** magic_nudge overrides already consumed from the URL but not yet fired,
 *  keyed by site. Bridges the gap between stripping the param and the timer
 *  firing — effect re-runs in that window must see the same override. */
const pendingNudge = new Map<string, number>();

// ---- Signed-in state ---------------------------------------------------------
//
// The SSO SDK cannot re-open after a completed login: it tears its iframe down
// on the success screen's self-close, and a later open() strands the user on
// the SDK's loader backdrop forever. That matches production reality — a
// signed-in customer clicking the account icon gets the merchant's account
// menu, never the login form again — so the mirror does the same: once login
// completes, the profile icon flips to a signed-in affordance with a small
// menu, and "Sign out" drops the spent instance so the next open constructs a
// fresh widget.
const loggedInSites = new Set<string>();
const loginIdentity = new Map<string, { phone?: string; email?: string }>();
const loginStateListeners = new Set<() => void>();

function markLoggedIn(slug: string, payload?: unknown): void {
  loggedInSites.add(slug);
  // The credentials event carries {action, data: {phone, email, ...}} — pluck
  // whatever identity it offers so the account menu can echo it back.
  const data = (payload as { data?: { phone?: string; email?: string } } | undefined)?.data;
  if (data?.phone || data?.email) loginIdentity.set(slug, { phone: data.phone, email: data.email });
  loginStateListeners.forEach((fn) => fn());
}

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

  // Declared before the handlers below so they can close over it: the widget
  // fires them long after construction, so the binding is settled by then.
  const instance: SsoInstance = new RazorpaySSO(buildOptions(site, keyId));
  // The widget's iframe reports a completed login as
  // customer_credentials_generated (checkout app/v2/sso/helpers/events.ts) —
  // the strongest "stop nudging this person" signal it emits. app_closed needs
  // no handling: the SDK hides itself, and dismissal alone shouldn't renew the
  // nudge.
  instance.on("customer_credentials_generated", (payload?: unknown) => {
    sessionStorage.setItem(nudgeKey(site.slug), "done");
    markLoggedIn(site.slug, payload);
    // After emitting credentials the widget parks on "Logging you in..."
    // FOREVER until the host confirms — in production the merchant backend
    // verifies the credentials before the page calls loginSuccess(). In the
    // mirror the mock IS the backend, so we confirm unconditionally; the short
    // delay lets the "Logging you in..." beat register as a real round-trip
    // instead of flickering past. The widget then shows its own success screen
    // and auto-closes (~3s), emitting app_closed.
    window.setTimeout(() => instance.loginSuccess(), 450);
  });
  instances.set(site.slug, instance);
  return instance;
}

/**
 * Whether this browser session has a completed login for the site.
 *
 * The flag lives at module scope (the SDK handler that sets it is bound once
 * per site), so this subscribes the component to it and seeds from
 * sessionStorage — a reload keeps the signed-in affordance. Synced in an
 * effect, not during render, to avoid an SSR/client hydration mismatch.
 */
function useSignedInState(slug: string) {
  const [loggedIn, setLoggedIn] = useState(false);

  useEffect(() => {
    const sync = () =>
      setLoggedIn(loggedInSites.has(slug) || sessionStorage.getItem(nudgeKey(slug)) === "done");
    sync();
    loginStateListeners.add(sync);
    return () => {
      loginStateListeners.delete(sync);
    };
  }, [slug]);

  return [loggedIn, setLoggedIn] as const;
}

/**
 * Active-mirror beacon: the checkout mock API serves ONE /v2/preferences for
 * every mirror, so it can't know whose logo/brand-name the SSO widget and
 * checkout should wear — this tells it which mirror is live. Fire-and-forget by
 * design: the mock route lands in parallel, so a 404 today must stay silent.
 * Only the local mock has (or ever will have) the route, hence the
 * supportsMagic gate rather than beaconing production.
 */
function useActiveMirrorBeacon(slug: string, sourceName: MagicSource): void {
  useEffect(() => {
    if (beaconedSlug === slug) return;
    const source = SOURCES[sourceName];
    if (!source.supportsMagic) return;
    beaconedSlug = slug;
    fetch(`${source.api}mirror/active`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug }),
      keepalive: true,
      // Deliberately unhandled: see above — the mirror must render identically
      // whether or not the mock has this route.
    }).catch(() => {});
  }, [slug, sourceName]);
}

/** A positive number of seconds, or null for absent, junk, or non-positive
 *  input — the three ways `?magic_nudge=` arrives without meaning anything. */
function secondsFromParam(raw: string | null): number | null {
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Auto-open nudge: N seconds after landing, once per browser session even
 * across reloads (sessionStorage, keyed per site). The landing app hands over
 * with ?magic_nudge=<seconds>: that param overrides autoOpenSeconds AND clears
 * the once-per-session guard — a fresh handover from the generator is a fresh
 * demo run, so the nudge must fire even if this browser session saw the mirror
 * before. The window reads live inside the effect, which never runs during SSR.
 *
 * Owned by the profile icon rather than by a page because the SDK itself never
 * auto-opens (trigger_source is hardcoded 'manual'); production does this from
 * an injected storefront snippet, and here the host page is ours.
 */
function useAutoOpenNudge(site: ResolvedSite, status: SdkStatus, keyId: string): void {
  useEffect(() => {
    if (status !== "ready") return;

    // A FRAMED mirror never opens this by itself.
    //
    // Being in a frame means the agent stage is hosting us (MirrorStage on the
    // landing app), and there Ray narrates the three widgets and spotlights each
    // entry point in turn. A timed popup in that context is actively harmful,
    // not merely redundant: MEASURED, the nudge fired ~5s after arrival, covered
    // the storefront while Ray was still introducing Magic Checkout, and its
    // full-viewport iframe then intercepted the click on the very cart icon Ray
    // had just highlighted — the merchant could not follow the tour.
    //
    // Standalone visits are unchanged: open a mirror in its own tab and the
    // nudge still demonstrates the widget, which is what it was written for.
    if (window.parent !== window) return;

    // The URL param is stripped on first consume, but this effect can re-run
    // before the timer fires (React strict-mode double-invoke, SDK status
    // flaps) — without the stash the re-run would fall back to the site
    // default and quietly stretch the promised 5s handover nudge.
    const handover =
      secondsFromParam(new URLSearchParams(window.location.search).get("magic_nudge")) ??
      pendingNudge.get(site.slug) ??
      null;

    const seconds = handover ?? site.razorpay.login.autoOpenSeconds ?? 0;
    if (seconds <= 0) return;

    if (handover !== null) {
      pendingNudge.set(site.slug, handover);
      sessionStorage.removeItem(nudgeKey(site.slug));
      // Consume the param immediately (not at fire time): it survives reloads,
      // and a stale one would keep resurrecting the nudge — even wiping a
      // "manual" guard the user just earned by opening the widget themselves.
      const url = new URL(window.location.href);
      url.searchParams.delete("magic_nudge");
      window.history.replaceState(window.history.state, "", url.toString());
    } else if (sessionStorage.getItem(nudgeKey(site.slug))) {
      return;
    }

    const timer = window.setTimeout(() => {
      // Spent either way — a fired (or manually pre-empted) handover nudge
      // must not resurrect on later remounts of this mirror.
      pendingNudge.delete(site.slug);
      // Re-check at fire time: the user may have opened it manually (or logged
      // in) while the timer ran. Signed-in is checked separately because a
      // magic_nudge handover clears the sessionStorage guard — nudging a
      // signed-in visitor would open the spent widget's dead loader.
      if (loggedInSites.has(site.slug)) return;
      if (sessionStorage.getItem(nudgeKey(site.slug))) return;
      // Written BEFORE opening: if open() throws, the nudge must still count
      // as spent — a broken nudge that retries on every reload is worse than
      // no nudge.
      sessionStorage.setItem(nudgeKey(site.slug), "auto");
      try {
        ensureInstance(site, keyId)?.open();
      } catch {
        // Best-effort by design; the click path surfaces real errors.
      }
    }, seconds * 1000);

    return () => window.clearTimeout(timer);
  }, [site, status, keyId]);
}

/** The header account affordance: a round profile-icon button anchored exactly
 *  where the merchant's own "My Account" lives, opening the fully-branded
 *  Razorpay login widget. Mounted on every mirror page via SiteShell. */
export function MirrorProfile({ site, className }: { site: ResolvedSite; className?: string }) {
  const config = resolveConfig();
  const { status, error } = useRazorpaySdk("sso", config);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [loggedIn, setLoggedIn] = useSignedInState(site.slug);

  useActiveMirrorBeacon(site.slug, config.source);

  /** Surface a thrown construction failure under the icon. The SDK throws a
   *  plain Error for missing Web Crypto, but it is third-party code — report
   *  whatever it threw rather than assuming a shape. */
  const report = useCallback((cause: unknown) => {
    setRuntimeError(cause instanceof Error ? cause.message : String(cause));
  }, []);

  // Construct eagerly at SDK-ready, not first click, so the widget's iframe
  // warms up before any human interaction — same reasoning as useEagerSidecart.
  useEffect(() => {
    if (status !== "ready") return;
    try {
      ensureInstance(site, config.keyId);
    } catch (cause) {
      // The set-state-in-effect rule is suppressed, not worked around: this is
      // a once-per-broken-host failure path (no crypto.subtle → the SDK
      // constructor throws), so the cascading renders the rule guards against
      // cannot happen. Deferring the same setState into a task would only hide
      // it from the linter, and dropping it would leave the merchant with a
      // dead account icon and no explanation until they clicked it.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      report(cause);
    }
  }, [site, status, config.keyId, report]);

  const open = useCallback(() => {
    // Signed in → the account menu, never the login widget (whose spent
    // instance could not re-open anyway; see the signed-in state note above).
    if (loggedIn) {
      setMenuOpen((value) => !value);
      return;
    }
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
      report(cause);
    }
  }, [site, config.keyId, loggedIn, report]);

  const signOut = useCallback(() => {
    loggedInSites.delete(site.slug);
    loginIdentity.delete(site.slug);
    // "manual", not removal: signing out shouldn't resurrect the auto-nudge.
    sessionStorage.setItem(nudgeKey(site.slug), "manual");
    // The spent instance can't serve another login — drop it so the next open
    // constructs a fresh widget (its hidden leftover container is inert).
    instances.delete(site.slug);
    setMenuOpen(false);
    setLoggedIn(false);
  }, [site.slug, setLoggedIn]);

  useAutoOpenNudge(site, status, config.keyId);

  const message = error ?? runtimeError;
  const identity = loginIdentity.get(site.slug);

  return (
    <span className="relative">
      <button
        type="button"
        onClick={open}
        // The account menu needs no SDK, so a signed-in icon is never disabled.
        disabled={!loggedIn && status !== "ready"}
        aria-label={loggedIn ? `Account — signed in to ${site.brandName}` : `Sign in to ${site.brandName}`}
        className={className}
        // Stable hook for the agent panel's spotlight — see MirrorBridge. The
        // aria-label carries the brand name, so it is not a usable selector.
        data-mm-entry="login"
        // "This is wired" marker, and only while the corner is free: the
        // signed-in pip below occupies the same top-right spot and says
        // something more specific than "there is a widget here".
        data-mm-hot={!loggedIn && status === "ready" ? "" : undefined}
      >
        <UserIcon className="h-5 w-5" />
        {loggedIn ? (
          <span
            className="absolute right-0.5 top-0.5 h-2.5 w-2.5 rounded-full border-2 border-[var(--mirror-surface)] bg-emerald-500"
            aria-hidden="true"
          />
        ) : null}
      </button>
      {menuOpen && loggedIn ? (
        <div className="absolute right-0 top-11 z-[60] w-56 rounded-xl border border-black/10 bg-[var(--mirror-surface)] p-3 text-left shadow-xl">
          <p className="text-[13px] font-semibold text-[var(--mirror-ink)]">Signed in to {site.brandName}</p>
          <p className="mt-0.5 text-[12px] text-[var(--mirror-text-subtle)]">
            {identity?.phone ? `+91 ${identity.phone.replace(/^\+?91/, "")}` : identity?.email ?? "Razorpay customer"}
          </p>
          <button
            type="button"
            onClick={signOut}
            className="mt-2 w-full rounded-lg bg-[var(--mirror-surface-muted)] px-3 py-1.5 text-[12px] font-medium text-[var(--mirror-ink)] transition hover:opacity-80"
          >
            Sign out
          </button>
        </div>
      ) : null}
      {message ? <p className="mt-1 max-w-40 text-[10px] leading-tight text-amber-700">{message}</p> : null}
    </span>
  );
}
