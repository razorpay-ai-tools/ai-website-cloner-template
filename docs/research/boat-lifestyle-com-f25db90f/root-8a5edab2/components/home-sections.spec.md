# boAt home sections — consolidated MVP spec

Target namespace: `src/components/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/`
Interaction models per PAGE_TOPOLOGY.md. All colours/values from live
`getComputedStyle()` unless marked (obs) = visually observed.

## AnnouncementBar (static)
- bg `#eff4f7`, text `#000`, 13–15px, centered, py ~8px
- Copy verbatim: `Get Extra 5% Off On Prepaid Orders | Code: BOATHEAD | Shop Now!`
- "BOATHEAD" bold; "Shop Now!" underlined link (obs)

## SiteHeader (sticky, white)
- Logo: brand/boat-logo.svg, height ~28px
- Nav 15px `#1a2024`; "Categories" and "More" carry a ▾ caret (obs)
- Search: pill bg `#f4f5f7`, radius 32px, height 41px, magnifier icon, animated
  placeholder `Search "Speakers"` (static text in clone)
- Right: account icon (→ LoginWithRazorpay), cart icon (→ SidecartLauncher)
- Hover: nav items dip opacity (obs)

## HeroCarousel (time-driven, 5s autoplay + arrows + dots)
- Slides (downloaded): hero/boathead-days.png, hero/sailor-play.jpg, hero/sailor-nav.png
- Full-bleed width, aspect 1280:535; round arrow buttons at edges (obs);
  bottom-center dot indicators, active dot elongated (obs)

## TrustStrip (static)
- 4 items with icon + two-line label: `12+3 Months / Warranty`, `GST / Billing`,
  `Free Express / Delivery*`, `7-day / Replacement`
- White bg, thin top border, small dividers between items (obs)

## ProductSection "Best of boAt" (grid, hover lift)
Heading ~28px 600 `#1a2024`, "View All" link right (obs).
Card (obs + tokens): white, radius 8px, thin `#eee` border, hover shadow lift.
- image on `#f4f5f7` tile, square
- feature label 11px grey (e.g. "100 Hours Playback")
- rating: green star badge `4.6 ★` (obs boAt uses dark text + gold/green star; use #1a2024 text)
- title 14px 600, 2-line clamp
- price row: `₹1,399` 16px 700 `#1a2024`; MRP strikethrough 13px `#757C81`;
  `72% off` in green `#04ae4b` (obs approximation of boAt's discount green)
- red sale chip `EXTRA ₹100 OFF` 11px `#ff0000` (obs)
- CTAs: `Add to Cart` outline (opens Sidecart) + `Buy Now` solid `#1a2024`
  (opens shared Magic Checkout)

### Product data (live /products/<slug>.js, prices in paise)
| slug | title (short) | price | mrp | img |
|---|---|---|---|---|
| airdopes-181-pro-bluetooth-earbuds | boAt Airdopes 181 Pro | 139900 | 499000 | products/airdopes-181-pro.png |
| boat-rockerz-412-wireless-headphones | boAt Rockerz 412 | 159900 | 299900 | products/rockerz-412.png |
| nirvana-zenith-pro-wireless-earphones | boAt Nirvana Zenith Pro | 319900 | 1499000 | products/nirvana-zenith-pro.png |
| airdopes-proclip | boAt Airdopes ProClip | 179900 | 499900 | products/airdopes-proclip.png |
| boat-energyshroom-pb300-pro-10000mah-power-bank | boAt EnergyShroom PB300 Pro | 149900 | 349900 | products/energyshroom-pb300-pro.jpg |
| aavante-bar-480-10w-bluetooth-soundbar | boAt Aavante Bar 480 | 109900 | 349000 | products/aavante-bar-480.png |
| boat-chrome-ivory-amoled-display-smartwatch | boAt Chrome Ivory | 449900 | 599900 | products/chrome-ivory.png |
| boat-stone-350-pro-plus | boAt Stone 350 Pro Plus | 179900 | 499000 | products/stone-350-pro-plus.png |

## SiteFooter (static)
- bg `#1a2024`, text `#c9ced2` 13px, headings white 14px 600
- Columns (obs from live footer): Shop / Help / Company + newsletter line
- Bottom: © boAt Lifestyle · clone provenance line

## Responsive (MVP)
- Grid 4 → 2 cols <1024px → 1 col <640px; nav collapses to logo+icons <768px;
  hero keeps aspect ratio.
