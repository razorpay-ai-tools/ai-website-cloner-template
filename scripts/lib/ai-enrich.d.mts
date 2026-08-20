/**
 * Hand-written declarations for ai-enrich.mjs.
 *
 * The implementation is plain .mjs (the installed Node is v22 — no TS
 * type-stripping) and lives outside tsconfig's `include`, so TypeScript callers
 * (src/app/api/mirrors/clone/route.ts) would otherwise see `any`.
 *
 * This is the contract the orchestrator codes against: it assembles an
 * AiCandidates bundle from the deterministic extraction, calls
 * enrichExtraction(), and decides whether to apply the returned AiPatch.
 *
 * Keep this file in sync by hand when the module's exported API changes.
 */

// ---------------------------------------------------------------------------
// Input: the evidence bundle
// ---------------------------------------------------------------------------

export interface AiColorCandidate {
  /** The CSS custom-property or rule name it came from, e.g. "--jdgm-primary-color".
   *  Load-bearing: the model uses the name to recognise third-party review /
   *  search app variables and reject them as the brand colour. */
  name: string;
  /** "#rrggbb", "#rgb", "rgb()" or "rgba()". Values that cannot be normalised to
   *  a hex are shown to the model but can never be chosen. */
  value: string;
  /** Optional provenance for logging, e.g. "inline-css" | "stylesheet" | "theme-json". */
  source?: string;
}

export interface AiHeroCandidate {
  /** EXACTLY the string the caller would put in an <img src>. Whatever comes back
   *  from the model is matched character-for-character against these. */
  src: string;
  width?: number;
  height?: number;
  alt?: string;
  /** class attribute of a nearby ancestor, e.g. "hero banner slideshow__slide" —
   *  the strongest signal for "this is the hero". */
  ancestorClass?: string;
}

export interface AiNavCandidate {
  label: string;
  href?: string;
  /** 0 for top-level nav items, 1+ for items inside a dropdown/mega-menu. */
  depth?: number;
}

/**
 * Pre-filtered evidence assembled by the caller. NEVER include raw HTML: only
 * the whitelisted keys below are serialised, and each list is capped and
 * string-truncated by sanitiseCandidates() before the request is built.
 *
 * Recommended caller-side pre-filtering (before the module's own caps apply):
 *   - brandNameCandidates: og:site_name, <title>, application-name, hostname label
 *   - colorCandidates:     CSS vars + theme colours, deduped by value
 *   - heroCandidates:      <img> in the top of the document, width >= 600 or unknown,
 *                          logos/icons/badges already removed
 *   - navCandidates:       header/nav anchors in document order, depth annotated
 *   - productTitles:       a few catalogue titles, as brand-voice context only
 *   - announcementCandidates: the announcement-bar text nodes actually found
 */
export interface AiCandidates {
  /** Storefront hostname, e.g. "www.chumbak.com". Also used to ground brandName. */
  host: string;
  /** "shopify" | "woocommerce" | "ldjson" | "og-only" | "unknown". */
  platform: string;
  /** Max 6, each <= 120 chars. */
  brandNameCandidates: string[];
  /** Max 24. */
  colorCandidates: AiColorCandidate[];
  /** Max 12. */
  heroCandidates: AiHeroCandidate[];
  /** Max 30. */
  navCandidates: AiNavCandidate[];
  /** Max 6, brand-voice context only — never returned in the patch. */
  productTitles?: string[];
  /** Max 4. If empty, `announcement` can never appear in the patch. */
  announcementCandidates?: string[];
}

// ---------------------------------------------------------------------------
// Output: the patch
// ---------------------------------------------------------------------------

/**
 * High-confidence overrides only. Every optional field is absent unless it
 * passed validation; the caller applies whichever fields are present.
 * `confidence` and `rationale` are always present on a patch that was returned
 * with `applied: true`.
 */
export interface AiPatch {
  /** <= 32 chars, and provably a shortening of a supplied candidate / the host. */
  brandName?: string;
  /** Normalised "#rrggbb", guaranteed to be one of colorCandidates[].value
   *  (or snapped to the nearest one within a tiny distance). */
  primaryColor?: string;
  /** Byte-identical to one of heroCandidates[].src. Never a model-authored URL. */
  heroSrc?: string;
  /** 2..8 labels, each byte-identical to a supplied navCandidates[].label
   *  (canonical casing taken from the candidate), deduped, in model order. */
  navLabels?: string[];
  /** <= 60 chars, grounded in announcementCandidates. */
  announcement?: string;
  /** Model's own 0..1 confidence for the patch as a whole, clamped. Defaults to
   *  0.5 when the model omitted it. Advisory only — validation already ran. */
  confidence: number;
  /** field name → one-line (<= 160 char) reason, for the clone report log.
   *  Keys are a subset of the patch's own field names; may be empty. */
  rationale: Record<string, string>;
}

export interface AiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface AiEnrichResult {
  /** True only when at least one field survived validation. */
  applied: boolean;
  /** Machine-greppable prefix + detail, safe to log verbatim (token redacted).
   *  Prefixes: "no-token" | "no-fetch" | "no-candidates" | "aborted" | "timeout"
   *  | "gateway-<status>" | "gateway-error" | "unparseable-json"
   *  | "empty-response" | "empty-patch" | "ok". */
  reason: string;
  /** `{}` whenever applied is false. */
  patch: AiPatch | Record<string, never>;
  usage?: AiUsage;
  /** Model id actually used, echoed from the response when it supplies one. */
  model?: string;
}

export interface AiEnrichOptions {
  /** The clone's overall budget signal. Honoured; an already-aborted signal
   *  short-circuits without a request. */
  signal?: AbortSignal;
  /** Per-call cap, default 8000ms. Non-finite/<=0 falls back to the default. */
  timeoutMs?: number;
  /** Injected fetch for tests; defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Injected env for tests; defaults to process.env. */
  env?: Record<string, string | undefined>;
}

/**
 * Optional model-in-the-loop pass over the judgment calls (brand name, brand
 * colour, hero image, nav, announcement).
 *
 * NEVER throws and NEVER blocks a clone: with no token configured it returns
 * `{ applied: false, reason: "no-token…", patch: {} }`, and the same for a
 * timeout, an abort, an HTTP error, prose instead of JSON, or a model value that
 * fails validation.
 */
export declare function enrichExtraction(
  candidates: AiCandidates,
  opts?: AiEnrichOptions,
): Promise<AiEnrichResult>;

// ---------------------------------------------------------------------------
// Config + helpers (exported for tests, diagnostics and reuse)
// ---------------------------------------------------------------------------

export declare const DEFAULT_BASE: string;
/** Cheap open-weight default; override with MAGIC_MIRROR_LLM_MODEL. */
export declare const DEFAULT_MODEL: string;
export declare const DEFAULT_TIMEOUT_MS: number;
export declare const CANDIDATE_LIMITS: Record<string, number>;

/** token: MAGIC_MIRROR_LLM_KEY ?? LITELLM_API_KEY ?? LLM_GATEWAY_TOKEN.
 *  base: MAGIC_MIRROR_LLM_BASE ?? DEFAULT_BASE. model: MAGIC_MIRROR_LLM_MODEL ?? DEFAULT_MODEL. */
export declare function readLlmConfig(env?: Record<string, string | undefined>): {
  token?: string;
  base: string;
  model: string;
  configured: boolean;
};

/** Remove the bearer token and secret-shaped substrings from a string. */
export declare function redact(text: unknown, token?: string): string;

/** Cap, truncate and whitelist an evidence bundle. Idempotent. */
export declare function sanitiseCandidates(input: unknown): AiCandidates &
  Required<Pick<AiCandidates, "productTitles" | "announcementCandidates">>;

/** The exact chat messages that would be sent. Useful to assert no HTML leaks. */
export declare function buildMessages(
  candidates: AiCandidates,
): Array<{ role: "system" | "user"; content: string }>;

/** "#abc" | "#aabbcc" | "rgb()" | "rgba()" → "#rrggbb", else undefined. */
export declare function normaliseHex(raw: unknown): string | undefined;

/** Pull the assistant text out of an OpenAI-shaped body, tolerating the
 *  content-parts array form. */
export declare function extractMessageText(data: unknown): string;

/** Tolerant JSON extraction: strips markdown fences and surrounding prose, then
 *  parses the first balanced top-level object. Never throws. */
export declare function parseModelJson(
  text: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string };

/** Validate a raw model object against its candidates. `dropped` holds
 *  "field (why)" strings for the report. */
export declare function validatePatch(
  raw: unknown,
  candidates: AiCandidates,
): { patch: AiPatch; dropped: string[] };
