"use client";

/* eslint-disable @next/next/no-img-element */

import Link from "next/link";
import { BOAT_PRODUCTS, formatRupees, type BoatProduct } from "./data";
import { BoatAddToCart } from "./BoatCart";
import { BoatBuyNow } from "./BoatBuyNow";
import { StarIcon } from "./icons";

function discountPct(product: BoatProduct): number {
  return Math.round((1 - product.pricePaise / product.mrpPaise) * 100);
}

function ProductCard({ product }: { product: BoatProduct }) {
  const pdp = `/mirror/boat-lifestyle/products/${product.slug}`;
  return (
    <article className="group flex flex-col overflow-hidden rounded-lg border border-black/10 bg-white transition hover:shadow-lg">
      <Link href={pdp} className="relative block bg-[#f4f5f7]">
        <img src={product.image} alt={product.title} className="aspect-square w-full object-contain p-4 transition group-hover:scale-[1.03]" loading="lazy" />
        <span className="absolute left-0 top-3 bg-[#ff0000] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white">
          Extra ₹100 Off
        </span>
        <span className="absolute bottom-2 left-2 flex items-center gap-1 rounded bg-white px-1.5 py-0.5 text-[11px] font-semibold text-[#1a2024] shadow-sm">
          {product.rating.toFixed(1)} <StarIcon className="h-3 w-3 text-[#04ae4b]" />
        </span>
      </Link>

      <div className="flex flex-1 flex-col gap-1.5 p-3">
        <p className="text-[11px] uppercase tracking-wide text-[#757c81]">{product.feature}</p>
        <h3 className="line-clamp-2 min-h-[2.5rem] text-[14px] font-semibold leading-snug text-[#1a2024]">
          <Link href={pdp} className="hover:underline">{product.title}</Link>
        </h3>
        <p className="flex items-baseline gap-2">
          <span className="text-[16px] font-bold text-[#1a2024]">{formatRupees(product.pricePaise)}</span>
          <span className="text-[13px] text-[#757c81] line-through">{formatRupees(product.mrpPaise)}</span>
          <span className="text-[13px] font-semibold text-[#04ae4b]">{discountPct(product)}% off</span>
        </p>

        <div className="mt-auto grid grid-cols-2 gap-2 pt-2">
          {/* Real store behavior: Add to Cart drops the product into the cart
              and opens the genuine Razorpay Sidecart carrying it. */}
          <BoatAddToCart
            product={product}
            className="rounded-md border border-[#1a2024] px-2 py-2 text-[12px] font-bold text-[#1a2024] transition hover:bg-[#1a2024]/5 disabled:opacity-50"
          />
          <BoatBuyNow product={product} className="rounded-md bg-[#1a2024] px-2 py-2 text-[12px] font-bold text-white transition hover:brightness-125 disabled:opacity-50" />
        </div>
      </div>
    </article>
  );
}

export function ProductSection() {
  return (
    <section id="best-of-boat" className="mx-auto max-w-[1360px] px-4 py-10 lg:px-8">
      <div className="mb-5 flex items-baseline justify-between">
        <h2 className="text-[26px] font-bold text-[#1a2024]">Best of boAt</h2>
        <a href="#" className="text-[14px] font-semibold text-[#1a2024] underline underline-offset-4 hover:opacity-70">View All</a>
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {BOAT_PRODUCTS.map((product) => (
          <ProductCard key={product.slug} product={product} />
        ))}
      </div>
    </section>
  );
}
