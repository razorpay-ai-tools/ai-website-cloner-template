// Stand-in for a page produced by /clone-website, used to verify the Razorpay
// injection layer end to end. Content is our own fictional storefront, not a
// real brand's — a genuine clone would carry the merchant's own extracted
// design tokens, copy and assets in this same shape.

import { LoginWithRazorpay } from "@/razorpay-magic/LoginWithRazorpay";
import { MagicCheckoutButton } from "@/razorpay-magic/MagicCheckoutButton";
import { SidecartLauncher } from "@/razorpay-magic/SidecartLauncher";
import type { BrandTokens } from "@/razorpay-magic/brand";

// A real clone fills these from the extracted design tokens. Hardcoded here so
// the themed widgets can be verified against a known palette.
const BRAND: BrandTokens = {
  name: "Aurora Audio",
  primaryColor: "#241f1a",
  backgroundColor: "#fbf8f4",
  locale: "en",
  ctaLabel: "Add to cart",
};

const PRODUCT = {
  name: "Pulse 200 Wireless Earbuds",
  pricePaise: 249900,
  variant: "Midnight Black",
};

export default function ClonedStorefront() {
  return (
    <div className="min-h-screen bg-[#fbf8f4] font-serif text-[#241f1a]">
      {/* header — the account area is where LoginWithRazorpay anchors */}
      <header className="flex items-center justify-between bg-[#241f1a] px-7 py-3.5 text-[#fbf8f4]">
        <span className="text-xs tracking-[0.18em] uppercase">Aurora Audio</span>
        <div className="flex items-center gap-4">
          <span className="text-xs tracking-[0.18em] uppercase">Cart (0)</span>
          <LoginWithRazorpay className="rounded bg-[#fbf8f4] px-3 py-1.5 text-xs font-semibold tracking-wide text-[#241f1a] transition hover:opacity-90 disabled:opacity-50" />
        </div>
      </header>

      <main className="mx-auto grid max-w-5xl gap-13 px-7 py-11 md:grid-cols-2">
        <div className="aspect-square rounded bg-[#0c2651]" />

        <div>
          <h1 className="mb-2.5 text-4xl leading-tight font-normal">{PRODUCT.name}</h1>
          <div className="mb-6 text-2xl">₹{(PRODUCT.pricePaise / 100).toLocaleString("en-IN")}</div>
          <p className="mb-7 text-[15px] leading-relaxed text-[#5b5148]">
            A reconstructed storefront route. The layout, type and colour come from the clone;
            the commerce surfaces below are Razorpay&apos;s real widgets, loaded from their own SDKs.
          </p>

          <label className="mb-1.5 block text-[11px] tracking-[0.16em] text-[#8a7f74] uppercase">
            Variant
          </label>
          <select className="mb-5 border border-[#d9cfc2] bg-white px-3.5 py-2.5 font-serif text-sm">
            <option>{PRODUCT.variant}</option>
            <option>Ivory White</option>
          </select>

          {/* the store's own CTA stays put; Magic Checkout sits beside it */}
          <button
            type="button"
            className="mb-2.5 w-full bg-[#241f1a] px-4 py-3.5 text-xs tracking-[0.2em] text-[#fbf8f4] uppercase"
          >
            Add to cart
          </button>

          <MagicCheckoutButton
            brand={BRAND}
            lineItems={[{ name: PRODUCT.name, quantity: 1, pricePaise: PRODUCT.pricePaise }]}
            label="Buy now with Magic Checkout"
            className="w-full rounded-none bg-[#3395ff] px-4 py-3.5 text-xs font-bold tracking-[0.2em] text-white uppercase transition hover:brightness-110 disabled:opacity-50"
          />
        </div>
      </main>

      <SidecartLauncher brand={BRAND} />

      {/* provenance — a viewer must never mistake a clone for the real shop */}
      <div className="fixed bottom-5 left-5 z-50 rounded-md bg-[#0c2651] px-2.5 py-1.5 text-[11px] font-semibold tracking-[0.06em] text-white">
        MAGIC MIRROR · DEMO
      </div>
    </div>
  );
}
