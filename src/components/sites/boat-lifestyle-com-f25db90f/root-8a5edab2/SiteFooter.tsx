const COLUMNS: Array<{ heading: string; links: string[] }> = [
  { heading: "Shop", links: ["True Wireless Earbuds", "Wireless Headphones", "Smartwatches", "Speakers & Soundbars", "Power Banks"] },
  { heading: "Help", links: ["Track Your Order", "Warranty & Support", "Return Policy", "Service Centers", "FAQs"] },
  { heading: "Company", links: ["About boAt", "News", "Careers", "Security", "Investor Relations"] },
];

export function SiteFooter() {
  return (
    <footer className="bg-[#1a2024] text-[#c9ced2]">
      <div className="mx-auto grid max-w-[1360px] grid-cols-2 gap-8 px-4 py-10 sm:grid-cols-3 lg:px-8">
        {COLUMNS.map((column) => (
          <div key={column.heading}>
            <h3 className="mb-3 text-[14px] font-semibold text-white">{column.heading}</h3>
            <ul className="space-y-2 text-[13px]">
              {column.links.map((link) => (
                <li key={link}>
                  <a href="#" className="transition hover:text-white">{link}</a>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div className="border-t border-white/10 px-4 py-4 text-center text-[12px] text-[#8a9198]">
        © 2026 boAt Lifestyle (Imagine Marketing Limited) · Magic Mirror demo reconstruction of{" "}
        <span className="font-semibold text-[#c9ced2]">boat-lifestyle.com</span> — not the real store, no orders are fulfilled.
      </div>
    </footer>
  );
}

/** Persistent provenance overlay required by the inject-razorpay skill: a clone
 *  must never be mistakable for the merchant's live storefront. */
export function MirrorBadge() {
  return (
    <div className="pointer-events-none fixed bottom-4 left-4 z-[60] rounded-full bg-[#1a2024]/90 px-3.5 py-2 text-[11px] font-bold tracking-wider text-white shadow-lg backdrop-blur">
      MAGIC MIRROR · DEMO <span className="font-normal opacity-70">· cloned from boat-lifestyle.com</span>
    </div>
  );
}
