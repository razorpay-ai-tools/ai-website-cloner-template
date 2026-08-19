import type { BrandTokens } from "@/razorpay-magic/brand";

export const ASSET_ROOT = "/sites/boat-lifestyle-com-f25db90f/root-8a5edab2";

/** boAt's identity, extracted live from boat-lifestyle.com on 2026-08-19.
 *  primaryColor is the store's own primary-button token (26,32,36), not the
 *  sale red — buttons are what the checkout theme colours. Metropolis is not
 *  on the checkout allowlist; matchAllowlistedFont resolves it to Montserrat,
 *  the same face the clone renders, so page and widget stay in step. */
export const BOAT_BRAND: BrandTokens = {
  name: "boAt",
  primaryColor: "#1a2024",
  backgroundColor: "#ffffff",
  fontFamily: "Metropolis, Montserrat, sans-serif",
  locale: "en",
  ctaLabel: "Buy Now",
};

export interface BoatProduct {
  slug: string;
  title: string;
  feature: string;
  rating: number;
  /** paise, straight from /products/<slug>.js */
  pricePaise: number;
  mrpPaise: number;
  image: string;
  /** Demo order id the mock API maps to this product's line item
   *  (MIRROR_ORDERS in the checkout repo's mock-api/router.cjs) — this is what
   *  makes the checkout total match the card instead of the ₹6,000 fixture. */
  orderId: string;
}

/** Live catalogue data from boat-lifestyle.com's Shopify product JSON. */
const CATALOGUE: Array<Omit<BoatProduct, "orderId">> = [
  { slug: "airdopes-181-pro-bluetooth-earbuds", title: "boAt Airdopes 181 Pro | Wireless Earbuds with 100 Hours Playback", feature: "100 Hours Playback", rating: 4.6, pricePaise: 139900, mrpPaise: 499000, image: `${ASSET_ROOT}/products/airdopes-181-pro.png` },
  { slug: "boat-rockerz-412-wireless-headphones", title: "boAt Rockerz 412 | Wireless Headphones with 40mm Drivers", feature: "60 Hrs Playback", rating: 4.8, pricePaise: 159900, mrpPaise: 299900, image: `${ASSET_ROOT}/products/rockerz-412.png` },
  { slug: "nirvana-zenith-pro-wireless-earphones", title: "boAt Nirvana Zenith Pro | Spatial Audio, 80H Playback, 50dB ANC", feature: "80 Hours Playback", rating: 4.6, pricePaise: 319900, mrpPaise: 1499000, image: `${ASSET_ROOT}/products/nirvana-zenith-pro.png` },
  { slug: "airdopes-proclip", title: "boAt Airdopes ProClip | Open-Ear Earbuds with 52 Hours Playback", feature: "4.6g Feather-Light", rating: 4.9, pricePaise: 179900, mrpPaise: 499900, image: `${ASSET_ROOT}/products/airdopes-proclip.png` },
  { slug: "boat-energyshroom-pb300-pro-10000mah-power-bank", title: "boAt EnergyShroom PB300 Pro | 10000mAh Powerbank, 22.5W", feature: "10000mAh Battery", rating: 5.0, pricePaise: 149900, mrpPaise: 349900, image: `${ASSET_ROOT}/products/energyshroom-pb300-pro.jpg` },
  { slug: "aavante-bar-480-10w-bluetooth-soundbar", title: "boAt Aavante Bar 480 | Bluetooth Soundbar with 10W RMS Sound", feature: "10W RMS Sound", rating: 4.7, pricePaise: 109900, mrpPaise: 349000, image: `${ASSET_ROOT}/products/aavante-bar-480.png` },
  { slug: "boat-chrome-ivory-amoled-display-smartwatch", title: "boAt Chrome Ivory | 1.70″ AMOLED Smartwatch (with GIVA)", feature: "AMOLED Display", rating: 4.6, pricePaise: 449900, mrpPaise: 599900, image: `${ASSET_ROOT}/products/chrome-ivory.png` },
  { slug: "boat-stone-350-pro-plus", title: "boAt Stone 350 Pro Plus | 16W Speaker with RGB LED Lights", feature: "16W Signature Sound", rating: 4.7, pricePaise: 179900, mrpPaise: 499000, image: `${ASSET_ROOT}/products/stone-350-pro-plus.png` },
];

// Order ids are positional: catalogue index N ↔ order_MIRRORBOAT00(N+1) in the
// mock API's MIRROR_ORDERS. Keep the two lists in the same order.
export const BOAT_PRODUCTS: BoatProduct[] = CATALOGUE.map((product, index) => ({
  ...product,
  orderId: `order_MIRRORBOAT${String(index + 1).padStart(3, "0")}`,
}));

export function formatRupees(paise: number): string {
  return "₹" + Math.round(paise / 100).toLocaleString("en-IN");
}
