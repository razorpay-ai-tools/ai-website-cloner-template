/* eslint-disable @next/next/no-img-element -- plain img keeps mirrors dependency-light and lets runtime clones point straight at arbitrary source CDNs */

import type { CSSProperties, ReactNode } from "react";
import { mirrorFont } from "@/mirrors/fonts";
import type { MirrorChrome, MirrorNavItem } from "@/mirrors/schema";
import { assetUrl, type ResolvedSite } from "@/mirrors/resolve";
import { Marquee } from "./Marquee";
import { MirrorCartIcon } from "./MirrorCart";
import { MirrorDrawer } from "./MirrorDrawer";
import { MirrorProfile } from "./MirrorLogin";
import { CaretIcon, CartIcon, HeartIcon, SearchIcon, UserIcon } from "./icons";

// The site chrome: announcement bar, header, footer and the provenance
// surfaces. Server component — every dynamic leaf (cart icon, login,
// nav drawer) is a client component receiving plain-data props.
//
// Structure is MEASURED, never invented: when site.chrome is present the
// header/announcement render its archetype exactly; when absent they degrade
// to the legacy single-archetype layout below, byte-for-byte unchanged.

/** Case-insensitive colour equality on the authored strings — enough to
 *  decide "header band is the same colour as the page ground". */
function sameColor(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function AnnouncementBar({ site }: { site: ResolvedSite }) {
  const chromeAnnouncement = site.chrome?.announcement;
  if (chromeAnnouncement) {
    // Sticky only when the measured header is sticky — a static header with a
    // sticky band above it would scroll apart from the page it belongs to.
    const sticky = site.chrome?.header.sticky ? "sticky top-0 z-40" : "";
    if (chromeAnnouncement.marquee) {
      return (
        <div className={sticky}>
          <Marquee
            messages={chromeAnnouncement.messages}
            separator={chromeAnnouncement.separator}
            bg={chromeAnnouncement.bg}
            color={chromeAnnouncement.color}
            heightPx={chromeAnnouncement.heightPx}
            durationSec={chromeAnnouncement.durationSec}
          />
        </div>
      );
    }
    return (
      <div
        className={`${sticky} flex items-center justify-center px-4 text-center text-[13px]`}
        style={{
          background: chromeAnnouncement.bg,
          color: chromeAnnouncement.color,
          height: chromeAnnouncement.heightPx,
        }}
      >
        {chromeAnnouncement.messages.join(` ${chromeAnnouncement.separator ?? "·"} `)}
      </div>
    );
  }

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

// ---------------------------------------------------------------------------
// Header parts shared by both archetypes. The measured-chrome header and the
// legacy fallback below render the SAME markup for the logo, the inline nav and
// the search pill — they differ only in how those parts are arranged, so the
// parts live here once.
// ---------------------------------------------------------------------------

const HEADER_ICON_CLASS =
  "relative flex h-9 w-9 items-center justify-center rounded-full text-[var(--mirror-ink)] transition hover:bg-[var(--mirror-surface-muted)] disabled:opacity-50";

const SEARCH_PILL_CLASS =
  "hidden min-w-[220px] max-w-[320px] flex-1 items-center gap-2 rounded-[32px] bg-[var(--mirror-surface-muted)] px-4 py-2.5 text-[14px] text-[var(--mirror-text-subtle)] md:flex";

function SiteLogo({ site }: { site: ResolvedSite }) {
  return (
    <a href="#" aria-label={`${site.brandName} home`} className="shrink-0">
      <img
        src={assetUrl(site, site.header.logo)}
        alt={site.brandName}
        className="w-auto"
        style={{ height: site.header.logoRenderHeight ?? 28 }}
        // Runtime clones hotlink the source CDN; many 403 a foreign
        // Referer, which would blank every image on the mirror.
        referrerPolicy="no-referrer"
      />
    </a>
  );
}

/** Nav links painted in the header band. Sites whose nav measures as a drawer
 *  render MirrorDrawer instead, never this. */
function HeaderNav({ items }: { items: MirrorNavItem[] }) {
  return (
    <nav className="hidden items-center gap-5 text-[15px] text-[var(--mirror-ink)] lg:flex">
      {items.map((item, index) => (
        // Index-keyed: scraped navs repeat labels often enough that the label
        // alone is not a stable identity, and this list never reorders.
        <a
          key={index}
          href={item.href ?? "#"}
          className="flex items-center gap-1 transition hover:opacity-70"
        >
          {item.label}
          {item.hasDropdown ? <CaretIcon className="h-3.5 w-3.5" /> : null}
        </a>
      ))}
    </nav>
  );
}

/** Static search affordance — a pill, not a working search. `extraClass` is how
 *  each archetype positions it. */
function SearchPill({ placeholder, extraClass }: { placeholder: string; extraClass?: string }) {
  return (
    <div className={extraClass ? `${extraClass} ${SEARCH_PILL_CLASS}` : SEARCH_PILL_CLASS}>
      <SearchIcon className="h-4 w-4 shrink-0" />
      <span>{placeholder}</span>
    </div>
  );
}

type HeaderAction = MirrorChrome["header"]["actions"][number];

/**
 * One icon in the header's right-hand cluster.
 *
 * Account and cart are the exact client components that carry the real
 * Login-with-Razorpay and Sidecart widgets; search and wishlist are inert
 * silhouettes that keep the measured row the shape the real header has.
 */
function HeaderActionIcon({
  site,
  action,
  inlineSearch,
}: {
  site: ResolvedSite;
  action: HeaderAction;
  inlineSearch: boolean;
}): ReactNode {
  const { showAccount, showCart } = site.header;

  switch (action) {
    case "search":
      // The band already paints a search pill; a second affordance would be
      // one the real header does not have.
      if (inlineSearch) return null;
      return (
        <button type="button" aria-label="Search" className={HEADER_ICON_CLASS}>
          <SearchIcon className="h-5 w-5" />
        </button>
      );

    case "account":
      if (showAccount && site.razorpay.login.placement !== "none") {
        return <MirrorProfile site={site} className={HEADER_ICON_CLASS} />;
      }
      // Measured but the login widget is disabled — keep the silhouette.
      if (!showAccount) {
        return (
          <button type="button" aria-label="Account" className={HEADER_ICON_CLASS}>
            <UserIcon className="h-5 w-5" />
          </button>
        );
      }
      // The site has an account area but the login widget is placed elsewhere,
      // so there is nothing for this slot to open.
      return null;

    case "cart":
      if (!showCart) return null;
      return (
        <MirrorCartIcon site={site} className={HEADER_ICON_CLASS}>
          <CartIcon className="h-5 w-5" />
        </MirrorCartIcon>
      );

    case "wishlist":
      return (
        <button type="button" aria-label="Wishlist" className={HEADER_ICON_CLASS}>
          <HeartIcon className="h-5 w-5" />
        </button>
      );
  }
}

/**
 * The right-hand cluster's contents.
 *
 * MEASUREMENT DECIDES ORDER; CONFIG CAPABILITY DECIDES PRESENCE — the split
 * matters. A single capture can miss an icon (moxiebeauty.in's account link is
 * lazy-mounted by a login app and escapes detection in roughly 1 of 6 loads),
 * and letting one flaky frame delete the account affordance would delete the
 * entry point to the real Login-with-Razorpay widget — one of the three widgets
 * the mirror exists to show. So a capability the config declares is always
 * rendered; measurement only says where in the row it goes. Account
 * conventionally sits left of the cart.
 */
function measuredActionOrder(site: ResolvedSite, measured: HeaderAction[]): HeaderAction[] {
  const actions = [...measured];
  const ensure = (action: HeaderAction, before: HeaderAction) => {
    if (actions.includes(action)) return;
    const at = actions.indexOf(before);
    if (at === -1) actions.push(action);
    else actions.splice(at, 0, action);
  };
  if (site.header.showAccount && site.razorpay.login.placement !== "none") {
    ensure("account", "cart");
  }
  if (site.header.showCart) ensure("cart", "wishlist");
  return actions;
}

/** Header rendered strictly from measured chrome facts. Handles all three
 *  logo archetypes × both nav modes; anything not measured renders nothing. */
function ChromeHeader({ site, chrome }: { site: ResolvedSite; chrome: MirrorChrome }) {
  const header = site.header;
  const h = chrome.header;

  const headerBg = h.bg ?? site.tokens.surface;
  const pageBg = chrome.pageBg ?? site.tokens.surface;
  // Moxie has no divider line: the band and the page are the same ground.
  const divider = sameColor(headerBg, pageBg) ? "" : " border-b border-black/5";
  const announcementHeight =
    chrome.announcement?.heightPx ?? site.announcement?.heightPx ?? 0;

  const logo = <SiteLogo site={site} />;

  // Hamburger + off-canvas panel, only when nav measures as a drawer.
  const burger =
    h.navMode === "drawer" ? (
      <MirrorDrawer
        nav={header.nav}
        side={h.burger?.side ?? "left"}
        sizePx={h.burger?.sizePx ?? 44}
        brandName={site.brandName}
      />
    ) : null;

  const inlineNav = h.navMode === "inline" ? <HeaderNav items={header.nav} /> : null;

  // The measured search pill, only when one is painted IN the band.
  const searchPill =
    h.inlineSearch && header.search ? <SearchPill placeholder={header.search.placeholder} /> : null;

  const actions = (
    <div className="flex items-center gap-3">
      {measuredActionOrder(site, h.actions).map((action) => (
        <HeaderActionIcon key={action} site={site} action={action} inlineSearch={h.inlineSearch} />
      ))}
    </div>
  );

  const burgerLeft = h.burger?.side !== "right" ? burger : null;
  const burgerRight = h.burger?.side === "right" ? burger : null;

  let row: ReactNode;
  if (h.logoPosition === "center") {
    // [left cluster | dead-centre logo | right actions] — the logo stays
    // centred regardless of how the side clusters differ in width.
    row = (
      <div
        className="mx-auto grid max-w-none grid-cols-[1fr_auto_1fr] items-center gap-6 px-4 lg:px-8"
        style={{ minHeight: h.heightPx }}
      >
        <div className="flex items-center gap-4 justify-self-start">
          {burgerLeft}
          {inlineNav}
        </div>
        <div className="justify-self-center">{logo}</div>
        <div className="flex items-center gap-3 justify-self-end">
          {searchPill}
          {actions}
          {burgerRight}
        </div>
      </div>
    );
  } else if (h.logoPosition === "right") {
    // Mirrored: actions cluster leads, logo sits at the right edge.
    row = (
      <div
        className="mx-auto flex max-w-[1360px] items-center gap-6 px-4 lg:px-8"
        style={{ minHeight: h.heightPx }}
      >
        {burgerLeft}
        {actions}
        {searchPill}
        <div className="ml-auto flex items-center gap-6">
          {inlineNav}
          {logo}
          {burgerRight}
        </div>
      </div>
    );
  } else {
    // "left" — today's archetype, with the measured nav mode and actions.
    row = (
      <div
        className="mx-auto flex max-w-[1360px] items-center gap-6 px-4 lg:px-8"
        style={{ minHeight: h.heightPx }}
      >
        {burgerLeft}
        {logo}
        {inlineNav}
        <div className="ml-auto flex items-center gap-3">
          {searchPill}
          {actions}
          {burgerRight}
        </div>
      </div>
    );
  }

  return (
    <header
      className={`${h.sticky ? "sticky z-40" : ""}${divider}`}
      style={{
        background: headerBg,
        ...(h.sticky ? { top: announcementHeight } : null),
      }}
    >
      {row}
    </header>
  );
}

/** The pre-measurement archetype: logo left, inline nav, search pill pushed
 *  right, account + cart. Kept for configs with no `chrome` block at all. */
function LegacyHeader({ site }: { site: ResolvedSite }) {
  const header = site.header;
  return (
    <header
      className="sticky z-40 border-b border-black/5 bg-[var(--mirror-surface)]"
      style={{ top: site.announcement ? site.announcement.heightPx : 0 }}
    >
      <div className="mx-auto flex max-w-[1360px] items-center gap-6 px-4 py-3 lg:px-8">
        <SiteLogo site={site} />

        <HeaderNav items={header.nav} />

        {header.search ? (
          <SearchPill placeholder={header.search.placeholder} extraClass="ml-auto" />
        ) : null}

        <div className={`flex items-center gap-3${header.search ? "" : " ml-auto"}`}>
          {/* Account area — a merchant-native profile icon anchored exactly
              where the store's own "My Account" affordance lives, opening the
              fully-branded RazorpaySSO login widget. */}
          {header.showAccount && site.razorpay.login.placement !== "none" ? (
            <MirrorProfile site={site} className={HEADER_ICON_CLASS} />
          ) : null}
          {/* Cart icon — opens the real Sidecart drawer carrying the products
              added on this page, count badge included. */}
          {header.showCart ? (
            <MirrorCartIcon site={site} className={HEADER_ICON_CLASS}>
              <CartIcon className="h-5 w-5" />
            </MirrorCartIcon>
          ) : null}
        </div>
      </div>
    </header>
  );
}

function SiteHeader({ site }: { site: ResolvedSite }) {
  // Measured chrome wins; absence degrades to the legacy layout unchanged.
  return site.chrome ? <ChromeHeader site={site} chrome={site.chrome} /> : <LegacyHeader site={site} />;
}

function SiteFooter({ site }: { site: ResolvedSite }) {
  const footer = site.footer;
  return (
    <footer className="bg-[var(--mirror-footer-bg)] text-[var(--mirror-footer-text)]">
      <div className="mx-auto grid max-w-[1360px] grid-cols-2 gap-8 px-4 py-10 sm:grid-cols-3 lg:px-8">
        {footer.columns.map((column, columnIndex) => (
          // Index-keyed: two scraped columns can carry the same heading, and
          // two links in one column the same label.
          <div key={columnIndex}>
            <h3 className="mb-3 text-[14px] font-semibold text-white">{column.heading}</h3>
            <ul className="space-y-2 text-[13px]">
              {column.links.map((link, linkIndex) => (
                <li key={linkIndex}>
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

/** Where the generator lives, so a demo can always get back to "paste another
 *  store". Overridable because the landing app won't always be on :3000. */
const MAGIC_MIRROR_HOME = process.env.NEXT_PUBLIC_MAGIC_MIRROR_HOME ?? "http://localhost:3000";

/** Persistent provenance overlay required by the inject-razorpay skill —
 *  always rendered, never config-optional. The badge itself stays
 *  pointer-events-none so it can never swallow a click meant for the
 *  storefront; only the escape hatch opts back into pointer events. */
function MirrorBadge({ site }: { site: ResolvedSite }) {
  return (
    <div className="pointer-events-none fixed bottom-4 left-4 z-[60] flex items-center gap-2 rounded-full bg-[var(--mirror-ink)]/90 px-3.5 py-2 text-[11px] font-bold tracking-wider text-white shadow-lg backdrop-blur">
      <span>
        MAGIC MIRROR · DEMO <span className="font-normal opacity-70">· cloned from {site.provenance.sourceHost}</span>
      </span>
      {/* A demo is a dead end without this: whoever is being shown the mirror
          needs one obvious way back to the generator to try their own store. */}
      <a
        href={MAGIC_MIRROR_HOME}
        className="pointer-events-auto rounded-full bg-white/15 px-2.5 py-1 font-semibold tracking-normal transition hover:bg-white/25"
      >
        Try another store →
      </a>
    </div>
  );
}

export function SiteShell({ site, children }: { site: ResolvedSite; children: ReactNode }) {
  const font = mirrorFont(site.typography.render);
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
