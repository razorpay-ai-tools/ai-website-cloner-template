# boat-lifestyle.com — root page topology

- **Source:** https://www.boat-lifestyle.com/ (captured live 2026-08-19)
- **App root:** cloner repo (`.`)
- **Route:** `/mirror/boat-lifestyle` (deliberate deviation from pathname
  preservation: Magic Mirror's landing page maps merchant hostname → a
  namespaced mirror route so multiple merchants can coexist; the template root
  stays the scaffold)
- **Fidelity:** MVP per user instruction ("figure out how the MVP should work
  first") — faithful tokens, real content and assets; not pixel-perfect.

## Sections, top to bottom

| # | Section | Sticky | Interaction model |
|---|---------|--------|-------------------|
| 1 | AnnouncementBar — `#eff4f7`, 15px Metropolis, "Get Extra 5% Off On Prepaid Orders \| Code: BOATHEAD \| Shop Now!" | sticky top | static |
| 2 | SiteHeader — white, boAt SVG logo, nav (Categories ▾ / boAt Personalisation / Corporate Orders / Gifting Store / More ▾), search pill `#f4f5f7` r32px, account icon, cart icon | sticky under bar | hover (nav underline), click (account, cart) |
| 3 | HeroCarousel — full-bleed slides 1280×535, arrows, dot indicators | no | time-driven autoplay + click arrows/dots |
| 4 | TrustStrip — 4 items: 12+3 Months Warranty · GST Billing · Free Express Delivery* · 7-day Replacement | no | static |
| 5 | ProductSection "Best of boAt" — 4-col grid of 8 cards | no | hover lift; CTAs |
| 6 | SiteFooter — dark `#1a2024`, link columns | no | hover |
| 7 | MirrorBadge — provenance overlay (not on source site; required by inject-razorpay skill) | fixed | static |

## Global tokens (computed live)

- Body/heading text: `rgb(26,32,36)` = `#1a2024`
- Primary button: bg `#1a2024`, text `#fff` (from `--primary-button-background: 26,32,36`)
- Sale accent: `#ff0000` (`--product-on-sale-accent`)
- Announcement bg: `#eff4f7`; search pill `#f4f5f7`, radius 32px, height ~41px
- Font: **Metropolis** (self-hosted). Clone uses Montserrat (closest Google
  face; also on the checkout font allowlist, so the widget matches the page).
- Logo: `boAt_logo_black_…svg` (black + red), downloaded to
  `public/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/brand/boat-logo.svg`

## Magic injection anchors

- Header account area → `LoginWithRazorpay`
- Header cart icon → `SidecartLauncher` (className: header icon)
- Product card "Buy Now" → shared single Magic Checkout instance (`BoatBuyNow`)

## Known gaps (MVP)

- Homepage JS scroll is library-managed on the source; scroll-driven behaviors
  beyond sticky header were not exhaustively swept.
- Category strip, video sections, and remaining homepage sections below the
  first product grid are out of MVP scope.
- Product ratings/labels lifted from card badges observed live; review counts
  approximate.
