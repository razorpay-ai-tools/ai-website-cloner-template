/* eslint-disable @next/next/no-img-element */

import Link from "next/link";
import { notFound } from "next/navigation";
import { BoatAddToCart } from "@/components/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/BoatCart";
import { BoatBuyNow } from "@/components/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/BoatBuyNow";
import { BOAT_PRODUCTS, formatRupees } from "@/components/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/data";
import { StarIcon } from "@/components/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/icons";

export function generateStaticParams() {
  return BOAT_PRODUCTS.map((product) => ({ slug: product.slug }));
}

export default async function BoatProductPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const product = BOAT_PRODUCTS.find((item) => item.slug === slug);
  if (!product) notFound();

  const discount = Math.round((1 - product.pricePaise / product.mrpPaise) * 100);
  const [shortName] = product.title.split("|");

  return (
    <div className="mx-auto max-w-[1360px] px-4 py-6 lg:px-8">
      <nav className="mb-5 text-[13px] text-[#757c81]" aria-label="Breadcrumb">
        <Link href="/mirror/boat-lifestyle" className="hover:underline">Home</Link>
        <span className="mx-1.5">/</span>
        <span className="text-[#1a2024]">{shortName.trim()}</span>
      </nav>

      <div className="grid gap-10 lg:grid-cols-2">
        {/* Gallery */}
        <div className="relative rounded-xl bg-[#f4f5f7]">
          <span className="absolute left-0 top-4 z-10 bg-[#ff0000] px-2.5 py-1 text-[11px] font-bold uppercase tracking-wide text-white">
            Extra ₹100 Off
          </span>
          <img src={product.image} alt={product.title} className="aspect-square w-full object-contain p-10" />
        </div>

        {/* Buy panel */}
        <div className="flex flex-col gap-4">
          <div>
            <p className="mb-1 text-[12px] uppercase tracking-wide text-[#757c81]">{product.feature}</p>
            <h1 className="text-[24px] font-bold leading-snug text-[#1a2024]">{product.title}</h1>
          </div>

          <p className="flex items-center gap-1.5 text-[14px] font-semibold text-[#1a2024]">
            {product.rating.toFixed(1)}
            <StarIcon className="h-4 w-4 text-[#04ae4b]" />
            <span className="font-normal text-[#757c81]">| boAt verified ratings</span>
          </p>

          <p className="flex items-baseline gap-3 border-y border-black/5 py-4">
            <span className="text-[28px] font-bold text-[#1a2024]">{formatRupees(product.pricePaise)}</span>
            <span className="text-[16px] text-[#757c81] line-through">{formatRupees(product.mrpPaise)}</span>
            <span className="text-[16px] font-semibold text-[#04ae4b]">{discount}% off</span>
          </p>

          <ul className="space-y-2 text-[14px] text-[#1a2024]">
            <li className="flex gap-2"><span className="text-[#04ae4b]">✓</span> {product.feature}</li>
            <li className="flex gap-2"><span className="text-[#04ae4b]">✓</span> 1 year warranty + 3 months extra on registration</li>
            <li className="flex gap-2"><span className="text-[#04ae4b]">✓</span> Free express delivery &amp; 7-day replacement</li>
            <li className="flex gap-2"><span className="text-[#04ae4b]">✓</span> GST billing available</li>
          </ul>

          <div className="mt-2 grid max-w-[440px] grid-cols-2 gap-3">
            <BoatAddToCart
              product={product}
              className="rounded-lg border-2 border-[#1a2024] px-4 py-3.5 text-[14px] font-bold text-[#1a2024] transition hover:bg-[#1a2024]/5 disabled:opacity-50"
            />
            <BoatBuyNow
              product={product}
              className="rounded-lg bg-[#1a2024] px-4 py-3.5 text-[14px] font-bold text-white transition hover:brightness-125 disabled:opacity-50"
            />
          </div>

          <p className="mt-2 max-w-[520px] text-[13px] leading-relaxed text-[#5b6166]">
            This is a Magic Mirror reconstruction of the {shortName.trim()} product page. Add to Cart opens the
            real Razorpay Sidecart carrying this product; Buy Now opens real Magic Checkout with this
            product&rsquo;s price as the order total. No real orders are placed.
          </p>
        </div>
      </div>

      {/* You may also like */}
      <section className="mt-14">
        <h2 className="mb-4 text-[20px] font-bold text-[#1a2024]">You may also like</h2>
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {BOAT_PRODUCTS.filter((item) => item.slug !== product.slug).slice(0, 4).map((item) => (
            <Link
              key={item.slug}
              href={`/mirror/boat-lifestyle/products/${item.slug}`}
              className="group rounded-lg border border-black/10 bg-white p-3 transition hover:shadow-md"
            >
              <div className="rounded bg-[#f4f5f7]">
                <img src={item.image} alt={item.title} className="aspect-square w-full object-contain p-3 transition group-hover:scale-[1.03]" loading="lazy" />
              </div>
              <p className="mt-2 line-clamp-1 text-[13px] font-semibold text-[#1a2024]">{item.title.split("|")[0]}</p>
              <p className="text-[13px] font-bold text-[#1a2024]">
                {formatRupees(item.pricePaise)}{" "}
                <span className="font-normal text-[#757c81] line-through">{formatRupees(item.mrpPaise)}</span>
              </p>
            </Link>
          ))}
        </div>
      </section>
    </div>
  );
}
