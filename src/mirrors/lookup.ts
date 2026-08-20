import "server-only";

import { MIRRORS, getMirror } from "./registry";
import { RESERVED_SLUGS, getRuntimeSite, listRuntimeSites } from "./runtime-store";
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
  const runtime: SiteListing[] = (await listRuntimeSites())
    .filter((config) => !RESERVED_SLUGS.has(config.slug))
    .map((config) => ({ config, runtime: true }));

  return [...statics, ...runtime];
}
