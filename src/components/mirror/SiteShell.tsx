/* eslint-disable @next/next/no-img-element -- CDN-free local assets, plain img keeps mirrors dependency-light */

import type { CSSProperties, ReactNode } from "react";
import { MIRROR_FONTS } from "@/mirrors/fonts";
import { assetUrl, type ResolvedSite } from "@/mirrors/resolve";
import { MirrorCartIcon } from "./MirrorCart";
import { MirrorProfile } from "./MirrorLogin";
import { CaretIcon, CartIcon, SearchIcon } from "./icons";

// The site chrome: announcement bar, header, footer and the provenance
// surfaces. Server component — every dynamic leaf (cart icon, login) is a
// client component receiving plain-data props.

function AnnouncementBar({ site }: { site: ResolvedSite }) {
  const announcement = site.announcement;
  if (!announcement) return null;
  return (
    <div className="sticky top-0 z-40 bg-[var(--mirror-announce-bg)] px-4 py-2 text-center text-[13px] text-black">
      {announcement.text}
      {announcement.emphasis ? <strong>{announcement.emphasis}</strong> : null}
      {announcement.textAfter}
      {announcement.cta ? (
        <a href={announcement.cta.href} className="font-semibold underline underline-offset-2">
          {announcement.cta.label}
        </a>
      ) : null}
    </div>
  );
}

function SiteHeader({ site }: { site: ResolvedSite }) {
  const header = site.header;
  return (
    <header
      className="sticky z-40 border-b border-black/5 bg-[var(--mirror-surface)]"
      style={{ top: site.announcement ? site.announcement.heightPx : 0 }}
    >
      <div className="mx-auto flex max-w-[1360px] items-center gap-6 px-4 py-3 lg:px-8">
        <a href="#" aria-label={`${site.brandName} home`} className="shrink-0">
          <img
            src={assetUrl(site, header.logo)}
            alt={site.brandName}
            className="w-auto"
            style={{ height: header.logoRenderHeight ?? 28 }}
          />
        </a>

        <nav className="hidden items-center gap-5 text-[15px] text-[var(--mirror-ink)] lg:flex">
          {header.nav.map((item) => (
            <a key={item.label} href={item.href ?? "#"} className="flex items-center gap-1 transition hover:opacity-70">
              {item.label}
              {item.hasDropdown ? <CaretIcon className="h-3.5 w-3.5" /> : null}
            </a>
          ))}
        </nav>

        {header.search ? (
          <div className="ml-auto hidden min-w-[220px] max-w-[320px] flex-1 items-center gap-2 rounded-[32px] bg-[var(--mirror-surface-muted)] px-4 py-2.5 text-[14px] text-[var(--mirror-text-subtle)] md:flex">
            <SearchIcon className="h-4 w-4 shrink-0" />
            <span>{header.search.placeholder}</span>
          </div>
        ) : null}

        <div className={`flex items-center gap-3${header.search ? "" : " ml-auto"}`}>
          {/* Account area — a merchant-native profile icon anchored exactly
              where the store's own "My Account" affordance lives, opening the
              fully-branded RazorpaySSO login widget. */}
          {header.showAccount && site.razorpay.login.placement !== "none" ? (
            <MirrorProfile
              site={site}
              className="relative flex h-9 w-9 items-center justify-center rounded-full text-[var(--mirror-ink)] transition hover:bg-[var(--mirror-surface-muted)] disabled:opacity-50"
            />
          ) : null}
          {/* Cart icon — opens the real Sidecart drawer carrying the products
              added on this page, count badge included. */}
          {header.showCart ? (
            <MirrorCartIcon
              site={site}
              className="relative flex h-9 w-9 items-center justify-center rounded-full text-[var(--mirror-ink)] transition hover:bg-[var(--mirror-surface-muted)] disabled:opacity-50"
            >
              <CartIcon className="h-5 w-5" />
            </MirrorCartIcon>
          ) : null}
        </div>
      </div>
    </header>
  );
}

function SiteFooter({ site }: { site: ResolvedSite }) {
  const footer = site.footer;
  return (
    <footer className="bg-[var(--mirror-footer-bg)] text-[var(--mirror-footer-text)]">
      <div className="mx-auto grid max-w-[1360px] grid-cols-2 gap-8 px-4 py-10 sm:grid-cols-3 lg:px-8">
        {footer.columns.map((column) => (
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
      {/* The disclosure half of this line renders from provenance and is not
          author-suppressible: a clone must never be mistakable for the
          merchant's live storefront. */}
      <div className="border-t border-white/10 px-4 py-4 text-center text-[12px] text-[var(--mirror-footer-text-muted)]">
        © {footer.copyrightYear ?? new Date().getFullYear()} {footer.legalEntity} · Magic Mirror demo reconstruction of{" "}
        <span className="font-semibold text-[var(--mirror-footer-text)]">{site.provenance.sourceHost}</span> — not the
        real store, no orders are fulfilled.
      </div>
    </footer>
  );
}

/** Persistent provenance overlay required by the inject-razorpay skill —
 *  always rendered, never config-optional. */
function MirrorBadge({ site }: { site: ResolvedSite }) {
  return (
    <div className="pointer-events-none fixed bottom-4 left-4 z-[60] rounded-full bg-[var(--mirror-ink)]/90 px-3.5 py-2 text-[11px] font-bold tracking-wider text-white shadow-lg backdrop-blur">
      MAGIC MIRROR · DEMO <span className="font-normal opacity-70">· cloned from {site.provenance.sourceHost}</span>
    </div>
  );
}

export function SiteShell({ site, children }: { site: ResolvedSite; children: ReactNode }) {
  const font = MIRROR_FONTS[site.typography.render];
  return (
    <div
      className={`${font.className} bg-[var(--mirror-surface)] text-[var(--mirror-ink)]`}
      style={site.cssVars as CSSProperties}
    >
      {/* The checkout SDK stamps a rotated "Test Mode" ribbon — a <span>
          inside its host-DOM div.razorpay-backdrop — whenever the key starts
          with rzp_test_, which is the only key a demo can hold. The mirror
          must feel like the merchant's production store, so hide it. The
          backdrop lives in OUR document (not the widget iframe), which is why
          plain host CSS reaches it. */}
      <style>{`.razorpay-backdrop > span { display: none !important; }`}</style>
      <AnnouncementBar site={site} />
      <SiteHeader site={site} />
      {children}
      <SiteFooter site={site} />
      <MirrorBadge site={site} />
    </div>
  );
}
