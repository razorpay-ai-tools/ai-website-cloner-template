import { HeroCarousel, TrustStrip } from "@/components/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/HeroCarousel";
import { ProductSection } from "@/components/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/ProductSection";

/**
 * Magic Mirror of boat-lifestyle.com (home page, MVP fidelity).
 *
 * Everything Razorpay here is the real thing, loaded from the checkout dev
 * server on :8000 — not a mock:
 *  - header account area → razorpay-id (Login with Razorpay)
 *  - header cart + every Add to Cart → Sidecart drawer carrying the actual
 *    cart contents, in boAt's colour
 *  - every Buy Now → Magic Checkout themed to boAt, with the clicked
 *    product's real price as the order total
 * Site chrome (header/footer/badge) renders from the route layout.
 */
export default function BoatLifestyleMirror() {
  return (
    <main className="min-h-screen bg-white">
      <HeroCarousel />
      <TrustStrip />
      <ProductSection />
    </main>
  );
}
