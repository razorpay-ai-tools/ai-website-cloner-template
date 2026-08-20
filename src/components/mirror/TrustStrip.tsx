import type { MirrorTrustItem } from "@/mirrors/schema";

/** Column count → class. A literal map, not `sm:grid-cols-${n}`: Tailwind
 *  generates utilities by scanning source text, so an interpolated class name
 *  is never emitted and the strip would collapse to one column. */
const COLS: Record<number, string> = {
  2: "sm:grid-cols-2",
  3: "sm:grid-cols-3",
  4: "sm:grid-cols-4",
  5: "sm:grid-cols-5",
  6: "sm:grid-cols-6",
};

export function TrustStrip({ items }: { items: MirrorTrustItem[] }) {
  if (!items.length) return null;
  return (
    <section className="border-y border-black/5 bg-[var(--mirror-surface)]">
      <div className={`mx-auto grid max-w-[1100px] grid-cols-2 gap-y-4 px-4 py-4 ${COLS[items.length] ?? "sm:grid-cols-4"}`}>
        {/* Index-keyed: scraped strips repeat their headline copy. */}
        {items.map((item, index) => (
          <div key={index} className={`text-center ${index > 0 ? "sm:border-l sm:border-black/10" : ""}`}>
            <p className="text-[13px] font-bold text-[var(--mirror-ink)]">{item.primary}</p>
            <p className="text-[12px] text-[var(--mirror-text-subtle)]">{item.secondary}</p>
          </div>
        ))}
      </div>
    </section>
  );
}
