import { notFound } from "next/navigation";
import { Hero } from "@/components/mirror/Hero";
import { ProductGrid } from "@/components/mirror/ProductGrid";
import { TrustStrip } from "@/components/mirror/TrustStrip";
import { getMirror, MIRRORS } from "@/mirrors/registry";
import { resolveSite } from "@/mirrors/resolve";

/**
 * Magic Mirror storefront home, rendered entirely from the site's config.
 *
 * Everything Razorpay here is the real thing, loaded from the checkout dev
 * server on :8000 — not a mock:
 *  - header account area → razorpay-id (Login with Razorpay)
 *  - header cart + every Add to Cart → Sidecart drawer carrying the actual
 *    cart contents, in the merchant's colour
 *  - every Buy Now → Magic Checkout themed to the merchant, with the clicked
 *    product's real price as the order total
 * Site chrome (header/footer/badge) renders from the route layout.
 */

export const dynamicParams = false;

export function generateStaticParams() {
  return Object.keys(MIRRORS).map((site) => ({ site }));
}

export default async function MirrorHomePage({ params }: { params: Promise<{ site: string }> }) {
  const { site: slug } = await params;
  const config = getMirror(slug);
  if (!config) notFound();
  const site = resolveSite(config);

  return (
    <main className="min-h-screen bg-[var(--mirror-surface)]">
      {site.hero ? <Hero site={site} /> : null}
      {site.trustStrip?.length ? <TrustStrip items={site.trustStrip} /> : null}
      <ProductGrid site={site} />
    </main>
  );
}
