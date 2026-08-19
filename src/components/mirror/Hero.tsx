"use client";

/* eslint-disable @next/next/no-img-element */

import { useEffect, useState } from "react";
import { assetUrl, type ResolvedSite } from "@/mirrors/resolve";

/** Time-driven carousel matching the sources it mirrors: configurable
 *  autoplay, arrows, dot indicators. autoplayMs 0 disables autoplay. */
export function Hero({ site }: { site: ResolvedSite }) {
  const hero = site.hero;
  const [active, setActive] = useState(0);
  const slideCount = hero?.slides.length ?? 0;
  const autoplayMs = hero?.autoplayMs ?? 5000;

  useEffect(() => {
    if (!autoplayMs || slideCount < 2) return;
    const timer = window.setInterval(() => setActive((i) => (i + 1) % slideCount), autoplayMs);
    return () => window.clearInterval(timer);
  }, [autoplayMs, slideCount]);

  if (!hero || slideCount === 0) return null;
  const [aspectW, aspectH] = hero.aspect;

  return (
    <section className="relative w-full overflow-hidden" aria-label="Featured offers">
      <div className="flex transition-transform duration-700 ease-out" style={{ transform: `translateX(-${active * 100}%)` }}>
        {hero.slides.map((slide) => (
          <img
            key={slide.src}
            src={assetUrl(site, slide.src)}
            alt={slide.alt}
            className="w-full shrink-0 object-cover"
            style={{ aspectRatio: `${aspectW} / ${aspectH}` }}
          />
        ))}
      </div>

      {slideCount > 1 ? (
        <>
          <button
            type="button"
            aria-label="Previous slide"
            onClick={() => setActive((i) => (i - 1 + slideCount) % slideCount)}
            className="absolute left-3 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full bg-white/80 text-[var(--mirror-ink)] shadow transition hover:bg-white"
          >
            ‹
          </button>
          <button
            type="button"
            aria-label="Next slide"
            onClick={() => setActive((i) => (i + 1) % slideCount)}
            className="absolute right-3 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full bg-white/80 text-[var(--mirror-ink)] shadow transition hover:bg-white"
          >
            ›
          </button>

          <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 gap-1.5">
            {hero.slides.map((slide, index) => (
              <button
                key={slide.src}
                type="button"
                aria-label={`Go to slide ${index + 1}`}
                onClick={() => setActive(index)}
                className={`h-1.5 rounded-full transition-all ${index === active ? "w-5 bg-[var(--mirror-ink)]" : "w-1.5 bg-[var(--mirror-ink)]/40"}`}
              />
            ))}
          </div>
        </>
      ) : null}
    </section>
  );
}
