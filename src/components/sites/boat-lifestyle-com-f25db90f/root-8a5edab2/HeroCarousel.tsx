"use client";

/* eslint-disable @next/next/no-img-element */

import { useEffect, useState } from "react";
import { ASSET_ROOT } from "./data";

const SLIDES = [
  { src: `${ASSET_ROOT}/hero/boathead-days.png`, alt: "boAthead Days sale" },
  { src: `${ASSET_ROOT}/hero/sailor-play.jpg`, alt: "Sailor Play — gentle on little ears" },
  { src: `${ASSET_ROOT}/hero/sailor-nav.png`, alt: "Sailor Nav — smart safety watch for kids" },
];

/** Time-driven, matching the source: 5s autoplay, arrows, dot indicators. */
export function HeroCarousel() {
  const [active, setActive] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => setActive((i) => (i + 1) % SLIDES.length), 5000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <section className="relative w-full overflow-hidden" aria-label="Featured offers">
      <div className="flex transition-transform duration-700 ease-out" style={{ transform: `translateX(-${active * 100}%)` }}>
        {SLIDES.map((slide) => (
          <img key={slide.src} src={slide.src} alt={slide.alt} className="w-full shrink-0 object-cover" style={{ aspectRatio: "1280 / 535" }} />
        ))}
      </div>

      <button
        type="button"
        aria-label="Previous slide"
        onClick={() => setActive((i) => (i - 1 + SLIDES.length) % SLIDES.length)}
        className="absolute left-3 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full bg-white/80 text-[#1a2024] shadow transition hover:bg-white"
      >
        ‹
      </button>
      <button
        type="button"
        aria-label="Next slide"
        onClick={() => setActive((i) => (i + 1) % SLIDES.length)}
        className="absolute right-3 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full bg-white/80 text-[#1a2024] shadow transition hover:bg-white"
      >
        ›
      </button>

      <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 gap-1.5">
        {SLIDES.map((slide, index) => (
          <button
            key={slide.src}
            type="button"
            aria-label={`Go to slide ${index + 1}`}
            onClick={() => setActive(index)}
            className={`h-1.5 rounded-full transition-all ${index === active ? "w-5 bg-[#1a2024]" : "w-1.5 bg-[#1a2024]/40"}`}
          />
        ))}
      </div>
    </section>
  );
}

export function TrustStrip() {
  const items = [
    ["12+3 Months", "Warranty"],
    ["GST", "Billing"],
    ["Free Express", "Delivery*"],
    ["7-day", "Replacement"],
  ];
  return (
    <section className="border-y border-black/5 bg-white">
      <div className="mx-auto grid max-w-[1100px] grid-cols-2 gap-y-4 px-4 py-4 sm:grid-cols-4">
        {items.map(([top, bottom], index) => (
          <div key={top} className={`text-center ${index > 0 ? "sm:border-l sm:border-black/10" : ""}`}>
            <p className="text-[13px] font-bold text-[#1a2024]">{top}</p>
            <p className="text-[12px] text-[#5b6166]">{bottom}</p>
          </div>
        ))}
      </div>
    </section>
  );
}
