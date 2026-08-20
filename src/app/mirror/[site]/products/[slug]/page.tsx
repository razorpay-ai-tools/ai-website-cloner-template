import { notFound } from "next/navigation";
import { ProductDetail } from "@/components/mirror/ProductDetail";
import { findSite } from "@/mirrors/lookup";
import { MIRRORS } from "@/mirrors/registry";
import { resolveSite } from "@/mirrors/resolve";

// Runtime-cloned sites bring their own products, unknown at build time.
export const dynamicParams = true;
// Load-bearing: keeps a re-clone from serving the previous capture out of the
// full route cache.
export const revalidate = 0;

export function generateStaticParams() {
  return Object.entries(MIRRORS).flatMap(([site, config]) =>
    config.catalogue.products.map((product) => ({ site, slug: product.slug })),
  );
}

export default async function MirrorProductPage({
  params,
}: {
  params: Promise<{ site: string; slug: string }>;
}) {
  const { site: siteSlug, slug } = await params;
  const config = await findSite(siteSlug);
  if (!config) notFound();
  const site = resolveSite(config);
  const product = site.productsBySlug[slug];
  if (!product) notFound();

  return <ProductDetail site={site} product={product} />;
}
