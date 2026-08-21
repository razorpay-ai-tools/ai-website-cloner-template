import { NextResponse } from "next/server";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SiteConfig } from "@/mirrors/schema";
import {
  RESERVED_SLUGS,
  putRuntimeSite,
  withSlugLock,
} from "@/mirrors/runtime-store";
import {
  bareHost,
  findSite,
  listAllSites,
  mirrorHosts,
  mirrorsForHost,
  type SiteListing,
} from "@/mirrors/lookup";
import { localAssetPaths } from "@/mirrors/resolve";
// Shared clone engine. Plain .mjs (installed Node is 22.x — no TS type
// stripping) and reached by relative path because it lives outside src/:
// this file sits at src/app/api/mirrors/clone/, so five ".." land on the
// repo root. Types come from the hand-written clone-core.d.mts beside it.
import {
  assertSafeRemoteUrl,
  cloneStorefront,
  defaultSlugForHost,
  normaliseTargetUrl,
  redirectPreservesSiteIdentity,
} from "../../../../../scripts/lib/clone-core.mjs";
import { resolveSafeMirrorsDir } from "../../../../../scripts/lib/runtime-paths.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

/**
 * Wall-clock cap handed to the clone core as an AbortSignal.
 *
 * 50s rather than 25s: the HTML fetch alone can legitimately need ~20s on a
 * slow link (see FETCH_TIMEOUT_MS in clone-core.mjs — measured TTFB on
 * moxiebeauty.in swung 5.9s → 14.1s within a minute), and the measure stages
 * run after it. A 25s total meant a store whose homepage answered honestly in
 * 14s had 11s left for measurement that needs up to 20s, so the budget itself
 * became the failure. Stays under `maxDuration = 60` with headroom for the
 * response to be written.
 */
const CLONE_TIMEOUT_MS = 50_000;
/** How long a request may wait for a concurrency slot before giving up. */
const QUEUE_WAIT_MS = 20_000;
/** Concurrent clones allowed process-wide. A burst must not wedge dev. */
const MAX_CONCURRENT_CLONES = 4;
/** Optional PDP detail must not delay the first usable live preview. */
const LIVE_PDP_LIMIT = 2;
const LIVE_PDP_CONCURRENCY = 2;
const LIVE_PDP_BUDGET_MS = 6_000;

/**
 * How long a capture is presented as CURRENT.
 *
 * 7 days, and it is not a correctness boundary. What ages in a mirror is
 * marketing surface — the hero banner, the announcement strip, which eight
 * products are on the homepage — on a cadence of weeks; the tokens, nav and
 * catalogue shape that carry the demo barely move. Against that, a re-capture
 * costs the 6-20s measured on this machine, in front of an audience. So past
 * the TTL the mirror is STILL served immediately, flagged `stale: true` with
 * its `capturedAt`, and the caller decides whether to spend the seconds; only
 * an explicit `refresh: true` re-captures. A TTL that silently re-cloned would
 * reintroduce exactly the surprise 9.7s wait this path exists to remove.
 *
 * What DOES force a re-capture is a broken entry, not an old one — see
 * assessCachedMirror().
 */
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * How many of a cached mirror's local asset paths are probed for existence.
 *
 * Runtime clones keep the source CDN's absolute URLs, so localAssetPaths()
 * returns [] for them and this limit never binds. It binds on the authored
 * sites, whose bytes are on disk: mamaearth references 11 local paths and
 * boat-lifestyle 20, so 24 covers every mirror in the tree today and keeps the
 * probe O(1) rather than O(catalogue) if a future config references hundreds.
 * A `stat` of a local file measured under 0.1ms here, so 24 of them are noise
 * inside the sub-second budget.
 */
const CACHE_ASSET_PROBE_LIMIT = 24;

const LOCAL_MOCK_MIRRORS_DIR = path.join(
  process.cwd(),
  ".runtime",
  "mock-api",
  "mirrors",
);
const MOCK_MIRRORS_DIR = resolveSafeMirrorsDir({
  configuredDir: process.env.MOCK_API_MIRRORS_DIR,
  baseDir: /* turbopackIgnore: true */ process.cwd(),
  fallbackDir: LOCAL_MOCK_MIRRORS_DIR,
  onUnsafe: ({ configuredDir, fallbackDir }) => {
    console.warn(
      `[clone] Refusing macOS-protected mirror directory "${configuredDir}"; ` +
        `using "${fallbackDir}" instead.`,
    );
  },
});

// ---------------------------------------------------------------------------
// CORS. The browser calls this from the landing app on :3000 with
// Content-Type: application/json, which is NOT a simple request, so Chrome
// fires a preflight first. Without an OPTIONS handler AND Allow-Origin on
// every POST response (success and error alike) the feature fails silently in
// the browser while curl works perfectly.
// ---------------------------------------------------------------------------

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { ...CORS_HEADERS, "Cache-Control": "no-store" },
  });
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: { ...CORS_HEADERS, "Access-Control-Max-Age": "86400" },
  });
}

// ---------------------------------------------------------------------------
// Global clone semaphore. Kept on globalThis, not in module scope: Turbopack
// re-evaluates modules on HMR and a fresh module would forget the in-flight
// count and let the limit drift upwards.
// ---------------------------------------------------------------------------

type Grant = () => boolean;
type Semaphore = { active: number; queue: Grant[] };

const globalForSemaphore = globalThis as typeof globalThis & {
  __magicMirrorCloneSemaphore?: Semaphore;
};
const semaphore: Semaphore = (globalForSemaphore.__magicMirrorCloneSemaphore ??= {
  active: 0,
  queue: [],
});

class QueueTimeoutError extends Error {}

function makeRelease(): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    semaphore.active -= 1;
    // Hand the slot to the first waiter that is still interested; waiters that
    // already timed out return false and are simply dropped.
    while (semaphore.queue.length > 0) {
      const grant = semaphore.queue.shift();
      if (grant?.()) return;
    }
  };
}

function acquireCloneSlot(waitMs: number): Promise<() => void> {
  if (semaphore.active < MAX_CONCURRENT_CLONES) {
    semaphore.active += 1;
    return Promise.resolve(makeRelease());
  }
  return new Promise<() => void>((resolve, reject) => {
    let settled = false;
    const grant: Grant = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      semaphore.active += 1;
      resolve(makeRelease());
      return true;
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const i = semaphore.queue.indexOf(grant);
      if (i >= 0) semaphore.queue.splice(i, 1);
      reject(new QueueTimeoutError("clone queue wait exceeded"));
    }, waitMs);
    semaphore.queue.push(grant);
  });
}

// ---------------------------------------------------------------------------
// Shapes we consume from the clone core. Declared locally (and read through a
// cast) so this route keeps compiling whether clone-core.d.mts types these
// precisely or loosely — the runtime contract is what matters here.
// ---------------------------------------------------------------------------

interface CloneReport {
  degraded?: boolean;
  brandName?: string;
  sourceHost?: string;
  productCount?: number;
  timings?: Array<{ label: string; ms: number }>;
  warnings?: string[];
  note?: string;
  finalUrl?: string;
}

interface MockOrder {
  name: string;
  price: number;
  image_url: string;
}

interface MockOrdersFile {
  site: string;
  sourceHost: string;
  branding?: { name: string; logoUrl: string };
  orders: Record<string, MockOrder>;
}

interface NormalisedTarget {
  url: string;
  origin: string;
  host: string;
  note?: string;
}

// ---------------------------------------------------------------------------
// Merchant-facing copy. These strings are read aloud in demos, so they are
// product copy: no stack traces, no error codes, no jargon.
//
// FAILURE CODE CONTRACT — `code` on any non-ok body (and on a streamed
// {"type":"error"} event) is ALWAYS exactly one of this closed set. A consumer
// branches on `code`; `error` is prose for humans and may be reworded freely,
// so it must never be regex-matched.
//
//   missing_url          400  no url in the request body
//   bad_body             400  body was not JSON
//   bad_url              400  url present but not a plausible storefront address
//   unusable_storefront  422  page reachable, nothing mirrorable on it
//   upstream_failure     502  DNS/TLS/socket/HTTP failure reaching the store
//   timeout              504  store (or the clone budget) ran out of time
//   busy                 504  no concurrency slot within QUEUE_WAIT_MS
//   malformed_result     500  clone "succeeded" but produced no usable mirror
//   clone_failed         502  anything else
//
// Every branch below and in classifyCloneError() must land on one of these.
// `Failure.code` is typed as the union, so a COPY entry that invents a code is
// a compile error rather than a novel string a consumer never branched on; the
// runtime assertKnownCode() then guards the one place a code is re-read from an
// untyped body (the streamed error event).
// ---------------------------------------------------------------------------

type Failure = { status: number; code: CloneErrorCode; error: string };

const CLONE_ERROR_CODES = [
  "missing_url",
  "bad_body",
  "bad_url",
  "unusable_storefront",
  "upstream_failure",
  "timeout",
  "busy",
  "malformed_result",
  "clone_failed",
] as const;

type CloneErrorCode = (typeof CLONE_ERROR_CODES)[number];

const CLONE_ERROR_CODE_SET: ReadonlySet<string> = new Set(CLONE_ERROR_CODES);

/** Guarantee the documented closed set. An unregistered code would let a
 *  consumer fall through every branch it wrote, so collapse it to the catch-all
 *  rather than leaking a novel string. */
function assertKnownCode(code: string): CloneErrorCode {
  if (CLONE_ERROR_CODE_SET.has(code)) return code as CloneErrorCode;
  console.warn(`[clone] unregistered failure code "${code}" — reporting clone_failed`);
  return "clone_failed";
}

/** Thrown when the clone resolves but the thing we would hand back is not a
 *  usable mirror — no slug for /mirror/<slug> to resolve. Never returned as
 *  ok:true. */
class MalformedResultError extends Error {}

const COPY = {
  missingUrl: (): Failure => ({
    status: 400,
    code: "missing_url",
    error: "Paste your store's web address and we'll build the mirror.",
  }),
  badBody: (): Failure => ({
    status: 400,
    code: "bad_body",
    error: "We couldn't read that request. Send a store URL and try again.",
  }),
  badUrl: (raw: string): Failure => ({
    status: 400,
    code: "bad_url",
    error:
      `"${clip(raw, 60)}" doesn't look like a store address. ` +
      "Try the storefront homepage, like www.yourstore.com.",
  }),
  unusable: (host: string): Failure => ({
    status: 422,
    code: "unusable_storefront",
    error:
      `We reached ${host} but couldn't find a product catalogue to mirror. ` +
      "This works best on a storefront homepage that lists products.",
  }),
  upstream: (host: string): Failure => ({
    status: 502,
    code: "upstream_failure",
    error:
      `${host} didn't respond the way we expected, so there's nothing to mirror yet. ` +
      "Double-check the address and try again.",
  }),
  timeout: (host: string): Failure => ({
    status: 504,
    code: "timeout",
    error: `${host} is taking too long to load. Give it another go in a moment.`,
  }),
  busy: (): Failure => ({
    status: 504,
    code: "busy",
    error:
      "We're building a few mirrors right now. Try again in a few seconds and " +
      "yours will go straight through.",
  }),
  unknown: (host: string): Failure => ({
    status: 502,
    code: "clone_failed",
    error:
      `Something went wrong while building the mirror for ${host}. ` +
      "Try again in a moment.",
  }),
  malformed: (host: string): Failure => ({
    status: 500,
    code: "malformed_result",
    error:
      `We captured ${host} but couldn't assemble a mirror page from it. ` +
      "Try again in a moment.",
  }),
};

function clip(s: string, n: number) {
  const t = String(s).trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

// ---------------------------------------------------------------------------
// Error classification. The core throws plain Errors, so map on structured
// hints first (err.code / err.kind, if the core sets them) and fall back to
// Node errno + message shape.
// ---------------------------------------------------------------------------

const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "TIMEOUT",
]);
const NETWORK_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPROTO",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  // The clone core's own taxonomy (CloneError): BAD_URL | FETCH_FAILED | TIMEOUT.
  "FETCH_FAILED",
  "UPSTREAM",
]);

function classifyCloneError(err: unknown, host: string): Failure {
  const e = (err ?? {}) as { name?: string; message?: string; code?: unknown; kind?: unknown };
  const name = String(e.name ?? "");
  const message = String(e.message ?? err ?? "");
  const code = typeof e.code === "string" ? e.code : typeof e.kind === "string" ? e.kind : "";
  const upper = code.toUpperCase();

  // Explicit taxonomy, if the core chose to label the failure.
  if (upper === "BAD_URL") return COPY.badUrl(host);
  if (upper === "UNUSABLE" || upper === "UNUSABLE_STOREFRONT") return COPY.unusable(host);

  if (name === "AbortError" || name === "TimeoutError" || TIMEOUT_CODES.has(upper)) {
    return COPY.timeout(host);
  }
  if (/\b(aborted|timed out|timeout)\b/i.test(message)) return COPY.timeout(host);

  if (NETWORK_CODES.has(upper)) return COPY.upstream(host);
  if (/fetch failed|network|socket hang up|HTTP \d{3}|status \d{3}/i.test(message)) {
    return COPY.upstream(host);
  }

  // Nothing usable came back from a page we could actually read.
  if (/no products|product|catalogue|catalog|empty|unusable|not a storefront|no orders/i.test(message)) {
    return COPY.unusable(host);
  }

  // Store-side validation (runtime-store rejects garbage on the way in).
  if (name === "ReservedSlugError") return COPY.unusable(host);
  if (/slug|locale|typography|invalid|must be/i.test(message)) return COPY.unusable(host);

  return COPY.unknown(host);
}

// ---------------------------------------------------------------------------
// Slug resolution. A merchant pasting a reserved host must STILL get a working
// mirror, so we never 409 and never overwrite a grandfathered site: we suffix
// and say so in `note`. Same host re-cloning its own slug overwrites.
// ---------------------------------------------------------------------------

function slugify(s: string) {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "site"
  );
}

/** A dotted, letter-suffixed hostname (plus localhost / bare IPv4 for local
 *  testing). WHATWG URL parsing is far more permissive than this — it happily
 *  accepts `https://asdf` and `https://!!!` — so without this check a merchant
 *  typo sails past normalisation and only surfaces later as a confusing
 *  "the store didn't respond" 502 instead of an honest "that's not an address". */
const PLAUSIBLE_HOST =
  /^(localhost|(\d{1,3}\.){3}\d{1,3}|([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/i;

function isPlausibleHost(host: string) {
  const h = String(host ?? "").trim();
  return h.length > 0 && h.length <= 253 && PLAUSIBLE_HOST.test(h);
}

type SlugDecision = {
  slug: string;
  /** The slug the request asked for, before any collision handling. */
  requestedSlug: string;
  /** True when `slug !== requestedSlug` because the base was taken/reserved.
   *  Reported explicitly so a consumer never has to infer it by comparing
   *  strings or parsing `note` — "boat-lifestyle" -> "boat-lifestyle-2" is the
   *  case a narrator gets wrong otherwise. */
  suffixed: boolean;
  recloned: boolean;
  note?: string;
};

/**
 * Slugs with a clone IN FLIGHT right now, mapped to the host that claimed them.
 *
 * resolveSlug reads the store, and the store is only written when the clone
 * finishes, so two requests that arrive together both see a free slug. For the
 * SAME host that is exactly right — they converge on one slug and withSlugLock
 * coalesces them into one clone. For two DIFFERENT hosts whose default slug
 * collides (foo.com and foo.in both want "foo") it is a bug with teeth:
 * withSlugLock would hand the second caller the FIRST caller's clone, and
 * foo.in's merchant would be shown a mirror of foo.com. A claim closes that
 * window — the second host sees "foo" owned and steps aside to "foo-2" — and
 * costs nothing on the common path.
 *
 * On globalThis for the same reason as the semaphore and the stage bus: a
 * module-scoped Map is reset by every Turbopack HMR generation, which would
 * silently drop live claims.
 */
type SlugClaims = Map<string, { host: string; token: symbol }>;

const globalForSlugClaims = globalThis as typeof globalThis & {
  __magicMirrorSlugClaims?: SlugClaims;
};
const slugClaims: SlugClaims = (globalForSlugClaims.__magicMirrorSlugClaims ??= new Map());

/** Claims `slug` for `host` until the returned release runs. Identity-checked
 *  on release, so a claim taken after ours settled is never clobbered — the
 *  coalesced-sibling case, where two requests both release the same slug. */
function claimSlug(slug: string, host: string): () => void {
  const token = Symbol(slug);
  slugClaims.set(slug, { host, token });
  return () => {
    if (slugClaims.get(slug)?.token === token) slugClaims.delete(slug);
  };
}

async function resolveSlug(
  desiredBase: string,
  sourceHost: string,
  explicit: boolean,
  listings: SiteListing[],
): Promise<SlugDecision> {
  // slug -> every host that mirror answers for, in comparison form.
  //
  // A SET, not the single `provenance.sourceHost` this used to read. That one
  // field is the host the capture FINISHED on: moxiebeauty.com 30x's to
  // moxielash.com, so every mirror of it records sourceHost "moxielash.com"
  // while the host we are resolving for is still the pasted "moxiebeauty.com".
  // The two could never match, so the owner check fell through to a suffix on
  // EVERY request — 24 `moxiebeauty-N` entries, and 5 `deodap-N` from
  // deodap.com → deodap.in. mirrorHosts() includes the pasted host, so a
  // redirecting storefront now recognises itself and refreshes in place.
  const taken = new Map<string, Set<string>>();
  try {
    for (const listing of listings) {
      taken.set(
        listing.config.slug,
        new Set(mirrorHosts(listing).map(bareHost).filter(Boolean)),
      );
    }
  } catch {
    // A missing/corrupt runtime file must not block a first clone; the store
    // rebuilds it. Worst case we fall through to the reserved-slug check.
  }
  // In-flight claims are newer than anything on disk, so they win.
  for (const [claimedSlug, claim] of slugClaims) {
    taken.set(claimedSlug, new Set([bareHost(claim.host)]));
  }

  const host = bareHost(sourceHost);
  const base = slugify(desiredBase);
  const baseIsReserved = RESERVED_SLUGS.has(base);

  const movedNote = (candidate: string) =>
    baseIsReserved
      ? `"${base}" is reserved for our built-in demo store, so your mirror lives at ` +
        `/mirror/${candidate} instead.`
      : `"${base}" is already taken by another store, so your mirror lives at ` +
        `/mirror/${candidate} instead.`;

  for (let attempt = 1; attempt <= 50; attempt++) {
    const candidate = attempt === 1 ? base : `${base}-${attempt}`;

    // Guard 1 of 3 on the grandfathered sites: a static/reserved slug is never
    // reused, not even by its own host.
    if (RESERVED_SLUGS.has(candidate)) {
      continue;
    }

    const owners = taken.get(candidate);
    if (owners === undefined) {
      return {
        slug: candidate,
        requestedSlug: base,
        suffixed: candidate !== base,
        recloned: false,
        note: candidate === base ? undefined : movedNote(candidate),
      };
    }

    // Someone already owns this slug. The same storefront (or an explicitly
    // requested slug) refreshes in place; a different host steps aside.
    //
    // An EMPTY owner set means a stored config carries no host at all — only
    // reachable through a hand-edited mirrors.json, since coerceProvenance
    // defaults sourceHost to "". Treated as ours to adopt rather than as a
    // foreign claim: a slug nobody can be shown to own would otherwise push
    // every future request for its base one suffix further, forever, which is
    // the failure this whole block exists to end.
    if (owners.size === 0 || owners.has(host) || explicit) {
      return {
        slug: candidate,
        requestedSlug: base,
        suffixed: candidate !== base,
        recloned: true,
        note: `Refreshed the existing mirror at /mirror/${candidate} with a new capture of ${host}.`,
      };
    }
    // else: different host on the same slug (foo.com vs foo.in) -> suffix.
  }

  // Effectively unreachable; keeps the merchant moving instead of erroring.
  const fallback = `${base}-${Math.random().toString(36).slice(2, 6)}`;
  return {
    slug: fallback,
    requestedSlug: base,
    suffixed: true,
    recloned: false,
    note: movedNote(fallback),
  };
}

// ---------------------------------------------------------------------------
// Contract 4 — mock orders JSON for the checkout mock on :8000.
// ---------------------------------------------------------------------------

/** Cap a Shopify CDN image at `width` px; pass anything else through. */
function sizeCapped(url: string, width = 200) {
  if (!url) return url;
  if (!/cdn\.shopify\.com|\/cdn\/shop\//.test(url)) return url;
  try {
    const u = new URL(url);
    u.searchParams.set("width", String(width));
    return u.toString();
  } catch {
    return url;
  }
}

function isAbsoluteHttpUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//i.test(value);
}

/** Normalise whatever the core produced into exactly the shape router.cjs
 *  reads, dropping anything the mock would choke on. */
function buildMockFile(
  raw: MockOrdersFile | undefined,
  slug: string,
  sourceHost: string,
  warnings: string[],
): MockOrdersFile {
  const orders: Record<string, MockOrder> = {};
  for (const [orderId, order] of Object.entries(raw?.orders ?? {})) {
    if (!orderId || !order) continue;
    const price = Number(order.price);
    orders[orderId] = {
      name: String(order.name ?? ""),
      price: Number.isFinite(price) ? Math.round(price) : 0,
      image_url: sizeCapped(String(order.image_url ?? "")),
    };
  }

  // The checkout iframe renders on :8000, so a relative or same-origin-only
  // logo silently 404s there. Absolute http(s) or no branding block at all —
  // never a null, which the mock would happily merge into /v2/preferences.
  const candidate = raw?.branding;
  let branding: { name: string; logoUrl: string } | undefined;
  if (candidate && isAbsoluteHttpUrl(candidate.logoUrl) && String(candidate.name ?? "").trim()) {
    branding = { name: String(candidate.name), logoUrl: candidate.logoUrl };
  } else if (candidate) {
    warnings.push(
      "Merchant logo skipped in checkout: the source didn't give us an absolute image URL.",
    );
  }

  // Key order deliberately mirrors mock-api/mirrors/boat-lifestyle.json.
  return {
    site: slug,
    sourceHost: raw?.sourceHost || sourceHost,
    ...(branding ? { branding } : {}),
    orders,
  };
}

/** Best-effort: every failure becomes a merchant-facing warning rather than
 *  failing the clone, because the mirror page itself is already usable without
 *  the mock's order data. */
async function writeMockOrdersFile(
  file: MockOrdersFile,
  slug: string,
  warnings: string[],
): Promise<void> {
  // Guard 3 of 3: never clobber a grandfathered site's legacy order ids.
  if (RESERVED_SLUGS.has(slug)) {
    warnings.push(`Checkout order data not written: "${slug}" is a reserved mirror.`);
    return;
  }
  if (Object.keys(file.orders).length === 0) {
    warnings.push("Checkout order data not written: the capture produced no products.");
    return;
  }

  const finalPath = path.join(MOCK_MIRRORS_DIR, `${slug}.json`);
  // Same directory so rename() stays atomic, and a suffix the mock's *.json
  // scan cannot pick up while it exists.
  const tmpPath = `${finalPath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await mkdir(MOCK_MIRRORS_DIR, { recursive: true });
    await writeFile(tmpPath, `${JSON.stringify(file, null, 2)}\n`, "utf8");
    // Atomic swap: a torn read would poison the mock's cached mtime signature
    // until something else bumped it.
    await rename(tmpPath, finalPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    console.warn(`[clone] mock orders write failed for ${slug}:`, err);
    warnings.push(
      "The mirror is live, but demo checkout order data couldn't be saved — " +
        "products may not show inside checkout.",
    );
  }
}

// ---------------------------------------------------------------------------
// Cache-hit policy.
//
// "Do I already have this store?" is answered by mirrorsForHost(). "Is what I
// have worth serving?" is answered here, and it is deliberately strict: a
// cached mirror that renders broken images, or whose checkout has no order
// data, is WORSE in front of an audience than the 6-20s a fresh capture costs.
// So a doubtful entry MISSES and re-clones.
//
// Every check is existence, never content: the config parses (it came through
// the store's normaliser, and findSite proves the exact lookup the mirror route
// performs resolves), the local assets it references are on disk, and the mock
// order file the checkout on :8000 reads is present and parses with at least
// one order. Measured cost of the whole assessment on this machine: see the
// `cache_lookup` timing on any cache-hit response.
// ---------------------------------------------------------------------------

/** A miss carries a `reason` for the log only. A miss is not a failure — the
 *  request falls through to a real clone — so the reason is never merchant-
 *  facing copy and never reaches the response. */
type CacheVerdict =
  | { hit: true; warnings: string[] }
  | { hit: false; reason: string };

/** Absolute path of the mock order file the checkout on :8000 reads for a
 *  slug. Same MOCK_MIRRORS_DIR writeMockOrdersFile targets — a cache hit that
 *  checked a different directory than the clone writes would be a check that
 *  proves nothing. */
function mockOrdersPath(slug: string): string {
  return path.join(MOCK_MIRRORS_DIR, `${slug}.json`);
}

/** True when `${slug}.json` exists, parses, and holds at least one order.
 *  Parsed rather than merely stat'ed because an empty or truncated file is the
 *  regression that matters: the page looks perfect and checkout opens with no
 *  line items. 2 KB of JSON is cheaper than the syscall that fetched it. */
async function mockOrdersUsable(slug: string): Promise<boolean> {
  try {
    const raw = await readFile(mockOrdersPath(slug), "utf8");
    const parsed = JSON.parse(raw) as { orders?: Record<string, unknown> };
    return Object.keys(parsed?.orders ?? {}).length > 0;
  } catch {
    return false;
  }
}

/** Existence check over the local bytes a render of this config will request.
 *  Empty for runtime clones (they reference the source CDN directly), so this
 *  usually costs zero syscalls; on an authored site it catches a public/sites
 *  directory that was cleaned up under a config that still parses. */
async function localAssetsPresent(config: SiteConfig): Promise<string | undefined> {
  const paths = localAssetPaths(config).slice(0, CACHE_ASSET_PROBE_LIMIT);
  if (paths.length === 0) return undefined;
  const root = path.join(process.cwd(), "public", "sites", config.namespace);
  const results = await Promise.all(
    paths.map(async (relative) => {
      try {
        return (await stat(path.join(root, relative))).size > 0 ? undefined : relative;
      } catch {
        return relative;
      }
    }),
  );
  return results.find((missing) => missing !== undefined);
}

async function assessCachedMirror(listing: SiteListing): Promise<CacheVerdict> {
  const slug = listing.config.slug;
  const warnings: string[] = [];

  // 1. The slug resolves through the very function the mirror route calls. A
  //    listing whose config is present but unroutable is a 404 dressed as a hit.
  const resolved = await findSite(slug);
  if (!resolved || resolved.slug !== slug) {
    return { hit: false, reason: `slug "${slug}" does not resolve` };
  }
  // 2. Nothing to check out. The store rejects this on the way in, so this is
  //    the backstop against a hand-edited file.
  if (resolved.catalogue.products.length === 0) {
    return { hit: false, reason: `"${slug}" has an empty catalogue` };
  }

  // 3. Local bytes.
  const missingAsset = await localAssetsPresent(resolved);
  if (missingAsset) {
    return { hit: false, reason: `"${slug}" is missing asset ${missingAsset}` };
  }

  // 4. Checkout order data. A reserved slug is the one case where a missing
  //    file cannot be repaired by re-cloning: writeMockOrdersFile refuses to
  //    write reserved slugs (guard 3), and re-cloning the host would suffix to
  //    "<base>-2" and mint the duplicate this path exists to prevent. So it
  //    degrades to a warning — the mirror page is genuinely fine — instead of
  //    forcing a pointless capture.
  if (!(await mockOrdersUsable(slug))) {
    if (!RESERVED_SLUGS.has(slug)) {
      return { hit: false, reason: `"${slug}" has no usable checkout order data` };
    }
    warnings.push(
      "Demo checkout order data is missing for this built-in mirror, so products " +
        "may not show inside checkout.",
    );
  }

  return { hit: true, warnings };
}

/** When this mirror was captured, and how that reads against the TTL.
 *  `capturedAt` is the config's own ISO date; `updatedAt` on a runtime clone is
 *  the precise instant, and is what the age is measured from when present. */
function captureAge(listing: SiteListing): { capturedAt: string; ageMs: number; stale: boolean } {
  const capturedAt = listing.config.provenance.capturedAt;
  const stamp = listing.meta?.updatedAt ?? capturedAt;
  const parsed = Date.parse(stamp);
  // Unparseable stamp: report age 0 and stale rather than inventing a number.
  // Something is wrong with the record, and "we do not know how old this is"
  // is closer to stale than to fresh.
  if (!Number.isFinite(parsed)) return { capturedAt, ageMs: 0, stale: true };
  const ageMs = Math.max(0, Date.now() - parsed);
  return { capturedAt, ageMs, stale: ageMs > CACHE_TTL_MS };
}

// ---------------------------------------------------------------------------
// POST /api/mirrors/clone
//
// Two shapes over one implementation:
//   POST /api/mirrors/clone           -> single JSON body (unchanged contract)
//   POST /api/mirrors/clone?stream=1  -> NDJSON progress + the same final body
//
// runClone() below is the whole route; it reports progress through the `emit`
// sink it is handed. The JSON caller passes a sink that throws everything away,
// so its behaviour — status codes, body, CORS, semaphore, slug lock, reserved
// slugs — is bit-for-bit what it was, and there is exactly one code path to
// keep honest.
// ---------------------------------------------------------------------------

/** A stage event exactly as clone-core.mjs emits it. See the STAGE CONTRACT
 *  comment on cloneStorefront() for the phase list and ordering rules. */
interface StageEvent {
  phase: string;
  label: string;
  state: "start" | "done";
  ms?: number;
  meta?: Record<string, unknown>;
}

type StageSink = (event: StageEvent) => void;
type Outcome = { status: number; body: Record<string, unknown> };

/**
 * SUCCESS SHAPE CONTRACT — `source` on any ok:true body.
 *
 *   "clone"  bytes were fetched from the storefront during THIS request
 *   "cache"  an existing mirror was reused; nothing was fetched
 *
 * A closed two-value union, typed rather than stringly so a third value is a
 * compile error. A consumer written before this field existed sees it missing
 * and must read that as "clone", which is what every response was before the
 * cache path landed.
 *
 * Alongside it, on both paths: `capturedAt` (ISO, when the served bytes were
 * captured), `ageMs` (0 on a clone), `stale` (age past CACHE_TTL_MS) and
 * `alreadyMirrored` (true only on a cache hit).
 */
type MirrorSource = "cache" | "clone";

const NOOP_SINK: StageSink = () => {};

// ---------------------------------------------------------------------------
// Stage bus, keyed by slug.
//
// withSlugLock COALESCES: two concurrent requests for the same slug share one
// in-flight clone, and only the first one's closure owns the onStage callback.
// Without this bus the second request streams zero stages and then a result out
// of nowhere — technically honest, but the narrator has nothing to say about a
// clone that is genuinely running for it. So the running clone broadcasts to
// every listener currently attached to that slug instead of to one closure.
//
// A listener that joins mid-clone sees the REMAINING stages only; it is never
// replayed a stage that already happened, because a narrator must not describe
// work as upcoming when it is already done.
//
// On globalThis for the same reason as the semaphore: Turbopack re-evaluates
// modules on HMR and a module-scoped Map would strand live listeners.
// ---------------------------------------------------------------------------

type StageBus = Map<string, Set<StageSink>>;

const globalForStageBus = globalThis as typeof globalThis & {
  __magicMirrorCloneStageBus?: StageBus;
};
const stageBus: StageBus = (globalForStageBus.__magicMirrorCloneStageBus ??= new Map());

function subscribeStages(slug: string, sink: StageSink): () => void {
  let sinks = stageBus.get(slug);
  if (!sinks) {
    sinks = new Set();
    stageBus.set(slug, sinks);
  }
  const set = sinks;
  set.add(sink);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    set.delete(sink);
    if (set.size === 0 && stageBus.get(slug) === set) stageBus.delete(slug);
  };
}

function broadcastStage(slug: string, event: StageEvent) {
  for (const sink of stageBus.get(slug) ?? []) {
    try {
      sink(event);
    } catch {
      // One wedged listener must not stop the others, and must never reach the
      // clone. clone-core already isolates onStage; this is the second layer.
    }
  }
}

function wantsStream(request: Request) {
  let value: string | null = null;
  try {
    value = new URL(request.url).searchParams.get("stream");
  } catch {
    return false;
  }
  return value === "1" || value === "true";
}

export async function POST(request: Request) {
  if (wantsStream(request)) return streamingResponse(request);
  const outcome = await runClone(request, NOOP_SINK);
  return json(outcome.body, outcome.status);
}

/** NDJSON: one JSON object per line, flushed as it is produced.
 *
 *  The HTTP status is necessarily 200 even for a failed clone — headers are on
 *  the wire long before the outcome is known — so a streaming consumer reads
 *  the outcome off the LAST line: {"type":"result"} or {"type":"error"}. The
 *  error event carries the same `code` (and the status the JSON route would
 *  have used) so both callers branch on identical values.
 *
 *  A CACHE HIT streams zero stage events and then a result. That is correct,
 *  not the "joined late" gap the stage bus comment describes: no phase ran, so
 *  there is no phase to report, and inventing a synthetic one would make the
 *  consumer log an unrecognised phase and a narrator describe work that never
 *  happened. `source: "cache"` on the result line is the whole story.
 *
 *  CORS matters as much here as on the JSON route: the landing app calls this
 *  cross-origin from :3000, and a streamed response missing
 *  Access-Control-Allow-Origin fails silently in the browser while curl looks
 *  perfect. Same CORS_HEADERS, same OPTIONS preflight handler. */
function streamingResponse(request: Request) {
  const encoder = new TextEncoder();
  const startedAt = Date.now();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const write = (event: Record<string, unknown>) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // Client hung up mid-clone: stop writing, let the clone finish, and
          // never throw out of the stage sink.
          closed = true;
        }
      };
      const onAbort = () => {
        closed = true;
      };
      request.signal.addEventListener("abort", onAbort, { once: true });

      try {
        const outcome = await runClone(request, (event) => {
          write({ type: "stage", ...event, elapsedMs: Date.now() - startedAt });
        });
        if (outcome.status === 200 && outcome.body.ok === true) {
          write({ type: "result", ...outcome.body });
        } else {
          write({
            type: "error",
            code: assertKnownCode(String(outcome.body.code ?? "clone_failed")),
            error: String(outcome.body.error ?? "The mirror couldn't be built."),
            status: outcome.status,
          });
        }
      } catch (err) {
        // runClone is already total; this is the belt to its braces so the
        // stream can never be left open on an unexpected throw.
        console.warn("[clone] streaming clone threw:", err);
        write({
          type: "error",
          code: "clone_failed" satisfies CloneErrorCode,
          error: "Something went wrong while building the mirror. Try again in a moment.",
          status: 502,
        });
      } finally {
        request.signal.removeEventListener("abort", onAbort);
        try {
          controller.close();
        } catch {
          // Already closed by an abort — nothing to do.
        }
        closed = true;
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      // Belt and braces against an intermediary buffering the whole body and
      // destroying the only thing this endpoint exists for.
      "X-Accel-Buffering": "no",
    },
  });
}

async function runClone(request: Request, emit: StageSink): Promise<Outcome> {
  const startedAt = Date.now();

  // ---- body -----------------------------------------------------------------
  let body: { url?: unknown; slug?: unknown; refresh?: unknown };
  try {
    body = ((await request.json()) ?? {}) as {
      url?: unknown;
      slug?: unknown;
      refresh?: unknown;
    };
  } catch {
    return fail(COPY.badBody());
  }
  const rawUrl = body.url;
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return fail(COPY.missingUrl());
  }
  /** Exactly what the merchant pasted — recorded as-is in the runtime meta. */
  const pastedUrl = rawUrl.trim();

  // ---- normalise ------------------------------------------------------------
  let target: NormalisedTarget;
  try {
    target = normaliseTargetUrl(rawUrl) as unknown as NormalisedTarget;
  } catch {
    return fail(COPY.badUrl(rawUrl));
  }
  if (!target?.url || !isPlausibleHost(target.host)) {
    return fail(COPY.badUrl(rawUrl));
  }

  const host = bareHost(target.host);
  const notes: string[] = [];
  if (target.note) notes.push(target.note);

  // ---- slug base ------------------------------------------------------------
  /** A slug the caller named explicitly; "" when it left the choice to us.
   *  Distinct from SlugDecision.requestedSlug, which is the slugified base we
   *  actually asked the store for. */
  const callerSlug = typeof body.slug === "string" ? body.slug.trim() : "";
  const desiredBase = callerSlug
    ? slugify(callerSlug)
    : slugify(String(defaultSlugForHost(target.host) ?? host));

  // ---- cache fast path ------------------------------------------------------
  //
  // Before the store is read for slug allocation, and before ANY network call:
  // if we already hold a servable mirror for this host, that is the answer.
  //
  // `refresh: true` and an explicit `slug` both opt out. An explicit slug keeps
  // its established meaning — "put the capture here" is a capture instruction,
  // not a question — and `refresh` is the caller's way of asking for new bytes
  // without having to name a slug. Nothing else re-captures behind a waiting
  // caller: a TTL-expired mirror is still served immediately with `stale: true`
  // (see CACHE_TTL_MS), and there is no background revalidation, because a
  // second writer racing the entry being served is a corruption risk the demo
  // has nothing to gain from.
  const refresh = body.refresh === true;
  const wantsCache = !refresh && callerSlug.length === 0;

  let listings: SiteListing[] = [];
  const cacheLookupStart = Date.now();
  try {
    listings = await listAllSites();
  } catch (err) {
    // A missing or corrupt store is a cache miss, never a failure: the clone
    // below rebuilds it.
    console.warn("[clone] mirror listing failed; treating as a cache miss:", err);
  }

  if (wantsCache) {
    for (const candidate of mirrorsForHost(listings, host, desiredBase)) {
      const verdict = await assessCachedMirror(candidate);
      if (!verdict.hit) {
        console.warn(`[clone] cache miss for ${host}: ${verdict.reason}`);
        continue;
      }
      return cacheOutcome(candidate, {
        host,
        desiredBase,
        notes,
        warnings: verdict.warnings,
        lookupMs: Date.now() - cacheLookupStart,
        totalMs: Date.now() - startedAt,
      });
    }
  }

  // Validate before slug allocation or any other work. clone-core repeats this
  // before every request and redirect hop; this early gate keeps the API's
  // failure deterministic and avoids even beginning a clone for an SSRF target.
  //
  // Deliberately AFTER the cache check: this gate exists to stop us FETCHING a
  // forbidden address, and a cache hit fetches nothing at all — it is a file
  // read of a mirror that only exists because an earlier request passed this
  // same gate. It also costs a DNS round trip, which is most of a cache hit's
  // budget.
  try {
    await assertSafeRemoteUrl(target.url);
  } catch (err) {
    return fail(classifyCloneError(err, target.host));
  }

  // ---- slug -----------------------------------------------------------------
  let decision: SlugDecision;
  try {
    decision = await resolveSlug(desiredBase, host, callerSlug.length > 0, listings);
  } catch (err) {
    console.warn("[clone] slug resolution failed:", err);
    return fail(COPY.unknown(host));
  }
  const slug = decision.slug;
  if (decision.note) notes.push(decision.note);

  // ---- clone + persist, deduped per slug ------------------------------------
  // Attach BEFORE the lock: if withSlugLock hands us somebody else's in-flight
  // clone, that clone's stages still reach this request.
  const unsubscribeStages = subscribeStages(slug, emit);
  // Claimed for the whole clone so a different host arriving mid-flight cannot
  // pick the same slug and be handed this clone's result by withSlugLock.
  const releaseClaim = claimSlug(slug, host);
  try {
    const result = await withSlugLock(slug, async () => {
      // Inside the slug lock so two double-clicked identical requests share
      // one slot as well as one clone.
      const release = await acquireCloneSlot(QUEUE_WAIT_MS);
      try {
        // Assembled as a plain object rather than inline so `onStage` — which
        // clone-core.d.mts does not (yet) declare, and which is not this
        // agent's file to edit — is not an excess-property error. The runtime
        // contract is the one that matters here, same as `mode`/`signal`.
        const cloneOpts = {
          slug,
          mode: "remote",
          signal: AbortSignal.timeout(CLONE_TIMEOUT_MS),
          measurePdpMax: LIVE_PDP_LIMIT,
          measurePdpConcurrency: LIVE_PDP_CONCURRENCY,
          measurePdpBudgetMs: LIVE_PDP_BUDGET_MS,
          /** The single source of the stage truth: real phase boundaries out of
           *  the clone engine, never a timer. Broadcast rather than handed
           *  straight to `emit`, so a coalesced sibling request sees them too. */
          onStage: (event: StageEvent) => broadcastStage(slug, event),
        };
        const cloned = await cloneStorefront(
          target.url,
          cloneOpts as unknown as Parameters<typeof cloneStorefront>[1],
        );

        const config = cloned.config as unknown as SiteConfig;
        const report = (cloned.report ?? {}) as unknown as CloneReport;
        const warnings = [...(report.warnings ?? [])];
        const timings = [...(report.timings ?? [])];

        const sourceHost = bareHost(report.sourceHost ?? config?.provenance?.sourceHost ?? host);
        const finalHost = (() => {
          try {
            return bareHost(report.finalUrl ? new URL(report.finalUrl).hostname : sourceHost);
          } catch {
            return sourceHost;
          }
        })();
        const identityMismatch = !redirectPreservesSiteIdentity(host, finalHost);
        const productCount = report.productCount ?? config?.catalogue?.products?.length ?? 0;
        const degraded = Boolean(report.degraded) || identityMismatch;
        if (identityMismatch) {
          warnings.push(
            `${host} redirected to a different site, ${finalHost}. ` +
              "Review the destination before presenting this mirror as the original store.",
          );
        }

        // A clone that "succeeded" without a slug on the config has nothing for
        // /mirror/<slug> to resolve, so it is a failure however cheerful the
        // report looks. Catch it here, inside the lock, before anything is
        // persisted or narrated as done.
        const configSlug = typeof config?.slug === "string" ? config.slug.trim() : "";
        if (!configSlug) {
          throw new MalformedResultError("clone produced no slug");
        }

        const persistStart = Date.now();
        // createdAt/updatedAt are deliberately NOT passed: the store owns them,
        // and createdAt has to survive a re-clone ("cloned 3 days ago").
        // sourceUrl is what the merchant actually pasted, not the origin.
        const meta = {
          sourceUrl: pastedUrl,
          degraded,
          productCount,
        };
        await putRuntimeSite(config, meta);

        const mockFile = buildMockFile(
          cloned.mockJson as unknown as MockOrdersFile | undefined,
          slug,
          sourceHost,
          warnings,
        );
        await writeMockOrdersFile(mockFile, slug, warnings);
        timings.push({ label: "persist", ms: Date.now() - persistStart });

        return {
          brandName: config?.brandName ?? report.brandName ?? sourceHost,
          locale: config?.locale,
          products: (config?.catalogue?.products ?? []).slice(0, 8).map((product) => ({
            title: product.title,
            pricePaise: product.pricePaise,
          })),
          sourceHost,
          requestedHost: host,
          finalHost,
          identityMismatch,
          requiresConfirmation: identityMismatch,
          productCount,
          degraded,
          // The capture's own timestamp, read back from the config the store
          // just accepted rather than from Date.now(): the two agree today and
          // the config is the thing a later cache hit will report.
          capturedAt: config.provenance.capturedAt,
          warnings,
          timings,
          coreNote: report.note,
        };
      } finally {
        release();
      }
    });

    if (result.coreNote) notes.push(result.coreNote);
    const timings = [...result.timings, { label: "total", ms: Date.now() - startedAt }];

    // Last gate: ok:true is a promise that /mirror/<slug> resolves, so it is
    // never made without a slug. resolveSlug cannot return an empty one today
    // (slugify falls back to "site"); this catches it if that ever changes.
    if (!slug) {
      console.warn("[clone] refusing ok:true with no slug");
      return fail(COPY.malformed(host));
    }
    const mirrorPath = `/mirror/${slug}`;

    return {
      status: 200,
      body: {
        ok: true,
        slug,
        mirrorPath,
        brandName: result.brandName,
        locale: result.locale,
        products: result.products,
        sourceHost: result.sourceHost,
        requestedHost: result.requestedHost,
        finalHost: result.finalHost,
        identityMismatch: result.identityMismatch,
        requiresConfirmation: result.requiresConfirmation,
        productCount: result.productCount,
        degraded: result.degraded,
        recloned: decision.recloned,
        // --- explicit slug provenance, so nothing has to be inferred ---------
        /** The slug this request asked for before collision handling. */
        requestedSlug: decision.requestedSlug,
        /** True when the mirror landed on a DIFFERENT slug than requested
         *  (base taken by another host, or reserved): boat-lifestyle.com ->
         *  "boat-lifestyle-2". `recloned` says a mirror already existed at the
         *  slug we settled on; `suffixed` says we had to move. */
        suffixed: decision.suffixed,
        /** False on this path by construction: every 200 below this point ran
         *  the full cloneStorefront() pipeline inside the slug lock. The one
         *  place it is true is cacheOutcome(). */
        alreadyMirrored: false,
        /** How this response was produced. "clone" = bytes fetched just now;
         *  "cache" = an existing mirror was reused (cacheOutcome). A consumer
         *  branches on this rather than inferring from timings, and a MISSING
         *  `source` means "clone" for any consumer written before this field
         *  existed. */
        source: "clone" satisfies MirrorSource,
        /** ISO date the served bytes were captured — now, on this path.
         *  Present on both paths so the caller reads one field either way. */
        capturedAt: result.capturedAt,
        ageMs: 0,
        stale: false,
        ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
        warnings: result.warnings,
        timings,
      },
    };
  } catch (err) {
    if (err instanceof QueueTimeoutError) return fail(COPY.busy());
    if (err instanceof MalformedResultError) {
      console.warn(`[clone] malformed result for ${target.url}:`, err);
      return fail(COPY.malformed(host));
    }
    console.warn(`[clone] failed for ${target.url}:`, err);
    return fail(classifyCloneError(err, host));
  } finally {
    releaseClaim();
    unsubscribeStages();
  }
}

/**
 * The 200 for a reused mirror, in the SAME shape a fresh clone returns.
 *
 * Identical field-for-field on purpose: a consumer must not need two parsers,
 * and the honest differences are carried by `source`, `alreadyMirrored`,
 * `capturedAt`, `ageMs` and `stale` rather than by a field being absent.
 *
 * `identityMismatch` is RE-DERIVED from the requested host rather than copied
 * from the capture, so a store that redirects across domains still asks for
 * confirmation on a cache hit — moxiebeauty.com serving a mirror of
 * moxielash.com is exactly as much of a claim now as it was when it was
 * captured.
 */
function cacheOutcome(
  listing: SiteListing,
  ctx: {
    host: string;
    desiredBase: string;
    notes: string[];
    warnings: string[];
    lookupMs: number;
    totalMs: number;
  },
): Outcome {
  const config = listing.config;
  const slug = config.slug;
  const sourceHost = bareHost(config.provenance.sourceHost);
  const identityMismatch = !redirectPreservesSiteIdentity(ctx.host, sourceHost);
  const { capturedAt, ageMs, stale } = captureAge(listing);

  const notes = [...ctx.notes];
  const warnings = [...ctx.warnings];
  if (identityMismatch) {
    warnings.push(
      `${ctx.host} redirected to a different site, ${sourceHost}. ` +
        "Review the destination before presenting this mirror as the original store.",
    );
  }
  notes.push(
    stale
      ? `Reusing the mirror at /mirror/${slug}, captured ${capturedAt}. ` +
          "Ask for a refresh if you need today's storefront."
      : `Reusing the mirror we already have at /mirror/${slug}, captured ${capturedAt}.`,
  );

  return {
    status: 200,
    body: {
      ok: true,
      slug,
      mirrorPath: `/mirror/${slug}`,
      brandName: config.brandName,
      locale: config.locale,
      products: config.catalogue.products.slice(0, 8).map((product) => ({
        title: product.title,
        pricePaise: product.pricePaise,
      })),
      sourceHost,
      requestedHost: ctx.host,
      // The capture's own final host: there was no redirect to follow this
      // time, so the host it landed on then is the host these bytes are of.
      finalHost: sourceHost,
      identityMismatch,
      requiresConfirmation: identityMismatch,
      productCount: listing.meta?.productCount ?? config.catalogue.products.length,
      degraded: listing.meta?.degraded ?? false,
      // Nothing was re-captured, so nothing was refreshed in place.
      recloned: false,
      requestedSlug: ctx.desiredBase,
      suffixed: slug !== ctx.desiredBase,
      alreadyMirrored: true,
      source: "cache" satisfies MirrorSource,
      capturedAt,
      ageMs,
      stale,
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
      warnings,
      // Two labels only, and both are real measurements of this request: the
      // assessment (store read + existence probes) and the wall clock. No
      // clone phases are reported, because none ran.
      timings: [
        { label: "cache_lookup", ms: ctx.lookupMs },
        { label: "total", ms: ctx.totalMs },
      ],
    },
  };
}

function fail(f: Failure): Outcome {
  return {
    status: f.status,
    body: { ok: false, error: f.error, code: f.code },
  };
}
