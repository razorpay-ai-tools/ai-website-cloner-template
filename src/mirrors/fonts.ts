// next/font/google requires STATIC call sites — the loader is a compiler
// macro, so it cannot be called with a dynamic family name. Every face a
// MirrorFont may name is therefore declared here once, at module scope, and
// looked up by name at render time. Adding a font = add it to the MirrorFont
// union in schema.ts AND declare it here.

import {
  Familjen_Grotesk,
  Inter,
  Merriweather,
  Montserrat,
  Noto_Sans,
  Open_Sans,
  Playfair_Display,
  Poppins,
  Roboto,
  Roboto_Slab,
  Rokkitt,
  Space_Grotesk,
  Syne,
} from "next/font/google";
import type { MirrorFont, MirrorWebfont } from "./schema";

const inter = Inter({ subsets: ["latin"] });
// Explicit weights: boAt's mirror shipped these exact four static files, and
// keeping them pins its rendering byte-for-byte.
const montserrat = Montserrat({ subsets: ["latin"], weight: ["400", "500", "600", "700"] });
const openSans = Open_Sans({ subsets: ["latin"] });
const roboto = Roboto({ subsets: ["latin"] });
const notoSans = Noto_Sans({ subsets: ["latin"] });
const merriweather = Merriweather({ subsets: ["latin"] });
const robotoSlab = Roboto_Slab({ subsets: ["latin"] });
const rokkitt = Rokkitt({ subsets: ["latin"] });
const spaceGrotesk = Space_Grotesk({ subsets: ["latin"] });
const syne = Syne({ subsets: ["latin"] });
const familjenGrotesk = Familjen_Grotesk({ subsets: ["latin"] });
const playfairDisplay = Playfair_Display({ subsets: ["latin"] });
// Poppins is not a variable font — weights are mandatory.
const poppins = Poppins({ subsets: ["latin"], weight: ["400", "500", "600", "700"] });

/** What every next/font/google loader hands back: the generated class, plus
 *  the HASHED family stack it registered (see mirrorFontStack). Declared
 *  structurally so this module needs no import from next's internals, and
 *  declared at all so reading `.style` needs no cast. */
interface LoadedFont {
  className: string;
  style: { fontFamily: string };
}

export const MIRROR_FONTS: Record<MirrorFont, LoadedFont> = {
  Inter: inter,
  Montserrat: montserrat,
  "Open Sans": openSans,
  Roboto: roboto,
  "Noto Sans": notoSans,
  Merriweather: merriweather,
  "Roboto Slab": robotoSlab,
  Rokkitt: rokkitt,
  "Space Grotesk": spaceGrotesk,
  Syne: syne,
  "Familjen Grotesk": familjenGrotesk,
  "Playfair Display": playfairDisplay,
  Poppins: poppins,
};

/**
 * Font lookup for a family name that may not be one of the declared thirteen.
 *
 * Runtime-cloned sites carry whatever family the source storefront declared,
 * and the store's inbound validation coerces unknowns — but nothing guarantees
 * an older or hand-edited record is clean. Indexing MIRROR_FONTS directly with
 * an unknown family yields undefined, and reading `.className` off it is a hard
 * 500 for the whole mirror route. Inter is the neutral fallback.
 */
export function mirrorFont(name: string): LoadedFont {
  return MIRROR_FONTS[name as MirrorFont] ?? MIRROR_FONTS.Inter;
}

/**
 * The CSS font-family stack a MirrorFont actually renders with. next/font
 * registers every face under a HASHED family name (e.g. "__Inter_abc123") plus
 * a size-matched fallback face, so the literal name ("Inter") in a font-family
 * declaration would NOT resolve to the loaded files. This returns the loader's
 * own stack, for use as the fallback behind a merchant webfont.
 */
export function mirrorFontStack(name: string): string {
  return mirrorFont(name).style.fontFamily;
}

// ---------------------------------------------------------------------------
// Merchant webfonts — the REAL face, loaded via @font-face (schema.ts
// MirrorWebfont). These render the PAGE; MIRROR_FONTS above stays the
// widget-safe substitute and the loading/failure fallback.
// ---------------------------------------------------------------------------

/** Family names safe to interpolate into a <style> tag: word chars, space,
 *  hyphen. Anything else (quotes, braces, angle brackets, control chars) is
 *  a potential style-tag breakout and is rejected wholesale. */
const SAFE_FAMILY = /^[\w -]+$/;

/** Hint formats by file extension. Unknown extensions get no format() hint —
 *  the browser sniffs — rather than a wrong one, which would skip the source. */
const FORMAT_BY_EXTENSION: Record<string, string> = {
  ".woff2": "woff2",
  ".woff": "woff",
  ".ttf": "truetype",
  ".otf": "opentype",
};

/** The webfont's family name iff it is style-tag safe, else null. Callers must
 *  not interpolate `webfont.family` directly; this is the one gate. */
export function webfontFamily(webfont: MirrorWebfont): string | null {
  return SAFE_FAMILY.test(webfont.family) ? webfont.family : null;
}

/**
 * @font-face CSS for a merchant webfont. Pure string-in/string-out so it is
 * unit-testable without a DOM.
 *
 * Sanitisation (the output lands inside a <style> tag):
 * - family must pass SAFE_FAMILY, else the whole result is "" (no faces
 *   without a family to bind them to);
 * - every source URL must parse via new URL as http(s). The WHATWG parser
 *   percent-encodes quotes/spaces in .href, and the defensive regex drops any
 *   href that could still terminate the url() literal;
 * - weight must be a CSS weight number or "min max" range, else 400;
 * - style is pinned to the schema's normal|italic.
 * Bad entries are SKIPPED, never "fixed": a missing face falls back to the
 * Google substitute stack, which is the honest degrade.
 *
 * font-display: swap — text renders in the fallback face immediately and swaps
 * when (if) the real file arrives. CSS-declared fonts are fetched in anonymous
 * CORS mode, so a CDN without ACAO headers blocks the file; swap means that
 * failure costs nothing but the substitute face.
 */
export function webfontCss(webfont: MirrorWebfont): string {
  const family = webfontFamily(webfont);
  if (!family) return "";

  const faces: string[] = [];
  for (const source of webfont.sources ?? []) {
    let url: URL;
    try {
      url = new URL(source.url);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    if (/["'()\\\s]/.test(url.href)) continue;

    const dot = url.pathname.lastIndexOf(".");
    const format = dot >= 0 ? FORMAT_BY_EXTENSION[url.pathname.slice(dot).toLowerCase()] : undefined;
    const weight = /^\d{1,4}(?: \d{1,4})?$/.test(source.weight ?? "") ? source.weight : "400";
    const style = source.style === "italic" ? "italic" : "normal";

    faces.push(
      `@font-face{font-family:"${family}";src:url("${url.href}")${
        format ? ` format("${format}")` : ""
      };font-weight:${weight};font-style:${style};font-display:swap;}`,
    );
  }
  return faces.join("\n");
}
