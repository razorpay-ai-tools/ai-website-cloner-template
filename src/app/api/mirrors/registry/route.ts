import { NextResponse } from "next/server";
import { listAllSites } from "@/mirrors/lookup";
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
  const registry = sites.map(({ config, runtime }) => ({
    slug: config.slug,
    // Dedupe: generated configs already list sourceHost among aliasHosts.
    hosts: [...new Set([config.provenance.sourceHost, ...(config.provenance.aliasHosts ?? [])])],
    label: config.brandName,
    // mirrorHref, not a literal: the landing app follows this path, so it has
    // to be the same string the route segment actually is.
    mirrorPath: mirrorHref(config.slug),
    runtime,
    capturedAt: config.provenance.capturedAt,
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
