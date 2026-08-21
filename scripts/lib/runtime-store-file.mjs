import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * runtime-store-file — the CLI's writer for src/mirrors/runtime-store.ts's
 * document.
 *
 * WHY THIS EXISTS AND IS NOT AN IMPORT. runtime-store.ts is the owner of this
 * file format and its API (`putRuntimeSite`) is exactly the function this module
 * duplicates. It cannot be called from here: it is TypeScript, it opens with
 * `import "server-only"` (a hard throw outside a React Server Component), it
 * resolves `@/razorpay-magic/brand` through a tsconfig path alias, and it
 * imports registry.ts — i.e. three separate reasons a plain `node scripts/*.mjs`
 * process cannot load it. So this is a deliberate, narrow second writer of ONE
 * document, and it keeps to the parts of that module's contract that are load
 * bearing rather than reimplementing its validation:
 *
 *   - the same location (MIRROR_DATA_DIR, else ~/.magic-mirror/runtime),
 *     filename and `{ version: 1, sites, meta }` shape;
 *   - the same tmp-sibling + rename(2) write, so a reader doing readFileSync
 *     can never see a torn document;
 *   - the same read-modify-write of the WHOLE file, so writing one brand cannot
 *     drop another;
 *   - the same `createdAt` survival across a re-clone;
 *   - the same refusal to write a slug the static registry owns
 *     (ReservedSlugError there, `reserved` here).
 *
 * What it deliberately does NOT do is re-validate the SiteConfig. runtime-store
 * normalises whatever it reads back off disk (normaliseStoreFile drops any
 * entry that does not coerce), so a config that would have been rejected is
 * dropped at read time by the owner of the format rather than silently
 * half-accepted by two different validators that could disagree.
 *
 * It DOES honour runtime-store's write chain, within this process: a pre-warm
 * run clones several brands at once and MEASURED on the first three-brand run,
 * two of them finished inside the same 100ms, so two read-modify-write cycles
 * genuinely overlap and last-write-wins would have dropped one brand.
 *
 * What it cannot honour is that chain ACROSS processes. A pre-warm run and a
 * merchant clicking "clone" on the running dev server in the same second are
 * two writers of one whole-file document, and one can still lose. Pre-warming is
 * an operator action on a demo machine, so the cure — real file locking — is not
 * worth its weight; the failure mode is a missing brand that a re-run fixes,
 * never a corrupt file (rename(2) guarantees that much).
 */

/** Mirrors runtime-store.ts's SLUG_PATTERN exactly: this is a route segment and
 *  a mock-api filename stem at once, so it must survive both. */
const SLUG_PATTERN = /^[a-z0-9-]{1,60}$/;

/** Mirrors runtime-store.ts::runtimeDataDir(). Read on every call rather than
 *  captured, so a test can point one invocation somewhere else. */
export function runtimeDataDir() {
  const configured = process.env.MIRROR_DATA_DIR?.trim();
  return configured ? configured : path.join(os.homedir(), ".magic-mirror", "runtime");
}

/** Mirrors runtime-store.ts::runtimeDataFile(). */
export function runtimeDataFile() {
  return path.join(runtimeDataDir(), "mirrors.json");
}

/**
 * The slugs the STATIC registry owns, read out of registry.ts.
 *
 * Derived from the file rather than hardcoded, for the same reason
 * runtime-store derives RESERVED_SLUGS from the MIRRORS object: a literal list
 * rots the moment someone registers another static mirror, and the failure mode
 * is a runtime clone that is written, never read, and never complained about.
 * Parsing is safe here because this script is also the only thing that WRITES
 * that block (see appendToRegistry in clone-site.mjs), so its shape is ours.
 */
export async function reservedSlugs(registryPath) {
  let src;
  try {
    src = await readFile(registryPath, "utf8");
  } catch {
    // No registry file is not this module's problem to diagnose — the caller
    // reports it. An empty reserved set is the safe answer: the store itself
    // re-checks on read and drops a shadowing entry.
    return new Set();
  }
  const open = /export\s+const\s+MIRRORS[^={]*=\s*\{/.exec(src);
  if (!open) return new Set();
  const body = src.slice(open.index + open[0].length);
  // The entries block ends at the closing brace of the object literal, which is
  // the first `}` at the start of a line (the generated entries are indented).
  const end = /^\}/m.exec(body);
  const entries = end ? body.slice(0, end.index) : body;
  return new Set([...entries.matchAll(/["']([a-z0-9-]+)["']\s*:/g)].map((m) => m[1]));
}

function emptyStore() {
  return { version: 1, sites: {}, meta: {} };
}

async function readStoreFile(file) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return emptyStore(); // first clone creates it
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // Refuse rather than clobber. runtime-store tolerates an unreadable file by
    // serving an empty store, but a WRITER that did the same would delete every
    // pre-warmed brand on one bad byte.
    throw new Error(`${file} is not valid JSON (${err.message}); refusing to overwrite it`);
  }
  const sites = parsed && typeof parsed.sites === "object" && parsed.sites ? parsed.sites : {};
  const meta = parsed && typeof parsed.meta === "object" && parsed.meta ? parsed.meta : {};
  return { version: 1, sites, meta };
}

/** tmp sibling + rename(2), exactly as runtime-store::writeStore. The tmp file
 *  must be a sibling: rename is only atomic within one filesystem. */
async function writeStoreFile(file, data) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.mirrors.json.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Tail of this process's mutation chain, mirroring runtime-store::mutate.
 *
 * Every read-modify-write links onto it, so two clones finishing together
 * cannot interleave a read of the old document with a write of the new one and
 * drop each other's brand. The chain must survive a failed link, hence the
 * swallowing `then` — the failing caller still gets the real rejection.
 */
let writeChain = Promise.resolve();

function serialise(work) {
  const run = writeChain.then(work);
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Store (or replace) one runtime site.
 *
 * @param {object} args
 *   config        the SiteConfig to store; its own `slug` is the key
 *   sourceUrl     the URL that was cloned (runtime-store's meta.sourceUrl)
 *   degraded      the clone report's degraded flag — carried through verbatim,
 *                 because a fast path that quietly claimed "complete" is the
 *                 one thing this mode must not do
 *   productCount  report.productCount
 *   file          override the document path (tests)
 *   reserved      slugs the static registry owns; a match is refused
 * @returns {Promise<{file: string, slug: string, replaced: boolean, total: number}>}
 */
export async function putRuntimeSiteFile({
  config,
  sourceUrl,
  degraded,
  productCount,
  file = runtimeDataFile(),
  reserved = new Set(),
}) {
  const slug = String(config?.slug ?? "");
  if (!SLUG_PATTERN.test(slug)) {
    throw new Error(`slug "${slug}" must match ${SLUG_PATTERN} to be routable`);
  }
  if (reserved.has(slug)) {
    throw new Error(
      `"${slug}" is a statically registered mirror; a runtime clone under that slug ` +
        `would be written and then never read (the static registry wins every lookup). ` +
        `Pick another --slug, or clone it into the registry instead of --runtime.`,
    );
  }

  // Read AND write inside one link of the chain: splitting them is precisely
  // the window where a sibling clone's brand disappears.
  return serialise(async () => {
    const store = await readStoreFile(file);
    const now = new Date().toISOString();
    const prior = store.meta[slug];
    const replaced = Object.prototype.hasOwnProperty.call(store.sites, slug);

    store.sites[slug] = config;
    store.meta[slug] = {
      sourceUrl: String(sourceUrl ?? "").slice(0, 2048),
      // First-capture time survives every re-clone, so the demo can still say
      // "cloned 3 days ago" after a refresh.
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
      degraded: degraded === true,
      productCount: Number.isInteger(productCount)
        ? productCount
        : (config?.catalogue?.products?.length ?? 0),
    };

    await writeStoreFile(file, store);
    return { file, slug, replaced, total: Object.keys(store.sites).length };
  });
}

/** Remove one runtime site. Used by the CLI's own cleanup path, so a throwaway
 *  pre-warm slug can be undone without hand-editing JSON. */
export async function deleteRuntimeSiteFile(slug, { file = runtimeDataFile() } = {}) {
  if (!SLUG_PATTERN.test(slug)) return false;
  return serialise(async () => {
    const store = await readStoreFile(file);
    if (!Object.prototype.hasOwnProperty.call(store.sites, slug)) return false;
    delete store.sites[slug];
    delete store.meta[slug];
    await writeStoreFile(file, store);
    return true;
  });
}
