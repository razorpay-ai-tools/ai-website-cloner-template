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
import type { MirrorFont } from "./schema";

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

export const MIRROR_FONTS: Record<MirrorFont, { className: string }> = {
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
