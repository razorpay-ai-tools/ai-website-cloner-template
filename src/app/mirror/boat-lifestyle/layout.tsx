import type { Metadata } from "next";
import { Montserrat } from "next/font/google";

// boAt's own face is Metropolis (self-hosted, not on Google Fonts). Montserrat
// is the standard substitute — and it's on the checkout font allowlist, so the
// page and the Magic widgets render the same family. Route-scoped so the
// template scaffold and other mirrors keep their own fonts.
const montserrat = Montserrat({ subsets: ["latin"], weight: ["400", "500", "600", "700"] });

export const metadata: Metadata = {
  title: "boAt — Magic Mirror demo",
  description: "Magic Mirror reconstruction of boat-lifestyle.com with Razorpay Magic injected. Internal demo, not the real store.",
  robots: { index: false, follow: false },
};

export default function BoatMirrorLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <div className={`${montserrat.className} bg-white text-[#1a2024]`}>{children}</div>;
}
