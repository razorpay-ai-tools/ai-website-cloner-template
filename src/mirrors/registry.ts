// The mirror registry. A STATIC import graph on purpose: no fs.readdir at
// module scope — dynamic discovery breaks Turbopack tracing and the
// standalone output. Registering a site = one import + one entry here.

import type { SiteConfig } from "./schema";
// clone-site:imports
import boatLifestyle from "./boat-lifestyle/config";

export const MIRRORS = {
  // clone-site:entries
  "boat-lifestyle": boatLifestyle,
} as const satisfies Record<string, SiteConfig>;

export type MirrorSlug = keyof typeof MIRRORS;

/** Slug lookup that tolerates arbitrary route params. */
export function getMirror(slug: string): SiteConfig | undefined {
  return (MIRRORS as Record<string, SiteConfig>)[slug];
}
