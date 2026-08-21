/* eslint-disable @next/next/no-img-element -- plain img keeps mirrors dependency-light and lets runtime clones point straight at arbitrary source CDNs, which next/image would need whitelisted up front */

import Link from "next/link";
import { assetUrl, formatMoney, pdpHref, type ResolvedSite } from "@/mirrors/resolve";
import type { MirrorProduct } from "@/mirrors/schema";
import { MirrorAddToCart } from "./MirrorCart";
import { MirrorBuyNow } from "./MirrorBuyNow";
import { StarIcon } from "./icons";

// Tailwind cannot see dynamically-built class names, so the column variants
// are spelled out.
const GRID_COLS: Record<3 | 4 | 5, string> = {
  3: "lg:grid-cols-3",
  4: "lg:grid-cols-4",
  5: "lg:grid-cols-5",
};

/** Percentage off, only meaningful when an MRP exists — no-discount merchants
 *  omit mrpPaise and get no strikethrough and no NaN%. */
function discountPct(product: MirrorProduct): number | null {
  if (!product.mrpPaise || product.mrpPaise <= product.pricePaise) return null;
  return Math.round((1 - product.pricePaise / product.mrpPaise) * 100);
}

function ProductCard({ site, product }: { site: ResolvedSite; product: MirrorProduct }) {
  const pdp = pdpHref(site.slug, product.slug);
  const discount = discountPct(product);
  return (
    <article className="group flex flex-col overflow-hidden rounded-[var(--mirror-radius)] border border-black/10 bg-[var(--mirror-surface)] transition hover:shadow-lg">
      <Link href={pdp} className="relative block bg-[var(--mirror-surface-muted)]">
        {/* referrerPolicy: runtime clones hotlink the source CDN, and many 403 a foreign Referer. */}
        <img
          src={assetUrl(site, product.image)}
          alt={product.title}
          className="aspect-square w-full object-contain p-4 transition group-hover:scale-[1.03]"
          loading="lazy"
          referrerPolicy="no-referrer"
        />
        {site.pdp.promoBadge ? (
          <span className="absolute left-0 top-3 bg-[var(--mirror-sale)] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white">
            {site.pdp.promoBadge}
          </span>
        ) : null}
        {product.rating != null ? (
          <span className="absolute bottom-2 left-2 flex items-center gap-1 rounded bg-white px-1.5 py-0.5 text-[11px] font-semibold text-[var(--mirror-ink)] shadow-sm">
            {product.rating.toFixed(1)} <StarIcon className="h-3 w-3 text-[var(--mirror-save)]" />
          </span>
        ) : null}
      </Link>

      <div className="flex flex-1 flex-col gap-1.5 p-3">
        <p className="text-[11px] uppercase tracking-wide text-[var(--mirror-text-muted)]">{product.feature}</p>
        <h3 className="line-clamp-2 min-h-[2.5rem] text-[14px] font-semibold leading-snug text-[var(--mirror-ink)]">
          <Link href={pdp} className="hover:underline">{product.title}</Link>
        </h3>
        <p className="flex items-baseline gap-2">
          <span className="text-[16px] font-bold text-[var(--mirror-ink)]">{formatMoney(site, product.pricePaise)}</span>
          {product.mrpPaise ? (
            <span className="text-[13px] text-[var(--mirror-text-muted)] line-through">{formatMoney(site, product.mrpPaise)}</span>
          ) : null}
          {discount != null ? (
            <span className="text-[13px] font-semibold text-[var(--mirror-save)]">{discount}% off</span>
          ) : null}
        </p>

        <div className="mt-auto grid grid-cols-2 gap-2 pt-2">
          {/* Real store behavior: Add to Cart drops the product into the cart
              and opens the genuine Razorpay Sidecart carrying it. */}
          <MirrorAddToCart
            site={site}
            product={product}
            className="rounded-md border border-[var(--mirror-ink)] px-2 py-2 text-[12px] font-bold text-[var(--mirror-ink)] transition hover:bg-[var(--mirror-ink)]/5 disabled:opacity-50"
          />
          <MirrorBuyNow
            site={site}
            product={product}
            className="rounded-md bg-[var(--mirror-ink)] px-2 py-2 text-[12px] font-bold text-white transition hover:brightness-125 disabled:opacity-50"
          />
        </div>
      </div>
    </article>
  );
}

export function ProductGrid({ site }: { site: ResolvedSite }) {
  const catalogue = site.catalogue;
  return (
    <section id={catalogue.sectionId ?? "catalogue"} className="mx-auto max-w-[1360px] px-4 py-10 lg:px-8">
      <div className="mb-5 flex items-baseline justify-between">
        <h2 className="text-[26px] font-bold text-[var(--mirror-ink)]">{catalogue.sectionTitle}</h2>
        {catalogue.viewAllLabel ? (
          <a href="#" className="text-[14px] font-semibold text-[var(--mirror-ink)] underline underline-offset-4 hover:opacity-70">
            {catalogue.viewAllLabel}
          </a>
        ) : null}
      </div>
      <div className={`grid grid-cols-1 gap-4 sm:grid-cols-2 ${GRID_COLS[catalogue.columns ?? 4]}`}>
        {catalogue.products.map((product) => (
          <ProductCard key={product.slug} site={site} product={product} />
        ))}
      </div>
    </section>
  );
}
