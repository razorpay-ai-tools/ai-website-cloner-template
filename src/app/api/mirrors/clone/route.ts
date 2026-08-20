import { NextResponse } from "next/server";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SiteConfig } from "@/mirrors/schema";
import {
  RESERVED_SLUGS,
  putRuntimeSite,
  withSlugLock,
} from "@/mirrors/runtime-store";
import { listAllSites } from "@/mirrors/lookup";
// Shared clone engine. Plain .mjs (installed Node is 22.x — no TS type
// stripping) and reached by relative path because it lives outside src/:
// this file sits at src/app/api/mirrors/clone/, so five ".." land on the
// repo root. Types come from the hand-written clone-core.d.mts beside it.
import {
  cloneStorefront,
  defaultSlugForHost,
  normaliseTargetUrl,
} from "../../../../../scripts/lib/clone-core.mjs";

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

const MOCK_MIRRORS_DIR =
  process.env.MOCK_API_MIRRORS_DIR
    ? path.resolve(process.cwd(), process.env.MOCK_API_MIRRORS_DIR)
    : path.join(process.cwd(), ".runtime", "mock-api", "mirrors");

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

function bareHost(host: string) {
  return String(host).toLowerCase().replace(/^www\./, "");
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

async function resolveSlug(
  desiredBase: string,
  sourceHost: string,
  explicit: boolean,
): Promise<SlugDecision> {
  const taken = new Map<string, string>(); // slug -> owning source host
  try {
    for (const entry of await listAllSites()) {
      taken.set(entry.config.slug, bareHost(entry.config.provenance?.sourceHost ?? ""));
    }
  } catch {
    // A missing/corrupt runtime file must not block a first clone; the store
    // rebuilds it. Worst case we fall through to the reserved-slug check.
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

    const owner = taken.get(candidate);
    if (owner === undefined) {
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
    if (owner === host || explicit) {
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
  let body: { url?: unknown; slug?: unknown };
  try {
    body = ((await request.json()) ?? {}) as { url?: unknown; slug?: unknown };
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

  // ---- slug -----------------------------------------------------------------
  /** A slug the caller named explicitly; "" when it left the choice to us.
   *  Distinct from SlugDecision.requestedSlug, which is the slugified base we
   *  actually asked the store for. */
  const callerSlug = typeof body.slug === "string" ? body.slug.trim() : "";
  const desiredBase = callerSlug
    ? slugify(callerSlug)
    : slugify(String(defaultSlugForHost(target.host) ?? host));

  let decision: SlugDecision;
  try {
    decision = await resolveSlug(desiredBase, host, callerSlug.length > 0);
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
        const productCount = report.productCount ?? config?.catalogue?.products?.length ?? 0;
        const degraded = Boolean(report.degraded);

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
          sourceHost,
          productCount,
          degraded,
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
        sourceHost: result.sourceHost,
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
        /** Always false today: this route ALWAYS performs a fresh capture —
         *  every 200 above ran the full cloneStorefront() pipeline inside the
         *  slug lock, and there is no cache-hit path that skips it. Emitted
         *  explicitly (rather than omitted) so a narrator can state "we just
         *  captured this" from a field instead of from an assumption. If a
         *  reuse path is ever added, set this true there and nowhere else. */
        alreadyMirrored: false,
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
    unsubscribeStages();
  }
}

function fail(f: Failure): Outcome {
  return {
    status: f.status,
    body: { ok: false, error: f.error, code: f.code },
  };
}
