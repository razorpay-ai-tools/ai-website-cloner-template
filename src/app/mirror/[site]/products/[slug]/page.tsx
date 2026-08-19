import { notFound } from "next/navigation";
import { ProductDetail } from "@/components/mirror/ProductDetail";
import { getMirror, MIRRORS } from "@/mirrors/registry";
import { resolveSite } from "@/mirrors/resolve";

export const dynamicParams = false;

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
  const config = getMirror(siteSlug);
  if (!config) notFound();
  const site = resolveSite(config);
  const product = site.productsBySlug[slug];
  if (!product) notFound();

  return <ProductDetail site={site} product={product} />;
}
