"use client";

/* eslint-disable @next/next/no-img-element -- plain img keeps mirrors dependency-light and lets runtime clones point straight at arbitrary source CDNs, which next/image would need whitelisted up front */

import { useState } from "react";
import Link from "next/link";
import { assetUrl, formatMoney, mirrorHref, pdpHref, type ResolvedSite } from "@/mirrors/resolve";
import type { MirrorPdpContent, MirrorProduct } from "@/mirrors/schema";
import { MirrorAddToCart } from "./MirrorCart";
import { MirrorBuyNow } from "./MirrorBuyNow";
import { StarIcon } from "./icons";

/**
 * The exact boilerplate lines the legacy generator synthesised onto every
 * cloned site's PDP. No merchant ever wrote them, so per the pixel-fidelity
 * spec they must never render — a fact we did not measure is a fact we do
 * not show. Hand-authored assurances (any other strings) still render.
 */
const INVENTED_ASSURANCES = new Set([
  "1-year manufacturer warranty",
  "Free delivery in 2–4 days",
  "7-day easy replacement",
  "GST invoice available",
]);

/**
 * Does a content block carry facts that belong to ONE product page —
 * description, option groups, thumbnails, review count — as opposed to the
 * site-wide conventions (price fine print, gallery layout) the cloner folds up
 * to site level?
 *
 * This is what decides whether an UNMEASURED product renders the measured
 * layout. It must not: `site.pdp.content` carrying only conventions is not a
 * page, and promoting a product on it would paint layout claims for a page
 * nobody measured. A hand-authored site block that does carry page facts is a
 * human's deliberate whole-page claim, so that one still drives every PDP.
 */
function hasPageFacts(content?: MirrorPdpContent): boolean {
  return Boolean(
    content?.description ||
      content?.options?.length ||
      content?.thumbnails?.length ||
      content?.reviewCount != null,
  );
}

function discountPct(product: MirrorProduct): number | null {
  if (!product.mrpPaise || product.mrpPaise <= product.pricePaise) return null;
  return Math.round((1 - product.pricePaise / product.mrpPaise) * 100);
}

/**
 * Relative luminance of a #rrggbb colour, so a CTA painted in the merchant's
 * measured accent picks readable label ink instead of assuming white. The
 * FILL always comes from `var(--mirror-accent)` — this only decides the label.
 */
function accentNeedsDarkLabel(hex?: string): boolean {
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return false;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = [1, 3, 5].map((i) => lin(parseInt(hex.slice(i, i + 2), 16) / 255));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.45;
}

/**
 * Price row.
 *
 * Order is measured, not stylistic: the real merchant strikes the MRP BEFORE
 * the sale price (₹2,495 struck at 18px/500 ink, then ₹1,995 at 32px/700).
 * `priceNote` is the merchant's real fine print ("(MRP inclusive of all
 * taxes)") and renders only when measured.
 *
 * `measured` distinguishes the two contracts:
 *  - measured  → paint exactly what the rendered page showed: no rules, no
 *                discount badge (the real row has neither), ink-coloured note.
 *  - unmeasured → the legacy generic row, which keeps its % badge and rules.
 * The badge is deliberately NOT on the measured path: a "20% off" chip nobody
 * painted is synthesised content, and its default green is a foreign hue.
 */
function PriceRow({
  site,
  product,
  priceNote,
  measured,
}: {
  site: ResolvedSite;
  product: MirrorProduct;
  priceNote?: string;
  measured?: boolean;
}) {
  if (measured) {
    return (
      <div data-testid="pdp-price">
        <p className="flex items-baseline gap-2.5">
          {product.mrpPaise ? (
            <span className="text-[18px] font-medium text-[var(--mirror-ink)] line-through">
              {formatMoney(site, product.mrpPaise)}
            </span>
          ) : null}
          <span className="text-[32px] font-bold leading-none text-[var(--mirror-ink)]">
            {formatMoney(site, product.pricePaise)}
          </span>
        </p>
        {priceNote ? (
          <p className="mt-1.5 text-[13px] text-[var(--mirror-ink)]" data-testid="pdp-price-note">
            {priceNote}
          </p>
        ) : null}
      </div>
    );
  }

  const discount = discountPct(product);
  return (
    <div className="border-y border-black/5 py-4" data-testid="pdp-price">
      <p className="flex items-baseline gap-3">
        {product.mrpPaise ? (
          <span className="text-[16px] text-[var(--mirror-text-muted)] line-through">
            {formatMoney(site, product.mrpPaise)}
          </span>
        ) : null}
        <span className="text-[28px] font-bold text-[var(--mirror-ink)]">{formatMoney(site, product.pricePaise)}</span>
        {discount != null ? (
          <span className="text-[16px] font-semibold text-[var(--mirror-save)]">{discount}% off</span>
        ) : null}
      </p>
      {priceNote ? (
        <p className="mt-1 text-[12px] text-[var(--mirror-text-subtle)]" data-testid="pdp-price-note">
          {priceNote}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Identity of an image across CDN spellings. The same Shopify asset is served
 * from both `cdn.shopify.com/s/files/<shop>/files/x.webp` and
 * `<shop-domain>/cdn/shop/files/x.webp`, so a raw string compare treats one
 * asset as two and the rail renders a duplicate thumbnail. Compare on the
 * filename plus its `v=` cache key instead.
 */
function imageKey(url: string): string {
  const [path, query = ""] = url.split("?");
  const file = path.split("/").pop() ?? path;
  const version = /(?:^|&)v=([^&]*)/.exec(query)?.[1] ?? "";
  return `${file}@${version}`;
}

/**
 * Gallery.
 *
 * With measured content the image sits DIRECTLY on the page ground (the real
 * product shot sits on the merchant's ground, no card, 4:5 portrait) and a
 * measured 'thumb-rail-left' renders the thumbnail strip left of it at the
 * measured ~77px rail width. Without content we keep the legacy muted card —
 * an honest generic frame, not an invented structural claim.
 */
function Gallery({
  site,
  product,
  content,
}: {
  site: ResolvedSite;
  product: MirrorProduct;
  content?: MirrorPdpContent;
}) {
  const thumbs = product.gallery?.length ? product.gallery : (content?.thumbnails ?? []);
  const images: string[] = [];
  const seen = new Set<string>();
  for (const src of [product.image, ...thumbs]) {
    const key = imageKey(src);
    if (seen.has(key)) continue;
    seen.add(key);
    images.push(src);
  }
  const [active, setActive] = useState(0);
  const activeSrc = images[Math.min(active, images.length - 1)];

  const mainImg = (
    <img
      // referrerPolicy: runtime clones hotlink the source CDN, and many 403 a foreign Referer.
      src={assetUrl(site, activeSrc)}
      alt={product.title}
      className="aspect-[4/5] w-full min-w-0 object-contain"
      referrerPolicy="no-referrer"
      data-testid="pdp-main-image"
    />
  );

  if (content) {
    if (content.galleryLayout === "thumb-rail-left" && images.length > 1) {
      return (
        <div className="flex items-start gap-[18px]" data-testid="pdp-gallery-rail-left">
          <div className="flex w-[77px] shrink-0 flex-col gap-[13px]" aria-label="Product images">
            {images.map((src, index) => (
              <button
                key={`${src}-${index}`}
                type="button"
                onClick={() => setActive(index)}
                aria-label={`Show image ${index + 1}`}
                aria-current={index === active}
                className={`overflow-hidden border transition ${
                  index === active ? "border-[var(--mirror-ink)]" : "border-black/10 hover:border-black/30"
                }`}
                data-testid="pdp-thumb"
              >
                <img
                  src={assetUrl(site, src)}
                  alt=""
                  className="aspect-[77/82] w-full object-cover"
                  loading="lazy"
                  referrerPolicy="no-referrer"
                />
              </button>
            ))}
          </div>
          <div className="min-w-0 flex-1">{mainImg}</div>
        </div>
      );
    }
    // Measured content but no rail: the image on the page ground, unframed.
    return <div data-testid="pdp-gallery-plain">{mainImg}</div>;
  }

  // No measured content: legacy muted-card frame.
  return (
    <div className="relative rounded-xl bg-[var(--mirror-surface-muted)]" data-testid="pdp-gallery-card">
      {site.pdp.promoBadge ? (
        <span className="absolute left-0 top-4 z-10 bg-[var(--mirror-sale)] px-2.5 py-1 text-[11px] font-bold uppercase tracking-wide text-white">
          {site.pdp.promoBadge}
        </span>
      ) : null}
      <img
        src={assetUrl(site, product.image)}
        alt={product.title}
        className="aspect-square w-full object-contain p-10"
        referrerPolicy="no-referrer"
        data-testid="pdp-main-image"
      />
    </div>
  );
}

/** Star row + "N Reviews" — rendered only when the review count was measured. */
function ReviewRow({ product, reviewCount }: { product: MirrorProduct; reviewCount: number }) {
  const filled = Math.max(0, Math.min(5, Math.round(product.rating ?? 5)));
  return (
    <p className="flex items-center gap-2 text-[16px] font-medium text-[var(--mirror-ink)]" data-testid="pdp-reviews">
      <span className="flex items-center gap-0.5" aria-hidden="true">
        {Array.from({ length: 5 }, (_, index) => (
          <StarIcon
            key={index}
            className={`h-[17px] w-[17px] ${index < filled ? "text-[var(--mirror-ink)]" : "text-[var(--mirror-text-subtle)]"}`}
          />
        ))}
      </span>
      <span>{reviewCount} Reviews</span>
    </p>
  );
}

/**
 * A measured option group.
 *
 * The shape is decided by the measured value count, not by the label text —
 * hardcoding "For" or "Size" would bake one merchant's vocabulary into a
 * generic renderer. On the real page a multi-value group ("For: Frizzy Dry
 * Wavy Curly") paints each value with a tick and no chrome, while a
 * single-value group ("Size: 500ml") paints one filled pill. That is exactly
 * the count rule below.
 */
function OptionRow({ label, values }: { label: string; values: string[] }) {
  const single = values.length === 1;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2" data-testid="pdp-option">
      <span className="text-[22px] font-extrabold text-[var(--mirror-ink)]">{label}:</span>
      {values.map((value) =>
        single ? (
          <span
            key={value}
            className="rounded-full border-2 border-black/10 bg-[var(--mirror-surface-muted)] px-[19px] py-1 text-[18px] font-medium text-[var(--mirror-ink)]"
          >
            {value}
          </span>
        ) : (
          <span key={value} className="flex items-center gap-1.5 text-[18px] text-[var(--mirror-ink)]">
            {value}
            {/* Tick glyph in ink: the real page uses a secondary teal that the
                schema has no measured slot for, so we degrade to ink rather
                than invent a brand colour. */}
            <svg
              width="15"
              height="13"
              viewBox="0 0 17 15"
              fill="none"
              aria-hidden="true"
              className="text-[var(--mirror-ink)] opacity-60"
            >
              <path d="M0 9.0835L1.94042 7.15184L5.8182 12.6278L4.90294 14.0087L0 9.0835Z" fill="currentColor" />
              <path d="M5.13379 13.9968L3.7648 12.2856L14.008 0.991389L15.944 2.92743L5.13379 13.9968Z" fill="currentColor" />
            </svg>
          </span>
        ),
      )}
    </div>
  );
}

/**
 * The merchant's real description, in reading order.
 *
 * The schema stores it as {paragraphs, bullets} with no slot for their
 * interleaving, but the merchant's prose introduces the list with a colon
 * ("...it's crafted for:") and continues afterwards. So the list is placed after
 * the first paragraph that ends in a colon, and only falls to the end when no
 * paragraph introduces it.
 *
 * `leadLine` is the product's own feature line, already de-duplicated against
 * these paragraphs by the caller.
 */
function Description({
  leadLine,
  description,
}: {
  leadLine: string | null;
  description?: { paragraphs: string[]; bullets: string[] };
}) {
  const paragraphs = description?.paragraphs ?? [];
  const bullets = description?.bullets ?? [];
  // null: there is no list. -1 (findIndex's "not found"): no paragraph
  // introduces it, so it renders after the prose.
  const afterParagraph = bullets.length
    ? paragraphs.findIndex((paragraph) => paragraph.trim().endsWith(":"))
    : null;
  const bulletList = bullets.length ? (
    // Hyphen markers, flush left, tight leading — the real page paints
    // "- Lasting moisture", not an indented disc list.
    <ul className="mb-[19px] list-none">
      {bullets.map((bullet) => (
        <li key={bullet} className="leading-[1.22]">{`- ${bullet}`}</li>
      ))}
    </ul>
  ) : null;

  return (
    <div className="text-[16px] font-medium text-[var(--mirror-ink)]" data-testid="pdp-description">
      {leadLine ? <p className="mb-[19px] leading-[1.22]">{leadLine}</p> : null}
      {/* Keyed by position, not by text: scraped copy repeats often enough that
          the paragraph itself is not a unique key. */}
      {paragraphs.map((paragraph, index) => (
        <div key={`paragraph-${index}`}>
          <p className="mb-[19px] leading-[1.22]">{paragraph}</p>
          {index === afterParagraph ? bulletList : null}
        </div>
      ))}
      {afterParagraph === -1 ? bulletList : null}
    </div>
  );
}

/**
 * Related rail. On the measured path the real cards sit straight on the page
 * ground — no tub, no border, no radius — so the legacy chrome is dropped there
 * rather than painting a panel nobody painted.
 */
function RelatedRail({
  site,
  products,
  measured,
}: {
  site: ResolvedSite;
  products: MirrorProduct[];
  measured: boolean;
}) {
  return (
    <section className={measured ? "mt-10" : "mt-14"}>
      <h2 className="mb-4 text-[20px] font-bold text-[var(--mirror-ink)]">{site.pdp.relatedTitle}</h2>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {products.map((item) => (
          <Link
            key={item.slug}
            href={pdpHref(site.slug, item.slug)}
            className={
              measured
                ? "group"
                : "group rounded-[var(--mirror-radius)] border border-black/10 bg-[var(--mirror-surface)] p-3 transition hover:shadow-md"
            }
          >
            <div className={measured ? "" : "rounded bg-[var(--mirror-surface-muted)]"}>
              <img
                src={assetUrl(site, item.image)}
                alt={item.title}
                className={`aspect-square w-full object-contain transition group-hover:scale-[1.03] ${measured ? "" : "p-3"}`}
                loading="lazy"
                referrerPolicy="no-referrer"
              />
            </div>
            <p className="mt-2 line-clamp-1 text-[15px] font-medium text-[var(--mirror-ink)]">
              {item.shortTitle ?? item.title}
            </p>
            <p className="text-[16px] font-bold text-[var(--mirror-ink)]">
              {formatMoney(site, item.pricePaise)}{" "}
              {item.mrpPaise ? (
                <span className="text-[12px] font-medium text-[var(--mirror-ink)] line-through">
                  {formatMoney(site, item.mrpPaise)}
                </span>
              ) : null}
            </p>
          </Link>
        ))}
      </div>
    </section>
  );
}

export function ProductDetail({ site, product }: { site: ResolvedSite; product: MirrorProduct }) {
  /**
   * PRECEDENCE (schema MirrorProduct.content): this product's OWN measured
   * fields win, then the site-wide convention fills in field by field. Never
   * whole-object — a product that measured a description but no gallery layout
   * still inherits the site's layout.
   *
   * Description, thumbnails, options and review count are per-product facts.
   * They used to live on `site.pdp.content`, which meant the leave-in
   * conditioner's copy and photos rendered on all eight Moxie PDPs: wrong
   * product information, which is worse than none. A product with no content of
   * its own now renders the minimal honest path instead of borrowing another
   * product's page.
   */
  const siteContent = site.pdp.content;
  const content: MirrorPdpContent | undefined =
    product.content || hasPageFacts(siteContent) ? { ...siteContent, ...product.content } : undefined;
  const shortName = product.shortTitle ?? product.title;
  const related = site.catalogue.products.filter((item) => item.slug !== product.slug).slice(0, 4);
  // Only assurances a human wrote survive; the generator's boilerplate never renders.
  const assurances = (site.pdp.assurances ?? []).filter((line) => !INVENTED_ASSURANCES.has(line));

  // The merchant's real per-product lead line. On the measured page this is the
  // first paragraph of the description, so skip it if a measured paragraph
  // already opens with it rather than printing it twice.
  const feature = product.feature?.trim().replace(/\.$/, "");
  const leadDuplicated =
    !!feature &&
    (content?.description?.paragraphs ?? []).some((p) => p.trim().toLowerCase().startsWith(feature.toLowerCase()));
  const leadLine = feature && !leadDuplicated ? `${feature}.` : null;

  // Primary CTA fill is the MEASURED brand accent; --mirror-accent falls back
  // to the ink primary when no accent was measured, so this never invents a
  // colour. Only the LABEL ink is computed, from the accent's luminance.
  const darkLabel = accentNeedsDarkLabel(site.tokens.accent);

  // Disclosure renders from provenance-adjacent template copy and is not
  // author-suppressible.
  const disclosure = (
    <p className="mt-2 max-w-[520px] text-[13px] leading-relaxed text-[var(--mirror-text-subtle)]">
      This is a Magic Mirror reconstruction of the {shortName} product page. Add to Cart opens the
      real Razorpay Sidecart carrying this product; Buy Now opens real Magic Checkout with this
      product&rsquo;s price as the order total. No real orders are placed.
    </p>
  );

  /**
   * Measured CTA block. The real page paints ONE full-column-width primary in
   * the brand accent — not a black slab — so Add to Cart takes the accent and
   * Buy Now sits under it as the outlined secondary. Both widgets keep their
   * original props, so the Sidecart / Magic Checkout wiring is untouched.
   */
  const measuredCtas = (
    <div className="mt-1 flex flex-col gap-2.5">
      <MirrorAddToCart
        site={site}
        product={product}
        className={`w-full rounded-[var(--mirror-radius)] bg-[var(--mirror-accent)] px-4 py-3.5 text-[15px] font-bold transition hover:brightness-95 disabled:opacity-50 ${
          darkLabel ? "text-[var(--mirror-ink)]" : "text-white"
        }`}
      />
      <MirrorBuyNow
        site={site}
        product={product}
        className="w-full rounded-[var(--mirror-radius)] border-2 border-[var(--mirror-ink)] px-4 py-3 text-[15px] font-bold text-[var(--mirror-ink)] transition hover:bg-[var(--mirror-ink)]/5 disabled:opacity-50"
      />
    </div>
  );

  const legacyCtas = (
    <div className="mt-2 grid max-w-[440px] grid-cols-2 gap-3">
      <MirrorAddToCart
        site={site}
        product={product}
        className="rounded-[var(--mirror-radius)] border-2 border-[var(--mirror-ink)] px-4 py-3.5 text-[14px] font-bold text-[var(--mirror-ink)] transition hover:bg-[var(--mirror-ink)]/5 disabled:opacity-50"
      />
      <MirrorBuyNow
        site={site}
        product={product}
        className="rounded-[var(--mirror-radius)] bg-[var(--mirror-ink)] px-4 py-3.5 text-[14px] font-bold text-white transition hover:brightness-125 disabled:opacity-50"
      />
    </div>
  );

  return (
    // The PDP sits on the mirror's measured page ground — never a hardcoded
    // white/grey. On Moxie this is the cream #FFFBE3 once tokens are measured.
    <div className="bg-[var(--mirror-surface)]" data-testid="pdp-root">
      <div
        className={`mx-auto px-4 lg:px-8 ${content ? "max-w-[1060px] pb-6 pt-10" : "max-w-[1360px] py-6"}`}
      >
        {/* Breadcrumb is a measured fact, not a default: the real PDP paints
            none, so it renders only on the unmeasured legacy path. */}
        {content ? null : (
          <nav className="mb-5 text-[13px] text-[var(--mirror-text-muted)]" aria-label="Breadcrumb">
            <Link href={mirrorHref(site.slug)} className="hover:underline">Home</Link>
            <span className="mx-1.5">/</span>
            <span className="text-[var(--mirror-ink)]">{shortName}</span>
          </nav>
        )}

        <div
          className={
            content
              ? // Measured column proportion: gallery 580px / copy 427px at
                // vw=1440, i.e. 1.35:1, with a 48px gutter.
                "grid gap-x-12 gap-y-10 lg:grid-cols-[1.35fr_1fr]"
              : "grid gap-10 lg:grid-cols-2"
          }
        >
          <Gallery site={site} product={product} content={content} />

          {content ? (
            /* -----------------------------------------------------------------
             * Measured path — render the merchant's REAL structure, in the
             * measured order: title → struck MRP before sale price → fine
             * print → star row + review count → real description → option
             * rows → CTAs. Nothing here is synthesised.
             * ----------------------------------------------------------------- */
            <div className="flex flex-col gap-5">
              <h1 className="text-[26px] font-bold capitalize leading-[1.1] text-[var(--mirror-ink)]">
                {product.title}
              </h1>

              <PriceRow site={site} product={product} priceNote={content.priceNote} measured />

              {content.reviewCount != null ? (
                <ReviewRow product={product} reviewCount={content.reviewCount} />
              ) : null}

              {leadLine || content.description ? (
                <Description leadLine={leadLine} description={content.description} />
              ) : null}

              {content.options?.map((option) => (
                <OptionRow key={option.label} label={option.label} values={option.values} />
              ))}

              {measuredCtas}
              {disclosure}
            </div>
          ) : (
            /* -----------------------------------------------------------------
             * Unmeasured path — ONLY facts we actually have: title, price,
             * feature line, rating if present, hand-authored assurances if a
             * human wrote them, CTAs, disclosure. Never a generic substitute.
             * ----------------------------------------------------------------- */
            <div className="flex flex-col gap-4">
              <div>
                <p className="mb-1 text-[12px] uppercase tracking-wide text-[var(--mirror-text-muted)]">
                  {product.feature}
                </p>
                <h1 className="text-[24px] font-bold leading-snug text-[var(--mirror-ink)]">{product.title}</h1>
              </div>

              {product.rating != null ? (
                <p className="flex items-center gap-1.5 text-[14px] font-semibold text-[var(--mirror-ink)]">
                  {product.rating.toFixed(1)}
                  <StarIcon className="h-4 w-4 text-[var(--mirror-save)]" />
                  {site.pdp.ratingAttribution ? (
                    <span className="font-normal text-[var(--mirror-text-muted)]">| {site.pdp.ratingAttribution}</span>
                  ) : null}
                </p>
              ) : null}

              <PriceRow site={site} product={product} />

              {product.bullets?.length || assurances.length ? (
                <ul className="space-y-2 text-[14px] text-[var(--mirror-ink)]" data-testid="pdp-bullets">
                  {[...(product.bullets ?? []), ...assurances].map((bullet) => (
                    <li key={bullet} className="flex gap-2">
                      <span className="text-[var(--mirror-save)]">✓</span> {bullet}
                    </li>
                  ))}
                </ul>
              ) : null}

              {legacyCtas}
              {disclosure}
            </div>
          )}
        </div>

        {/* Rail only when the merchant's own next-section heading was measured
            — "You may also like" is copy no merchant wrote. */}
        {site.pdp.relatedTitle && related.length ? (
          <RelatedRail site={site} products={related} measured={Boolean(content)} />
        ) : null}
      </div>
    </div>
  );
}
