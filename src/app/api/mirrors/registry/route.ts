import { NextResponse } from "next/server";
import { MIRRORS } from "@/mirrors/registry";

/** GET /api/mirrors/registry — the landing registry: which hosts map to which
 *  mirror. Consumed by tools that resolve a real storefront host to its
 *  Magic Mirror route. */
export function GET() {
  const registry = Object.values(MIRRORS).map((site) => ({
    slug: site.slug,
    hosts: [site.provenance.sourceHost, ...(site.provenance.aliasHosts ?? [])],
    label: site.brandName,
    mirrorPath: `/mirror/${site.slug}`,
  }));
  return NextResponse.json(registry);
}
