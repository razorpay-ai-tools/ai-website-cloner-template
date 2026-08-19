import { HeroCarousel, TrustStrip } from "@/components/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/HeroCarousel";
import { ProductSection } from "@/components/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/ProductSection";
import { AnnouncementBar, SiteHeader } from "@/components/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/SiteHeader";
import { MirrorBadge, SiteFooter } from "@/components/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/SiteFooter";

/**
 * Magic Mirror of boat-lifestyle.com (home page, MVP fidelity).
 *
 * Everything Razorpay on this page is the real thing, loaded from the checkout
 * dev server on :8000 — not a mock:
 *  - header account area → razorpay-id (Login with Razorpay)
 *  - header cart + every Add to Cart → Sidecart drawer in boAt's colour
 *  - every Buy Now → Magic Checkout themed with boAt's name, wordmark,
 *    colour and font (one shared instance across all cards)
 */
export default function BoatLifestyleMirror() {
  return (
    <main className="min-h-screen bg-white">
      <AnnouncementBar />
      <SiteHeader />
      <HeroCarousel />
      <TrustStrip />
      <ProductSection />
      <SiteFooter />
      <MirrorBadge />
    </main>
  );
}
