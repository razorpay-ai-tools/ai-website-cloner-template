import "server-only";

import { MIRRORS, getMirror } from "./registry";
import {
  RESERVED_SLUGS,
  getRuntimeSite,
  listRuntimeEntries,
  type RuntimeSiteMeta,
} from "./runtime-store";
import type { SiteConfig } from "./schema";

/**
 * lookup — the one place that knows a mirror can come from two places.
 *
 * Static mirrors (registry.ts) are hand-tuned modules in the import graph;
 * runtime mirrors (runtime-store.ts) are JSON written by the clone route.
 * Downstream neither the route handlers nor the components should care which
 * they got, so everything that used to call `getMirror` calls one of these two
 * functions instead and receives a plain SiteConfig either way.
 *
 * Server-only, because the runtime half reaches for node:fs. Route segments and
 * layouts are fine; a client component importing this is a build error, which
 * is the point.
 */

/**
 * Resolves a route param to a config. STATIC WINS, unconditionally.
 *
 * The precedence is not arbitrary. A static mirror is curated — its tokens,
 * copy and mock orders were tuned by hand — and letting a runtime clone of the
 * same host shadow it would silently swap a polished demo for a scraped one
 * mid-presentation. The store enforces the same rule from its side
 * (putRuntimeSite throws ReservedSlugError), so this is belt and braces
 * against a hand-edited mirrors.json.
 *
 * Async by necessity: the runtime half is a file read. Callers are Server
 * Components and route handlers, so awaiting costs nothing they were not
 * already paying.
 */
export async function findSite(slug: string): Promise<SiteConfig | undefined> {
  return getMirror(slug) ?? (await getRuntimeSite(slug));
}

export interface SiteListing {
  config: SiteConfig;
  /** True for a clone that lives in mirrors.json rather than in the import
   *  graph. The registry endpoint surfaces this so the landing app can label
   *  (and, later, expire) merchant-generated mirrors. */
  runtime: boolean;
  /** Operational record of the clone: pasted URL, timestamps, degraded flag.
   *  Present for runtime clones only — a static mirror is authored, not
   *  captured, so it has no mutable record and nothing to be stale about
   *  beyond its own `provenance.capturedAt`. */
  meta?: RuntimeSiteMeta;
}

/**
 * Every mirror this app can serve, statics first and each half slug-sorted.
 *
 * Ordering is stable on purpose: the landing app renders this list directly,
 * and JSON key order would reshuffle the cards on every clone. Statics lead
 * because they are the demo-safe ones.
 */
export async function listAllSites(): Promise<SiteListing[]> {
  const statics: SiteListing[] = Object.keys(MIRRORS)
    .sort()
    .map((slug) => ({
      config: (MIRRORS as Record<string, SiteConfig>)[slug],
      runtime: false,
    }));

  // The reserved filter is redundant against a store written by this module and
  // load-bearing against one that was not.
  const runtime: SiteListing[] = (await listRuntimeEntries())
    .filter(({ config }) => !RESERVED_SLUGS.has(config.slug))
    .map(({ config, meta }) => ({ config, runtime: true, meta }));

  return [...statics, ...runtime];
}

// ---------------------------------------------------------------------------
// Host → mirror. The clone route and the landing registry both have to answer
// "do I already have this storefront?", and they MUST answer it identically:
// the route decides whether to re-capture and the registry decides where a
// host's link points, so a host that one of them recognises and the other does
// not is a mirror nobody can reach from the page that lists it.
// ---------------------------------------------------------------------------

/** Comparison form of a hostname: lowercase, no leading `www.`, no trailing
 *  dot. The single definition — the clone route's slug-ownership check and the
 *  host index below have to agree exactly, and they used to each carry their
 *  own copy. */
export function bareHost(host: string): string {
  return String(host ?? "")
    .trim()
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/\.$/, "");
}

/**
 * Every hostname that should resolve to this mirror, in decreasing authority.
 *
 * Three sources, and the third is the one that was missing:
 *   1. `provenance.sourceHost` — the host the capture actually READ. After a
 *      cross-domain redirect this is the DESTINATION, not what was pasted:
 *      moxiebeauty.com serves a 30x to moxielash.com, so its mirrors all
 *      record sourceHost "moxielash.com".
 *   2. `provenance.aliasHosts` — the www/shop variants of (1).
 *   3. `meta.sourceUrl`'s host — what the merchant PASTED, before any
 *      redirect. Without it, a redirecting storefront is unrecognisable on the
 *      next request: nothing stored anywhere on the config mentions the host
 *      that was typed. That is what minted 24 `moxiebeauty-N` slugs, one per
 *      POST for moxiebeauty.com.
 *
 * Returned verbatim (www variants included, not bare) because the registry
 * endpoint publishes this list and its consumers match literal hostnames;
 * comparison happens through bareHost() at the point of use.
 */
export function mirrorHosts(listing: SiteListing): string[] {
  const hosts = [
    listing.config.provenance.sourceHost,
    ...(listing.config.provenance.aliasHosts ?? []),
  ];
  const pasted = listing.meta?.sourceUrl;
  if (pasted) {
    try {
      hosts.push(new URL(pasted).hostname);
    } catch {
      // A hand-edited or truncated sourceUrl is not a reason to lose the
      // provenance hosts above.
    }
  }
  return [...new Set(hosts.map((host) => String(host ?? "").trim()).filter(Boolean))];
}

/** When this mirror's bytes were captured, as epoch ms; 0 when unparseable.
 *  `meta.updatedAt` is a full ISO instant and the truth for a runtime clone;
 *  `provenance.capturedAt` is a bare date on generated configs, so it is the
 *  coarser fallback and the only answer available for a static mirror. */
function capturedAtMs(listing: SiteListing): number {
  for (const stamp of [listing.meta?.updatedAt, listing.config.provenance.capturedAt]) {
    const ms = stamp ? Date.parse(stamp) : Number.NaN;
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

/**
 * Mirrors that claim `host`, best candidate first.
 *
 * Ranking, in order:
 *   1. Static mirrors before runtime clones — the same precedence findSite()
 *      applies, and for the same reason: a static is curated and demo-safe.
 *   2. `preferSlug` (the host's own default slug) before a suffixed sibling,
 *      so a repeat visit lands back on /mirror/moxiebeauty rather than on
 *      /mirror/moxiebeauty-24.
 *   3. Most recent capture first.
 *   4. Slug order, so the answer is stable across calls with equal capture
 *      times — the registry and the route must not disagree by luck.
 *
 * A LIST, not a single answer: the caller still has to decide whether the
 * mirror is servable (assets present, checkout data intact) and needs the next
 * candidate when it is not.
 */
export function mirrorsForHost(
  listings: SiteListing[],
  host: string,
  preferSlug?: string,
): SiteListing[] {
  const wanted = bareHost(host);
  if (!wanted) return [];
  return listings
    .filter((listing) => mirrorHosts(listing).some((candidate) => bareHost(candidate) === wanted))
    .sort((a, b) => {
      if (a.runtime !== b.runtime) return a.runtime ? 1 : -1;
      const aPreferred = preferSlug !== undefined && a.config.slug === preferSlug;
      const bPreferred = preferSlug !== undefined && b.config.slug === preferSlug;
      if (aPreferred !== bPreferred) return aPreferred ? -1 : 1;
      const byCapture = capturedAtMs(b) - capturedAtMs(a);
      if (byCapture !== 0) return byCapture;
      return a.config.slug.localeCompare(b.config.slug);
    });
}
