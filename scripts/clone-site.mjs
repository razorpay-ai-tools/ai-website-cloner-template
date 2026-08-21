#!/usr/bin/env node
/**
 * clone-site.mjs — fast-clone pipeline (CLI front end).
 *
 *   node scripts/clone-site.mjs <url> [<url> ...] [options]
 *
 *     --slug x         explicit slug; only legal with a single url
 *     --runtime        store the config in the runtime store instead of
 *                      src/mirrors/<slug>/config.ts + registry.ts
 *     --concurrency n  clones in flight at once for a multi-url run (default 2)
 *     --dry-run        full fetch + extraction, zero bytes written
 *
 * Turns a live storefront into a Magic Mirror in one run. WHERE the config
 * lands is the one thing the mode changes:
 *
 *   default (registry mode)          --runtime (pre-warm mode)
 *   src/mirrors/<slug>/config.ts     <MIRROR_DATA_DIR>/mirrors.json
 *   src/mirrors/registry.ts          (untouched)
 *   → costs a dev-server recompile   → costs nothing; no restart, no git noise
 *
 * Both modes write the same public/sites/<slug>/ assets and the same
 * <MOCK_API_DIR>/mirrors/<slug>.json mock orders + branding.
 *
 * Registry mode is still the DEFAULT because the curated static mirrors depend
 * on it: an entry in registry.ts is hand-tunable, wins every lookup, and gets
 * committed. Pre-warm mode is for populating a dozen well-known brands so they
 * are instant in a demo, which is exactly the case where a dozen recompiles is
 * the wrong price.
 *
 * A multi-url run shares ONE headless Chromium across every brand (see
 * openMeasureBrowser) — the launch is paid once instead of 2N times.
 *
 * All extraction lives in scripts/lib/clone-core.mjs, shared with the runtime
 * clone API route. This file owns only what a CLI should own: argv, paths, file
 * writes, and the report.
 *
 * Zero npm dependencies: global fetch + regex parsing only.
 */

import { mkdir, readFile, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

import {
  cloneStorefront,
  normaliseTargetUrl,
  defaultSlugForHost,
  downloadAssets,
  openMeasureBrowser,
  slugify,
  camelIdent,
  CloneError,
  MEASURE_BUDGET_MS,
  MEASURE_PDP_BUDGET_MS,
} from "./lib/clone-core.mjs";
import { resolveSafeMirrorsDir } from "./lib/runtime-paths.mjs";
import {
  putRuntimeSiteFile,
  reservedSlugs,
  runtimeDataFile,
} from "./lib/runtime-store-file.mjs";

// ---------------------------------------------------------------------------
// Paths — CLI-only. The core never derives a path from import.meta.url.
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIRRORS_SRC_DIR = path.join(REPO_ROOT, "src", "mirrors");
const REGISTRY_PATH = path.join(MIRRORS_SRC_DIR, "registry.ts");
const PUBLIC_SITES_DIR = path.join(REPO_ROOT, "public", "sites");

/**
 * Load the repo's .env files the way `next dev` does, because the CLI and the
 * dev server MUST agree on MOCK_API_MIRRORS_DIR.
 *
 * MEASURED REGRESSION, not a precaution: .env.local here sets
 * MOCK_API_MIRRORS_DIR to the checkout runtime the mock on :8000 actually reads,
 * but a plain `node scripts/clone-site.mjs` never loaded it, so every CLI clone
 * silently wrote its orders to the repo-local `.runtime/mock-api/mirrors/`
 * fallback — where nothing reads them. That is how `mamaearth.json` and
 * `moxiebeauty.json` ended up in a directory of their own while the dev server's
 * 39 siblings sat elsewhere: a mirror that renders and then cannot check out.
 *
 * Next's precedence, kept: .env.local overrides .env, and a variable already
 * exported in the shell overrides both (which is what process.loadEnvFile does).
 */
function loadRepoEnv() {
  for (const file of [".env.local", ".env"]) {
    try {
      process.loadEnvFile(path.join(REPO_ROOT, file));
    } catch (err) {
      // A missing .env file is the normal case, not a problem. Anything else
      // (unreadable, malformed) is worth saying out loud, because the symptom
      // otherwise is mock orders written to the wrong directory.
      if (err?.code !== "ENOENT") {
        console.warn(`WARNING: could not read ${file}: ${err?.message ?? err}`);
      }
    }
  }
}

loadRepoEnv();

// The checkout mock serves the mirror's fake orders and /v2/preferences
// branding. Local development may point this at a checkout runtime through the
// environment; otherwise keep generated state inside this repository. Never
// fall back to macOS-protected folders such as Desktop or Documents.
const LOCAL_MOCK_API_MIRRORS_DIR = path.join(REPO_ROOT, ".runtime", "mock-api", "mirrors");
const MOCK_API_MIRRORS_DIR = resolveSafeMirrorsDir({
  configuredDir: process.env.MOCK_API_MIRRORS_DIR,
  baseDir: REPO_ROOT,
  fallbackDir: LOCAL_MOCK_API_MIRRORS_DIR,
  onUnsafe: ({ configuredDir, fallbackDir }) => {
    console.warn(
      `WARNING: refusing macOS-protected mirror directory "${configuredDir}"; ` +
      `using "${fallbackDir}" instead.`,
    );
  },
});

/**
 * Clones in flight at once for a multi-url run.
 *
 * 2, not 8. Each clone opens up to nine Chromium pages of its own (one homepage
 * plus MEASURE_PDP_CONCURRENCY product pages), so concurrency is really a page
 * multiplier. MEASURED on this machine: one clone of mamaearth.in already runs
 * at ~300% CPU with both measure stages overlapping, so a second clone fills the
 * machine and a third only stretches every clone's own wall clock — the measure
 * stages are latency-bound, and a page that waits longer for its hydrate window
 * measures the same facts more slowly, not more facts.
 */
const DEFAULT_PREWARM_CONCURRENCY = 2;
/** Above this, per-brand wall clock degrades faster than throughput improves. */
const MAX_PREWARM_CONCURRENCY = 4;

/**
 * How much of the measure budgets a concurrent clone gets: all of them, times
 * the number of clones sharing the machine.
 *
 * MEASURED, and the reason this exists at all: the first three-brand pre-warm
 * run at concurrency 2 lost EVERY PDP measurement on two of the three brands
 * ("pdp measure budget of 12000ms exceeded"). MEASURE_PDP_BUDGET_MS was
 * calibrated against one clone on an idle machine, and two clones put 18 pages
 * through Chromium instead of 9 — so the pass was not too slow, its cap was
 * measured under different conditions. A cap that silently converts throughput
 * into a worse mirror is the one thing a pre-warm run must not do, so the cap
 * scales with the crowd it is sharing the machine with. At concurrency 1 this
 * multiplies by 1 and the constants are untouched.
 */
const budgetFor = (baseMs, concurrency) => baseMs * concurrency;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function log(msg) {
  console.log(msg);
}

/** A refusal that is this CLI's own policy rather than an upstream failure, so
 *  one bad slug in a pre-warm run fails that brand instead of the whole run. */
class RefusedError extends Error {
  constructor(message) {
    super(message);
    this.name = "RefusedError";
  }
}

function usage() {
  console.error(
    "Usage: node scripts/clone-site.mjs <url> [<url> ...] " +
      "[--slug x] [--runtime] [--concurrency n] [--dry-run]",
  );
}

function parseArgs(argv) {
  const args = {
    urls: [],
    slug: undefined,
    dryRun: false,
    runtime: false,
    concurrency: DEFAULT_PREWARM_CONCURRENCY,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--runtime") args.runtime = true;
    else if (a === "--slug") args.slug = argv[++i];
    else if (a.startsWith("--slug=")) args.slug = a.slice("--slug=".length);
    else if (a === "--concurrency") args.concurrency = Number(argv[++i]);
    else if (a.startsWith("--concurrency=")) args.concurrency = Number(a.slice("--concurrency=".length));
    else if (!a.startsWith("-")) args.urls.push(a);
    else {
      console.error(`Unknown argument: ${a}`);
      process.exit(1);
    }
  }
  if (args.urls.length === 0) {
    usage();
    process.exit(1);
  }
  if (args.slug && args.urls.length > 1) {
    console.error(
      `FATAL: --slug names one mirror but ${args.urls.length} urls were given. ` +
        `Drop --slug (each host gets its own default slug) or clone them one at a time.`,
    );
    process.exit(1);
  }
  if (!Number.isInteger(args.concurrency) || args.concurrency < 1 ||
      args.concurrency > MAX_PREWARM_CONCURRENCY) {
    console.error(
      `FATAL: --concurrency must be an integer 1..${MAX_PREWARM_CONCURRENCY} ` +
        `(each clone already drives up to 9 browser pages).`,
    );
    process.exit(1);
  }

  // Normalise every url up front so a typo in the twelfth brand fails before
  // the first fetch rather than eleven clones later.
  const targets = [];
  const seen = new Set();
  for (const raw of args.urls) {
    let target;
    try {
      target = normaliseTargetUrl(raw);
    } catch (err) {
      console.error(`FATAL: ${err.message}`);
      process.exit(1);
    }
    if (seen.has(target.url)) {
      log(`Skipping duplicate: ${raw} → ${target.url}`);
      continue;
    }
    seen.add(target.url);
    if (target.reduced) {
      log(`Link:     ${target.input}`);
      log(`          → cloning the storefront at its root, ${target.origin}`);
    }
    targets.push(target);
  }
  args.targets = targets;
  return args;
}

// ---------------------------------------------------------------------------
// Registry append (idempotent, tolerant of formatting)
// ---------------------------------------------------------------------------

async function appendToRegistry(slug, dryRun) {
  const ident = camelIdent(slug);
  const importLine = `import ${ident} from "./${slug}/config";`;
  let src;
  try {
    src = await readFile(REGISTRY_PATH, "utf8");
  } catch {
    return {
      ok: false,
      error:
        `src/mirrors/registry.ts not found. Create it (export const MIRRORS = { ... }) and add:\n` +
        `  ${importLine}\n  "${slug}": ${ident},`,
    };
  }
  if (src.includes(`"./${slug}/config"`) || src.includes(`'./${slug}/config'`) ||
      new RegExp(`["']${slug}["']\\s*:`).test(src)) {
    return { ok: true, skipped: true };
  }
  let next = src;
  // 1. import: after marker comment if present, else after last import
  if (next.includes("// clone-site:imports")) {
    next = next.replace("// clone-site:imports", `// clone-site:imports\n${importLine}`);
  } else {
    const imports = [...next.matchAll(/^import .*$/gm)];
    if (imports.length > 0) {
      const last = imports[imports.length - 1];
      const at = last.index + last[0].length;
      next = next.slice(0, at) + `\n${importLine}` + next.slice(at);
    } else {
      next = `${importLine}\n${next}`;
    }
  }
  // 2. entry: after marker if present, else right after `export const MIRRORS ... {`
  const entryLine = `  "${slug}": ${ident},`;
  if (next.includes("// clone-site:entries")) {
    next = next.replace("// clone-site:entries", `// clone-site:entries\n${entryLine}`);
  } else {
    const m = next.match(/export\s+const\s+MIRRORS[^={]*=\s*\{/);
    if (!m) {
      return {
        ok: false,
        error:
          `Could not find "export const MIRRORS = {" in src/mirrors/registry.ts. ` +
          `Add manually:\n  ${importLine}\n  "${slug}": ${ident},`,
      };
    }
    const at = m.index + m[0].length;
    next = next.slice(0, at) + `\n${entryLine}` + next.slice(at);
  }
  if (!dryRun) await writeFile(REGISTRY_PATH, next);
  return { ok: true, appended: true, importLine, entryLine };
}

// ---------------------------------------------------------------------------
// boAt guard — the slug carries grandfathered order ids that live in committed
// config + mock JSON. Refuse in write mode, allow inspection in dry-run.
// ---------------------------------------------------------------------------

function guardBoatSlug(slug, dryRun, out, { announce = true } = {}) {
  if (slug !== "boat-lifestyle") return;
  if (!dryRun) {
    throw new RefusedError(
      "slug \"boat-lifestyle\" is grandfathered with legacy order ids " +
      "(order_MIRRORBOAT001..008) and must not be regenerated. " +
      "Use --slug to pick a different slug, or run with --dry-run to inspect.",
    );
  }
  if (announce) {
    out("NOTE: slug boat-lifestyle is grandfathered — dry-run only; write mode refuses this slug.");
  }
}

// ---------------------------------------------------------------------------
// One clone
// ---------------------------------------------------------------------------

/**
 * Clone one storefront and write it.
 *
 * Output goes through `out` into a per-clone buffer rather than straight to the
 * console: a concurrent pre-warm run would otherwise interleave two brands'
 * reports line by line and neither would be readable.
 *
 * @param {object} target      normaliseTargetUrl() result
 * @param {object} ctx
 *   slug        explicit slug, single-url runs only
 *   dryRun      write nothing
 *   runtime     store the config in mirrors.json instead of registry.ts
 *   lease       the SHARED browser lease; owned and closed by main()
 *   reserved    slugs the static registry owns (runtime mode refuses them)
 *   verbose     print the full extraction/products report (single-url runs)
 *   concurrency how many clones share the machine, for the measure budgets
 * @returns {Promise<object>} one row for the summary table
 */
async function cloneOne(target, ctx) {
  const { slug: slugOverride, dryRun, runtime, lease, reserved, verbose, concurrency } = ctx;
  const lines = [];
  const out = (msg) => lines.push(msg);
  const startedAt = performance.now();

  // Guard before spending a fetch. The core re-derives the slug from the final
  // (post-redirect) URL, so re-check the real slug before anything is written.
  guardBoatSlug(slugOverride ? slugify(slugOverride) : defaultSlugForHost(target.host), dryRun, out);

  // The core does every fetch + all extraction. In write mode it hands the
  // asset manifest back mid-flight so downloads land before the config is
  // built and a failed asset can fall back to its remote URL.
  let downloadDir = null;          // set by the onAssets callback, in write mode only
  let assetResults = new Map();
  let result;
  try {
    result = await cloneStorefront(target.url, {
      slug: slugOverride,
      mode: "download",
      // The shared Chromium. main() opened it and main() closes it — the core
      // only borrows it, and never closes a lease it did not open.
      browser: lease,
      // See budgetFor: the caps were measured on an idle machine, so a
      // concurrent run has to widen them or it silently drops measurements.
      measureBudgetMs: budgetFor(MEASURE_BUDGET_MS, concurrency),
      measurePdpBudgetMs: budgetFor(MEASURE_PDP_BUDGET_MS, concurrency),
      ...(dryRun
        ? {}
        : {
            onAssets: async ({ assetManifest, localSvgs, slug }) => {
              const siteAssetDir = path.join(PUBLIC_SITES_DIR, slug);
              downloadDir = siteAssetDir;
              assetResults = await downloadAssets(assetManifest, siteAssetDir);
              for (const [rel, svg] of Object.entries(localSvgs)) {
                const dest = path.join(siteAssetDir, rel);
                await mkdir(path.dirname(dest), { recursive: true });
                await writeFile(dest, svg);
                assetResults.set(rel, { ok: true, bytes: svg.length, generated: true });
              }
              return assetResults;
            },
          }),
    });
  } catch (err) {
    // Anything that isn't an upstream failure is a bug — let the caller print
    // the stack instead of blaming the storefront.
    if (!(err instanceof CloneError)) throw err;
    out(`FATAL: could not fetch ${target.url}: ${err.message || err}`);
    out("Nothing was written.");
    return { target, lines, ok: false, error: err.message || String(err), wallMs: Math.round(performance.now() - startedAt) };
  }

  const { config, mockJson, assetManifest, localSvgs, report } = result;
  const { slug, platform, degraded, finalUrl, extraction } = report;
  const branding = mockJson.branding;
  const siteAssetDir = downloadDir ?? path.join(PUBLIC_SITES_DIR, slug);
  const timings = [...report.timings];

  // A redirect can land on a different host than the one argv named, so re-check
  // the slug the writes would actually use (the note was printed pre-flight).
  guardBoatSlug(slug, dryRun, out, { announce: false });

  out(`URL:      ${finalUrl}`);
  out(`Slug:     ${slug}${dryRun ? "  (dry-run: nothing will be written)" : ""}${runtime ? "  [runtime store]" : ""}`);
  out(`HTML:     ${(report.htmlBytes / 1024).toFixed(0)} KB`);
  out(`Platform: ${platform}`);
  for (const w of report.warnings) out(w);

  // ---- config.ts source ----------------------------------------------------
  // Every scraped string reaches the generated module through JSON.stringify,
  // which is the escaping: the config is emitted as a JSON object literal, never
  // interpolated into a template literal, so a merchant title containing a
  // backtick, `${`, `*/` or `</script>` cannot break out of the source. The one
  // interpolation is finalUrl inside a `//` comment, and a WHATWG URL can never
  // contain a newline to escape it. Runtime mode stores the same object as JSON
  // and needs none of this.
  const configTs = runtime
    ? null
    : `// Generated by scripts/clone-site.mjs on ${new Date().toISOString().slice(0, 10)} from ${finalUrl}\n` +
      `import type { SiteConfig } from "../schema";\n\n` +
      `const config: SiteConfig = ${JSON.stringify(config, null, 2)};\n\n` +
      `export default config;\n`;

  // ---- write / dry-run -----------------------------------------------------
  const configPath = path.join(MIRRORS_SRC_DIR, slug, "config.ts");
  const mockPath = path.join(MOCK_API_MIRRORS_DIR, `${slug}.json`);
  const storePath = runtimeDataFile();
  let registryResult;
  let storeResult;
  let newSiteDir = false;

  const timed = async (label, fn) => {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      timings.push({ label, ms: Math.round(performance.now() - start) });
    }
  };

  if (runtime && reserved.has(slug)) {
    throw new RefusedError(
      `"${slug}" is a statically registered mirror, and the static registry wins every ` +
        `lookup — a --runtime clone under that slug would be written and never read. ` +
        `Clone it without --runtime, or pass --slug <something-else>.`,
    );
  }

  if (dryRun) {
    if (runtime) storeResult = { ok: true, planned: true };
    else registryResult = await timed("registry (dry-run)", () => appendToRegistry(slug, true));
  } else if (runtime) {
    await timed("write files", async () => {
      // No src/ write and no registry mutation: that is the whole point of this
      // mode. The mock orders and the downloaded assets are unchanged, because
      // the checkout mock and /sites/<slug> do not care where the config lives.
      await mkdir(MOCK_API_MIRRORS_DIR, { recursive: true });
      await writeFile(mockPath, JSON.stringify(mockJson, null, 2) + "\n");
      storeResult = await putRuntimeSiteFile({
        config,
        sourceUrl: finalUrl,
        // Carried through verbatim. A faster storage path must not be able to
        // claim a clone is complete when the report says it degraded.
        degraded,
        productCount: report.productCount,
        reserved,
      });
      storeResult.ok = true;
    });
  } else {
    await timed("write files", async () => {
      try {
        await access(path.join(MIRRORS_SRC_DIR, slug));
      } catch {
        newSiteDir = true;
      }
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, configTs);
      await mkdir(MOCK_API_MIRRORS_DIR, { recursive: true });
      await writeFile(mockPath, JSON.stringify(mockJson, null, 2) + "\n");
      registryResult = await appendToRegistry(slug, false);
    });
  }

  // ---- report --------------------------------------------------------------
  const totalMs = Math.round(performance.now() - startedAt);
  const okCount = [...assetResults.values()].filter((r) => r.ok).length;
  const failed = [...assetResults.entries()].filter(([, r]) => !r.ok);

  if (verbose) {
    out("");
    out("=== Extraction ===");
    out(`Brand name:   ${config.brandName}  (og:site_name/title: "${extraction.brandFullName}")`);
    out(`Logo:         ${extraction.logoUrl ?? "none (wordmark fallback)"}  [${config.header.logoWidth}x${config.header.logoHeight}]`);
    out(`Favicon:      ${extraction.faviconUrl ?? "none"}`);
    out(`Branding:     ${branding ? `"${branding.name}" · ${branding.logoUrl}` : "omitted (no favicon/logo candidate)"}  -> mock /v2/preferences`);
    out(`Font:         ${extraction.sourceFont ?? "unknown"} -> ${extraction.renderFont}`);
    out(`Primary:      ${extraction.primaryColor}  (${extraction.primarySource})`);
    out(`Surface:      ${extraction.surface}`);
    out(`Announcement: "${config.announcement.text}"  (${extraction.announcementSource})`);
    out(`Nav (${config.header.nav.length}):     ${config.header.nav.map((n) => n.label).join(" | ")}  (${extraction.navSource})`);
    out(`Hero:         ${extraction.heroSrc ?? "none"}  aspect ${extraction.heroAspect.join("x")}`);
    out(`Degraded:     ${degraded}`);
    out("");
    out(`=== Products (${report.productCount} of ${report.rawProductCount} extracted) ===`);
    for (const p of config.catalogue.products) {
      const mrp = p.mrpPaise ? `  MRP ₹${(p.mrpPaise / 100).toLocaleString("en-IN")}` : "";
      out(`  ${p.orderId}  ₹${(p.pricePaise / 100).toLocaleString("en-IN")}${mrp}  ★${p.rating}  ${p.title.slice(0, 60)}`);
    }
    out("");
    out("=== Outputs ===");
  }

  if (dryRun) {
    if (runtime) out(`[dry-run] would store config for "${slug}" in: ${storePath}`);
    else out(`[dry-run] would write: ${configPath}`);
    out(`[dry-run] would write: ${mockPath}`);
    out(`[dry-run] would download ${Object.keys(assetManifest).length} assets -> ${siteAssetDir}/`);
    if (verbose) {
      for (const [rel, src] of Object.entries(assetManifest)) out(`    ${rel}  <-  ${src.slice(0, 110)}`);
      for (const rel of Object.keys(localSvgs)) out(`    ${rel}  <-  (generated gradient SVG)`);
    }
    if (runtime) out(`[dry-run] registry: untouched (--runtime)`);
    else if (registryResult.ok && registryResult.skipped) out(`[dry-run] registry: entry for "${slug}" already present — would skip`);
    else if (registryResult.ok) out(`[dry-run] registry: would append\n    ${registryResult.importLine}\n    ${registryResult.entryLine}`);
    else out(`[dry-run] registry: WOULD FAIL — ${registryResult.error}`);
    if (verbose && configTs) {
      out("");
      out("=== config.ts preview (first 40 lines) ===");
      out(configTs.split("\n").slice(0, 40).join("\n"));
      out("  ...");
    }
  } else {
    if (runtime) {
      out(`stored ${slug} in ${storeResult.file}  (${storeResult.replaced ? "replaced" : "new"}, ${storeResult.total} runtime mirrors)`);
    } else {
      out(`wrote ${configPath}`);
    }
    out(`wrote ${mockPath}`);
    out(`assets: ${okCount} ok, ${failed.length} failed -> ${siteAssetDir}/`);
    for (const [rel, r] of failed) out(`    FAILED ${rel}: ${r.error} (config falls back to remote URL)`);
    if (runtime) out(`registry: untouched (--runtime) — no dev-server recompile`);
    else if (registryResult.ok && registryResult.skipped) out(`registry: "${slug}" already registered — skipped`);
    else if (registryResult.ok) out(`registry: appended import + entry to src/mirrors/registry.ts`);
    else out(`registry: FAILED — ${registryResult.error}`);
  }

  if (verbose) {
    out("");
    out("=== Timings ===");
    for (const t of timings) out(`  ${t.label.padEnd(20)} ${String(t.ms).padStart(6)} ms`);
    out(`  ${"TOTAL".padEnd(20)} ${String(totalMs).padStart(6)} ms`);
    out("");
  }
  // pdpsMeasured is in the summary, not only in a warning, because a run that
  // measured no product page produced a MEASURABLY thinner mirror and that has
  // to be visible next to the wall clock it bought.
  const pdpsMeasured = extraction.measuredPdps?.measured ?? 0;
  out(`Summary: platform=${platform} degraded=${degraded} products=${report.productCount} ` +
    `pdps=${pdpsMeasured}/${report.productCount} branding=${branding ? "included" : "omitted"}` +
    (dryRun ? " (dry-run, nothing written)" : ` assets=${okCount}/${assetResults.size}`) +
    ` wall=${(totalMs / 1000).toFixed(1)}s`);
  if (!dryRun) {
    if (runtime) {
      out("Reminder: no dev-server restart needed — the runtime store is read with fs, outside the module graph.");
    } else if (newSiteDir) {
      out("Reminder: restart the cloner dev server — a new site dir changed registry imports.");
    }
    out("Reminder: mock API picks up mirrors/<slug>.json automatically (hot loader).");
  }

  return {
    target,
    lines,
    ok: !(registryResult && !registryResult.ok),
    slug,
    platform,
    degraded,
    productCount: report.productCount,
    pdpsMeasured,
    assetsOk: okCount,
    assetsFailed: failed.length,
    wallMs: totalMs,
    timings,
    registryError: registryResult && !registryResult.ok ? registryResult.error : undefined,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const runStartedAt = performance.now();
  const args = parseArgs(process.argv.slice(2));
  const multi = args.targets.length > 1;

  const reserved = args.runtime ? await reservedSlugs(REGISTRY_PATH) : new Set();
  if (args.runtime) {
    log(`Store:    ${runtimeDataFile()}  (registry.ts untouched)`);
  }
  log(`Mock:     ${MOCK_API_MIRRORS_DIR}`);
  if (multi) {
    log(`Pre-warm: ${args.targets.length} storefronts, ${args.concurrency} at a time, one shared browser`);
    log("");
  }

  // ONE browser for the whole run, opened here and closed in the finally below.
  // Every clone borrows it; none of them may close it. That single-owner rule is
  // the only thing standing between a failed pre-warm and a machine full of
  // orphaned headless Chromium processes.
  const lease = openMeasureBrowser();
  // Start the launch before the first fetch. MEASURED in fresh processes against
  // mamaearth.in (4 paired runs): eager, the launch reports 2.9-3.5s but always
  // completes BEFORE the 3.4-5.7s homepage fetch, so it never delays anything;
  // lazy, it is only 280-490ms but lands entirely after the HTML. Net on the
  // critical path the two are a wash — within this network's noise floor — so
  // this is not the win it looks like for ONE clone. It is a real win for a
  // pre-warm run, where the launch is paid once for the whole run instead of
  // once per brand.
  lease.prewarm();

  const effectiveConcurrency = Math.min(args.concurrency, args.targets.length);
  const results = [];
  try {
    let next = 0;
    const worker = async () => {
      while (next < args.targets.length) {
        const target = args.targets[next++];
        try {
          const row = await cloneOne(target, {
            slug: args.slug,
            dryRun: args.dryRun,
            runtime: args.runtime,
            lease,
            reserved,
            concurrency: effectiveConcurrency,
            // A single-url run keeps the full report it has always printed. A
            // pre-warm run over a dozen brands would drown in it.
            verbose: !multi,
          });
          results.push(row);
        } catch (err) {
          if (!(err instanceof RefusedError)) throw err;
          results.push({
            target,
            ok: false,
            error: err.message,
            lines: [`REFUSED: ${err.message}`],
            wallMs: 0,
          });
        }
      }
    };
    await Promise.all(Array.from({ length: effectiveConcurrency }, worker));
  } finally {
    // Every path, including a throw out of a worker: the lease's one owner
    // closes it here or the process leaves a headless Chromium behind.
    await lease.close();
  }

  // Report in argv order, not completion order — a pre-warm run's output should
  // match the list the operator typed.
  const byUrl = new Map(results.map((r) => [r.target.url, r]));
  for (const target of args.targets) {
    const row = byUrl.get(target.url);
    if (!row) continue;
    if (multi) log(`--- ${target.host} ---`);
    for (const line of row.lines) log(line);
    if (multi) log("");
  }

  if (multi) {
    const totalMs = Math.round(performance.now() - runStartedAt);
    const sumMs = results.reduce((a, r) => a + (r.wallMs ?? 0), 0);
    log("=== Pre-warm summary ===");
    log(`  ${"host".padEnd(28)} ${"slug".padEnd(24)} ${"wall".padStart(7)}  prod  pdps  assets  degraded`);
    for (const target of args.targets) {
      const row = byUrl.get(target.url);
      if (!row) continue;
      if (!row.ok && !row.slug) {
        log(`  ${target.host.padEnd(28)} ${"—".padEnd(24)} ${"FAILED".padStart(7)}  ${row.error?.slice(0, 60) ?? ""}`);
        continue;
      }
      log(
        `  ${target.host.padEnd(28)} ${row.slug.padEnd(24)} ` +
          `${`${(row.wallMs / 1000).toFixed(1)}s`.padStart(7)}  ` +
          `${String(row.productCount).padStart(4)}  ` +
          `${String(row.pdpsMeasured).padStart(4)}  ` +
          `${`${row.assetsOk}/${row.assetsOk + row.assetsFailed}`.padStart(6)}  ${row.degraded}`,
      );
    }
    log(`  ${"TOTAL".padEnd(28)} ${"".padEnd(24)} ${`${(totalMs / 1000).toFixed(1)}s`.padStart(7)}` +
      `   (sum of per-brand wall clock ${(sumMs / 1000).toFixed(1)}s — the difference is the overlap)`);
    log("");
  }

  const failures = results.filter((r) => !r.ok);
  if (failures.length) {
    console.error(
      `${failures.length} of ${args.targets.length} clone(s) failed: ` +
        failures.map((r) => r.target.host).join(", "),
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`FATAL: ${err?.stack || err}`);
  process.exit(1);
});
