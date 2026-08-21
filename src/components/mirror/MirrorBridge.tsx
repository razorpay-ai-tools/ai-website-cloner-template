"use client";

/**
 * MirrorBridge — the mirror's half of the agent conversation.
 *
 * The mirror runs on :4600 inside an iframe owned by the agent panel on :3000.
 * Those are different origins, so neither side can touch the other's DOM. This
 * component is the entire contract between them, and it is deliberately tiny:
 *
 *   PARENT → MIRROR   { type: "mm:highlight", target: Entry | null }
 *                     Spotlight the entry point for one Magic widget, or clear.
 *
 *                     { type: "mm:open", target: Entry }
 *                     Actually open that widget. The mirror owns the real SDKs,
 *                     so the panel asks for a click instead of reaching across
 *                     origins; the request is held until the entry point exists
 *                     and is enabled (a CTA can still be waiting on its SDK).
 *
 *   MIRROR → PARENT   { type: "mm:ready" }
 *                     The mirror is mounted and listening.
 *
 *                     { type: "mm:widget-open", widget: Entry }
 *                     A Magic widget just became visible — however it was
 *                     opened, including by the merchant clicking for themselves.
 *
 * SECURITY. Every inbound message is checked against an ALLOWLIST of origins
 * before it is read, and every outbound message names its target origin
 * explicitly — never `"*"`. A mirror page is a demo of a real merchant's brand
 * running real payment widgets; letting any framing page drive its DOM would be
 * a genuine hole, not a theoretical one. `event.source` is additionally required
 * to be the frame that actually parents us.
 *
 * WHY WIDGET OPENS ARE OBSERVED, NOT INTERCEPTED. The obvious implementation is
 * to fire a message from each trigger's onClick. That would miss every other way
 * a widget opens: the SSO modal's own 12s auto-open timer, the sidecart opening
 * itself after an add-to-cart from a product card, the drawer's checkout hop.
 * The widgets are cross-origin iframes that live in the DOM permanently at 0x0
 * and are resized when shown, so a ResizeObserver on each one detects EVERY
 * open, whoever caused it. That is the honest signal.
 *
 * WHY THE SPOTLIGHT IS AN OVERLAY AND NOT A RING ON THE BUTTON. The mark is a
 * coach mark: two stacked spans in a fixed, pointer-events-none layer, sized to
 * the target's measured rect plus 10px of bleed on each side. The earlier
 * implementation styled the merchant's own element (`position:relative`,
 * `z-index`, an animated `box-shadow`), which is a restyle of merchant chrome
 * to serve a demo panel — it changed stacking inside a sticky header and could
 * not animate `transform` without dragging the button itself. Nothing here
 * touches the target: it is measured, never mutated.
 */

import { useEffect } from "react";
import { closeMirrorCheckouts } from "./MirrorBuyNow";
import { closeMirrorCarts } from "./MirrorCart";
import { closeMirrorLogins } from "./MirrorLogin";
import { createPreviewCustomizer } from "./previewCustomization";

/** The three Magic products the panel can talk about. */
export type MirrorEntry = "checkout" | "sidecart" | "login";

/** Everything the mirror says back. A union rather than a loose record so a
 *  renamed message or a missing field is a compile error here, not a silent
 *  no-op in the panel. */
type OutboundMessage =
  | { type: "mm:ready" }
  | { type: "mm:widget-open"; widget: MirrorEntry }
  | { type: "mm:customization-result"; requestId: string; ok: boolean; bullets: string[] };

/** An `Entry` off the wire, or null for anything this build does not know —
 *  ignoring the unrecognised lets a newer panel add targets without breaking an
 *  older mirror. */
function asMirrorEntry(value: unknown): MirrorEntry | null {
  return value === "checkout" || value === "sidecart" || value === "login" ? value : null;
}

/**
 * Which framing origins may drive this page. The landing app in dev is :3000.
 * `NEXT_PUBLIC_AGENT_ORIGINS` allows a deploy to add its own without a code
 * change; anything not listed here is ignored in silence.
 */
const ALLOWED_PARENT_ORIGINS: readonly string[] = (() => {
  const configured = (process.env.NEXT_PUBLIC_AGENT_ORIGINS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return configured.length ? configured : ["http://localhost:3000"];
})();

/**
 * How to recognise each widget's iframe. Matched on `src`, because the classes
 * differ per widget and only the sidecart carries a stable one.
 */
const WIDGET_FRAMES: readonly { widget: MirrorEntry; srcMatch: string }[] = [
  { widget: "checkout", srcMatch: "checkout-v2.html" },
  { widget: "sidecart", srcMatch: "sidecart.html" },
  { widget: "login", srcMatch: "sso.html" },
];

/** Which widget an iframe belongs to, or null for a frame that is none of ours
 *  (the merchant's own video embed, a reviews widget). Re-read from `src` on
 *  every use rather than cached at attach time: it is one substring scan, and a
 *  frame the SDK re-points must not keep reporting its old widget. */
function widgetForFrame(frame: HTMLIFrameElement): MirrorEntry | null {
  const src = frame.src || "";
  return WIDGET_FRAMES.find((candidate) => src.includes(candidate.srcMatch))?.widget ?? null;
}

/** A widget iframe sitting at 0x0 is mounted-but-closed, which is its resting
 *  state. Anything wider than this is genuinely on screen. */
const OPEN_MIN_PX = 120;

const COACH_STYLE_ID = "mm-coach-styles";
const HOT_STYLE_ID = "mm-hot-styles";

/** 10px of bleed on each side of the measured rect, per the coach-mark spec. */
const COACH_BLEED = 20;

/**
 * How long a programmatic `scrollIntoView` is allowed to own the scroll before
 * the mark is free to re-pick its target. Smooth scrolling a viewport height
 * takes ~300–500ms in Chromium; the cap matters because an interrupted or
 * never-started smooth scroll must not freeze re-picking forever.
 */
const SCROLL_SETTLE_MS = 900;

/**
 * A challenger must be this much closer to the viewport centre than the element
 * already marked before the mark moves. Without hysteresis two product cards
 * either side of the fold trade the mark back and forth on every scroll frame.
 */
const SWITCH_MARGIN = 0.75;

/** CSS-level safety net only: the colour the two layers paint with before JS has
 *  resolved `--mm-coach-brand`, or on a page that somehow renders outside
 *  `SiteShell` and so has no merchant colour to read. The JS ladder below never
 *  falls through to it. */
const BRAND_FALLBACK = "#2581fb";

/**
 * Contrast floor for the coach ring against the ground it is drawn on.
 *
 * NOT a WCAG number, and deliberately far below the 3:1 that non-text UI is
 * usually held to: a 2px ring pulsing out to 1.55x is a moving shape, not a
 * glyph, and D2C storefronts live in the pastel band. The floor exists for one
 * failure only — a mark that is not there at all. Measured on the mirrors in
 * the store, ring vs the composited ground behind the marked button:
 *
 *   moxiebeauty  #ebfc68 lime on #fffbe3 cream   1.081  invisible → replaced
 *   sleepyowl    #d7e5fa on #ffffff              1.274  invisible → replaced
 *   neeman's     #e9e1d6 on #ffffff              1.296  invisible → replaced
 *   Blue Tokai   #90c1cf on #ffffff              1.960  legible   → KEPT
 *   Chumbak      #8aada5 on #ffffff              2.441  legible   → KEPT
 *
 * 1.5 sits in the gap those measurements leave. An earlier pass here used 2.0,
 * which discarded Blue Tokai's teal by 0.04 and painted their whole tour black;
 * that regression is the reason this is a floor and not a preference.
 */
const MIN_COACH_CONTRAST = 1.5;

/** Straight channels, and the same with an alpha — named because the contrast
 *  ladder below passes them around and `[number, number, number]` at four call
 *  sites says nothing about which is which. */
type Rgb = [number, number, number];
type Rgba = [number, number, number, number];

/** The two last resorts, used only when NO merchant token clears the floor.
 *  Whichever of the pair contrasts better with the measured ground wins, which
 *  is never worse than ~3.9:1 — the mark always reads. */
const COACH_INK = "#111111";
const COACH_PAPER = "#ffffff";
const COACH_INK_RGB: Rgb = [17, 17, 17];
const COACH_PAPER_RGB: Rgb = [255, 255, 255];

/** How long the mark takes to fade when the panel clears it. Matches the
 *  transition below, so the node is not hidden mid-fade. */
const COACH_FADE_MS = 450;

/**
 * Injected rather than written into the mirror's stylesheet on purpose: this is
 * agent chrome, not merchant chrome, and a cloned storefront's CSS should carry
 * nothing that only exists because a demo panel is watching.
 *
 * The two layers are a radar ping — a 2px brand ring scaling out to nothing over
 * a soft brand-tinted fill, both on the same 1.5s loop. `--mm-coach-brand` is
 * resolved from the merchant's own tokens in JS — see `resolveBrand`, which also
 * enforces the contrast floor — because this layer is appended to `body` and
 * therefore sits outside the `SiteShell` element that defines them.
 */
const COACH_CSS = `
.mm-coach {
  position: fixed;
  inset: 0;
  z-index: 70;
  pointer-events: none;
  opacity: 1;
  transition: opacity ${COACH_FADE_MS}ms ease;
}
.mm-coach[data-mm-gone] { opacity: 0; }
.mm-coach[hidden] { display: none; }
.mm-coach__dot,
.mm-coach__ring { position: absolute; }
.mm-coach__ring {
  border: 2px solid var(--mm-coach-brand, ${BRAND_FALLBACK});
  animation: mm-coach-ring 1.5s ease-out infinite;
}
@keyframes mm-coach-ring {
  0%        { transform: scale(1);    opacity: .95; }
  70%, 100% { transform: scale(1.55); opacity: 0; }
}
.mm-coach__dot {
  background: var(--mm-coach-brand, ${BRAND_FALLBACK});
  opacity: .13;
  animation: mm-coach-dot 1.5s ease-in-out infinite;
}
@keyframes mm-coach-dot { 50% { opacity: .28; } }

/* A held ring says the same thing without the motion. Removing the animation
   alone would leave the ring at its 0% keyframe by luck, so both layers get
   their resting opacity stated. */
@media (prefers-reduced-motion: reduce) {
  .mm-coach__ring, .mm-coach__dot { animation: none; }
  .mm-coach__ring { opacity: .95; }
  .mm-coach__dot { opacity: .2; }
}
`;

/**
 * "This one is wired" — a persistent dot on an entry-point ICON button whose
 * widget is live. Not animated: the pulse means "click this now", and two
 * competing pulses on one header would mean neither. Hosts already carry
 * `position:relative` from their own header classes.
 *
 * SEPARATE FROM `COACH_CSS` because it is not agent chrome. §1.8 calls it a
 * persistent marker, and in the reference it is page CSS (pages.mjs:443) that
 * exists whether or not a tour is running — so it is installed before the
 * framed guard below, and a mirror opened in its own tab keeps it.
 *
 * Pure CSS, with no JS resolving the colour: §1.8 asks for "a 9px brand dot",
 * `--mirror-accent` IS the merchant's brand slot, and a rule that reads it
 * directly also repaints itself when `data-mm-hot` is toggled late — no
 * observer, and correct on the unframed page where no observer runs.
 *
 * content-box because the Tailwind preflight makes every ::after border-box,
 * which would eat the 2px white separator out of the 9px brand dot.
 */
const HOT_CSS = `
[data-mm-hot]::after {
  content: '';
  position: absolute;
  top: -2px;
  right: -2px;
  box-sizing: content-box;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--mirror-accent, ${BRAND_FALLBACK});
  border: 2px solid #fff;
}
`;

/** Idempotent by id, because React's development double-invoke and a client
 *  navigation back onto a mirror both re-run the effect below. */
function ensureStyle(id: string, css: string) {
  if (document.getElementById(id)) return;
  const style = document.createElement("style");
  style.id = id;
  style.textContent = css;
  document.head.appendChild(style);
}

/* ── colour: is the merchant's own brand actually visible here? ──────────── */

/** `#abc` / `#aabbcc` / `rgb()` / `rgba()` → channels, or null if unreadable.
 *  A custom property arrives as its raw authored text, which for a site token is
 *  usually hex but is whatever the measured storefront handed `resolve.ts`. Two
 *  jobs: telling a colour we can hand back to CSS from an empty or junk value,
 *  and feeding the contrast math below. */
function toRgb(value: string): Rgba | null {
  const text = value.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
  if (hex) {
    const digits = hex[1].length === 3 ? hex[1].replace(/./g, (c) => c + c) : hex[1];
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16));
    return [r, g, b, 1];
  }
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(text);
  if (!rgb) return null;
  const parts = rgb[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  if (parts.length < 3 || !parts.slice(0, 3).every(Number.isFinite)) return null;
  return [parts[0], parts[1], parts[2], Number.isFinite(parts[3]) ? parts[3] : 1];
}

/** WCAG relative luminance. Only ever compared, never displayed. */
function relativeLuminance([r, g, b]: Rgb): number {
  const channel = (value: number) => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Composite a possibly-translucent colour onto an opaque one. A site token is
 *  normally hex, but `resolve.ts` hands through whatever the storefront was
 *  measured to use, and `rgba()` is legal there. */
function flatten([r, g, b, alpha]: Rgba, ground: Rgb): Rgb {
  if (alpha >= 1) return [r, g, b];
  return [
    r * alpha + ground[0] * (1 - alpha),
    g * alpha + ground[1] * (1 - alpha),
    b * alpha + ground[2] * (1 - alpha),
  ];
}

/**
 * THE GROUND THE MARK IS ACTUALLY DRAWN ON — not an assumed white.
 *
 * The ring sits 10px OUTSIDE the target and scales outward from there, so what
 * it has to be seen against is the background behind the target, not the
 * target's own fill. That is the nearest painted ancestor: a card, a header
 * band, the `SiteShell` surface. Ancestors are walked until one is opaque and
 * then composited back down, so a translucent sticky header over a cream page
 * resolves to what the eye sees rather than to `rgba(...)`. The base is white
 * because that is what the browser paints behind a page that paints nothing.
 */
function groundBehind(el: Element): Rgb {
  const layers: Rgba[] = [];
  for (let node = el.parentElement; node; node = node.parentElement) {
    const colour = toRgb(getComputedStyle(node).backgroundColor);
    if (!colour || colour[3] <= 0) continue;
    layers.push(colour);
    if (colour[3] >= 1) break;
  }
  let ground: Rgb = [255, 255, 255];
  for (let i = layers.length - 1; i >= 0; i -= 1) ground = flatten(layers[i], ground);
  return ground;
}

/**
 * The colour for the mark: the merchant's own, unless the merchant's own cannot
 * be seen.
 *
 * §1.4 pins the ring and the fill to "the merchant's own colour", and that is
 * the point of the mark — it should read as their brand pointing at their
 * button. But the mark's whole job is to move the merchant's eye to the button
 * Ray is naming, and a ring at 1.081:1 against its ground (moxiebeauty's lime
 * on their cream, measured) does not do that job at all. So the brand slot is
 * tried FIRST and kept whenever it is legible; only when nothing of theirs
 * clears `MIN_COACH_CONTRAST` does the mark stop being their colour.
 *
 * The ladder is merchant colours before ours: `--mirror-accent` (resolve.ts's
 * brand slot, already falling back to the site's primary), then `--mirror-ink`
 * (their text colour — chosen by them to be read against this very surface, so
 * it clears the floor on every light-surface site in the store). Only if both
 * fail does the mark leave the palette, for whichever of ink/paper contrasts
 * better with the measured ground.
 */
function resolveBrand(el: Element): string {
  const style = getComputedStyle(el);
  const ground = groundBehind(el);
  for (const token of ["--mirror-accent", "--mirror-ink"]) {
    const authored = style.getPropertyValue(token).trim();
    const colour = toRgb(authored);
    if (!colour || colour[3] <= 0) continue;
    if (contrastRatio(flatten(colour, ground), ground) >= MIN_COACH_CONTRAST) return authored;
  }
  return contrastRatio(COACH_INK_RGB, ground) >= contrastRatio(COACH_PAPER_RGB, ground)
    ? COACH_INK
    : COACH_PAPER;
}

/* ── finding an entry point ─────────────────────────────────────────────── */

type EntryCandidate = { el: HTMLElement; rect: DOMRect; distance: number };

const centreDistance = (rect: DOMRect): number =>
  Math.hypot(
    rect.left + rect.width / 2 - window.innerWidth / 2,
    rect.top + rect.height / 2 - window.innerHeight / 2,
  );

/** A rect only counts as measurable if it has area — a `display:none` branch or
 *  an unmounted node reports 0x0 and must not be marked. */
function measuredRect(el: HTMLElement): DOMRect | null {
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? rect : null;
}

/** Fully clear of the viewport edges, with room for the mark's own bleed — a
 *  target flush against the fold is not something the merchant can see Ray
 *  pointing at. */
const comfortablyVisible = (rect: DOMRect): boolean =>
  rect.top - COACH_BLEED >= 0 && rect.bottom + COACH_BLEED <= window.innerHeight;

/**
 * WHICH element gets the mark when several carry the same hook. Every product
 * card on the home page has an Add to Cart, so `sidecart` matches eight elements
 * plus the header cart icon. The one nearest the viewport centre wins, which is
 * what makes "scroll down and it highlights the button in front of me" true.
 *
 * The header icon opts out of that contest via `data-mm-entry-role="secondary"`:
 * it is sticky, therefore permanently close to the centre, and it would beat
 * every real Add to Cart on the page. It is used only when the page offers no
 * primary entry point.
 *
 * Entry points are found by `data-mm-entry` and never by visible label — the
 * wording differs on every storefront we clone.
 */
function pickEntry(target: MirrorEntry): EntryCandidate | null {
  const found: EntryCandidate[] = [];
  for (const el of document.querySelectorAll<HTMLElement>(`[data-mm-entry="${target}"]`)) {
    const rect = measuredRect(el);
    if (!rect) continue;
    found.push({ el, rect, distance: centreDistance(rect) });
  }
  const primary = found.filter((candidate) => candidate.el.dataset.mmEntryRole !== "secondary");
  const pool = primary.length ? primary : found;
  return pool.reduce<EntryCandidate | null>(
    (best, candidate) => (!best || candidate.distance < best.distance ? candidate : best),
    null,
  );
}

/* ── the coach mark ─────────────────────────────────────────────────────── */

interface CoachMark {
  /** Mark the entry point for one widget, or clear the mark when null. */
  spotlight: (target: MirrorEntry | null) => void;
  /** The DOM changed: re-resolve and re-measure, if a mark is wanted at all. */
  refresh: () => void;
  dispose: () => void;
}

/**
 * The overlay, its animation state, and everything that keeps it on top of a
 * moving target. Self-contained so the bridge below reads as protocol only.
 */
function createCoachMark(): CoachMark {
  ensureStyle(COACH_STYLE_ID, COACH_CSS);

  const overlay = document.createElement("div");
  overlay.className = "mm-coach";
  overlay.hidden = true;
  const dot = document.createElement("span");
  dot.className = "mm-coach__dot";
  const ring = document.createElement("span");
  ring.className = "mm-coach__ring";
  overlay.append(dot, ring);
  document.body.appendChild(overlay);

  /** What the panel asked for; survives the target not existing yet. */
  let wanted: MirrorEntry | null = null;
  /** The element currently carrying the mark. */
  let tracked: HTMLElement | null = null;
  let rafHandle = 0;
  let fadeHandle = 0;
  let lockedUntil = 0;
  let tracking = false;

  /** The marked element's rect, or null once it is detached or collapsed. */
  const trackedRect = () => (tracked?.isConnected ? measuredRect(tracked) : null);

  // Re-measures when the target itself changes size — a CTA that says
  // "Loading…" until its SDK is ready is narrower than the real label.
  const targetObserver = new ResizeObserver(() => schedule());

  const setTracked = (el: HTMLElement | null) => {
    if (tracked === el) return;
    targetObserver.disconnect();
    tracked = el;
    if (!el) return;
    targetObserver.observe(el);
    overlay.style.setProperty("--mm-coach-brand", resolveBrand(el));
  };

  const hide = (fade: boolean) => {
    window.clearTimeout(fadeHandle);
    if (!fade) {
      overlay.hidden = true;
      overlay.removeAttribute("data-mm-gone");
      return;
    }
    overlay.setAttribute("data-mm-gone", "");
    fadeHandle = window.setTimeout(() => {
      overlay.hidden = true;
      overlay.removeAttribute("data-mm-gone");
    }, COACH_FADE_MS);
  };

  /** Geometry, verbatim from the spec: the measured rect grown by 10px on each
   *  side and re-centred, pill-radiused for a button-shaped target and round
   *  for an icon-shaped one. */
  const paint = (rect: DOMRect) => {
    const width = rect.width + COACH_BLEED;
    const height = rect.height + COACH_BLEED;
    const left = rect.left + rect.width / 2 - width / 2;
    const top = rect.top + rect.height / 2 - height / 2;
    const radius = rect.width > rect.height * 2 ? "12px" : "50%";
    for (const layer of [dot, ring]) {
      layer.style.left = `${left}px`;
      layer.style.top = `${top}px`;
      layer.style.width = `${width}px`;
      layer.style.height = `${height}px`;
      layer.style.borderRadius = radius;
    }
    window.clearTimeout(fadeHandle);
    overlay.removeAttribute("data-mm-gone");
    overlay.hidden = false;
  };

  /**
   * The whole point of the rewrite: the mark is re-measured, not measured once.
   * Everything that can move the target underneath it — a scroll in any
   * scroller, a resize, a React re-render that swaps the node, the SDK
   * relabelling the button — lands here, coalesced into one rAF so a scroll that
   * fires per-pixel still costs one layout read per frame.
   */
  const measure = () => {
    rafHandle = 0;
    if (!wanted) return;
    const held = trackedRect();

    // Re-pick unless our own `scrollIntoView` still owns the scroll: while it
    // eases toward one card the nearest-to-centre card changes every frame,
    // and re-picking mid-flight would chase a moving target.
    if (!held || performance.now() >= lockedUntil) {
      const next = pickEntry(wanted);
      if (next && (!held || next.distance < centreDistance(held) * SWITCH_MARGIN)) {
        setTracked(next.el);
      }
    }

    // Detached, removed, or collapsed to nothing: hide at once rather than
    // leave a mark floating over whatever moved into that space.
    const rect = trackedRect();
    if (!rect) {
      setTracked(null);
      hide(false);
      return;
    }
    paint(rect);
  };

  /** Hoisted on purpose: `targetObserver` above is created before `measure`
   *  exists, and only ever calls this once a resize has actually happened. */
  function schedule() {
    if (!rafHandle) rafHandle = requestAnimationFrame(measure);
  }

  const startTracking = () => {
    if (tracking) return;
    tracking = true;
    // capture:true because `scroll` does not bubble: a scroll inside any
    // nested scroller (a horizontal product rail, an open drawer) would
    // otherwise never reach us, and those move the target too.
    window.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule, { passive: true });
  };

  const stopTracking = () => {
    if (!tracking) return;
    tracking = false;
    window.removeEventListener("scroll", schedule, { capture: true });
    window.removeEventListener("resize", schedule);
  };

  return {
    spotlight: (target) => {
      wanted = target;
      if (!target) {
        setTracked(null);
        stopTracking();
        hide(true);
        return;
      }
      startTracking();
      const first = pickEntry(target);
      setTracked(first?.el ?? null);
      if (first && !comfortablyVisible(first.rect)) {
        // The merchant must be looking at what Ray is naming.
        first.el.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
        lockedUntil = performance.now() + SCROLL_SETTLE_MS;
      }
      measure();
    },
    refresh: () => {
      if (wanted) schedule();
    },
    dispose: () => {
      stopTracking();
      targetObserver.disconnect();
      if (rafHandle) cancelAnimationFrame(rafHandle);
      window.clearTimeout(fadeHandle);
      overlay.remove();
    },
  };
}

/* ── widget-open detection ──────────────────────────────────────────────── */

interface WidgetWatcher {
  /** Pick up any widget iframe that has appeared since the last call. */
  scan: () => void;
  dispose: () => void;
}

/** Reports each widget open exactly once, by watching the widgets' own iframes
 *  grow from their 0x0 resting size. See the file header for why this is
 *  observed rather than wired to the triggers. */
function createWidgetWatcher(onOpen: (widget: MirrorEntry) => void): WidgetWatcher {
  // Which widgets are currently open, so a resize that keeps a widget open
  // (the drawer growing as items are added) does not re-announce it.
  const openNow = new Set<MirrorEntry>();
  const observed = new WeakSet<Element>();

  const sizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      // Only widget iframes are ever observed; narrowing beats asserting.
      if (!(entry.target instanceof HTMLIFrameElement)) continue;
      const widget = widgetForFrame(entry.target);
      if (!widget) continue;
      const isOpen = entry.contentRect.width >= OPEN_MIN_PX;
      if (isOpen && !openNow.has(widget)) {
        openNow.add(widget);
        onOpen(widget);
      } else if (!isOpen) {
        openNow.delete(widget);
      }
    }
  });

  return {
    // The widget iframes are appended by the SDKs at some point after mount, so
    // the DOM is watched rather than read once.
    scan: () => {
      for (const frame of document.querySelectorAll("iframe")) {
        if (observed.has(frame) || !widgetForFrame(frame)) continue;
        observed.add(frame);
        sizeObserver.observe(frame);
      }
    },
    dispose: () => sizeObserver.disconnect(),
  };
}

export function MirrorBridge() {
  useEffect(() => {
    // Above the guard on purpose. A standalone mirror is a real surface in this
    // build — MirrorLogin keeps its SSO nudge working there — so the marker that
    // says a widget is wired belongs to the page, not to the tour. One
    // stylesheet is the whole cost.
    ensureStyle(HOT_STYLE_ID, HOT_CSS);

    // Everything below is only meaningful inside a frame. A mirror opened
    // directly in a tab has no agent to talk to, and must not pay for it.
    if (window.parent === window) return;

    const parentWindow = window.parent;

    // Pinned by the first inbound message. Declared here, before the listener is
    // registered, so a message arriving early cannot hit it in its TDZ.
    let parentOrigin: string | null = null;

    /* ── mirror → parent ────────────────────────────────────────────────── */

    // A post must name ONE target origin — `"*"` would leak a merchant's mirror
    // state to any page that framed it. Which origin is not known until the
    // parent speaks, and it cannot be read from `document.referrer`: the parent
    // sets `referrerPolicy` on the frame, so the referrer may legitimately be
    // empty and the handshake would never start.
    //
    // So: until the parent's origin is known, an outbound message is posted once
    // per ALLOWLISTED origin. The browser drops a post whose target origin does
    // not match the receiving window, so at most one ever arrives, and no
    // non-allowlisted page can receive anything. The first inbound message then
    // pins the real origin — `event.origin` is set by the browser and cannot be
    // forged — and every later post names only that.
    const post = (message: OutboundMessage) => {
      if (parentOrigin) {
        parentWindow.postMessage(message, parentOrigin);
        return;
      }
      for (const origin of ALLOWED_PARENT_ORIGINS) {
        parentWindow.postMessage(message, origin);
      }
    };

    const coach = createCoachMark();
    const widgets = createWidgetWatcher((widget) => post({ type: "mm:widget-open", widget }));
    const customizer = createPreviewCustomizer();

    /* ── parent → mirror ────────────────────────────────────────────────── */

    /** An `mm:open` the mirror has not been able to serve yet. Held rather than
     *  dropped: the panel may ask for a widget whose trigger is still waiting on
     *  its SDK, and `tryRequestedOpen` runs again on every DOM change. */
    let requestedOpen: MirrorEntry | null = null;

    const tryRequestedOpen = () => {
      if (!requestedOpen) return;
      const entry = pickEntry(requestedOpen);
      if (!entry || entry.el.matches(":disabled, [aria-disabled='true']")) return;
      requestedOpen = null;
      entry.el.click();
    };

    const onMessage = (event: MessageEvent) => {
      if (!ALLOWED_PARENT_ORIGINS.includes(event.origin)) return;
      if (event.source !== parentWindow) return;
      // `event.origin` is set by the browser and cannot be forged, so the first
      // allowlisted message from our parent pins the target for every reply.
      parentOrigin = event.origin;
      // `MessageEvent.data` is `any`; take it as unknown so nothing off the wire
      // is trusted before it has been checked.
      const data: unknown = event.data;
      if (!data || typeof data !== "object") return;
      const { type, target, requestId, command } = data as {
        type?: unknown;
        target?: unknown;
        requestId?: unknown;
        command?: unknown;
      };

      if (type === "mm:customize") {
        if (typeof requestId !== "string" || !requestId || requestId.length > 80) return;
        const result = customizer.apply(command);
        post({ type: "mm:customization-result", requestId, ...result });
        return;
      }

      if (type === "mm:close") {
        const entry = asMirrorEntry(target);
        if (entry === "checkout") closeMirrorCheckouts();
        else if (entry === "sidecart") closeMirrorCarts();
        else if (entry === "login") closeMirrorLogins();
        return;
      }

      if (type === "mm:open") {
        const entry = asMirrorEntry(target);
        if (entry) {
          requestedOpen = entry;
          tryRequestedOpen();
        }
        return;
      }

      if (type !== "mm:highlight") return;
      if (target === null || target === undefined) {
        coach.spotlight(null);
        return;
      }
      const entry = asMirrorEntry(target);
      if (entry) coach.spotlight(entry);
    };

    window.addEventListener("message", onMessage);

    widgets.scan();
    // The same subtree watch serves the coach mark: a React re-render replaces
    // the marked node rather than mutating it, and an entry point can mount
    // after its highlight was requested (a CTA waiting on its SDK). Both are
    // just "re-resolve the target". The hot dot needs no watch of its own —
    // `data-mm-hot` is toggled on an element that already exists, and CSS
    // reacts to that by itself.
    const domObserver = new MutationObserver(() => {
      widgets.scan();
      coach.refresh();
      tryRequestedOpen();
    });
    domObserver.observe(document.body, { childList: true, subtree: true });

    post({ type: "mm:ready" });

    return () => {
      window.removeEventListener("message", onMessage);
      domObserver.disconnect();
      widgets.dispose();
      coach.dispose();
      customizer.dispose();
    };
  }, []);

  return null;
}
