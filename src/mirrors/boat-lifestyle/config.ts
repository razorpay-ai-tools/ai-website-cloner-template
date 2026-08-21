import type { SiteConfig } from "../schema";

/**
 * boAt (boat-lifestyle.com) — extracted live on 2026-08-19.
 *
 * primary is the store's own primary-button token (26,32,36), not the sale
 * red — buttons are what the checkout theme colours. Metropolis is not on the
 * checkout allowlist; matchAllowlistedFont resolves it to Montserrat, the same
 * face the mirror renders, so page and widget stay in step.
 *
 * Order ids are positional: catalogue index N ↔ order_MIRRORBOAT00(N+1) in the
 * checkout repo's mock API (MIRROR_ORDERS in mock-api/router.cjs). These are
 * boAt's legacy ids — keep them exactly, the mock API depends on them.
 */
const boatLifestyle: SiteConfig = {
  slug: "boat-lifestyle",
  namespace: "boat-lifestyle-com-f25db90f/root-8a5edab2",
  brandName: "boAt",
  locale: "en",
  currency: { code: "INR", symbol: "₹", numberLocale: "en-IN" },

  tokens: {
    primary: "#1a2024",
    surface: "#ffffff",
    surfaceMuted: "#f4f5f7",
    accentSale: "#ff0000",
    accentSave: "#04ae4b",
    textMuted: "#757c81",
    textSubtle: "#5b6166",
    announcementBg: "#eff4f7",
    footerBg: "#1a2024",
    footerText: "#c9ced2",
    footerTextMuted: "#8a9198",
    radius: 8,
  },

  typography: {
    sourceStack: "Metropolis, Montserrat, sans-serif",
    render: "Montserrat",
    weights: ["400", "500", "600", "700"],
  },

  announcement: {
    text: "Get Extra 5% Off On Prepaid Orders | Code: ",
    emphasis: "BOATHEAD",
    textAfter: " | ",
    cta: { label: "Shop Now!", href: "#best-of-boat" },
    heightPx: 37,
  },

  header: {
    logo: "brand/boat-logo.svg",
    logoWidth: 300,
    logoHeight: 123,
    logoRenderHeight: 28,
    nav: [
      { label: "Categories", hasDropdown: true },
      { label: "boAt Personalisation" },
      { label: "Corporate Orders" },
      { label: "Gifting Store" },
      { label: "More", hasDropdown: true },
    ],
    search: { placeholder: "Search “Speakers”" },
    showAccount: true,
    showCart: true,
  },

  hero: {
    slides: [
      { src: "hero/boathead-days.png", alt: "boAthead Days sale" },
      { src: "hero/sailor-play.jpg", alt: "Sailor Play — gentle on little ears" },
      { src: "hero/sailor-nav.png", alt: "Sailor Nav — smart safety watch for kids" },
    ],
    aspect: [1280, 535],
    autoplayMs: 5000,
  },

  trustStrip: [
    { primary: "12+3 Months", secondary: "Warranty" },
    { primary: "GST", secondary: "Billing" },
    { primary: "Free Express", secondary: "Delivery*" },
    { primary: "7-day", secondary: "Replacement" },
  ],

  catalogue: {
    sectionTitle: "Best of boAt",
    sectionId: "best-of-boat",
    viewAllLabel: "View All",
    columns: 4,
    // Live catalogue data from boat-lifestyle.com's Shopify product JSON
    // (prices in paise, straight from /products/<slug>.js).
    products: [
      {
        slug: "airdopes-181-pro-bluetooth-earbuds",
        title: "boAt Airdopes 181 Pro | Wireless Earbuds with 100 Hours Playback",
        shortTitle: "boAt Airdopes 181 Pro",
        feature: "100 Hours Playback",
        rating: 4.6,
        pricePaise: 139900,
        mrpPaise: 499000,
        image: "products/airdopes-181-pro.png",
        orderId: "order_MIRRORBOAT001",
      },
      {
        slug: "boat-rockerz-412-wireless-headphones",
        title: "boAt Rockerz 412 | Wireless Headphones with 40mm Drivers",
        shortTitle: "boAt Rockerz 412",
        feature: "60 Hrs Playback",
        rating: 4.8,
        pricePaise: 159900,
        mrpPaise: 299900,
        image: "products/rockerz-412.png",
        orderId: "order_MIRRORBOAT002",
      },
      {
        slug: "nirvana-zenith-pro-wireless-earphones",
        title: "boAt Nirvana Zenith Pro | Spatial Audio, 80H Playback, 50dB ANC",
        shortTitle: "boAt Nirvana Zenith Pro",
        feature: "80 Hours Playback",
        rating: 4.6,
        pricePaise: 319900,
        mrpPaise: 1499000,
        image: "products/nirvana-zenith-pro.png",
        orderId: "order_MIRRORBOAT003",
      },
      {
        slug: "airdopes-proclip",
        title: "boAt Airdopes ProClip | Open-Ear Earbuds with 52 Hours Playback",
        shortTitle: "boAt Airdopes ProClip",
        feature: "4.6g Feather-Light",
        rating: 4.9,
        pricePaise: 179900,
        mrpPaise: 499900,
        image: "products/airdopes-proclip.png",
        orderId: "order_MIRRORBOAT004",
      },
      {
        slug: "boat-energyshroom-pb300-pro-10000mah-power-bank",
        title: "boAt EnergyShroom PB300 Pro | 10000mAh Powerbank, 22.5W",
        shortTitle: "boAt EnergyShroom PB300 Pro",
        feature: "10000mAh Battery",
        rating: 5.0,
        pricePaise: 149900,
        mrpPaise: 349900,
        image: "products/energyshroom-pb300-pro.jpg",
        orderId: "order_MIRRORBOAT005",
      },
      {
        slug: "aavante-bar-480-10w-bluetooth-soundbar",
        title: "boAt Aavante Bar 480 | Bluetooth Soundbar with 10W RMS Sound",
        shortTitle: "boAt Aavante Bar 480",
        feature: "10W RMS Sound",
        rating: 4.7,
        pricePaise: 109900,
        mrpPaise: 349000,
        image: "products/aavante-bar-480.png",
        orderId: "order_MIRRORBOAT006",
      },
      {
        slug: "boat-chrome-ivory-amoled-display-smartwatch",
        title: "boAt Chrome Ivory | 1.70″ AMOLED Smartwatch (with GIVA)",
        shortTitle: "boAt Chrome Ivory",
        feature: "AMOLED Display",
        rating: 4.6,
        pricePaise: 449900,
        mrpPaise: 599900,
        image: "products/chrome-ivory.png",
        orderId: "order_MIRRORBOAT007",
      },
      {
        slug: "boat-stone-350-pro-plus",
        title: "boAt Stone 350 Pro Plus | 16W Speaker with RGB LED Lights",
        shortTitle: "boAt Stone 350 Pro Plus",
        feature: "16W Signature Sound",
        rating: 4.7,
        pricePaise: 179900,
        mrpPaise: 499000,
        image: "products/stone-350-pro-plus.png",
        orderId: "order_MIRRORBOAT008",
      },
    ],
  },

  pdp: {
    ratingAttribution: "boAt verified ratings",
    assurances: [
      "1 year warranty + 3 months extra on registration",
      "Free express delivery & 7-day replacement",
      "GST billing available",
    ],
    relatedTitle: "You may also like",
    promoBadge: "Extra ₹100 Off",
  },

  footer: {
    columns: [
      { heading: "Shop", links: ["True Wireless Earbuds", "Wireless Headphones", "Smartwatches", "Speakers & Soundbars", "Power Banks"] },
      { heading: "Help", links: ["Track Your Order", "Warranty & Support", "Return Policy", "Service Centers", "FAQs"] },
      { heading: "Company", links: ["About boAt", "News", "Careers", "Security", "Investor Relations"] },
    ],
    legalEntity: "boAt Lifestyle (Imagine Marketing Limited)",
    copyrightYear: 2026,
  },

  razorpay: {
    ctaLabel: "Buy Now",
    addToCartLabel: "Add to Cart",
    checkout: {
      prefill: { contact: "8888888888", email: "demo@example.com" },
      notes: { magic_mirror_demo: "true", mirrored_from: "boat-lifestyle.com" },
    },
    sidecart: {
      themeColor: "#1a2024",
      messageBanner: { message: "Free express delivery on all orders 🚚" },
      milestones: [
        { thresholdPaise: 149900, label: "Free Shipping", type: "free_shipping" },
        { thresholdPaise: 299900, label: "Free boAt Tote", type: "free_gift" },
        { thresholdPaise: 499900, label: "Extra 10% Off", type: "discount" },
      ],
      // The four cheapest catalogue items — plausible impulse adds.
      upsellSlugs: [
        "aavante-bar-480-10w-bluetooth-soundbar",
        "airdopes-181-pro-bluetooth-earbuds",
        "boat-energyshroom-pb300-pro-10000mah-power-bank",
        "boat-rockerz-412-wireless-headphones",
      ],
      upsellHeading: "🔥 Top deals of the day",
      giftCards: true,
      orderInstructions: false,
    },
    login: {
      placement: "header",
      heading: "Ahoy! Welcome to boAt \n Login for exclusive offers",
      carousel: [
        { icon: "🎧", text: "Priority access to new drops and offers" },
        { icon: "⚡", text: "Lightning-fast checkout with saved addresses" },
        { icon: "🛡️", text: "100% secure — no spam, pinky promise" },
      ],
      backgroundColor: "#eff4f7",
      buttonColor: "#1a2024",
      autoOpenSeconds: 12,
    },
  },

  provenance: {
    sourceHost: "boat-lifestyle.com",
    aliasHosts: ["www.boat-lifestyle.com"],
    capturedAt: "2026-08-19",
  },

  assetManifest: {
    "brand/boat-logo.svg": "https://www.boat-lifestyle.com/cdn/shop/files/boAt_logo_black_24889e30-925c-4185-a028-9fef497a8e44.svg?v=1732879339",
    "brand/favicon.png": "https://www.boat-lifestyle.com/cdn/shop/files/32x32_256x256.png_32x32_2d0995d9-ec86-4c14-b928-71101777194c_96x96.png?v=1647426716",
    "hero/boathead-days.png": "https://www.boat-lifestyle.com/cdn/shop/files/boAthead_Days_Desktop_6d71b18a-dd8e-4b11-a392-c81f22bc66df.png?v=1786945016",
    "hero/sailor-play.jpg": "https://www.boat-lifestyle.com/cdn/shop/files/Sailor_play_deskto2.jpg?v=1785472002",
    "hero/sailor-nav.png": "https://www.boat-lifestyle.com/cdn/shop/files/Sailor_Nav_desktop_2c4ec25f-4ebc-4da1-b167-5f141833cbcd.png?v=1786348645",
    "products/airdopes-181-pro.png": "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/Scene_05_Brown.png?v=1717817077&width=500",
    "products/rockerz-412.png": "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/Artboard2_52206726-98d5-45a4-b521-f034ec83e7b6.png?v=1752729573&width=500",
    "products/nirvana-zenith-pro.png": "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/Artboard_3_4b082e15-f8ef-4669-b20f-672c114e1513.png?v=1775545161&width=500",
    "products/airdopes-proclip.png": "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/Frame_1597880869.png?v=1781769699&width=500",
    "products/energyshroom-pb300-pro.jpg": "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/PB_300Pro_FI_Green_01_740ef79f-2650-48bf-a584-a156f7b05084.jpg?v=1725982757&width=500",
    "products/aavante-bar-480.png": "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/Artboard1_9e5dbebe-8377-46e0-82ae-60214eccb377.png?v=1698116565&width=500",
    "products/chrome-ivory.png": "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/MainImage_9cdd2d16-b436-44cb-bb0c-feaa9992370e.png?v=1771929968&width=500",
    "products/stone-350-pro-plus.png": "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/01_f058b433-47a2-4434-a6a7-90f8e1f0f22f.png?v=1784285347&width=500",
  },

  meta: {
    title: "boAt — Magic Mirror demo",
    description:
      "Magic Mirror reconstruction of boat-lifestyle.com with Razorpay Magic injected. Internal demo, not the real store.",
  },
};

export default boatLifestyle;
