#!/usr/bin/env node
/**
 * qa-mirror.mjs — CLI for the visual QA loop (replication engine, spec stage 4).
 *
 *   node scripts/qa-mirror.mjs <sourceUrl> <mirrorUrl> [options]
 *
 * Options
 *   --viewport WxH        repeatable. default: 1440x900 and 390x844
 *   --out DIR             write source/mirror/diff PNGs here (default: ./.qa-out)
 *   --label NAME          filename prefix for the PNGs
 *   --threshold N         pixelmatch colour threshold 0..1 (default 0.1)
 *   --grid RxC            diff aggregation grid (default 24x12)
 *   --hot N               cell mismatch fraction that counts as hot (default 0.08)
 *   --timeout MS          per-page budget (default 45000)
 *   --regions N           regions printed per viewport (default 5)
 *   --gate N              exit 1 if the worst viewport score < N (spec reference: 0.90)
 *   --no-block            do not block third-party analytics/chat requests
 *   --no-hide             do not hide consent/newsletter/chat overlays
 *   --no-mask             do not mask video/marquee regions
 *   --json                print the full machine-readable result instead of the table
 *
 * Exit codes: 0 ok · 1 gate failed · 2 bad usage / every viewport errored
 */

import path from 'node:path';
import process from 'node:process';
import { compareUrls } from './lib/visual-qa.mjs';

const USAGE = `usage: node scripts/qa-mirror.mjs <sourceUrl> <mirrorUrl> [--viewport 1440x900] [--out dir]
       [--label name] [--threshold 0.1] [--grid 24x12] [--hot 0.08] [--timeout 45000]
       [--regions 5] [--gate 0.90] [--no-block] [--no-hide] [--no-mask] [--json]`;

function parseArgs(argv) {
  const positional = [];
  const o = { viewports: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '-h': case '--help': o.help = true; break;
      case '--viewport': {
        const m = /^(\d+)x(\d+)$/.exec(next() || '');
        if (!m) return { error: '--viewport expects WxH, e.g. 1440x900' };
        o.viewports.push({ width: +m[1], height: +m[2] });
        break;
      }
      case '--out': o.outDir = next(); break;
      case '--label': o.label = next(); break;
      case '--threshold': o.threshold = Number(next()); break;
      case '--grid': {
        const m = /^(\d+)x(\d+)$/.exec(next() || '');
        if (!m) return { error: '--grid expects RxC, e.g. 24x12' };
        o.gridRows = +m[1]; o.gridCols = +m[2];
        break;
      }
      case '--hot': o.hotThreshold = Number(next()); break;
      case '--timeout': o.timeoutMs = Number(next()); break;
      case '--regions': o.printRegions = Number(next()); break;
      case '--gate': o.gate = Number(next()); break;
      case '--no-block': o.blockPatterns = false; break;
      case '--no-hide': o.hideSelectors = []; break;
      case '--no-mask': o.maskSelectors = []; break;
      case '--json': o.json = true; break;
      default:
        if (a.startsWith('-')) return { error: `unknown option ${a}` };
        positional.push(a);
    }
  }
  return { o, positional };
}

function pct(n) { return `${(n * 100).toFixed(1)}%`; }
function pad(s, n) { s = String(s); return s.length >= n ? s : s + ' '.repeat(n - s.length); }
function padL(s, n) { s = String(s); return s.length >= n ? s : ' '.repeat(n - s.length) + s; }

function verdict(score) {
  if (score >= 0.9) return 'PASS (mirror-grade)';
  if (score >= 0.75) return 'CLOSE';
  if (score >= 0.5) return 'WEAK';
  return 'STRUCTURALLY DIFFERENT';
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) { console.error(parsed.error); console.error(USAGE); process.exit(2); }
  const { o, positional } = parsed;
  if (o.help) { console.log(USAGE); process.exit(0); }
  if (positional.length < 2) { console.error(USAGE); process.exit(2); }

  const [sourceUrl, mirrorUrl] = positional;
  const outDir = path.resolve(o.outDir || '.qa-out');
  const printRegions = Number.isFinite(o.printRegions) ? o.printRegions : 5;

  // compareUrls() gets the measurement options only. The presentation flags
  // (--help/--json/--regions) and --gate stay here: the gate is this CLI's exit
  // code, and passing it down would make the library print-aware.
  const opts = { ...o, outDir, viewports: o.viewports.length ? o.viewports : undefined };
  delete opts.help; delete opts.json; delete opts.printRegions; delete opts.gate;
  // --no-block parses as `false`; the library wants "block nothing" as an empty list.
  if (opts.blockPatterns === false) opts.blockPatterns = [];
  if (Number.isFinite(o.gate)) opts.gateScore = o.gate;

  if (!o.json) {
    console.log(`\nvisual QA  source: ${sourceUrl}`);
    console.log(`           mirror: ${mirrorUrl}`);
    console.log(`           out:    ${outDir}\n`);
  }

  const result = await compareUrls(sourceUrl, mirrorUrl, opts);

  if (o.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const rows = result.perViewport;
    console.log(`${pad('viewport', 12)}${padL('score', 8)}${padL('mismatch', 10)}  ${pad('compared', 14)}${pad('heights src/mir', 18)}${pad('http', 10)}verdict`);
    console.log('-'.repeat(96));
    for (const v of rows) {
      if (v.error) {
        console.log(`${pad(v.viewportLabel, 12)}${padL('ERR', 8)}  ${v.error}`);
        continue;
      }
      console.log(
        pad(v.viewportLabel, 12) +
        padL(v.score.toFixed(4), 8) +
        padL(pct(1 - v.score), 10) + '  ' +
        pad(`${v.comparedWidth}x${v.comparedHeight}`, 14) +
        pad(`${v.pageHeights.source}/${v.pageHeights.mirror}`, 18) +
        pad(`${v.httpStatus?.source ?? '?'}/${v.httpStatus?.mirror ?? '?'}`, 10) +
        (v.usable === false ? 'UNUSABLE (error page)' : verdict(v.score))
      );
    }
    console.log('-'.repeat(96));
    console.log(`worst ${result.score.toFixed(4)} (${result.summary.worstViewport ?? 'n/a'})   mean ${result.summary.meanScore.toFixed(4)}   gate ${result.summary.gateScore} -> ${result.summary.passesGate ? 'PASS' : 'FAIL'}`);
    if (result.summary.viewportsUnusable) {
      console.log(`WARNING: ${result.summary.viewportsUnusable} viewport(s) hit an HTTP error page and were excluded from the score.`);
    }

    if (result.summary.bandRollup.length) {
      console.log('\nband rollup (all viewports, mismatched pixels / band pixels)');
      for (const b of result.summary.bandRollup) {
        console.log(`  ${pad(b.band, 8)}${padL(pct(b.mismatchFraction), 8)}   ${b.mismatchedPixels.toLocaleString()} px`);
      }
    }

    for (const v of result.perViewport) {
      if (v.error || !v.regions?.length) continue;
      console.log(`\ntop diff regions @ ${v.viewportLabel} (${v.regionCount} hot regions total)`);
      for (const r of v.regions.slice(0, printRegions)) {
        console.log(
          `  ${pad(r.band, 8)}${padL(pct(r.mismatchFraction), 7)} mismatched   ` +
          `box(${r.box.x},${r.box.y},${r.box.w},${r.box.h})   ${padL(r.mismatchedPixels.toLocaleString(), 10)} px` +
          (r.spans && r.spans.length > 1 ? `   spans ${r.spans.join('+')}` : '')
        );
      }
    }

    if (result.summary.caveats.length) {
      console.log('\ncaveats / treatment applied (read these before trusting the number)');
      for (const c of result.summary.caveats) console.log(`  - ${c}`);
    }

    console.log('\npngs');
    for (const v of result.perViewport) {
      if (v.diffPath) console.log(`  ${v.viewportLabel}  ${path.basename(v.sourcePath)} | ${path.basename(v.mirrorPath)} | ${path.basename(v.diffPath)}`);
    }
    console.log(`  in ${outDir}`);
    console.log(`\ndone in ${(result.summary.durationMs / 1000).toFixed(1)}s`);
  }

  if (result.summary.viewportsCompared === 0) process.exit(2);
  if (Number.isFinite(o.gate) && result.score < o.gate) process.exit(1);
  process.exit(0);
}

main().catch((err) => {
  console.error(`qa-mirror failed: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
});
