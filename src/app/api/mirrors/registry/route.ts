import { NextResponse } from "next/server";
import { listAllSites, mirrorHosts } from "@/mirrors/lookup";
import { mirrorHref } from "@/mirrors/resolve";

// Runtime mirrors live in a JSON file outside the module graph, so this must
// never be prerendered or cached: a clone that just landed has to show up on
// the next GET.
export const dynamic = "force-dynamic";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

/** GET /api/mirrors/registry — the landing registry: which hosts map to which
 *  mirror. Consumed by tools that resolve a real storefront host to its
 *  Magic Mirror route. Static mirrors and runtime clones are both listed;
 *  `runtime` says which is which. Field names are load-bearing — the landing
 *  app reads slug/hosts/label/mirrorPath. */
export async function GET() {
  const sites = await listAllSites();
  const registry = sites.map((listing) => ({
    slug: listing.config.slug,
    // mirrorHosts(), not the provenance pair inline: this list and the clone
    // route's cache lookup have to recognise exactly the same hosts, or a host
    // the registry links to a mirror is a host the route re-clones. It also
    // adds the host the merchant PASTED, which is the only record of a
    // storefront that redirects across domains (moxiebeauty.com → moxielash.com).
    hosts: mirrorHosts(listing),
    label: listing.config.brandName,
    // mirrorHref, not a literal: the landing app follows this path, so it has
    // to be the same string the route segment actually is.
    mirrorPath: mirrorHref(listing.config.slug),
    runtime: listing.runtime,
    capturedAt: listing.config.provenance.capturedAt,
    /** Last successful capture, as a full ISO instant. `capturedAt` on a
     *  generated config is a bare date, which cannot express "an hour ago";
     *  runtime clones carry the precise time and statics have no mutable
     *  record, so this is absent for them. */
    ...(listing.meta ? { updatedAt: listing.meta.updatedAt } : {}),
  }));
  return NextResponse.json(registry, {
    headers: { ...CORS_HEADERS, "Cache-Control": "no-store" },
  });
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: { ...CORS_HEADERS, "Access-Control-Max-Age": "86400" },
  });
}
