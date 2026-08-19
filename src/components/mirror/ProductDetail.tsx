/* eslint-disable @next/next/no-img-element */

import Link from "next/link";
import { assetUrl, formatMoney, mirrorHref, pdpHref, type ResolvedSite } from "@/mirrors/resolve";
import type { MirrorProduct } from "@/mirrors/schema";
import { MirrorAddToCart } from "./MirrorCart";
import { MirrorBuyNow } from "./MirrorBuyNow";
import { StarIcon } from "./icons";

function discountPct(product: MirrorProduct): number | null {
  if (!product.mrpPaise || product.mrpPaise <= product.pricePaise) return null;
  return Math.round((1 - product.pricePaise / product.mrpPaise) * 100);
}

export function ProductDetail({ site, product }: { site: ResolvedSite; product: MirrorProduct }) {
  const discount = discountPct(product);
  const shortName = product.shortTitle ?? product.title;
  const related = site.catalogue.products.filter((item) => item.slug !== product.slug).slice(0, 4);

  return (
    <div className="mx-auto max-w-[1360px] px-4 py-6 lg:px-8">
      <nav className="mb-5 text-[13px] text-[var(--mirror-text-muted)]" aria-label="Breadcrumb">
        <Link href={mirrorHref(site.slug)} className="hover:underline">Home</Link>
        <span className="mx-1.5">/</span>
        <span className="text-[var(--mirror-ink)]">{shortName}</span>
      </nav>

      <div className="grid gap-10 lg:grid-cols-2">
        {/* Gallery */}
        <div className="relative rounded-xl bg-[var(--mirror-surface-muted)]">
          {site.pdp.promoBadge ? (
            <span className="absolute left-0 top-4 z-10 bg-[var(--mirror-sale)] px-2.5 py-1 text-[11px] font-bold uppercase tracking-wide text-white">
              {site.pdp.promoBadge}
            </span>
          ) : null}
          <img src={assetUrl(site, product.image)} alt={product.title} className="aspect-square w-full object-contain p-10" />
        </div>

        {/* Buy panel */}
        <div className="flex flex-col gap-4">
          <div>
            <p className="mb-1 text-[12px] uppercase tracking-wide text-[var(--mirror-text-muted)]">{product.feature}</p>
            <h1 className="text-[24px] font-bold leading-snug text-[var(--mirror-ink)]">{product.title}</h1>
          </div>

          {product.rating != null ? (
            <p className="flex items-center gap-1.5 text-[14px] font-semibold text-[var(--mirror-ink)]">
              {product.rating.toFixed(1)}
              <StarIcon className="h-4 w-4 text-[var(--mirror-save)]" />
              {site.pdp.ratingAttribution ? (
                <span className="font-normal text-[var(--mirror-text-muted)]">| {site.pdp.ratingAttribution}</span>
              ) : null}
            </p>
          ) : null}

          <p className="flex items-baseline gap-3 border-y border-black/5 py-4">
            <span className="text-[28px] font-bold text-[var(--mirror-ink)]">{formatMoney(site, product.pricePaise)}</span>
            {product.mrpPaise ? (
              <span className="text-[16px] text-[var(--mirror-text-muted)] line-through">{formatMoney(site, product.mrpPaise)}</span>
            ) : null}
            {discount != null ? (
              <span className="text-[16px] font-semibold text-[var(--mirror-save)]">{discount}% off</span>
            ) : null}
          </p>

          <ul className="space-y-2 text-[14px] text-[var(--mirror-ink)]">
            {[product.feature, ...(product.bullets ?? []), ...site.pdp.assurances].map((bullet) => (
              <li key={bullet} className="flex gap-2"><span className="text-[var(--mirror-save)]">✓</span> {bullet}</li>
            ))}
          </ul>

          <div className="mt-2 grid max-w-[440px] grid-cols-2 gap-3">
            <MirrorAddToCart
              site={site}
              product={product}
              className="rounded-[var(--mirror-radius)] border-2 border-[var(--mirror-ink)] px-4 py-3.5 text-[14px] font-bold text-[var(--mirror-ink)] transition hover:bg-[var(--mirror-ink)]/5 disabled:opacity-50"
            />
            <MirrorBuyNow
              site={site}
              product={product}
              className="rounded-[var(--mirror-radius)] bg-[var(--mirror-ink)] px-4 py-3.5 text-[14px] font-bold text-white transition hover:brightness-125 disabled:opacity-50"
            />
          </div>

          {/* Disclosure renders from provenance-adjacent template copy and is
              not author-suppressible. */}
          <p className="mt-2 max-w-[520px] text-[13px] leading-relaxed text-[var(--mirror-text-subtle)]">
            This is a Magic Mirror reconstruction of the {shortName} product page. Add to Cart opens the
            real Razorpay Sidecart carrying this product; Buy Now opens real Magic Checkout with this
            product&rsquo;s price as the order total. No real orders are placed.
          </p>
        </div>
      </div>

      {/* Related rail */}
      {site.pdp.relatedTitle && related.length ? (
        <section className="mt-14">
          <h2 className="mb-4 text-[20px] font-bold text-[var(--mirror-ink)]">{site.pdp.relatedTitle}</h2>
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            {related.map((item) => (
              <Link
                key={item.slug}
                href={pdpHref(site.slug, item.slug)}
                className="group rounded-[var(--mirror-radius)] border border-black/10 bg-[var(--mirror-surface)] p-3 transition hover:shadow-md"
              >
                <div className="rounded bg-[var(--mirror-surface-muted)]">
                  <img src={assetUrl(site, item.image)} alt={item.title} className="aspect-square w-full object-contain p-3 transition group-hover:scale-[1.03]" loading="lazy" />
                </div>
                <p className="mt-2 line-clamp-1 text-[13px] font-semibold text-[var(--mirror-ink)]">{item.shortTitle ?? item.title}</p>
                <p className="text-[13px] font-bold text-[var(--mirror-ink)]">
                  {formatMoney(site, item.pricePaise)}{" "}
                  {item.mrpPaise ? (
                    <span className="font-normal text-[var(--mirror-text-muted)] line-through">{formatMoney(site, item.mrpPaise)}</span>
                  ) : null}
                </p>
              </Link>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
