#!/usr/bin/env node
/**
 * clone-site.mjs — fast-clone pipeline (CLI front end).
 *
 *   node scripts/clone-site.mjs <url> [--slug x] [--dry-run]
 *
 * Turns a live storefront into a Magic Mirror in one run:
 *   1. src/mirrors/<slug>/config.ts        (SiteConfig module)
 *   2. src/mirrors/registry.ts             (idempotent import + entry append)
 *   3. public/sites/<slug>/                (logo, favicon, hero, product images)
 *   4. <MOCK_API_DIR>/mirrors/<slug>.json  (mock checkout orders + branding)
 *
 * All extraction lives in scripts/lib/clone-core.mjs, shared with the runtime
 * clone API route. This file owns only what a CLI should own: argv, paths, file
 * writes, and the report. It is the PERMANENT / grandfathered-site path — the
 * one that commits `.ts` files into the repo. The API route never writes .ts;
 * it keeps configs in the runtime store instead.
 *
 * Zero npm dependencies: global fetch + regex parsing only.
 * --dry-run performs the full fetch + extraction and prints every would-be
 * output without writing a single byte.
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
  slugify,
  camelIdent,
  CloneError,
} from "./lib/clone-core.mjs";

// ---------------------------------------------------------------------------
// Paths — CLI-only. The core never derives a path from import.meta.url.
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIRRORS_SRC_DIR = path.join(REPO_ROOT, "src", "mirrors");
const REGISTRY_PATH = path.join(MIRRORS_SRC_DIR, "registry.ts");
const PUBLIC_SITES_DIR = path.join(REPO_ROOT, "public", "sites");
// The checkout mock serves the mirror's fake orders and /v2/preferences
// branding. Local development may point this at a checkout runtime through the
// environment; otherwise keep generated state inside this repository. Never
// fall back to macOS-protected folders such as Desktop or Documents.
const MOCK_API_MIRRORS_DIR = process.env.MOCK_API_MIRRORS_DIR
  ? path.resolve(REPO_ROOT, process.env.MOCK_API_MIRRORS_DIR)
  : path.join(REPO_ROOT, ".runtime", "mock-api", "mirrors");

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function log(msg) {
  console.log(msg);
}

function parseArgs(argv) {
  const args = { url: undefined, slug: undefined, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--slug") args.slug = argv[++i];
    else if (a.startsWith("--slug=")) args.slug = a.slice("--slug=".length);
    else if (!a.startsWith("-") && !args.url) args.url = a;
    else {
      console.error(`Unknown argument: ${a}`);
      process.exit(1);
    }
  }
  if (!args.url) {
    console.error("Usage: node scripts/clone-site.mjs <url> [--slug x] [--dry-run]");
    process.exit(1);
  }
  let target;
  try {
    target = normaliseTargetUrl(args.url);
  } catch (err) {
    console.error(`FATAL: ${err.message}`);
    process.exit(1);
  }
  if (target.reduced) {
    log(`Link:     ${target.input}`);
    log(`          → cloning the storefront at its root, ${target.origin}`);
  }
  args.url = target.url;
  args.target = target;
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

function guardBoatSlug(slug, dryRun, { announce = true } = {}) {
  if (slug !== "boat-lifestyle") return;
  if (!dryRun) {
    console.error(
      "REFUSED: slug \"boat-lifestyle\" is grandfathered with legacy order ids " +
      "(order_MIRRORBOAT001..008) and must not be regenerated. " +
      "Use --slug to pick a different slug, or run with --dry-run to inspect.",
    );
    process.exit(1);
  }
  if (announce) log("NOTE: slug boat-lifestyle is grandfathered — dry-run only; write mode refuses this slug.");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const t0 = performance.now();
  const args = parseArgs(process.argv.slice(2));

  // Guard before spending a fetch. The core re-derives the slug from the final
  // (post-redirect) URL, so re-check the real slug before anything is written.
  guardBoatSlug(args.slug ? slugify(args.slug) : defaultSlugForHost(args.target.host), args.dryRun);

  // The core does every fetch + all extraction. In write mode it hands the
  // asset manifest back mid-flight so downloads land before the config is
  // built and a failed asset can fall back to its remote URL.
  let downloadDir = null;          // set by the onAssets callback, in write mode only
  let assetResults = new Map();
  let result;
  try {
    result = await cloneStorefront(args.url, {
      slug: args.slug,
      mode: "download",
      ...(args.dryRun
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
    // Anything that isn't an upstream failure is a bug — let the outer handler
    // print the stack instead of blaming the storefront.
    if (!(err instanceof CloneError)) throw err;
    console.error(`FATAL: could not fetch ${args.url}: ${err.message || err}`);
    console.error("Nothing was written.");
    process.exit(1);
  }

  const { config, mockJson, assetManifest, localSvgs, report } = result;
  const { slug, platform, degraded, finalUrl, extraction } = report;
  const branding = mockJson.branding;
  const siteAssetDir = downloadDir ?? path.join(PUBLIC_SITES_DIR, slug);
  const timings = [...report.timings];

  // A redirect can land on a different host than the one argv named, so re-check
  // the slug the writes would actually use (the note was printed pre-flight).
  guardBoatSlug(slug, args.dryRun, { announce: false });

  log(`URL:      ${finalUrl}`);
  log(`Slug:     ${slug}${args.dryRun ? "  (dry-run: nothing will be written)" : ""}`);
  log(`HTML:     ${(report.htmlBytes / 1024).toFixed(0)} KB`);
  log(`Platform: ${platform}`);
  for (const w of report.warnings) log(w);

  // ---- config.ts source ----------------------------------------------------
  // Every scraped string reaches the generated module through JSON.stringify,
  // which is the escaping: the config is emitted as a JSON object literal, never
  // interpolated into a template literal, so a merchant title containing a
  // backtick, `${`, `*/` or `</script>` cannot break out of the source. The one
  // interpolation is finalUrl inside a `//` comment, and a WHATWG URL can never
  // contain a newline to escape it.
  const configTs =
    `// Generated by scripts/clone-site.mjs on ${new Date().toISOString().slice(0, 10)} from ${finalUrl}\n` +
    `import type { SiteConfig } from "../schema";\n\n` +
    `const config: SiteConfig = ${JSON.stringify(config, null, 2)};\n\n` +
    `export default config;\n`;

  // ---- write / dry-run -----------------------------------------------------
  const configPath = path.join(MIRRORS_SRC_DIR, slug, "config.ts");
  const mockPath = path.join(MOCK_API_MIRRORS_DIR, `${slug}.json`);
  let registryResult;
  let newSiteDir = false;

  const timed = async (label, fn) => {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      timings.push({ label, ms: Math.round(performance.now() - start) });
    }
  };

  if (args.dryRun) {
    registryResult = await timed("registry (dry-run)", () => appendToRegistry(slug, true));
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
  const totalMs = Math.round(performance.now() - t0);
  log("");
  log("=== Extraction ===");
  log(`Brand name:   ${config.brandName}  (og:site_name/title: "${extraction.brandFullName}")`);
  log(`Logo:         ${extraction.logoUrl ?? "none (wordmark fallback)"}  [${config.header.logoWidth}x${config.header.logoHeight}]`);
  log(`Favicon:      ${extraction.faviconUrl ?? "none"}`);
  log(`Branding:     ${branding ? `"${branding.name}" · ${branding.logoUrl}` : "omitted (no favicon/logo candidate)"}  -> mock /v2/preferences`);
  log(`Font:         ${extraction.sourceFont ?? "unknown"} -> ${extraction.renderFont}`);
  log(`Primary:      ${extraction.primaryColor}  (${extraction.primarySource})`);
  log(`Surface:      ${extraction.surface}`);
  log(`Announcement: "${config.announcement.text}"  (${extraction.announcementSource})`);
  log(`Nav (${config.header.nav.length}):     ${config.header.nav.map((n) => n.label).join(" | ")}  (${extraction.navSource})`);
  log(`Hero:         ${extraction.heroSrc ?? "none"}  aspect ${extraction.heroAspect.join("x")}`);
  log(`Degraded:     ${degraded}`);
  log("");
  log(`=== Products (${report.productCount} of ${report.rawProductCount} extracted) ===`);
  for (const p of config.catalogue.products) {
    const mrp = p.mrpPaise ? `  MRP ₹${(p.mrpPaise / 100).toLocaleString("en-IN")}` : "";
    log(`  ${p.orderId}  ₹${(p.pricePaise / 100).toLocaleString("en-IN")}${mrp}  ★${p.rating}  ${p.title.slice(0, 60)}`);
  }
  log("");
  log("=== Outputs ===");
  if (args.dryRun) {
    log(`[dry-run] would write: ${configPath}`);
    log(`[dry-run] would write: ${mockPath}`);
    log(`[dry-run] would download ${Object.keys(assetManifest).length} assets -> ${siteAssetDir}/`);
    for (const [rel, src] of Object.entries(assetManifest)) log(`    ${rel}  <-  ${src.slice(0, 110)}`);
    for (const rel of Object.keys(localSvgs)) log(`    ${rel}  <-  (generated gradient SVG)`);
    if (registryResult.ok && registryResult.skipped) log(`[dry-run] registry: entry for "${slug}" already present — would skip`);
    else if (registryResult.ok) log(`[dry-run] registry: would append\n    ${registryResult.importLine}\n    ${registryResult.entryLine}`);
    else log(`[dry-run] registry: WOULD FAIL — ${registryResult.error}`);
    log("");
    log("=== config.ts preview (first 40 lines) ===");
    log(configTs.split("\n").slice(0, 40).join("\n"));
    log("  ...");
  } else {
    const okCount = [...assetResults.values()].filter((r) => r.ok).length;
    const failed = [...assetResults.entries()].filter(([, r]) => !r.ok);
    log(`wrote ${configPath}`);
    log(`wrote ${mockPath}`);
    log(`assets: ${okCount} ok, ${failed.length} failed -> ${siteAssetDir}/`);
    for (const [rel, r] of failed) log(`    FAILED ${rel}: ${r.error} (config falls back to remote URL)`);
    if (registryResult.ok && registryResult.skipped) log(`registry: "${slug}" already registered — skipped`);
    else if (registryResult.ok) log(`registry: appended import + entry to src/mirrors/registry.ts`);
    else log(`registry: FAILED — ${registryResult.error}`);
  }
  log("");
  log("=== Timings ===");
  for (const t of timings) log(`  ${t.label.padEnd(20)} ${String(t.ms).padStart(6)} ms`);
  log(`  ${"TOTAL".padEnd(20)} ${String(totalMs).padStart(6)} ms`);
  log("");
  log(`Summary: platform=${platform} degraded=${degraded} products=${report.productCount} branding=${branding ? "included" : "omitted"}` +
    (args.dryRun ? " (dry-run, nothing written)" : ` assets=${[...assetResults.values()].filter((r) => r.ok).length}/${assetResults.size}`));
  if (!args.dryRun) {
    if (newSiteDir) log("Reminder: restart the cloner dev server — a new site dir changed registry imports.");
    log("Reminder: mock API picks up mirrors/<slug>.json automatically (hot loader).");
  }
  if (!args.dryRun && registryResult && !registryResult.ok) process.exit(1);
}

main().catch((err) => {
  console.error(`FATAL: ${err?.stack || err}`);
  process.exit(1);
});
