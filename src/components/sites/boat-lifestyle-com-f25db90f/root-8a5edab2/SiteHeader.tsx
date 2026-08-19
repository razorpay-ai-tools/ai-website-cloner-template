"use client";

/* eslint-disable @next/next/no-img-element -- CDN-free local asset, plain img keeps the clone dependency-light */

import { LoginWithRazorpay } from "@/razorpay-magic/LoginWithRazorpay";
import { SidecartLauncher } from "@/razorpay-magic/SidecartLauncher";
import { BOAT_BRAND, ASSET_ROOT } from "./data";
import { CaretIcon, SearchIcon } from "./icons";

const NAV = [
  { label: "Categories", caret: true },
  { label: "boAt Personalisation", caret: false },
  { label: "Corporate Orders", caret: false },
  { label: "Gifting Store", caret: false },
  { label: "More", caret: true },
];

export function AnnouncementBar() {
  return (
    <div className="sticky top-0 z-40 bg-[#eff4f7] px-4 py-2 text-center text-[13px] text-black">
      Get Extra 5% Off On Prepaid Orders | Code: <strong>BOATHEAD</strong> |{" "}
      <a href="#best-of-boat" className="font-semibold underline underline-offset-2">Shop Now!</a>
    </div>
  );
}

export function SiteHeader() {
  return (
    <header className="sticky top-[37px] z-40 border-b border-black/5 bg-white">
      <div className="mx-auto flex max-w-[1360px] items-center gap-6 px-4 py-3 lg:px-8">
        <a href="#" aria-label="boAt home" className="shrink-0">
          <img src={`${ASSET_ROOT}/brand/boat-logo.svg`} alt="boAt" className="h-7 w-auto" />
        </a>

        <nav className="hidden items-center gap-5 text-[15px] text-[#1a2024] lg:flex">
          {NAV.map((item) => (
            <a key={item.label} href="#" className="flex items-center gap-1 transition hover:opacity-70">
              {item.label}
              {item.caret ? <CaretIcon className="h-3.5 w-3.5" /> : null}
            </a>
          ))}
        </nav>

        <div className="ml-auto hidden min-w-[220px] max-w-[320px] flex-1 items-center gap-2 rounded-[32px] bg-[#f4f5f7] px-4 py-2.5 text-[14px] text-[#5b6166] md:flex">
          <SearchIcon className="h-4 w-4 shrink-0" />
          <span>Search &ldquo;Speakers&rdquo;</span>
        </div>

        <div className="flex items-center gap-3">
          {/* Account area — the real razorpay-id widget anchors exactly where
              boAt's own "My Account" affordance lives. */}
          <LoginWithRazorpay className="rounded-full border border-black/10 px-3 py-1.5 text-xs font-semibold text-[#1a2024] transition hover:bg-[#f4f5f7] disabled:opacity-50" />
          {/* Cart icon — opens the real Sidecart drawer, as Add to Cart does on
              the live store. */}
          <SidecartLauncher
            brand={BOAT_BRAND}
            className="flex h-9 w-9 items-center justify-center rounded-full text-[#1a2024] transition hover:bg-[#f4f5f7] disabled:opacity-50 [&>*]:h-5 [&>*]:w-5"
          />
        </div>
      </div>
    </header>
  );
}
