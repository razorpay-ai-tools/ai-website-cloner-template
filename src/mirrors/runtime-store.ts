import "server-only";

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SUPPORTED_LOCALES, type SupportedLocale } from "@/razorpay-magic/brand";
import { MIRRORS } from "./registry";
import type {
  MirrorAnnouncement,
  MirrorCatalogue,
  MirrorCheckoutConfig,
  MirrorChrome,
  MirrorFont,
  MirrorFooter,
  MirrorHeader,
  MirrorHero,
  MirrorLoginConfig,
  MirrorPdpContent,
  MirrorPdpCopy,
  MirrorProduct,
  MirrorProvenance,
  MirrorRazorpay,
  MirrorSidecartConfig,
  MirrorTokens,
  MirrorTrustItem,
  MirrorTypography,
  SiteConfig,
} from "./schema";

/**
 * runtime-store — the mutable half of the mirror registry.
 *
 * registry.ts is a static import graph: adding a site there costs a file write
 * under src/ and a Turbopack recompile. That is the right trade for curated
 * mirrors and the wrong one for a merchant pasting a URL on the landing page,
 * who wants a live mirror inside a minute. So runtime-cloned sites live in ONE
 * JSON file outside the project tree, read with fs.readFile and never
 * `import`ed — Next 16's dev watcher only invalidates the app/pages dirs, .env*,
 * tsconfig.json and files in the module graph, so mutating this file provokes
 * no recompile and no restart.
 *
 * Everything here is plain serialisable data, exactly like an authored
 * SiteConfig, so a runtime site is indistinguishable from a static one
 * downstream (see lookup.ts). The store is deliberately dumb: no indexes, no
 * partial updates, no second file. Whole-file read-modify-write of a document
 * holding a handful of demo storefronts is cheaper than the bookkeeping needed
 * to make anything smarter correct.
 */

// ---------------------------------------------------------------------------
// Location
// ---------------------------------------------------------------------------

/** Data directory. Overridable so a test or a second checkout can point at its
 *  own file; the default is under $HOME, deliberately NOT under src/ (recompile
 *  + git noise), public/ (would serve scraped configs to the internet) or
 *  .next/ (wiped on every clean build). Read lazily rather than captured at
 *  module scope: module scope runs once per Turbopack HMR generation, and an
 *  env var read then would pin whatever the first evaluation happened to see. */
export function runtimeDataDir(): string {
  const configured = process.env.MIRROR_DATA_DIR?.trim();
  return configured ? configured : path.join(os.homedir(), ".magic-mirror", "runtime");
}

/** Absolute path of the single store document. Exported for diagnostics — the
 *  clone route logs it so "where did my mirror go?" is answerable. */
export function runtimeDataFile(): string {
  return path.join(runtimeDataDir(), "mirrors.json");
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

/** Provenance of a runtime clone that does not belong in SiteConfig itself:
 *  SiteConfig is the *rendered* contract, this is the *operational* record. */
export interface RuntimeSiteMeta {
  /** The URL the merchant actually pasted (not normalised to origin) — how the
   *  route decides "same host, overwrite" vs "different host, suffix -2". */
  sourceUrl: string;
  createdAt: string;
  updatedAt: string;
  /** The capture fell back to placeholders somewhere (see the clone report). */
  degraded: boolean;
  productCount: number;
}

/** What a caller supplies. createdAt/updatedAt are the store's business:
 *  createdAt survives a re-clone so the demo can show "cloned 3 days ago". */
export interface RuntimeSiteMetaInput {
  sourceUrl: string;
  degraded?: boolean;
  /** Defaults to config.catalogue.products.length — pass it only when the
   *  report's count and the stored catalogue deliberately differ. */
  productCount?: number;
  createdAt?: string;
  updatedAt?: string;
}

interface RuntimeStoreFile {
  version: 1;
  sites: Record<string, SiteConfig>;
  meta: Record<string, RuntimeSiteMeta>;
}

/** Thrown when a mutation targets a slug owned by the static registry. Static
 *  mirrors are hand-tuned and win every lookup, so letting a runtime clone
 *  shadow one would write a file nobody ever reads — a silent no-op, which is
 *  the worst possible outcome. The clone route catches this earlier by
 *  suffixing the slug; this is the backstop. */
export class ReservedSlugError extends Error {
  readonly slug: string;

  constructor(slug: string) {
    super(
      `"${slug}" is a statically registered mirror; runtime clones cannot use that slug.`,
    );
    this.name = "ReservedSlugError";
    this.slug = slug;
  }
}

/** Thrown by putRuntimeSite when the config is unusable and coercion would be
 *  a lie (no products, colliding order ids, unroutable slug). Rejecting at the
 *  boundary is the whole point: a config that reaches the store WILL be
 *  rendered, and a render-time TypeError is a 500 on the mirror route. */
export class InvalidSiteConfigError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Unusable SiteConfig: ${issues.join("; ")}`);
    this.name = "InvalidSiteConfigError";
    this.issues = issues;
  }
}

/** Slugs the static registry owns. DERIVED from MIRRORS, never a literal: a
 *  hardcoded list silently rots the day someone registers a second static
 *  mirror, and the failure mode is a runtime clone quietly shadowed forever. */
export const RESERVED_SLUGS: Set<string> = new Set(Object.keys(MIRRORS));

/** Route segment + mock-api filename stem, so it must survive both a URL path
 *  and path.join without escaping either. */
const SLUG_PATTERN = /^[a-z0-9-]{1,60}$/;

// ---------------------------------------------------------------------------
// Process-wide state
// ---------------------------------------------------------------------------

interface StoreState {
  /** Parsed document keyed by the file signature it was parsed from. */
  cache: { signature: string; data: RuntimeStoreFile } | null;
  /** Tail of the serialised mutation chain. */
  writeChain: Promise<void>;
  /** In-flight withSlugLock promises, keyed by slug. */
  locks: Map<string, Promise<unknown>>;
}

/**
 * Hung off globalThis, not off module scope. Turbopack re-evaluates a module
 * on every HMR generation, and a plain `let` would hand each generation a
 * fresh empty cache and — far worse — a fresh write chain and lock map, so two
 * generations could interleave read-modify-write cycles and drop a sibling
 * slug. Symbol.for keys the state to the realm rather than to the module
 * instance. (The mtime signature below is still mandatory: this survives HMR,
 * not a `next dev` restart, and never sees writes from another process.)
 */
const STATE_KEY = Symbol.for("magic-mirror.runtime-store.state");

function state(): StoreState {
  const host = globalThis as typeof globalThis & { [STATE_KEY]?: StoreState };
  if (!host[STATE_KEY]) {
    host[STATE_KEY] = {
      cache: null,
      writeChain: Promise.resolve(),
      locks: new Map(),
    };
  }
  return host[STATE_KEY];
}

// ---------------------------------------------------------------------------
// Read path — mtime-signature cache, modelled on the checkout mock's
// mock-api/router.cjs:64-121 loader.
// ---------------------------------------------------------------------------

function emptyStore(): RuntimeStoreFile {
  return { version: 1, sites: {}, meta: {} };
}

function signatureOf(stats: fs.Stats): string {
  // Size joins mtime because HFS+/APFS mtimes have coarse enough resolution
  // that two writes inside the same millisecond are possible, and a clone
  // followed instantly by a re-clone is exactly the double-click case.
  return `${stats.mtimeMs}:${stats.size}:${stats.ino}`;
}

/**
 * Returns the parsed document, re-reading only when the file changed on disk.
 *
 * Synchronous fs on purpose, for two reasons. The hot path is a single statSync
 * of a small local file — cheaper than the promise plumbing around it. And an
 * async stat-then-read opens a window where the rename() lands between the two
 * calls, so we would cache freshly-written content under the *old* signature
 * and then serve that stale pairing until the next mtime bump. The post-read
 * re-stat below closes what remains of that window.
 */
function readStore(): RuntimeStoreFile {
  const file = runtimeDataFile();
  const store = state();

  let before: fs.Stats;
  try {
    before = fs.statSync(file);
  } catch {
    // No file yet (or the whole data dir is gone) — an empty store, not an
    // error. First clone creates it.
    store.cache = null;
    return emptyStore();
  }

  const signature = signatureOf(before);
  if (store.cache && store.cache.signature === signature) return store.cache.data;

  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    store.cache = null;
    return emptyStore();
  }

  let data: RuntimeStoreFile;
  try {
    data = normaliseStoreFile(JSON.parse(raw));
  } catch (error) {
    // A hand-mangled or half-written file must not take the mirror routes
    // down. Fall back to empty and leave the file alone; the next successful
    // clone rewrites it wholesale.
    console.warn(
      `[runtime-store] ignoring unreadable ${file}: ${(error as Error).message}`,
    );
    data = emptyStore();
  }

  let after: fs.Stats | undefined;
  try {
    after = fs.statSync(file);
  } catch {
    /* vanished mid-read; fall through to "don't cache" */
  }
  if (after && signatureOf(after) === signature) {
    store.cache = { signature, data };
  } else {
    // The file moved under us. Serve what we parsed but refuse to memoise it
    // against a signature it may not correspond to.
    store.cache = null;
  }

  return data;
}

/** Structural pass over whatever JSON.parse produced. Anything that is not a
 *  routable slug mapping to a config we would actually render is dropped, so
 *  the rest of this module can treat the parsed document as trustworthy.
 *  This also drops `__proto__`-shaped keys, which a plain `sites[slug]` lookup
 *  would otherwise resolve to Object.prototype rather than undefined. */
function normaliseStoreFile(input: unknown): RuntimeStoreFile {
  const root = asRecord(input);
  const sitesIn = asRecord(root.sites);
  const metaIn = asRecord(root.meta);

  const out = emptyStore();
  for (const slug of Object.keys(sitesIn)) {
    if (!SLUG_PATTERN.test(slug)) continue;
    // A static mirror always wins, so a runtime entry shadowing one is dead
    // weight that would only confuse listAllSites.
    if (RESERVED_SLUGS.has(slug)) continue;
    let config: SiteConfig;
    try {
      config = normaliseSiteConfig(sitesIn[slug]);
    } catch {
      continue;
    }
    if (config.slug !== slug) continue;
    out.sites[slug] = config;
    out.meta[slug] = normaliseMeta(metaIn[slug], config);
  }
  return out;
}

function normaliseMeta(input: unknown, config: SiteConfig): RuntimeSiteMeta {
  const raw = asRecord(input);
  const captured = config.provenance.capturedAt;
  return {
    sourceUrl: optionalString(raw.sourceUrl) ?? "",
    createdAt: optionalString(raw.createdAt) ?? captured,
    updatedAt: optionalString(raw.updatedAt) ?? optionalString(raw.createdAt) ?? captured,
    degraded: raw.degraded === true,
    productCount:
      finiteNumber(raw.productCount, config.catalogue.products.length, { integer: true, min: 0 }),
  };
}

// ---------------------------------------------------------------------------
// Write path
// ---------------------------------------------------------------------------

/**
 * Serialises every mutation through one process-wide chain, each link doing a
 * fresh read-modify-write.
 *
 * Two clones finishing at once is the normal case (the landing page fires one
 * per tab), and last-write-wins on a whole-file document means the loser's
 * sibling slug disappears. Chaining is enough because this file only ever has
 * one writer process; a second `next dev` on the same MIRROR_DATA_DIR would
 * need real file locking, which is not worth buying for a demo tool.
 */
function mutate<T>(apply: (store: RuntimeStoreFile) => { value: T; changed: boolean }): Promise<T> {
  const store = state();
  const run = store.writeChain.then(async () => {
    const next = structuredClone(readStore());
    const { value, changed } = apply(next);
    if (changed) await writeStore(next);
    return value;
  });
  // The chain must survive a failed link: swallow the rejection for the *next*
  // writer's copy of the tail while still handing the real promise back to this
  // caller.
  store.writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** tmp + rename, because a reader mid-write must be impossible: this document
 *  is read with a plain readFileSync and a torn read would be a parse error on
 *  every mirror route until the next clone. rename(2) within one directory is
 *  atomic, so the tmp file has to be a sibling — never os.tmpdir(), which may
 *  be a different filesystem and would degrade to a copy. */
async function writeStore(data: RuntimeStoreFile): Promise<void> {
  const file = runtimeDataFile();
  const dir = path.dirname(file);
  // 0o700: the store holds scraped storefront configs under the user's home.
  await mkdir(dir, { recursive: true, mode: 0o700 });

  const tmp = path.join(
    dir,
    `.mirrors.json.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  const json = `${JSON.stringify(data, null, 2)}\n`;

  try {
    await writeFile(tmp, json, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }

  // Prime the cache against the file we just produced, so the response we are
  // about to render cannot read back the pre-write snapshot.
  const store = state();
  try {
    store.cache = { signature: signatureOf(await stat(file)), data };
  } catch {
    store.cache = null;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** One runtime site, or undefined. Callers should prefer findSite() in
 *  lookup.ts, which lets the static registry win first. */
export async function getRuntimeSite(slug: string): Promise<SiteConfig | undefined> {
  if (!SLUG_PATTERN.test(slug)) return undefined;
  const sites = readStore().sites;
  return Object.prototype.hasOwnProperty.call(sites, slug) ? sites[slug] : undefined;
}

/** Every runtime site, slug-sorted so the registry endpoint and the landing
 *  page list them in a stable order rather than JSON key order. */
export async function listRuntimeSites(): Promise<SiteConfig[]> {
  const { sites } = readStore();
  return Object.keys(sites)
    .sort()
    .map((slug) => sites[slug]);
}

/** One runtime site with its operational record, as stored. */
export interface RuntimeSiteEntry {
  config: SiteConfig;
  meta: RuntimeSiteMeta;
}

/**
 * Every runtime site paired with its meta, slug-sorted, from ONE read.
 *
 * listRuntimeSites() + a getRuntimeMeta() per slug would be correct but reads
 * the store 1+N times; the clone route needs both halves of every entry on its
 * cache-lookup path, which has a sub-second budget. normaliseStoreFile writes
 * `meta[slug]` for every `sites[slug]` it keeps, so the pairing is total and
 * the `?? normaliseMeta(...)` below is unreachable belt-and-braces against a
 * future reader that is less strict.
 */
export async function listRuntimeEntries(): Promise<RuntimeSiteEntry[]> {
  const { sites, meta } = readStore();
  return Object.keys(sites)
    .sort()
    .map((slug) => ({
      config: sites[slug],
      meta: meta[slug] ?? normaliseMeta(undefined, sites[slug]),
    }));
}

/** Operational record for one runtime site (source URL, timestamps, degraded
 *  flag) — the parts of a clone that are not rendered. */
export async function getRuntimeMeta(slug: string): Promise<RuntimeSiteMeta | undefined> {
  if (!SLUG_PATTERN.test(slug)) return undefined;
  const meta = readStore().meta;
  return Object.prototype.hasOwnProperty.call(meta, slug) ? meta[slug] : undefined;
}

/**
 * Stores (or replaces) a runtime site.
 *
 * Validation happens here, before anything touches disk, because this is the
 * last place a bad config is cheap: past it, the value is loaded by a Server
 * Component and an unknown font family or a missing token is an unguarded
 * property access — a hard 500 on /mirror/<slug> with no way back except
 * editing JSON by hand. Fields that have an honest default are coerced;
 * fields that cannot be faked (no products, duplicate order ids, unroutable
 * slug) throw InvalidSiteConfigError.
 *
 * @throws ReservedSlugError when the slug belongs to the static registry.
 * @throws InvalidSiteConfigError when the config cannot be salvaged.
 */
export async function putRuntimeSite(
  config: SiteConfig,
  meta: RuntimeSiteMetaInput,
): Promise<void> {
  const normalised = normaliseSiteConfig(config);
  if (RESERVED_SLUGS.has(normalised.slug)) throw new ReservedSlugError(normalised.slug);

  const now = new Date().toISOString();
  const input = asRecord(meta);

  await mutate((store) => {
    const prior = store.meta[normalised.slug];
    store.sites[normalised.slug] = normalised;
    store.meta[normalised.slug] = {
      sourceUrl: (optionalString(input.sourceUrl) ?? "").slice(0, 2048),
      // createdAt is first-capture time and survives every re-clone.
      createdAt: prior?.createdAt ?? optionalString(input.createdAt) ?? now,
      updatedAt: optionalString(input.updatedAt) ?? now,
      degraded: input.degraded === true,
      productCount: finiteNumber(input.productCount, normalised.catalogue.products.length, {
        integer: true,
        min: 0,
      }),
    };
    return { value: undefined, changed: true };
  });
}

/** Removes a runtime site. Returns false when there was nothing to remove, so
 *  a delete endpoint can answer 404 without a separate read.
 *
 *  @throws ReservedSlugError — static mirrors are not the store's to delete. */
export async function deleteRuntimeSite(slug: string): Promise<boolean> {
  if (RESERVED_SLUGS.has(slug)) throw new ReservedSlugError(slug);
  if (!SLUG_PATTERN.test(slug)) return false;

  return mutate((store) => {
    if (!Object.prototype.hasOwnProperty.call(store.sites, slug)) {
      return { value: false, changed: false };
    }
    delete store.sites[slug];
    delete store.meta[slug];
    return { value: true, changed: true };
  });
}

/**
 * Runs `fn` under a per-slug lock, and — deliberately — DEDUPES: a second call
 * for a slug already in flight gets the first call's promise rather than a
 * queued second run.
 *
 * That is the behaviour the UI needs. A merchant double-clicking "clone"
 * should not fetch the storefront twice, and two identical clones racing would
 * both write the same slug with two different capture timestamps. Both callers
 * see one clone's result.
 *
 * Consequence worth knowing: the second caller's `fn` is never invoked, and its
 * result type is asserted, not proven. Only pass functions that are
 * interchangeable for a given slug (which "clone this storefront" is). For
 * genuinely different work on the same slug, await the lock first and then act.
 */
export function withSlugLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  const store = state();
  const inFlight = store.locks.get(slug);
  if (inFlight) return inFlight as Promise<T>;

  // Self-referential on purpose: the callback runs after initialisation, so it
  // can compare against the very promise stored in the map.
  const run: Promise<T> = Promise.resolve()
    .then(fn)
    .finally(() => {
      // Identity check: a lock released and re-taken while this one settled
      // must not be clobbered.
      if (store.locks.get(slug) === run) store.locks.delete(slug);
    });
  store.locks.set(slug, run);
  return run;
}

// ---------------------------------------------------------------------------
// Coercion helpers — small, boring, and total: every one of them returns a
// usable value for ANY input, so the validator never has to branch on
// undefined.
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function requiredString(value: unknown, fallback: string): string {
  return optionalString(value) ?? fallback;
}

function finiteNumber(
  value: unknown,
  fallback: number,
  opts: { min?: number; max?: number; integer?: boolean } = {},
): number {
  const n = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  let out = opts.integer ? Math.round(n) : n;
  if (opts.min !== undefined && out < opts.min) out = opts.min;
  if (opts.max !== undefined && out > opts.max) out = opts.max;
  return out;
}

/** resolve.ts slices these hex strings channel by channel with parseInt, so a
 *  missing or malformed colour is either a TypeError or a "#NaNNaNNaN" CSS
 *  variable. Both are worse than an honest fallback. */
function optionalHex(value: unknown): string | undefined {
  const raw = optionalString(value);
  if (!raw) return undefined;
  if (/^#[0-9a-f]{6}$/i.test(raw)) return raw.toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(raw);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
  return undefined;
}

function requiredHex(value: unknown, fallback: string): string {
  return optionalHex(value) ?? fallback;
}

/** Keeps a key only when its value coerces — used for the optional token and
 *  copy fields, where dropping the key hands the decision to resolveSite()'s
 *  own defaults instead of inventing a second set here. */
function withOptional<T extends object, K extends keyof T>(
  target: T,
  key: K,
  value: T[K] | undefined,
): void {
  if (value !== undefined) target[key] = value;
}

// ---------------------------------------------------------------------------
// SiteConfig validation
// ---------------------------------------------------------------------------

/** The MirrorFont union, as a runtime set. `satisfies Record<MirrorFont, true>`
 *  makes TypeScript fail the build if schema.ts grows a face that is missing
 *  here, so this cannot drift from MIRROR_FONTS the way a bare string[] would.
 *  Deriving it from MIRROR_FONTS itself would be equivalent at runtime but
 *  would drag next/font/google — a compiler macro that downloads font files at
 *  build time — into a server-only data module that has no business rendering
 *  anything. */
const MIRROR_FONT_KEYS = {
  Inter: true,
  Montserrat: true,
  "Open Sans": true,
  Roboto: true,
  "Noto Sans": true,
  Merriweather: true,
  "Roboto Slab": true,
  Rokkitt: true,
  "Space Grotesk": true,
  Syne: true,
  "Familjen Grotesk": true,
  "Playfair Display": true,
  Poppins: true,
} satisfies Record<MirrorFont, true>;

type MirrorWeight = NonNullable<MirrorTypography["weights"]>[number];

const FONT_WEIGHTS = new Set<string>(["300", "400", "500", "600", "700", "800"]);

function coerceFont(value: unknown): MirrorFont {
  const name = optionalString(value);
  // Inter, not "throw": a font we cannot render is a cosmetic miss, and
  // rejecting the whole clone over it would fail merchants whose stack simply
  // has no allowlisted match.
  return name && name in MIRROR_FONT_KEYS ? (name as MirrorFont) : "Inter";
}

function coerceLocale(value: unknown): SupportedLocale {
  const raw = optionalString(value);
  return raw && (SUPPORTED_LOCALES as readonly string[]).includes(raw)
    ? (raw as SupportedLocale)
    : "en";
}

/** Path segment under public/sites/. Interpolated straight into a URL by
 *  resolveSite(), so "../" or an absolute path here would escape the asset
 *  namespace. */
function coerceNamespace(value: unknown, slug: string): string {
  const raw = optionalString(value);
  return raw && /^[a-z0-9][a-z0-9._/-]{0,79}$/i.test(raw) && !raw.includes("..")
    ? raw
    : slug;
}

function coerceTypography(value: unknown): MirrorTypography {
  const raw = asRecord(value);
  const render = coerceFont(raw.render);
  const typography: MirrorTypography = {
    sourceStack: requiredString(raw.sourceStack, render),
    render,
  };
  const weights = asArray(raw.weights)
    .map((w) => optionalString(w))
    .filter((w): w is MirrorWeight => w !== undefined && FONT_WEIGHTS.has(w));
  if (weights.length) typography.weights = weights;
  const webfont = coerceWebfont(raw.webfont);
  if (webfont) typography.webfont = webfont;
  return typography;
}

/** The measured merchant face (schema MirrorWebfont). family and URLs land in
 *  an injected <style> @font-face, so both are validated hard: family to a
 *  safe charset, sources to parseable http(s) URLs. A webfont that fails
 *  validation is dropped whole — `typography.render` keeps the page correct. */
function coerceWebfont(value: unknown): NonNullable<MirrorTypography["webfont"]> | undefined {
  const raw = asRecord(value);
  const family = optionalString(raw.family);
  if (!family || !/^[\w -]{1,64}$/.test(family)) return undefined;
  const sources = asArray(raw.sources)
    .map((entry) => {
      const src = asRecord(entry);
      const weight = optionalString(src.weight);
      const url = optionalString(src.url);
      if (!weight || !url) return undefined;
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
      } catch {
        return undefined;
      }
      const out: NonNullable<MirrorTypography["webfont"]>["sources"][number] = { weight, url };
      const style = optionalString(src.style);
      if (style === "normal" || style === "italic") out.style = style;
      return out;
    })
    .filter((s): s is NonNullable<typeof s> => s !== undefined);
  if (!sources.length) return undefined;
  return { family, sources };
}

/** Measured chrome facts (schema MirrorChrome). Dropped whole when the header
 *  block doesn't hold together — renderers degrade to the legacy archetype,
 *  which is exactly the "not measured" contract. */
function coerceChrome(value: unknown): MirrorChrome | undefined {
  const raw = asRecord(value);
  const rawHeader = asRecord(raw.header);
  const logoPosition = optionalString(rawHeader.logoPosition);
  const navMode = optionalString(rawHeader.navMode);
  if (logoPosition !== "left" && logoPosition !== "center" && logoPosition !== "right") return undefined;
  if (navMode !== "inline" && navMode !== "drawer") return undefined;

  const header: MirrorChrome["header"] = {
    logoPosition,
    navMode,
    actions: asArray(rawHeader.actions)
      .map((a) => optionalString(a))
      .filter(
        (a): a is MirrorChrome["header"]["actions"][number] =>
          a === "search" || a === "account" || a === "cart" || a === "wishlist",
      ),
    sticky: rawHeader.sticky === true,
    inlineSearch: rawHeader.inlineSearch === true,
  };
  const rawBurger = asRecord(rawHeader.burger);
  const burgerSide = optionalString(rawBurger.side);
  if (burgerSide === "left" || burgerSide === "right") {
    header.burger = { side: burgerSide, sizePx: finiteNumber(rawBurger.sizePx, 44, { min: 16, max: 96 }) };
  }
  withOptional(header, "bg", optionalHex(rawHeader.bg));
  if (rawHeader.heightPx !== undefined) {
    header.heightPx = finiteNumber(rawHeader.heightPx, 88, { min: 24, max: 240 });
  }

  const chrome: MirrorChrome = { header };

  const rawAnnounce = asRecord(raw.announcement);
  const messages = asArray(rawAnnounce.messages)
    .map((m) => optionalString(m))
    .filter((m): m is string => m !== undefined);
  const announceBg = optionalHex(rawAnnounce.bg);
  const announceColor = optionalHex(rawAnnounce.color);
  if (messages.length && announceBg && announceColor) {
    chrome.announcement = {
      messages,
      marquee: rawAnnounce.marquee === true,
      bg: announceBg,
      color: announceColor,
      heightPx: finiteNumber(rawAnnounce.heightPx, 34, { min: 0, max: 200, integer: true }),
    };
    if (rawAnnounce.durationSec !== undefined) {
      chrome.announcement.durationSec = finiteNumber(rawAnnounce.durationSec, 100, { min: 1, max: 600 });
    }
    withOptional(chrome.announcement, "separator", optionalString(rawAnnounce.separator));
  }

  withOptional(chrome, "pageBg", optionalHex(raw.pageBg));
  return chrome;
}

/** Measured PDP content (schema MirrorPdpContent). Every sub-field optional;
 *  absent means "not measured — render nothing", never a generic substitute. */
function coercePdpContent(value: unknown): MirrorPdpContent | undefined {
  const raw = asRecord(value);
  const content: MirrorPdpContent = {};
  const rawDescription = asRecord(raw.description);
  const paragraphs = asArray(rawDescription.paragraphs)
    .map((p) => optionalString(p))
    .filter((p): p is string => p !== undefined);
  const bullets = asArray(rawDescription.bullets)
    .map((b) => optionalString(b))
    .filter((b): b is string => b !== undefined);
  if (paragraphs.length || bullets.length) content.description = { paragraphs, bullets };
  const options = asArray(raw.options)
    .map((entry) => {
      const optionRaw = asRecord(entry);
      const label = optionalString(optionRaw.label);
      if (!label) return undefined;
      const values = asArray(optionRaw.values)
        .map((v) => optionalString(v))
        .filter((v): v is string => v !== undefined);
      if (!values.length) return undefined;
      return { label, values };
    })
    .filter((o): o is { label: string; values: string[] } => o !== undefined);
  if (options.length) content.options = options;
  if (raw.reviewCount !== undefined) {
    const count = finiteNumber(raw.reviewCount, Number.NaN, { min: 0, integer: true });
    if (Number.isFinite(count)) content.reviewCount = count;
  }
  withOptional(content, "priceNote", optionalString(raw.priceNote));
  const thumbnails = asArray(raw.thumbnails)
    .map((t) => optionalString(t))
    .filter((t): t is string => t !== undefined);
  if (thumbnails.length) content.thumbnails = thumbnails;
  const galleryLayout = optionalString(raw.galleryLayout);
  if (galleryLayout === "thumb-rail-left" || galleryLayout === "thumb-row-below" || galleryLayout === "single") {
    content.galleryLayout = galleryLayout;
  }
  return Object.keys(content).length ? content : undefined;
}

/** Product slugs land in a URL and index productsBySlug, so they get the same
 *  treatment as a site slug; a collision would silently shadow a PDP. */
function coerceProductSlug(value: unknown, index: number, taken: Set<string>): string {
  const raw = (optionalString(value) ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  let slug = raw || `product-${index + 1}`;
  let suffix = 2;
  while (taken.has(slug)) slug = `${raw || `product-${index + 1}`}-${suffix++}`.slice(0, 60);
  taken.add(slug);
  return slug;
}

/** Anything pushed onto `issues` here is FATAL to the whole config (see the
 *  caller). Order ids are generated programmatically by the clone core, so a
 *  missing or colliding one means the capture is broken rather than that the
 *  storefront was untidy — and quietly dropping the offending product would
 *  ship a mirror whose catalogue silently disagrees with the mock order table. */
function coerceProducts(value: unknown, issues: string[]): MirrorProduct[] {
  const rawProducts = asArray(value);
  const slugs = new Set<string>();
  const orderIds = new Set<string>();
  const products: MirrorProduct[] = [];

  rawProducts.forEach((entry, index) => {
    const raw = asRecord(entry);
    const orderId = optionalString(raw.orderId);
    if (!orderId) {
      issues.push(`product ${index} has no orderId`);
      return;
    }
    // The mock API keys its whole order table by orderId, so a duplicate means
    // two products silently share one price in checkout. Not coercible.
    if (orderIds.has(orderId)) {
      issues.push(`duplicate orderId "${orderId}" at product ${index}`);
      return;
    }
    orderIds.add(orderId);

    const slug = coerceProductSlug(raw.slug, index, slugs);
    const product: MirrorProduct = {
      slug,
      title: requiredString(raw.title, slug),
      feature: requiredString(raw.feature, ""),
      pricePaise: finiteNumber(raw.pricePaise, 0, { min: 0, integer: true }),
      image: requiredString(raw.image, ""),
      orderId,
    };
    withOptional(product, "shortTitle", optionalString(raw.shortTitle));
    withOptional(product, "rating", typeof raw.rating === "number" && Number.isFinite(raw.rating)
      ? finiteNumber(raw.rating, 0, { min: 0, max: 5 })
      : undefined);
    const mrp = typeof raw.mrpPaise === "number" && Number.isFinite(raw.mrpPaise)
      ? finiteNumber(raw.mrpPaise, 0, { min: 0, integer: true })
      : undefined;
    // A "discount" that is not a discount renders a negative saving.
    withOptional(product, "mrpPaise", mrp !== undefined && mrp > product.pricePaise ? mrp : undefined);
    const gallery = asArray(raw.gallery)
      .map((g) => optionalString(g))
      .filter((g): g is string => g !== undefined);
    if (gallery.length) product.gallery = gallery;
    const bullets = asArray(raw.bullets)
      .map((b) => optionalString(b))
      .filter((b): b is string => b !== undefined);
    if (bullets.length) product.bullets = bullets;
    // Per-product measured content, through the SAME coercion as the
    // site-level block: the two are the same shape on purpose, because
    // MirrorProduct.content overrides MirrorPdpCopy.content field by field and
    // a field validated in one place but not the other would break that.
    const content = coercePdpContent(raw.content);
    if (content) product.content = content;

    products.push(product);
  });

  return products;
}

// ---------------------------------------------------------------------------
// One coercion per SiteConfig block, in schema order. Each takes the raw value
// for its own block (plus the already-coerced values it has to agree with) and
// returns something renderable, so normaliseSiteConfig below reads as the
// assembly of a config rather than as three hundred lines of field plumbing.
// ---------------------------------------------------------------------------

/** BCP-47 tag for the money formatter. formatMoney() hands this straight to
 *  Number#toLocaleString, which throws a RangeError on a structurally invalid
 *  tag — "en_IN" with an underscore is the classic scrape — and a throw there
 *  is a 500 on every page of the mirror, not merely a mis-formatted price.
 *  Intl is the only honest judge of a tag, so ask it rather than guessing at a
 *  regex. */
function coerceNumberLocale(value: unknown): string {
  const raw = optionalString(value);
  if (!raw) return "en-IN";
  try {
    return Intl.NumberFormat.supportedLocalesOf([raw]).length > 0 ? raw : "en-IN";
  } catch {
    return "en-IN";
  }
}

function coerceCurrency(value: unknown): SiteConfig["currency"] {
  const raw = asRecord(value);
  const candidate = optionalString(raw.code)?.toUpperCase() ?? "";
  return {
    // ISO 4217 alphabetic codes are exactly three letters. Invalid or absent
    // scraped values fall back to the legacy INR contract; they are never
    // passed through to checkout as arbitrary merchant-controlled strings.
    code: /^[A-Z]{3}$/.test(candidate) ? candidate : "INR",
    symbol: requiredString(raw.symbol, candidate === "INR" || !candidate ? "₹" : candidate),
    numberLocale: coerceNumberLocale(raw.numberLocale),
    minorUnit: [0, 2, 3].includes(Number(raw.minorUnit)) ? Number(raw.minorUnit) : 2,
  };
}

/**
 * Nav and announcement-CTA targets, which are rendered into an `<a href>`.
 *
 * A scraped storefront's link is trusted only as far as its scheme: a relative
 * path passes through (that is what a cloned theme's nav actually holds) and so
 * does absolute http(s), but anything else — javascript:, data:, blob: — is
 * DROPPED rather than rewritten, because there is no honest rewrite of an
 * executable URL. React 19 also neutralises a javascript: href at render time;
 * this keeps one out of the stored config in the first place, which is what the
 * clone report and any hand-editing of mirrors.json actually read.
 */
function coerceHref(value: unknown): string | undefined {
  const raw = optionalString(value);
  if (!raw) return undefined;
  // Browsers strip control characters while resolving a URL, so "java\nscript:"
  // IS javascript: — the scheme test must run on a string that cannot hide one,
  // and no real storefront link carries them.
  if (/[\u0000-\u001f\u007f]/.test(raw)) return undefined;
  // A scheme cannot contain / ? or #, so only the leading segment can hold one.
  const [leading] = raw.split(/[/?#]/, 1);
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(leading);
  if (!scheme) return raw;
  const protocol = scheme[1].toLowerCase();
  return protocol === "http" || protocol === "https" ? raw : undefined;
}

function coerceTokens(value: unknown): MirrorTokens {
  const raw = asRecord(value);
  const tokens: MirrorTokens = {
    primary: requiredHex(raw.primary, "#111111"),
    surface: requiredHex(raw.surface, "#ffffff"),
  };
  // Optional overrides are dropped when unusable, so resolveSite()'s own
  // derivations (deriveSurfaceMuted, mixHex) stay in charge of the fallbacks
  // instead of a second set of defaults living here.
  withOptional(tokens, "accent", optionalHex(raw.accent));
  withOptional(tokens, "surfaceMuted", optionalHex(raw.surfaceMuted));
  withOptional(tokens, "accentSale", optionalHex(raw.accentSale));
  withOptional(tokens, "accentSave", optionalHex(raw.accentSave));
  withOptional(tokens, "textMuted", optionalHex(raw.textMuted));
  withOptional(tokens, "textSubtle", optionalHex(raw.textSubtle));
  withOptional(tokens, "announcementBg", optionalHex(raw.announcementBg));
  withOptional(tokens, "footerBg", optionalHex(raw.footerBg));
  withOptional(tokens, "footerText", optionalHex(raw.footerText));
  withOptional(tokens, "footerTextMuted", optionalHex(raw.footerTextMuted));
  if (raw.radius !== undefined) {
    tokens.radius = finiteNumber(raw.radius, 8, { min: 0, max: 64 });
  }
  return tokens;
}

function coerceHeader(value: unknown): MirrorHeader {
  const raw = asRecord(value);
  const header: MirrorHeader = {
    logo: requiredString(raw.logo, ""),
    logoWidth: finiteNumber(raw.logoWidth, 120, { min: 1 }),
    logoHeight: finiteNumber(raw.logoHeight, 40, { min: 1 }),
    nav: asArray(raw.nav)
      .map((item) => {
        const navRaw = asRecord(item);
        const label = optionalString(navRaw.label);
        if (!label) return undefined;
        const nav: MirrorHeader["nav"][number] = { label };
        if (navRaw.hasDropdown === true) nav.hasDropdown = true;
        withOptional(nav, "href", coerceHref(navRaw.href));
        return nav;
      })
      .filter((item): item is MirrorHeader["nav"][number] => item !== undefined),
    showAccount: raw.showAccount !== false,
    showCart: raw.showCart !== false,
  };
  withOptional(header, "logoRenderHeight", raw.logoRenderHeight === undefined
    ? undefined
    : finiteNumber(raw.logoRenderHeight, 28, { min: 8, max: 200 }));
  const searchPlaceholder = optionalString(asRecord(raw.search).placeholder);
  if (searchPlaceholder) header.search = { placeholder: searchPlaceholder };
  return header;
}

/** The legacy (pre-`chrome`) announcement band. `catalogueAnchor` is the CTA's
 *  fallback target, so a measured CTA with no href still lands on the grid
 *  rather than on nothing. */
function coerceAnnouncement(value: unknown, catalogueAnchor: string): MirrorAnnouncement | undefined {
  const raw = asRecord(value);
  const text = optionalString(raw.text);
  if (!text) return undefined;
  const announcement: MirrorAnnouncement = {
    text,
    heightPx: finiteNumber(raw.heightPx, 36, { min: 0, max: 200, integer: true }),
  };
  withOptional(announcement, "emphasis", optionalString(raw.emphasis));
  withOptional(announcement, "textAfter", optionalString(raw.textAfter));
  const ctaRaw = asRecord(raw.cta);
  const ctaLabel = optionalString(ctaRaw.label);
  if (ctaLabel) {
    announcement.cta = { label: ctaLabel, href: coerceHref(ctaRaw.href) ?? `#${catalogueAnchor}` };
  }
  return announcement;
}

function coerceHero(value: unknown, brandName: string): MirrorHero | undefined {
  const raw = asRecord(value);
  const slides = asArray(raw.slides)
    .map((slide) => {
      const slideRaw = asRecord(slide);
      const src = optionalString(slideRaw.src);
      if (!src) return undefined;
      return { src, alt: requiredString(slideRaw.alt, `${brandName} banner`) };
    })
    .filter((slide): slide is { src: string; alt: string } => slide !== undefined);
  if (!slides.length) return undefined;

  const aspect = asArray(raw.aspect);
  const hero: MirrorHero = {
    slides,
    // The carousel divides by this ratio; a bad tuple is a NaN padding-top and
    // a collapsed hero, so the boAt-era 1280x535 is the fallback.
    aspect: [finiteNumber(aspect[0], 1280, { min: 1 }), finiteNumber(aspect[1], 535, { min: 1 })],
  };
  if (raw.autoplayMs !== undefined) {
    hero.autoplayMs = finiteNumber(raw.autoplayMs, 5000, { min: 0, integer: true });
  }
  return hero;
}

function coerceTrustStrip(value: unknown): MirrorTrustItem[] {
  return asArray(value)
    .map((item) => {
      const itemRaw = asRecord(item);
      const primary = optionalString(itemRaw.primary);
      if (!primary) return undefined;
      return { primary, secondary: requiredString(itemRaw.secondary, "") };
    })
    .filter((item): item is MirrorTrustItem => item !== undefined);
}

function coerceCatalogue(
  value: unknown,
  products: MirrorProduct[],
  brandName: string,
): MirrorCatalogue {
  const raw = asRecord(value);
  const catalogue: MirrorCatalogue = {
    sectionTitle: requiredString(raw.sectionTitle, `Shop ${brandName}`),
    products,
  };
  withOptional(catalogue, "sectionId", optionalString(raw.sectionId));
  withOptional(catalogue, "viewAllLabel", optionalString(raw.viewAllLabel));
  const columns = finiteNumber(raw.columns, 4, { integer: true });
  if (columns === 3 || columns === 4 || columns === 5) catalogue.columns = columns;
  return catalogue;
}

function coercePdpCopy(value: unknown): MirrorPdpCopy {
  const raw = asRecord(value);
  const pdp: MirrorPdpCopy = {};
  const content = coercePdpContent(raw.content);
  if (content) pdp.content = content;
  // `assurances` is deliberately NOT defaulted to []: an empty array is a
  // present-but-empty merchant promise list, and warranty/delivery/returns
  // claims are only ever legitimate when a human authored them.
  const assurances = asArray(raw.assurances)
    .map((a) => optionalString(a))
    .filter((a): a is string => a !== undefined);
  if (assurances.length) pdp.assurances = assurances;
  withOptional(pdp, "ratingAttribution", optionalString(raw.ratingAttribution));
  withOptional(pdp, "relatedTitle", optionalString(raw.relatedTitle));
  withOptional(pdp, "promoBadge", optionalString(raw.promoBadge));
  return pdp;
}

function coerceFooter(value: unknown, brandName: string): MirrorFooter {
  const raw = asRecord(value);
  const footer: MirrorFooter = {
    columns: asArray(raw.columns)
      .map((column) => {
        const columnRaw = asRecord(column);
        const heading = optionalString(columnRaw.heading);
        if (!heading) return undefined;
        return {
          heading,
          links: asArray(columnRaw.links)
            .map((link) => optionalString(link))
            .filter((link): link is string => link !== undefined),
        };
      })
      .filter((column): column is { heading: string; links: string[] } => column !== undefined),
    legalEntity: requiredString(raw.legalEntity, brandName),
  };
  if (raw.copyrightYear !== undefined) {
    footer.copyrightYear = finiteNumber(raw.copyrightYear, new Date().getFullYear(), {
      integer: true,
      min: 1900,
      max: 3000,
    });
  }
  return footer;
}

function coerceCheckoutConfig(value: unknown): MirrorCheckoutConfig {
  const raw = asRecord(value);
  const checkout: MirrorCheckoutConfig = {};
  withOptional(checkout, "themeColor", optionalHex(raw.themeColor));
  if (raw.wideLogo !== undefined) checkout.wideLogo = raw.wideLogo === true;
  if (raw.locale !== undefined) checkout.locale = coerceLocale(raw.locale);
  const prefillRaw = asRecord(raw.prefill);
  const contact = optionalString(prefillRaw.contact);
  const email = optionalString(prefillRaw.email);
  if (contact || email) {
    checkout.prefill = {};
    withOptional(checkout.prefill, "contact", contact);
    withOptional(checkout.prefill, "email", email);
  }
  const notes = Object.fromEntries(
    Object.entries(asRecord(raw.notes)).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  if (Object.keys(notes).length) checkout.notes = notes;
  return checkout;
}

function coerceSidecartConfig(value: unknown, productSlugs: Set<string>): MirrorSidecartConfig {
  const raw = asRecord(value);
  const sidecart: MirrorSidecartConfig = {};
  withOptional(sidecart, "themeColor", optionalHex(raw.themeColor));

  const milestones = asArray(raw.milestones)
    .map((milestone) => {
      const milestoneRaw = asRecord(milestone);
      const label = optionalString(milestoneRaw.label);
      const thresholdPaise = finiteNumber(milestoneRaw.thresholdPaise, Number.NaN, {
        min: 0,
        integer: true,
      });
      if (!label || !Number.isFinite(thresholdPaise)) return undefined;
      const out: NonNullable<MirrorSidecartConfig["milestones"]>[number] = {
        thresholdPaise,
        label,
      };
      const type = optionalString(milestoneRaw.type);
      if (type === "free_shipping" || type === "free_gift" || type === "discount") out.type = type;
      return out;
    })
    .filter(
      (
        milestone,
      ): milestone is NonNullable<MirrorSidecartConfig["milestones"]>[number] =>
        milestone !== undefined,
    )
    // The drawer assumes ascending thresholds when it picks the next reward.
    .sort((a, b) => a.thresholdPaise - b.thresholdPaise);
  if (milestones.length) sidecart.milestones = milestones;

  withOptional(sidecart, "milestoneHelperText", optionalString(raw.milestoneHelperText));
  withOptional(sidecart, "milestoneBackgroundColor", optionalHex(raw.milestoneBackgroundColor));
  withOptional(sidecart, "milestoneTextColor", optionalHex(raw.milestoneTextColor));
  // Dangling upsell slugs are a real crash: the rail looks each one up in
  // productsBySlug and reads .title off the result.
  const upsellSlugs = asArray(raw.upsellSlugs)
    .map((s) => optionalString(s))
    .filter((s): s is string => s !== undefined && productSlugs.has(s));
  if (upsellSlugs.length) sidecart.upsellSlugs = upsellSlugs;
  withOptional(sidecart, "upsellHeading", optionalString(raw.upsellHeading));

  const bannerRaw = asRecord(raw.messageBanner);
  const bannerMessage = optionalString(bannerRaw.message);
  if (bannerMessage) {
    sidecart.messageBanner = { message: bannerMessage };
    withOptional(sidecart.messageBanner, "color", optionalHex(bannerRaw.color));
    withOptional(sidecart.messageBanner, "textColor", optionalHex(bannerRaw.textColor));
  }

  if (raw.giftCards !== undefined) sidecart.giftCards = raw.giftCards === true;
  if (raw.orderInstructions !== undefined) {
    sidecart.orderInstructions = raw.orderInstructions === true;
  }
  return sidecart;
}

function coerceLoginConfig(value: unknown): MirrorLoginConfig {
  const raw = asRecord(value);
  const login: MirrorLoginConfig = {
    placement: raw.placement === "none" ? "none" : "header",
  };
  withOptional(login, "heading", optionalString(raw.heading));
  const carousel = asArray(raw.carousel)
    .map((entry) => {
      const entryRaw = asRecord(entry);
      const text = optionalString(entryRaw.text);
      if (!text) return undefined;
      return { icon: requiredString(entryRaw.icon, "✨"), text };
    })
    .filter((entry): entry is { icon: string; text: string } => entry !== undefined)
    // Hard cap in the SSO widget itself — a fourth entry is dropped there, so
    // drop it here and keep the stored config honest.
    .slice(0, 3);
  if (carousel.length) login.carousel = carousel;
  withOptional(login, "backgroundColor", optionalHex(raw.backgroundColor));
  withOptional(login, "buttonColor", optionalHex(raw.buttonColor));
  if (raw.autoOpenSeconds !== undefined) {
    login.autoOpenSeconds = finiteNumber(raw.autoOpenSeconds, 0, {
      min: 0,
      max: 600,
      integer: true,
    });
  }
  return login;
}

function coerceRazorpay(value: unknown, productSlugs: Set<string>): MirrorRazorpay {
  const raw = asRecord(value);
  return {
    ctaLabel: requiredString(raw.ctaLabel, "Buy Now"),
    addToCartLabel: requiredString(raw.addToCartLabel, "Add to Cart"),
    checkout: coerceCheckoutConfig(raw.checkout),
    sidecart: coerceSidecartConfig(raw.sidecart, productSlugs),
    login: coerceLoginConfig(raw.login),
  };
}

function coerceProvenance(value: unknown): MirrorProvenance {
  const raw = asRecord(value);
  const sourceHost = requiredString(raw.sourceHost, "");
  const provenance: MirrorProvenance = {
    sourceHost,
    capturedAt: optionalString(raw.capturedAt) ?? new Date().toISOString(),
  };
  const aliasHosts = asArray(raw.aliasHosts)
    .map((host) => optionalString(host)?.toLowerCase())
    .filter((host): host is string => host !== undefined && host !== sourceHost);
  if (aliasHosts.length) provenance.aliasHosts = [...new Set(aliasHosts)];
  withOptional(provenance, "authorisedBy", optionalString(raw.authorisedBy));
  return provenance;
}

/** path-under-assetRoot → source URL, for the asset downloader. Entries with a
 *  non-string or empty source are dropped; nothing downstream can do anything
 *  with them. */
function coerceAssetManifest(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(asRecord(value)).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0,
    ),
  );
}

function coerceRouteMeta(
  value: unknown,
  brandName: string,
  sourceHost: string,
): SiteConfig["meta"] {
  const raw = asRecord(value);
  return {
    title: requiredString(raw.title, `${brandName} — Magic Mirror`),
    description: requiredString(raw.description, `Demo mirror of ${sourceHost || brandName}.`),
  };
}

/**
 * Turns arbitrary input into a SiteConfig that resolveSite() and every mirror
 * component can consume without a guard, or throws.
 *
 * Deliberately structural rather than schema-library-driven: the coercions are
 * where the knowledge lives (which fields resolve.ts dereferences blindly,
 * which colours it slices with parseInt, which slugs end up in a URL), and
 * that knowledge does not survive a translation into a generic validator.
 */
function normaliseSiteConfig(input: unknown): SiteConfig {
  const issues: string[] = [];
  const raw = asRecord(input);

  const slug = optionalString(raw.slug)?.toLowerCase() ?? "";
  if (!SLUG_PATTERN.test(slug)) {
    // Nothing to coerce to: the slug is the route, the mock filename and the
    // store key all at once.
    throw new InvalidSiteConfigError([`slug "${slug}" must match ${SLUG_PATTERN}`]);
  }

  const products = coerceProducts(asRecord(raw.catalogue).products, issues);
  if (issues.length) throw new InvalidSiteConfigError(issues);
  if (products.length < 1) {
    throw new InvalidSiteConfigError([
      "catalogue.products is empty — a mirror with no catalogue has nothing to check out",
    ]);
  }

  const rawCatalogue = asRecord(raw.catalogue);
  const productSlugs = new Set(products.map((p) => p.slug));
  // Provenance first: the source host is the fallback identity for the brand
  // name, which in turn is the fallback for half the copy below.
  const provenance = coerceProvenance(raw.provenance);
  const brandName = requiredString(raw.brandName, provenance.sourceHost || slug);

  const config: SiteConfig = {
    slug,
    namespace: coerceNamespace(raw.namespace, slug),
    brandName,
    locale: coerceLocale(raw.locale),
    currency: coerceCurrency(raw.currency),

    tokens: coerceTokens(raw.tokens),
    typography: coerceTypography(raw.typography),

    header: coerceHeader(raw.header),
    catalogue: coerceCatalogue(rawCatalogue, products, brandName),
    pdp: coercePdpCopy(raw.pdp),
    footer: coerceFooter(raw.footer, brandName),

    razorpay: coerceRazorpay(raw.razorpay, productSlugs),
    provenance,
    assetManifest: coerceAssetManifest(raw.assetManifest),

    meta: coerceRouteMeta(raw.meta, brandName, provenance.sourceHost),
  };

  // Measured blocks, attached only when they coerce. Absent means "not
  // measured", which every renderer degrades from — so a block that fails
  // validation has to be DROPPED here, never defaulted into existence.
  const chrome = coerceChrome(raw.chrome);
  if (chrome) config.chrome = chrome;
  const announcement = coerceAnnouncement(
    raw.announcement,
    optionalString(rawCatalogue.sectionId) ?? "catalogue",
  );
  if (announcement) config.announcement = announcement;
  const hero = coerceHero(raw.hero, brandName);
  if (hero) config.hero = hero;
  const trustStrip = coerceTrustStrip(raw.trustStrip);
  if (trustStrip.length) config.trustStrip = trustStrip;

  return config;
}
