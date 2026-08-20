/**
 * interaction-sweep.mjs — drive the page and record what a static snapshot cannot see
 * (replication engine spec, stage 5b).
 *
 * WHY THIS EXISTS. Measured live on https://moxiebeauty.in at 1440x900:
 *     logo bounding box cx = 720 of 1440   -> logo is DEAD CENTRE
 *     header nav links   cx = -220         -> the WHOLE nav is off-canvas in a drawer
 *     search icon        cx = 1301         -> icons right
 * A DOM snapshot of that page records a nav no shopper can see, zero hover styling and zero
 * open-state geometry. Anything downstream that reads only the snapshot is structurally blind.
 * This module opens the drawer, hovers the nav, opens the cart, picks a variant — and records
 * the computed styles, boxes, DOM fragment and a screenshot of each state.
 *
 * Design rules (same discipline as clone-core.mjs / visual-qa.mjs):
 *  - NO console.* anywhere. Everything observed is returned in `states` / `warnings` / `timings`.
 *  - NO process.exit. NO fs writes. Callers decide what to persist.
 *  - Every state is failure-isolated: a state that throws or times out pushes a warning and the
 *    sweep continues. One dead cart drawer must never cost you the header measurements.
 *  - Triggers are found by ROLE + GEOMETRY (icon-ish clickable near a header edge), never by a
 *    theme's class names, and every click is VERIFIED by re-measuring geometry. "I clicked it"
 *    is not evidence; "the off-canvas nav moved from cx=-220 to cx=+150" is.
 *  - Consent banners and newsletter popups are dismissed FIRST, privacy-preservingly (decline /
 *    close only — never "accept"), and what was dismissed is recorded, because those overlays
 *    otherwise poison every screenshot and every computed style beneath them.
 *  - CSS animations/transitions are frozen before measuring so no mid-transition frame is read.
 *  - Hard per-state timeout, hard global budget, browser always closed in a finally.
 *
 * Deps: playwright only (v1.62.1, Chromium cached).
 */

import { chromium } from 'playwright';

/* ------------------------------------------------------------------ constants */

export const DEFAULT_VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

/** Per-state wall-clock cap. A state is worth at most this much of the budget. */
export const DEFAULT_STATE_TIMEOUT_MS = 9_000;

/** Computed properties recorded for every measured node. Deliberately explicit: the
 *  component-spec contract downstream must never have to guess a value. */
export const STYLE_PROPS = [
  'display', 'position', 'top', 'right', 'bottom', 'left', 'z-index', 'float',
  'width', 'height', 'max-width', 'min-height', 'box-sizing', 'overflow',
  'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'gap',
  'grid-template-columns', 'grid-template-rows', 'grid-auto-flow',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'font-family', 'font-size', 'font-weight', 'font-style', 'line-height',
  'letter-spacing', 'text-transform', 'text-align', 'text-decoration-line', 'white-space',
  'color', 'background-color', 'background-image', 'background-size', 'background-position',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
  'border-top-color', 'border-bottom-color', 'border-top-style', 'border-bottom-style',
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius',
  'border-bottom-right-radius',
  'box-shadow', 'opacity', 'visibility', 'transform', 'transition-property',
  'cursor', 'aspect-ratio', 'object-fit',
];

/** Canonical state list, in execution order. Desktop-only states are marked. */
export const HOME_STATES = [
  'rest', 'nav-hover', 'sticky-header', 'drawer-open', 'search-open', 'cart-open', 'account-open',
];
export const PDP_STATES = ['pdp-rest', 'pdp-variant-selected', 'pdp-accordion-open'];
export const MOBILE_STATES = ['mobile-rest', 'mobile-drawer-open'];
export const ALL_STATES = [...HOME_STATES, ...PDP_STATES, ...MOBILE_STATES];

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/126.0.0.0 Safari/537.36';

/** Freeze motion. Injected as an init script (survives navigation) and as a style tag. */
const FREEZE_CSS = `*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;
animation-iteration-count:1!important;transition-duration:0s!important;transition-delay:0s!important;
scroll-behavior:auto!important;caret-color:transparent!important}
video{visibility:hidden!important}`;

/* ------------------------------------------------------------------ tiny utils */

const nowMs = () => Date.now();

function clampText(s, n) {
  if (typeof s !== 'string') return '';
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/** Race a promise against a timer without leaking the timer. */
async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function errMsg(err) {
  return clampText(err && err.message ? err.message : String(err), 240);
}

/* ============================================================ in-page helpers */
/**
 * Installed into the page as `window.__sweep`. Must be fully self-contained: Playwright
 * serialises this function, so it cannot close over anything from module scope.
 */
function installSweepHelpers(cfg) {
  const PROPS = cfg.props;
  const PRICE_RE = /(?:₹|rs\.?|inr|\$|€|£)\s*\d[\d,]*(?:\.\d+)?/i;
  const MENU_RE = /menu|hamburger|burger|nav-?toggle|toggle-?nav|drawer|off-?canvas|sidebar|navigation/i;
  const CART_RE = /cart|bag|basket/i;
  const ACCOUNT_RE = /account|log-?in|login|sign-?in|signin|profile|user|customer/i;
  const SEARCH_RE = /search|magnif|find/i;
  const CLICKABLE = 'button,a,[role="button"],[role="link"],summary,label,input[type="checkbox"],[onclick],[data-action],svg';

  const vw = () => window.innerWidth;
  const vh = () => window.innerHeight;

  /**
   * "Can a shopper actually see this?" — checked up the ancestor chain, not just on the node.
   * opacity is NOT inherited by getComputedStyle, so a drawer parked at `opacity:0` reports
   * every child as opacity:1. Missing that counted 11 invisible mobile drawer links as visible.
   */
  function rendered(el) {
    if (!el || !el.getBoundingClientRect) return false;
    if (!el.getClientRects || el.getClientRects().length === 0) return false;
    let p = el;
    let hops = 0;
    while (p && p.nodeType === 1 && hops < 12) {
      const cs = getComputedStyle(p);
      if (cs.display === 'none') return false;
      if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
      if (parseFloat(cs.opacity || '1') < 0.02) return false;
      if (cs.clipPath && /inset\(\s*(100%|50%\s+50%)/.test(cs.clipPath)) return false;
      if (p.getAttribute && p.getAttribute('aria-hidden') === 'true') return false;
      if (p.hasAttribute && p.hasAttribute('inert')) return false;
      p = p.parentElement; hops += 1;
    }
    return true;
  }

  function box(el) {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10,
      w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10,
      cx: Math.round((r.x + r.width / 2) * 10) / 10,
      cy: Math.round((r.y + r.height / 2) * 10) / 10,
    };
  }

  /** Deterministic, re-queryable path. nth-of-type only — no theme class names. */
  function cssPath(el) {
    if (!el || el.nodeType !== 1) return null;
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 25) {
      const tag = node.tagName.toLowerCase();
      if (tag === 'html') { parts.unshift('html'); break; }
      const parent = node.parentElement;
      if (!parent) { parts.unshift(tag); break; }
      let i = 1;
      for (const sib of parent.children) {
        if (sib === node) break;
        if (sib.tagName === node.tagName) i += 1;
      }
      parts.unshift(`${tag}:nth-of-type(${i})`);
      node = parent;
    }
    return parts.join('>');
  }

  function byPath(path) {
    if (!path) return null;
    try { return document.querySelector(path); } catch { return null; }
  }

  function style(el) {
    const cs = getComputedStyle(el);
    const out = {};
    for (const p of PROPS) {
      const v = cs.getPropertyValue(p);
      if (v !== '' && v !== 'none' && v !== 'normal' && v !== 'auto') out[p] = v.trim();
      else if (p === 'display' || p === 'position' || p === 'font-family') out[p] = v.trim();
    }
    return out;
  }

  function textOf(el, n) {
    const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n)}…` : t;
  }

  function attrs(el) {
    const keep = ['id', 'role', 'aria-label', 'aria-expanded', 'aria-hidden', 'aria-controls',
      'aria-checked', 'aria-selected', 'href', 'type', 'name', 'alt', 'title', 'src', 'open',
      'data-index', 'checked', 'disabled', 'class'];
    const out = {};
    for (const k of keep) {
      if (el.hasAttribute && el.hasAttribute(k)) {
        const v = el.getAttribute(k) || '';
        out[k] = v.length > 160 ? `${v.slice(0, 160)}…` : v;
      }
    }
    return out;
  }

  function node(el, role) {
    return {
      path: cssPath(el),
      tag: el.tagName.toLowerCase(),
      role: role || null,
      attrs: attrs(el),
      text: textOf(el, 90),
      box: box(el),
      rendered: rendered(el),
      style: style(el),
    };
  }

  /** Measured subtree: the element plus a breadth-limited walk of its descendants. */
  function subtree(el, maxNodes, maxDepth) {
    const out = [];
    if (!el) return out;
    const queue = [[el, 0]];
    while (queue.length && out.length < maxNodes) {
      const [cur, depth] = queue.shift();
      if (!cur || cur.nodeType !== 1) continue;
      const tag = cur.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript') continue;
      out.push(node(cur));
      if (depth >= maxDepth) continue;
      for (const child of cur.children) queue.push([child, depth + 1]);
    }
    return out;
  }

  /** Trimmed DOM fragment: markup kept, executable/noisy content dropped. */
  function fragment(el, maxChars) {
    if (!el) return null;
    const clone = el.cloneNode(true);
    for (const bad of clone.querySelectorAll('script,noscript,style,template,iframe')) bad.remove();
    for (const n of clone.querySelectorAll('*')) {
      for (const a of Array.from(n.attributes || [])) {
        if (/^on/i.test(a.name)) n.removeAttribute(a.name);
        else if (a.value && a.value.length > 200) n.setAttribute(a.name, `${a.value.slice(0, 200)}…`);
      }
    }
    const html = clone.outerHTML.replace(/\s{2,}/g, ' ');
    return html.length > maxChars ? `${html.slice(0, maxChars)}…[truncated]` : html;
  }

  /* ---------------------------------------------------------------- structure */

  function logoEl(scope) {
    const root = scope || document;
    const cands = Array.from(root.querySelectorAll('a img,a svg,img,svg,a'));
    for (const el of cands) {
      const hay = `${el.getAttribute('alt') || ''} ${el.getAttribute('class') || ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''}`;
      if (/logo|brand|site-?name|wordmark/i.test(hay) && rendered(el)) return el;
    }
    for (const a of Array.from(root.querySelectorAll('a'))) {
      const href = a.getAttribute('href') || '';
      if ((href === '/' || /^https?:\/\/[^/]+\/?$/.test(href)) && rendered(a) &&
        (a.querySelector('img,svg') || textOf(a, 40).length > 1)) return a;
    }
    return null;
  }

  function headerEl() {
    const scored = [];
    const push = (el, why, bonus) => {
      if (!el || !rendered(el)) return;
      const b = box(el);
      if (b.w < vw() * 0.6) return;
      if (b.h < 24 || b.h > vh() * 0.6) return;
      if (b.y > 220) return;
      scored.push({ el, score: bonus - Math.abs(b.y) / 100, why });
    };
    push(document.querySelector('header'), 'tag:header', 100);
    push(document.querySelector('[role="banner"]'), 'role=banner', 95);
    for (const el of Array.from(document.querySelectorAll('div,nav,section'))) {
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
      push(el, `position:${cs.position}`, 80);
    }
    const logo = logoEl();
    if (logo) {
      let p = logo.parentElement;
      let hops = 0;
      while (p && hops < 6) {
        push(p, 'logo-ancestor', 60);
        p = p.parentElement; hops += 1;
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.length ? scored[0].el : document.body.firstElementChild;
  }

  /**
   * All plausible primary-nav anchors, on-screen or not. This is the Moxie tell: its whole
   * nav is here, at cx ~ -214, and no shopper can see any of it until the drawer opens.
   * Footer navs are excluded — they are always on-screen somewhere and would mask the signal.
   */
  function navAnchors() {
    const header = headerEl();
    const scopes = [];
    if (header) scopes.push(header);
    for (const nav of Array.from(document.querySelectorAll('nav,[role="navigation"],ul[class*="menu" i],ul[class*="nav" i]'))) {
      if (nav.closest('footer,[role="contentinfo"]')) continue;
      scopes.push(nav);
    }
    const seen = new Set();
    const out = [];
    for (const scope of scopes) {
      for (const a of Array.from(scope.querySelectorAll('a'))) {
        const href = a.getAttribute('href');
        if (!href || href === '#' || /^(javascript|mailto|tel):/i.test(href)) continue;
        if (a.closest('footer,[role="contentinfo"]')) continue;
        const t = textOf(a, 40);
        if (!t || t.length > 32) continue;
        if (/^(₹|rs|\$)/i.test(t)) continue;
        const key = `${t}|${href}`;
        if (seen.has(key)) continue;
        const b = a.getBoundingClientRect();
        if (b.width === 0 && b.height === 0) continue;
        if (b.y > vh() * 1.4 && b.x >= 0) continue; // below the fold => not header nav
        seen.add(key);
        out.push(a);
      }
    }
    return out.slice(0, 60);
  }

  /** Nearest ancestor (self included) that is actually position:fixed/sticky. */
  function stickyChain(el) {
    let p = el;
    let hops = 0;
    while (p && hops < 10) {
      const cs = getComputedStyle(p);
      if (cs.position === 'fixed' || cs.position === 'sticky') {
        return { path: cssPath(p), tag: p.tagName.toLowerCase(), position: cs.position, top: cs.top, zIndex: cs.zIndex, box: box(p) };
      }
      p = p.parentElement; hops += 1;
    }
    return null;
  }

  function navGeometry() {
    const anchors = navAnchors();
    const items = anchors.map((a) => {
      const b = box(a);
      const on = b.cx >= 0 && b.cx <= vw() && b.cy >= -40 && rendered(a);
      return { text: textOf(a, 30), href: a.getAttribute('href'), box: b, onscreen: on, path: cssPath(a) };
    });
    const on = items.filter((i) => i.onscreen);
    const off = items.filter((i) => !i.onscreen);
    const cxs = items.map((i) => i.box.cx).sort((a, b) => a - b);
    return {
      viewport: { w: vw(), h: vh() },
      count: items.length,
      onscreenCount: on.length,
      offscreenCount: off.length,
      minCx: cxs.length ? cxs[0] : null,
      maxCx: cxs.length ? cxs[cxs.length - 1] : null,
      medianCx: cxs.length ? cxs[Math.floor(cxs.length / 2)] : null,
      items: items.slice(0, 24),
    };
  }

  /** Candidate overlay/panel descriptors — the basis for "did a panel appear or move?". */
  function panels() {
    const out = [];
    const all = document.body ? document.body.querySelectorAll('*') : [];
    let scanned = 0;
    for (const el of all) {
      if (++scanned > 6000) break;
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'absolute') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 120 || r.height < 60) continue;
      if (!rendered(el)) continue;
      const t = textOf(el, 160);
      out.push({
        path: cssPath(el),
        position: cs.position,
        zIndex: cs.zIndex,
        box: box(el),
        area: Math.round(r.width * r.height),
        linkCount: el.querySelectorAll('a').length,
        inputCount: el.querySelectorAll('input,textarea,select').length,
        hasPrice: PRICE_RE.test(t),
        text: t,
      });
      if (out.length > 60) break;
    }
    return out;
  }

  function iconish(el) {
    const t = textOf(el, 20);
    if (t.length <= 2) return true;
    if (el.querySelector('svg,img') && t.length <= 12) return true;
    return false;
  }

  function hay(el) {
    const parts = [el.getAttribute('aria-label'), el.getAttribute('title'), el.id,
      el.getAttribute('class'), el.getAttribute('href'), el.getAttribute('name'),
      el.getAttribute('data-testid')];
    const svgUse = el.querySelector && el.querySelector('use');
    if (svgUse) parts.push(svgUse.getAttribute('href') || svgUse.getAttribute('xlink:href'));
    const img = el.querySelector && el.querySelector('img');
    if (img) parts.push(img.getAttribute('alt'), img.getAttribute('src'));
    parts.push(textOf(el, 24));
    return parts.filter(Boolean).join(' ');
  }

  /**
   * Trigger candidates for a kind, ranked by ROLE + GEOMETRY, not class names.
   * Geometry: header-band clickables near the left edge (menu) or right edge (icons).
   */
  function triggers(kind) {
    const re = kind === 'menu' ? MENU_RE : kind === 'cart' ? CART_RE
      : kind === 'account' ? ACCOUNT_RE : SEARCH_RE;
    const header = headerEl();
    // A site control lives in the header, or in a fixed bar. Without this containment rule a
    // product card's quick-add button (class ".. -drawer") outranked boat's real hamburger.
    const inChrome = (el) => {
      if (header && header.contains(el)) return true;
      if (el.closest('header,[role="banner"]')) return true;
      const chain = stickyChain(el);
      if (chain && chain.position === 'fixed') return true;
      return false;
    };
    const cands = new Map();
    for (const raw of Array.from(document.querySelectorAll(CLICKABLE))) {
      // An <svg> is never the real control: bind to the anchor/button that owns it.
      const el = (raw.tagName === 'svg' || raw.tagName === 'SVG')
        ? (raw.closest('a,button,[role="button"],label,summary') || raw) : raw;
      const b = box(el);
      if (b.w < 8 || b.h < 8 || b.w > vw() * 0.7) continue;
      if (!rendered(el)) continue;
      if (!inChrome(el)) continue;
      const mobileBar = vw() < 700 && b.y > vh() - 140;
      if (b.y > 320 && !mobileBar) continue;
      const path = cssPath(el);
      if (!path || cands.has(path)) continue;
      const h = hay(el);
      let score = 0;
      const why = [];
      if (re.test(h)) { score += 50; why.push('attr/label/href match'); }
      if (kind === 'search' && el.matches('input[type="search"]')) { score += 40; why.push('input[type=search]'); }
      if (iconish(el)) { score += 18; why.push('icon-ish (little/no text)'); }
      const edge = kind === 'menu' ? Math.min(b.cx, vw() - b.cx) : (vw() - b.cx);
      if (edge < vw() * 0.22) { score += 16; why.push(`in the ${kind === 'menu' ? 'edge' : 'right icon'} cluster (cx=${b.cx})`); }
      if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') { score += 8; why.push('role=button'); }
      if (el.hasAttribute && el.hasAttribute('aria-expanded')) { score += 12; why.push('aria-expanded present'); }
      if (kind === 'cart' && /\b\d+\b/.test(textOf(el, 12))) { score += 8; why.push('numeric badge'); }
      if (mobileBar) { score += 6; why.push('fixed mobile bar'); }
      // 34 = an attr match (50), or icon-ish AND in the right cluster (18+16). Anything less is
      // a guess: a nav item with an icon and aria-expanded used to score 30 and get clicked.
      if (score < 34) continue;
      cands.set(path, { path, score, why, box: b, tag: el.tagName.toLowerCase(), text: textOf(el, 24), attrs: attrs(el) });
    }
    return Array.from(cands.values()).sort((a, b) => b.score - a.score).slice(0, 6);
  }

  /**
   * Top-level nav items, found by ROW CLUSTERING: the biggest set of on-screen nav anchors that
   * share a baseline near the top of the page. Necessary because a mega-menu's contents are
   * often in the DOM and technically on-screen (Chumbak renders a whole dropdown column at
   * x=537), so "every on-screen nav anchor" hovers menu contents instead of menu triggers.
   */
  function topLevelNavRows() {
    const logo = logoEl();
    const items = navAnchors().map((a) => ({ a, b: box(a) }))
      .filter(({ a, b }) => rendered(a) && b.cx >= 0 && b.cx <= vw() && b.y >= -10 && b.y < 340 &&
        b.h > 6 && b.h <= 64 && b.w >= 10 && !(logo && (logo === a || a.contains(logo) || logo.contains(a))));
    const buckets = new Map();
    for (const it of items) {
      const key = Math.round(it.b.cy / 14);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(it);
    }
    return Array.from(buckets.entries())
      .map(([key, arr]) => ({
        cy: key * 14,
        count: arr.length,
        items: arr.sort((x, y) => x.b.x - y.b.x).map(({ a, b }) => ({
          text: textOf(a, 30), href: a.getAttribute('href'), path: cssPath(a), box: b,
        })),
      }))
      .filter((r) => r.count >= 2)
      .sort((a, b) => b.count - a.count || a.cy - b.cy)
      .slice(0, 3);
  }

  /**
   * The element a trigger says it controls: `aria-controls` first (Chumbak's cart icon declares
   * aria-controls="cart-drawer", its hamburger aria-controls="sidebar-menu"), then the <details>
   * body for a summary trigger. This is the one verification that does not depend on the panel
   * being position:fixed/absolute, so it catches drawers that animate a static wrapper.
   */
  function ariaControlled(triggerPath) {
    const el = byPath(triggerPath);
    if (!el) return null;
    const id = el.getAttribute && el.getAttribute('aria-controls');
    if (id) {
      const t = document.getElementById(id) ||
        (() => { try { return document.querySelector(`[id="${CSS.escape(id)}"]`); } catch { return null; } })();
      if (t) return cssPath(t);
    }
    if (el.tagName === 'SUMMARY' && el.parentElement) {
      const body = Array.from(el.parentElement.children).find((c) => c !== el);
      if (body) return cssPath(body);
    }
    return null;
  }

  /** Content-and-visibility descriptor for any path — the unit of before/after comparison. */
  function describe(path) {
    const el = byPath(path);
    if (!el) return null;
    const t = textOf(el, 200);
    const cs = getComputedStyle(el);
    const b = box(el);
    // A drawer wrapper is often a 0-height position:relative host whose visible surface is a
    // fixed child (Chumbak's <header-sidebar> measures 390x0 at y=10171 while open). Recording
    // that box as the drawer's geometry would be worse than useless.
    let contentBox = null;
    if (b.h < 20 || b.w < 20) {
      let bestArea = 0;
      let scanned = 0;
      for (const child of Array.from(el.querySelectorAll('*'))) {
        if (++scanned > 1500) break;
        if (!rendered(child)) continue;
        const cb = box(child);
        const area = cb.w * cb.h;
        if (area > bestArea) { bestArea = area; contentBox = cb; }
      }
    }
    return {
      path,
      rendered: rendered(el),
      box: b,
      contentBox,
      area: Math.round(b.w * b.h),
      position: cs.position,
      zIndex: cs.zIndex,
      linkCount: el.querySelectorAll('a').length,
      inputCount: el.querySelectorAll('input,textarea,select').length,
      hasPrice: PRICE_RE.test(t),
      text: t,
    };
  }

  /** Lowest common ancestor of a set of paths — used to measure a revealed nav panel. */
  function commonAncestor(paths) {
    const els = paths.map((p) => byPath(p)).filter(Boolean);
    if (!els.length) return null;
    let anc = els[0];
    for (const el of els.slice(1)) {
      while (anc && !anc.contains(el)) anc = anc.parentElement;
      if (!anc) return null;
    }
    return anc ? cssPath(anc) : null;
  }

  /** Consent banners + newsletter popups, with a privacy-preserving dismiss target. */
  function overlayDismissals() {
    const DECLINE = /^(reject|decline|refuse|deny|only necessary|necessary only|essential only|only essential|manage|no thanks|no, thanks|not now|maybe later|continue without|skip|dismiss|close|×|✕|✖|x)$/i;
    const CONSENT = /cookie|consent|gdpr|privacy|tracking/i;
    const POPUP = /newsletter|subscribe|sign ?up|discount|off your first|% off|win |spin |email/i;
    const out = [];
    for (const p of panels()) {
      const el = byPath(p.path);
      if (!el) continue;
      const t = p.text || '';
      const cs = getComputedStyle(el);
      const isConsent = CONSENT.test(t) || CONSENT.test(el.getAttribute('class') || '') || CONSENT.test(el.id || '');
      const isPopup = (POPUP.test(t) && (p.inputCount > 0 || cs.position === 'fixed')) ||
        /modal|popup|drawer-newsletter/i.test(el.getAttribute('class') || '');
      if (!isConsent && !isPopup) continue;
      if (cs.position !== 'fixed' && p.area < 40000) continue;
      let target = null;
      let acceptOnly = true;
      for (const btn of Array.from(el.querySelectorAll('button,a,[role="button"]'))) {
        const label = textOf(btn, 40) || btn.getAttribute('aria-label') || '';
        if (!rendered(btn)) continue;
        if (DECLINE.test(label.trim()) || /close|dismiss/i.test(btn.getAttribute('aria-label') || '') ||
          /close|dismiss/i.test(btn.getAttribute('class') || '')) {
          target = { path: cssPath(btn), label: clamp(label) };
          acceptOnly = false;
          break;
        }
      }
      out.push({
        kind: isConsent ? 'consent' : 'popup',
        panelPath: p.path,
        panelBox: p.box,
        text: clamp(t),
        target,
        acceptOnly,
      });
      if (out.length >= 4) break;
    }
    return out;
    function clamp(s) { return (s || '').replace(/\s+/g, ' ').trim().slice(0, 120); }
  }

  function hideOverlay(path) {
    const el = byPath(path);
    if (!el) return false;
    el.setAttribute('data-sweep-hidden', '1');
    el.style.setProperty('display', 'none', 'important');
    return true;
  }

  /* -------------------------------------------------------------------- regions */

  /**
   * PDP detection needs STRONG evidence. An "Add to cart" button is not enough: collection
   * pages and home-page carousels carry quick-add buttons, and treating the home page as a
   * PDP silently swaps the measured regions (that bug produced a "gallery" at x=1440 — a
   * carousel slide parked off-screen — and a "buybox" that was really a product card).
   */
  function isPdp() {
    if (/\/products?\/[^/]+/i.test(location.pathname)) return true;
    const og = document.querySelector('meta[property="og:type"]');
    if (og && /product/i.test(og.getAttribute('content') || '')) return true;
    const ld = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
      .some((s) => /"@type"\s*:\s*"Product"/i.test(s.textContent || ''));
    if (ld && location.pathname !== '/') return true;
    if (location.pathname !== '/' && document.querySelectorAll('h1').length === 1 &&
      document.querySelector('form[action*="/cart/add"],form[action*="/cart/add.js"]')) return true;
    return false;
  }

  function announcementEl() {
    const header = headerEl();
    if (!header) return null;
    const hb = box(header);
    const cands = [];
    for (const el of Array.from(document.body.querySelectorAll('div,section,p,aside,ul'))) {
      if (el.contains(header) || header.contains(el)) continue;
      if (!rendered(el)) continue;
      const b = box(el);
      if (b.w < vw() * 0.8 || b.h < 14 || b.h > 90) continue;
      if (b.y > hb.y + 8) continue;
      const t = textOf(el, 120);
      if (!t) continue;
      cands.push({ el, b });
    }
    cands.sort((a, b) => b.b.y - a.b.y || a.b.h - b.b.h);
    return cands.length ? cands[0].el : null;
  }

  function heroEl() {
    const header = headerEl();
    const hb = header ? box(header) : { y: 0, h: 0 };
    const cands = [];
    for (const el of Array.from(document.body.querySelectorAll('section,div,ul,figure'))) {
      if (header && (header.contains(el) || el.contains(header))) continue;
      if (!rendered(el)) continue;
      const b = box(el);
      if (b.w < vw() * 0.7 || b.h < 180) continue;
      if (b.y > hb.y + hb.h + vh() * 0.7) continue;
      const cs = getComputedStyle(el);
      const hasMedia = (cs.backgroundImage && cs.backgroundImage !== 'none') || el.querySelector('img,video,picture');
      if (!hasMedia && textOf(el, 30).length < 3) continue;
      cands.push({ el, b, depth: depthOf(el) });
    }
    cands.sort((a, b) => a.b.y - b.b.y || a.depth - b.depth);
    return cands.length ? cands[0].el : null;
  }

  function depthOf(el) { let d = 0; let p = el; while ((p = p.parentElement)) d += 1; return d; }

  /**
   * A product card is found by REPEATED SIBLINGS, not by class names: climb from each product
   * link until the ancestor has >= 3 siblings that each also contain a product link. Picking
   * `closest('li,article,div')` (the obvious version) fails on themes that wrap each card in
   * several divs, because the "grandparent" then differs per card and no group ever forms.
   */
  function productCardEl() {
    const links = Array.from(document.querySelectorAll(
      'a[href*="/products/"],a[href*="/product/"],a[href*="/p/"],a[href*="-p-"]',
    )).filter(rendered);
    if (!links.length) return null;
    const isProductLink = (el) => links.includes(el) || Array.from(el.querySelectorAll('a')).some((a) => links.includes(a));
    const groups = new Map();
    for (const link of links.slice(0, 80)) {
      let node = link;
      let hops = 0;
      while (node && node.parentElement && hops < 8) {
        const parent = node.parentElement;
        const sibs = Array.from(parent.children)
          .filter((c) => c.tagName === node.tagName && rendered(c) && isProductLink(c));
        if (sibs.length >= 3) {
          const key = cssPath(parent);
          if (!groups.has(key)) groups.set(key, { el: parent, cards: sibs });
          break;
        }
        node = parent; hops += 1;
      }
    }
    let best = null;
    for (const g of groups.values()) {
      const b = box(g.el);
      const n = g.cards.length;
      if (!best || n > best.n * 1.5 || (Math.abs(n - best.n) <= 2 && b.y < best.b.y)) best = { g, n, b };
    }
    if (!best) return null;
    const cards = best.g.cards.slice().sort((a, b) => {
      const ra = a.getBoundingClientRect(); const rb = b.getBoundingClientRect();
      return ra.y - rb.y || ra.x - rb.x;
    });
    return cards.find((c) => box(c).cx >= 0 && box(c).cx <= vw()) || cards[0];
  }

  function gridEl() {
    const card = productCardEl();
    return card ? card.parentElement : null;
  }

  function footerEl() {
    const f = document.querySelector('footer,[role="contentinfo"]');
    if (f && rendered(f)) return f;
    const kids = Array.from(document.body.children).filter(rendered);
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      const b = box(kids[i]);
      if (b.h > 120 && kids[i].querySelectorAll('a').length > 3) return kids[i];
    }
    return null;
  }

  /**
   * The MINIMAL element whose text is a price: every match that has a matching descendant is
   * discarded. "Deepest element with no span child" (the naive rule) misses the very common
   * `<span><span>₹</span>1,299</span>` split and returned "₹1" on boat.
   */
  function priceNode(scope) {
    const root = scope || document;
    const matches = [];
    // Every tag, not a hand-written tag list: Chumbak prices live in custom elements
    // (<sale-price>), and a tag allowlist reported "no price" on its entire PDP.
    let scanned = 0;
    for (const el of Array.from(root.querySelectorAll('*'))) {
      if (++scanned > 8000) break;
      const tag = el.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'svg' || tag === 'noscript' || tag === 'template') continue;
      const t = textOf(el, 40);
      if (!PRICE_RE.test(t) || t.length > 28) continue;
      if (!rendered(el)) continue;
      matches.push(el);
    }
    const set = new Set(matches);
    const minimal = matches.filter((el) => !matches.some((o) => o !== el && el.contains(o) && set.has(o)));
    if (!minimal.length) return null;
    minimal.sort((a, b) => {
      const ra = a.getBoundingClientRect(); const rb = b.getBoundingClientRect();
      return ra.y - rb.y || rb.width * rb.height - ra.width * ra.height;
    });
    return minimal[0];
  }

  function buyboxEl() {
    const price = priceNode(document);
    if (!price) return null;
    let p = price;
    let hops = 0;
    while (p && hops < 8) {
      const hasCta = Array.from(p.querySelectorAll('button,a,input[type="submit"]'))
        .some((b) => /add to (cart|bag)|buy (it )?now|add to basket/i.test(textOf(b, 40) || b.value || ''));
      if (hasCta) return p;
      p = p.parentElement; hops += 1;
    }
    return price.closest('form,section,div') || price.parentElement;
  }

  function galleryEl() {
    let best = null;
    for (const img of Array.from(document.querySelectorAll('img'))) {
      if (!rendered(img)) continue;
      const b = box(img);
      if (b.w < 180 || b.h < 180) continue;
      if (b.y > vh() * 1.2) continue;
      const area = b.w * b.h;
      if (!best || area > best.area) best = { img, area, b };
    }
    if (!best) return null;
    let p = best.img.parentElement;
    let hops = 0;
    while (p && hops < 4) {
      const b = box(p);
      if (b.w > best.b.w * 1.05 || p.querySelectorAll('img').length > 1) return p;
      p = p.parentElement; hops += 1;
    }
    return best.img.parentElement || best.img;
  }

  function variantGroup() {
    const scope = buyboxEl() || document.body;
    const groups = [];
    const rg = scope.querySelector('[role="radiogroup"]');
    if (rg) {
      const kids = Array.from(rg.querySelectorAll('[role="radio"]')).filter(rendered);
      if (kids.length >= 2) groups.push({ kind: 'role-radiogroup', container: rg, options: kids });
    }
    const radios = Array.from(scope.querySelectorAll('input[type="radio"]'));
    if (radios.length >= 2) {
      const opts = radios.map((r) => {
        const lbl = (r.id && scope.querySelector(`label[for="${CSS.escape(r.id)}"]`)) || r.closest('label') ||
          (r.nextElementSibling && r.nextElementSibling.tagName === 'LABEL' ? r.nextElementSibling : null);
        return lbl && rendered(lbl) ? lbl : (rendered(r) ? r : null);
      }).filter(Boolean);
      if (opts.length >= 2) {
        groups.push({ kind: 'radio+label', container: opts[0].parentElement, options: opts });
      }
    }
    for (const cont of Array.from(scope.querySelectorAll('div,ul,fieldset,form'))) {
      const kids = Array.from(cont.children).filter((c) => rendered(c) &&
        /^(button|a|li|label|div|span)$/i.test(c.tagName) &&
        (c.matches('button,a,label,[role="button"]') || c.querySelector('button,a,label,input')));
      if (kids.length < 2 || kids.length > 14) continue;
      const shortish = kids.filter((k) => textOf(k, 30).length <= 14).length;
      if (shortish < kids.length * 0.7) continue;
      const swatchy = kids.filter((k) => {
        const cs = getComputedStyle(k.matches('button,a,label') ? k : (k.querySelector('button,a,label') || k));
        return (cs.borderTopWidth !== '0px') || (cs.backgroundImage && cs.backgroundImage !== 'none') ||
          (cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)');
      }).length;
      if (swatchy < 2) continue;
      groups.push({ kind: 'sibling-pills', container: cont, options: kids });
    }
    const sel = Array.from(scope.querySelectorAll('select')).filter(rendered);
    if (sel.length) groups.push({ kind: 'dropdown', container: sel[0], options: Array.from(sel[0].options).slice(0, 12) });
    if (!groups.length) return null;
    groups.sort((a, b) => b.options.length - a.options.length);
    const g = groups[0];
    return {
      kind: g.kind,
      containerPath: cssPath(g.container),
      optionPaths: g.options.map((o) => cssPath(o)).filter(Boolean),
      optionTexts: g.options.map((o) => textOf(o, 20)),
    };
  }

  /**
   * Collapsed accordions in the PAGE BODY. Header/nav disclosure widgets are excluded: a nav
   * item with aria-expanded=false is a dropdown, and expanding it and calling it a PDP
   * accordion is exactly the kind of plausible-but-wrong record this module exists to prevent.
   */
  function accordionCandidates() {
    const out = [];
    const inChrome = (el) => Boolean(el.closest('header,nav,footer,[role="banner"],[role="navigation"],[role="contentinfo"]'));
    for (const s of Array.from(document.querySelectorAll('details > summary'))) {
      const d = s.parentElement;
      if (!rendered(s) || d.hasAttribute('open') || inChrome(s)) continue;
      out.push({ path: cssPath(s), kind: 'details', label: textOf(s, 40), targetPath: cssPath(d), y: box(s).y });
    }
    for (const el of Array.from(document.querySelectorAll('[aria-expanded="false"]'))) {
      if (!rendered(el) || inChrome(el)) continue;
      const ctrl = el.getAttribute('aria-controls');
      const target = ctrl ? document.getElementById(ctrl) : (el.nextElementSibling || el.parentElement);
      if (!target || !target.getBoundingClientRect) continue;
      out.push({ path: cssPath(el), kind: 'aria-expanded', label: textOf(el, 40), targetPath: cssPath(target), y: box(el).y });
    }
    return out.filter((c) => c.label && c.label.length > 1).sort((a, b) => a.y - b.y).slice(0, 8);
  }

  function stateSnapshot() {
    const header = headerEl();
    const main = document.querySelector('img[src]');
    return {
      scrollY: Math.round(window.scrollY),
      url: location.href,
      header: header ? { path: cssPath(header), box: box(header), position: getComputedStyle(header).position } : null,
      nav: navGeometry(),
      panels: panels().map((p) => ({
        path: p.path, box: p.box, area: p.area, position: p.position, zIndex: p.zIndex,
        hasPrice: p.hasPrice, linkCount: p.linkCount, inputCount: p.inputCount, text: p.text.slice(0, 120),
      })),
      price: (() => { const p = priceNode(document); return p ? { path: cssPath(p), text: textOf(p, 30) } : null; })(),
      mainImage: (() => { const g = galleryEl(); const i = g && g.querySelector ? (g.querySelector('img') || (g.tagName === 'IMG' ? g : null)) : null; return i ? { src: i.currentSrc || i.src, box: box(i) } : (main ? { src: main.currentSrc || main.src, box: box(main) } : null); })(),
      focused: document.activeElement ? { path: cssPath(document.activeElement), tag: document.activeElement.tagName.toLowerCase(), type: document.activeElement.getAttribute('type') } : null,
      visibleSearchInputs: Array.from(document.querySelectorAll('input[type="search"],input[name*="q" i],[role="searchbox"]')).filter(rendered).length,
    };
  }

  function regions(kinds) {
    const finders = {
      announcement: announcementEl,
      header: headerEl,
      hero: heroEl,
      'product-card': productCardEl,
      grid: gridEl,
      footer: footerEl,
      'pdp-gallery': galleryEl,
      'pdp-buybox': buyboxEl,
    };
    const out = {};
    for (const k of kinds) {
      const f = finders[k];
      if (!f) continue;
      let el = null;
      try { el = f(); } catch { el = null; }
      if (!el) { out[k] = { found: false }; continue; }
      out[k] = {
        found: true,
        path: cssPath(el),
        box: box(el),
        nodes: subtree(el, k === 'header' ? 40 : 34, 3),
        fragment: fragment(el, 3500),
        images: Array.from(el.querySelectorAll('img')).slice(0, 12).map((i) => ({
          src: i.currentSrc || i.src, alt: i.getAttribute('alt') || '', box: box(i),
          natural: { w: i.naturalWidth, h: i.naturalHeight },
        })),
        links: Array.from(el.querySelectorAll('a')).slice(0, 30).map((a) => ({ text: textOf(a, 40), href: a.getAttribute('href') })),
        texts: Array.from(el.querySelectorAll('h1,h2,h3,h4,p,span,button,li'))
          .filter((n) => rendered(n) && !n.querySelector('h1,h2,h3,h4,p,span,button,li'))
          .slice(0, 30).map((n) => ({ tag: n.tagName.toLowerCase(), text: textOf(n, 80), path: cssPath(n) })),
      };
    }
    return out;
  }

  window.__sweep = {
    version: 1,
    rendered, box, cssPath, byPath, style, node, subtree, fragment, textOf,
    headerEl, logoEl, navAnchors, navGeometry, panels, triggers, stickyChain,
    topLevelNavRows, commonAncestor, ariaControlled, describe,
    overlayDismissals, hideOverlay, isPdp, regions, stateSnapshot,
    variantGroup, accordionCandidates, priceNode, buyboxEl, galleryEl,
    measure(path, maxNodes, maxDepth) {
      const el = byPath(path);
      if (!el) return null;
      return { path, box: box(el), nodes: subtree(el, maxNodes || 26, maxDepth == null ? 2 : maxDepth), fragment: fragment(el, 2600) };
    },
    measureOne(path) {
      const el = byPath(path);
      return el ? node(el) : null;
    },
    logoGeometry() {
      const h = headerEl();
      const l = logoEl(h || document);
      if (!l) return null;
      const b = box(l);
      const side = b.cx < vw() * 0.35 ? 'left' : b.cx > vw() * 0.65 ? 'right' : 'center';
      return { path: cssPath(l), box: b, side, viewportWidth: vw() };
    },
  };
  return { ok: true, props: PROPS.length };
}

/* ------------------------------------------------------------- page plumbing */

async function ensureHelpers(page) {
  const installed = await page.evaluate(() => typeof window.__sweep !== 'undefined').catch(() => false);
  if (!installed) await page.evaluate(installSweepHelpers, { props: STYLE_PROPS });
}

async function freeze(page) {
  await page.addStyleTag({ content: FREEZE_CSS }).catch(() => {});
}

async function settle(page, ms = 350) {
  await page.waitForTimeout(ms);
}

/** Snapshot the observable world: nav geometry, header, panels, price, focus. */
async function snapshot(page) {
  await ensureHelpers(page);
  return page.evaluate(() => window.__sweep.stateSnapshot());
}

/** Did an overlay/panel appear, or move materially on-screen? */
function diffPanels(before, after) {
  const beforeByPath = new Map((before.panels || []).map((p) => [p.path, p]));
  const appeared = [];
  const moved = [];
  for (const p of after.panels || []) {
    const prev = beforeByPath.get(p.path);
    if (!prev) { appeared.push(p); continue; }
    const dx = Math.abs(p.box.x - prev.box.x);
    const dy = Math.abs(p.box.y - prev.box.y);
    const da = Math.abs(p.area - prev.area);
    if (dx > 40 || dy > 40 || da > prev.area * 0.4) moved.push({ ...p, from: prev.box, delta: { dx, dy } });
  }
  return { appeared, moved };
}

/** Click by geometry (a real mouse press), falling back to a dispatched click. */
async function clickPath(page, path, { mode = 'auto' } = {}) {
  await ensureHelpers(page);
  const info = await page.evaluate((p) => {
    const el = window.__sweep.byPath(p);
    if (!el) return null;
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch { /* ignore */ }
    return { box: window.__sweep.box(el) };
  }, path);
  if (!info) return { ok: false, how: 'missing' };
  const { box } = info;
  const vp = page.viewportSize() || { width: 1440, height: 900 };
  const inView = box.cx > 0 && box.cx < vp.width && box.cy > 0 && box.cy < vp.height;
  if (mode !== 'dispatch' && inView) {
    try {
      await page.mouse.move(box.cx, box.cy);
      await page.mouse.click(box.cx, box.cy, { delay: 30 });
      return { ok: true, how: 'mouse', at: { x: box.cx, y: box.cy } };
    } catch { /* fall through */ }
  }
  const done = await page.evaluate((p) => {
    const el = window.__sweep.byPath(p);
    if (!el) return false;
    el.click();
    return true;
  }, path).catch(() => false);
  return { ok: done, how: done ? 'dispatch' : 'failed' };
}

async function hoverPath(page, path) {
  await ensureHelpers(page);
  const b = await page.evaluate((p) => {
    const el = window.__sweep.byPath(p);
    return el ? window.__sweep.box(el) : null;
  }, path);
  if (!b) return false;
  try {
    await page.mouse.move(Math.max(1, b.cx), Math.max(1, b.cy), { steps: 3 });
    return true;
  } catch { return false; }
}

/** Screenshot or null. A failed shot (page navigating, or a screenshot timing out
 *  on a huge document) must not fail the state it illustrates — the measurements
 *  are the payload, the PNG is evidence for a human. `state.screenshot === null`
 *  is how a caller sees that it went missing. */
async function shot(page) {
  try {
    return await page.screenshot({ animations: 'disabled', caret: 'hide', scale: 'css', type: 'png' });
  } catch { return null; }
}

/**
 * Dismiss consent + newsletter overlays, privacy-preservingly.
 * A "decline / only-necessary / close" control is clicked. An accept-only banner is NEVER
 * clicked — it is hidden locally with display:none (no consent is granted on the user's
 * behalf) and reported as `hidden` rather than `dismissed`.
 */
async function dismissOverlays(page, stateTimeoutMs) {
  await ensureHelpers(page);
  const done = [];
  for (let pass = 0; pass < 3; pass += 1) {
    const found = await withTimeout(
      page.evaluate(() => window.__sweep.overlayDismissals()), Math.min(4000, stateTimeoutMs), 'overlay scan',
    ).catch(() => []);
    if (!found || !found.length) break;
    let acted = false;
    for (const o of found) {
      if (done.some((d) => d.panelPath === o.panelPath)) continue;
      if (o.target && !o.acceptOnly) {
        const res = await clickPath(page, o.target.path).catch(() => ({ ok: false }));
        await settle(page, 260);
        const gone = await page.evaluate((p) => {
          const el = window.__sweep.byPath(p);
          return !el || !window.__sweep.rendered(el);
        }, o.panelPath).catch(() => false);
        if (res.ok && gone) {
          done.push({ ...o, action: 'dismissed', via: o.target.label || 'close control', how: res.how });
          acted = true;
          continue;
        }
      }
      await page.keyboard.press('Escape').catch(() => {});
      await settle(page, 180);
      const goneAfterEsc = await page.evaluate((p) => {
        const el = window.__sweep.byPath(p);
        return !el || !window.__sweep.rendered(el);
      }, o.panelPath).catch(() => false);
      if (goneAfterEsc) {
        done.push({ ...o, action: 'dismissed', via: 'Escape' });
        acted = true;
        continue;
      }
      const hid = await page.evaluate((p) => window.__sweep.hideOverlay(p), o.panelPath).catch(() => false);
      done.push({
        ...o,
        action: hid ? 'hidden' : 'left-in-place',
        via: o.acceptOnly ? 'accept-only banner: not clicked, hidden locally' : 'no working dismiss control',
      });
      acted = acted || hid;
    }
    if (!acted) break;
  }
  return done;
}

/** Return the page to a clean baseline without paying for a full reload when possible. */
async function resetState(page, baseline, url) {
  await page.keyboard.press('Escape').catch(() => {});
  await page.mouse.move(2, Math.max(2, (page.viewportSize()?.height || 800) - 4)).catch(() => {});
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await settle(page, 220);
  const now = await snapshot(page).catch(() => null);
  const dirty = !now || !baseline ||
    now.nav.onscreenCount !== baseline.nav.onscreenCount ||
    (now.panels || []).length !== (baseline.panels || []).length ||
    now.url !== baseline.url;
  if (!dirty) return { reloaded: false };
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
    await freeze(page);
    await ensureHelpers(page);
    await dismissOverlays(page, 4000);
    await settle(page, 200);
    return { reloaded: true };
  } catch (err) {
    return { reloaded: false, error: errMsg(err) };
  }
}

/* ------------------------------------------------------------------ the sweep */

/**
 * Sweep one already-loaded page.
 *
 * @param {import('playwright').Page} page  a loaded page (caller owns navigation & browser)
 * @param {object} [opts]
 * @param {{width:number,height:number}[]} [opts.viewports]  default 1440x900 + 390x844
 * @param {number} [opts.timeoutMs]  global budget for this sweep (default 25000)
 * @param {number} [opts.stateTimeoutMs]  per-state cap (default 9000)
 * @param {string[]} [opts.states]  restrict to a subset of ALL_STATES
 * @param {boolean} [opts.screenshots]  default true
 * @returns {Promise<{states:object[],warnings:object[],timings:object}>}
 */
export async function sweepPage(page, {
  viewports = DEFAULT_VIEWPORTS,
  timeoutMs = 25_000,
  stateTimeoutMs = DEFAULT_STATE_TIMEOUT_MS,
  states: wanted = null,
  screenshots = true,
} = {}) {
  const started = nowMs();
  const deadline = started + timeoutMs;
  const states = [];
  const warnings = [];
  const timings = { totalMs: 0, perState: {}, budgetMs: timeoutMs };
  const url = page.url();

  const warn = (state, message, extra) => {
    warnings.push({ state, message: clampText(message, 240), ...(extra || {}) });
  };
  const want = (name) => !wanted || wanted.includes(name);
  const budgetLeft = () => deadline - nowMs();

  const desktop = viewports[0] || DEFAULT_VIEWPORTS[0];
  const mobile = viewports.find((v) => v.width < 700) || null;

  /** Run one state, hard-isolated. */
  async function runState(name, viewport, fn) {
    if (!want(name)) return null;
    const left = budgetLeft();
    if (left < 1200) {
      warn(name, `skipped: global budget of ${timeoutMs}ms exhausted`, { viewport, skipped: true });
      return null;
    }
    const cap = Math.max(1200, Math.min(stateTimeoutMs, left - 200));
    const t0 = nowMs();
    try {
      const out = await withTimeout(fn(cap), cap, `state ${name}`);
      timings.perState[name] = nowMs() - t0;
      if (out === null || out === undefined) return null;
      const record = { name, viewport: { ...viewport }, url: page.url(), ...out };
      if (screenshots && record.screenshot === undefined) record.screenshot = await shot(page);
      states.push(record);
      return record;
    } catch (err) {
      timings.perState[name] = nowMs() - t0;
      warn(name, errMsg(err), { viewport, failed: true });
      return null;
    }
  }

  // ---------------------------------------------------------------- desktop pass
  await page.setViewportSize(desktop).catch(() => {});
  await settle(page, 250);
  await freeze(page);
  await ensureHelpers(page);

  const dismissed = await dismissOverlays(page, stateTimeoutMs).catch((err) => {
    warn('overlays', errMsg(err));
    return [];
  });
  timings.overlaysMs = nowMs() - started;
  if (dismissed.length) {
    for (const d of dismissed) {
      if (d.action !== 'dismissed') {
        warn('overlays', `${d.kind} overlay ${d.action} (${d.via}) — screenshots below it may still be affected`);
      }
    }
  }

  let isPdp = false;
  try { isPdp = await page.evaluate(() => window.__sweep.isPdp()); } catch { /* keep false */ }

  const restKinds = isPdp
    ? ['announcement', 'header', 'pdp-gallery', 'pdp-buybox', 'product-card', 'footer']
    : ['announcement', 'header', 'hero', 'product-card', 'grid', 'footer'];

  const restName = isPdp && want('pdp-rest') && !want('rest') ? 'pdp-rest' : 'rest';
  const baselineRest = await runState(restName, desktop, async () => {
    await page.evaluate(() => window.scrollTo(0, 0));
    await settle(page, 200);
    const snap = await snapshot(page);
    const regions = await page.evaluate((k) => window.__sweep.regions(k), restKinds);
    const logo = await page.evaluate(() => window.__sweep.logoGeometry());
    return {
      trigger: { selector: null, action: 'none', note: 'baseline, scrolled to top' },
      snapshot: snap,
      nav: snap.nav,
      logo,
      regions,
      computed: Object.values(regions).flatMap((r) => (r && r.nodes) || []),
      box: regions.header && regions.header.box ? regions.header.box : null,
      domFragment: regions.header ? regions.header.fragment : null,
      dismissedOverlays: dismissed,
      isPdp,
      pageKind: isPdp ? 'pdp' : 'other',
    };
  });

  const baseSnap = baselineRest ? baselineRest.snapshot : await snapshot(page).catch(() => null);

  // ------------------------------------------------------------------ nav-hover
  await runState('nav-hover', desktop, async (cap) => {
    let rows = await page.evaluate(() => window.__sweep.topLevelNavRows());
    let inDrawer = false;
    if (!rows.length) {
      // Moxie's case: there IS no inline nav to hover, so hovering nothing would report "no
      // hover styling" for a site whose nav absolutely has hover styling — inside its drawer.
      // Open the drawer, then hover what is now visible.
      const offCanvas = (baseSnap?.nav?.offscreenCount ?? 0) >= 3;
      if (!offCanvas) throw new Error('no top-level nav row found (no cluster of >=2 on-screen nav anchors above y=340) and no off-canvas nav to open');
      try {
        await openDrawer(page, baseSnap, Math.min(cap - 1500, 7000), () => {});
        rows = await page.evaluate(() => window.__sweep.topLevelNavRows());
        if (!rows.length) {
          const items = await page.evaluate(() => window.__sweep.navGeometry().items.filter((i) => i.onscreen).slice(0, 5));
          if (items.length) rows = [{ cy: items[0].box.cy, count: items.length, items }];
        }
        inDrawer = true;
      } catch (err) {
        throw new Error(`no inline nav row to hover, and opening the drawer to hover its items failed: ${errMsg(err)}`);
      }
    }
    if (!rows.length) throw new Error('no nav items to hover, in the header or in the drawer');
    const headerBottom = (baseSnap?.header?.box?.y ?? 0) + (baseSnap?.header?.box?.h ?? 0) + 12;
    const hovers = [];
    const t0 = nowMs();
    let usedRow = null;

    for (const row of rows) {
      if (nowMs() - t0 > cap - 1500) break;
      usedRow = row;
      for (const item of row.items.slice(0, 5)) {
        if (nowMs() - t0 > cap - 1200) break;
        const before = await page.evaluate((p) => window.__sweep.measureOne(p), item.path).catch(() => null);
        const snapBefore = await snapshot(page);
        const okHover = await hoverPath(page, item.path);
        if (!okHover) { hovers.push({ text: item.text, path: item.path, error: 'not hoverable (no box)' }); continue; }
        await settle(page, 260);
        const after = await page.evaluate((p) => window.__sweep.measureOne(p), item.path).catch(() => null);
        const snapAfter = await snapshot(page);

        // Mega-menu detection, two independent ways:
        //  (a) a positioned panel appeared/moved in the header band, and
        //  (b) previously OFF-CANVAS nav anchors came on-screen — position-agnostic, and the
        //      only one that catches panels that are static-in-flow inside a clipped wrapper.
        const { appeared, moved } = diffPanels(snapBefore, snapAfter);
        const bandBottom = Math.max(headerBottom, ...row.items.map((i) => i.box.y + i.box.h)) + 200;
        let panel = [...appeared, ...moved]
          .filter((p) => p.box.y <= bandBottom && p.box.y + p.box.h > 0 && p.linkCount >= 2)
          .sort((a, b) => b.area - a.area)[0] || null;
        let method = panel ? 'positioned panel appeared/moved' : null;
        const revealed = snapAfter.nav.items
          .filter((i) => i.onscreen && !(snapBefore.nav.items.find((j) => j.path === i.path)?.onscreen));
        if (!panel && revealed.length >= 2) {
          const ancestor = await page.evaluate((paths) => window.__sweep.commonAncestor(paths),
            revealed.map((r) => r.path)).catch(() => null);
          if (ancestor) {
            const m = await page.evaluate((p) => window.__sweep.measureOne(p), ancestor).catch(() => null);
            panel = m ? { path: ancestor, box: m.box, area: Math.round(m.box.w * m.box.h), linkCount: revealed.length } : null;
            method = 'nav anchors came on-screen (revealed panel)';
          }
        }
        const detail = panel ? await page.evaluate((p) => window.__sweep.measure(p, 30, 3), panel.path).catch(() => null) : null;
        hovers.push({
          text: item.text,
          path: item.path,
          styleDelta: styleDelta(before?.style, after?.style),
          boxBefore: before?.box || null,
          boxAfter: after?.box || null,
          megaMenu: panel ? {
            path: panel.path, box: panel.box, linkCount: panel.linkCount, method,
            revealedItems: revealed.slice(0, 12).map((r) => ({ text: r.text, cx: r.box.cx })),
            detail,
          } : null,
        });
        // Un-hover between items so panel diffs are not contaminated by the previous menu.
        await page.mouse.move(2, (page.viewportSize()?.height || 800) - 4).catch(() => {});
        await settle(page, 160);
      }
      const gotSomething = hovers.some((h) => (h.styleDelta && Object.keys(h.styleDelta).length) || h.megaMenu);
      if (gotSomething) break; // the first productive row is the real nav
    }

    const withDelta = hovers.filter((h) => h.styleDelta && Object.keys(h.styleDelta).length);
    const withMenu = hovers.filter((h) => h.megaMenu);
    if (!withDelta.length && !withMenu.length) {
      warn('nav-hover', `hovered ${hovers.length} nav item(s) across ${rows.length} candidate row(s); no computed-style change and no panel appeared`);
    }
    await page.mouse.move(2, (page.viewportSize()?.height || 800) - 4).catch(() => {});
    return {
      trigger: {
        selector: hovers.map((h) => h.path),
        action: inDrawer
          ? 'open the drawer, then mouse.move (hover) over each drawer nav item'
          : 'mouse.move (hover) over each top-level nav item',
        identifiedBy: [`nav row clustered at cy=${usedRow?.cy} with ${usedRow?.count} anchors${inDrawer ? ' (inside the opened drawer)' : ''}`],
      },
      hoveredInDrawer: inDrawer,
      navRows: rows.map((r) => ({ cy: r.cy, count: r.count, texts: r.items.map((i) => i.text).slice(0, 10) })),
      hovers,
      hoverStyleChanges: withDelta.length,
      megaMenus: withMenu.length,
      computed: [...hovers.flatMap((h) => (h.megaMenu?.detail?.nodes) || [])],
      box: withMenu.length ? withMenu[0].megaMenu.box : (hovers[0]?.boxAfter || null),
      domFragment: withMenu.length ? withMenu[0].megaMenu.detail?.fragment || null : null,
    };
  });

  // nav-hover may have had to open the drawer to find something to hover.
  await resetState(page, baseSnap, url);

  // --------------------------------------------------------------- sticky-header
  await runState('sticky-header', desktop, async () => {
    const hPath = baseSnap?.header?.path;
    if (!hPath) throw new Error('no header element identified');
    const before = await page.evaluate((p) => window.__sweep.measureOne(p), hPath);
    await page.evaluate(() => window.scrollTo(0, 800));
    await settle(page, 380);
    const after = await page.evaluate((p) => window.__sweep.measureOne(p), hPath);
    // The stickiness often lives on a WRAPPER (Shopify's <sticky-header>), so the header
    // element itself reads position:static while visually pinned. Record both facts.
    const stickyAncestor = await page.evaluate((p) => {
      const el = window.__sweep.byPath(p);
      return el ? window.__sweep.stickyChain(el) : null;
    }, hPath).catch(() => null);
    const stickyByPosition = ['fixed', 'sticky'].includes(after?.style?.position || '');
    const stillAtTop = after && after.rendered && after.box.y <= 8 && after.box.h > 10;
    const sticky = Boolean(stickyByPosition && stillAtTop) || Boolean(stillAtTop && after.box.y >= -1);
    const compact = Boolean(before && after && Math.abs(after.box.h - before.box.h) > 4);
    const res = {
      trigger: { selector: hPath, action: 'window.scrollTo(0, 800)' },
      sticky,
      compact,
      stickyAncestor,
      stickyEvidence: sticky
        ? `header still rendered at y=${after.box.y} after scrolling 800px` +
          (stickyAncestor ? `; position:${stickyAncestor.position} on <${stickyAncestor.tag}>` : '')
        : `header y=${after?.box.y ?? 'n/a'} after scrolling 800px — scrolled away`,
      heightBefore: before?.box.h ?? null,
      heightAfter: after?.box.h ?? null,
      yAfter: after?.box.y ?? null,
      positionBefore: before?.style?.position || null,
      positionAfter: after?.style?.position || null,
      styleDelta: styleDelta(before?.style, after?.style),
      computed: after ? [after] : [],
      box: after?.box || null,
      domFragment: null,
    };
    await page.evaluate(() => window.scrollTo(0, 0));
    await settle(page, 250);
    return res;
  });

  /** Trigger paths already proven to belong to another control. */
  const claimed = new Set();
  const claim = (state) => {
    if (state?.trigger?.selector && typeof state.trigger.selector === 'string') claimed.add(state.trigger.selector);
  };

  // ----------------------------------------------------------------- drawer-open
  claim(await runState('drawer-open', desktop, async (cap) => openDrawer(page, baseSnap, cap, warn, claimed)));
  await resetState(page, baseSnap, url);

  // ----------------------------------------------------------------- search-open
  claim(await runState('search-open', desktop, async (cap) => openIconPanel(page, baseSnap, 'search', cap, warn, claimed)));
  await resetState(page, baseSnap, url);

  // ------------------------------------------------------------------- cart-open
  claim(await runState('cart-open', desktop, async (cap) => openIconPanel(page, baseSnap, 'cart', cap, warn, claimed)));
  await resetState(page, baseSnap, url);

  // ---------------------------------------------------------------- account-open
  claim(await runState('account-open', desktop, async (cap) => openIconPanel(page, baseSnap, 'account', cap, warn, claimed)));
  const afterAccount = await snapshot(page).catch(() => null);
  if (afterAccount && afterAccount.url !== url) {
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 12000 }).catch(() => {});
    await freeze(page);
    await ensureHelpers(page);
  }
  await resetState(page, baseSnap, url);

  // ---------------------------------------------------------------- PDP states
  if (isPdp) {
    await runState('pdp-variant-selected', desktop, async () => {
      const group = await page.evaluate(() => window.__sweep.variantGroup());
      if (!group || !group.optionPaths || group.optionPaths.length < 2) {
        throw new Error('no variant selector with >= 2 options found');
      }
      const target = group.optionPaths[1];
      const before = await page.evaluate((p) => window.__sweep.measureOne(p), target);
      // Measure the WHOLE option group, not just the clicked node: many themes put the
      // selected ring on a sibling/child of the clickable, so the clicked element's own
      // computed style is unchanged and a per-node check reports "no selected state".
      const groupBefore = await page.evaluate((p) => window.__sweep.measure(p, 40, 4), group.containerPath).catch(() => null);
      const snapBefore = await snapshot(page);
      const click = await clickPath(page, target);
      await settle(page, 500);
      const after = await page.evaluate((p) => window.__sweep.measureOne(p), target);
      const groupAfter = await page.evaluate((p) => window.__sweep.measure(p, 40, 4), group.containerPath).catch(() => null);
      const snapAfter = await snapshot(page);
      const delta = styleDelta(before?.style, after?.style) || {};
      const groupDeltas = subtreeDeltas(groupBefore?.nodes, groupAfter?.nodes);
      const attrChanged = JSON.stringify(before?.attrs || {}) !== JSON.stringify(after?.attrs || {});
      if (!Object.keys(delta).length && !groupDeltas.length && !attrChanged) {
        warn('pdp-variant-selected', `clicked option 2 (${clampText(group.optionTexts[1] || '', 30)}) via ${click.how}; no selected-state style or attribute change detected`);
      }
      const gallery = await page.evaluate(() => window.__sweep.regions(['pdp-buybox'])).catch(() => ({}));
      return {
        trigger: { selector: target, action: `click option 2 of ${group.kind}`, how: click.how },
        variantGroup: { kind: group.kind, containerPath: group.containerPath, options: group.optionTexts },
        selectedStyleDelta: delta,
        groupStyleDeltas: groupDeltas,
        attrsBefore: before?.attrs || null,
        attrsAfter: after?.attrs || null,
        priceChanged: (snapBefore.price?.text || null) !== (snapAfter.price?.text || null),
        priceBefore: snapBefore.price?.text || null,
        priceAfter: snapAfter.price?.text || null,
        imageChanged: (snapBefore.mainImage?.src || null) !== (snapAfter.mainImage?.src || null),
        computed: [after, ...(gallery['pdp-buybox']?.nodes || [])].filter(Boolean),
        box: after?.box || null,
        domFragment: gallery['pdp-buybox']?.fragment || null,
      };
    });

    await runState('pdp-accordion-open', desktop, async () => {
      const cands = await page.evaluate(() => window.__sweep.accordionCandidates());
      if (!cands.length) throw new Error('no collapsed accordion found (no details/summary, no aria-expanded=false)');
      const c = cands[0];
      const beforeTarget = c.targetPath
        ? await page.evaluate((p) => window.__sweep.measureOne(p), c.targetPath).catch(() => null) : null;
      const click = await clickPath(page, c.path);
      await settle(page, 420);
      const afterTrigger = await page.evaluate((p) => window.__sweep.measureOne(p), c.path).catch(() => null);
      const afterTarget = c.targetPath
        ? await page.evaluate((p) => window.__sweep.measure(p, 22, 2), c.targetPath).catch(() => null) : null;
      const grew = Boolean(beforeTarget && afterTarget && afterTarget.box.h > beforeTarget.box.h + 8);
      const expandedAttr = afterTrigger?.attrs?.['aria-expanded'] === 'true' || afterTrigger?.attrs?.open !== undefined;
      if (!grew && !expandedAttr) warn('pdp-accordion-open', `clicked "${clampText(c.label, 30)}" via ${click.how}; expansion not confirmed by height or aria-expanded`);
      return {
        trigger: { selector: c.path, action: `click accordion header "${clampText(c.label, 40)}" (${c.kind})`, how: click.how },
        label: c.label,
        expanded: grew || expandedAttr,
        heightBefore: beforeTarget?.box.h ?? null,
        heightAfter: afterTarget?.box.h ?? null,
        computed: [afterTrigger, ...(afterTarget?.nodes || [])].filter(Boolean),
        box: afterTarget?.box || afterTrigger?.box || null,
        domFragment: afterTarget?.fragment || null,
      };
    });
  } else if (wanted && (wanted.includes('pdp-variant-selected') || wanted.includes('pdp-accordion-open'))) {
    // Only a caller that explicitly asked for PDP states gets told they were skipped; the
    // default full sweep of a home page is not "missing" its PDP states.
    warn('pdp-*', 'page is not a PDP (no /products/<handle> path, no og:type=product, no Product ld+json, no cart/add form) — PDP states skipped', { skipped: true });
  }

  // ----------------------------------------------------------------- mobile pass
  if (mobile && (want('mobile-rest') || want('mobile-drawer-open'))) {
    if (budgetLeft() < 2500) {
      warn('mobile-*', `skipped: only ${Math.max(0, budgetLeft())}ms of budget left`, { skipped: true });
    } else {
      // Reload before switching viewport: the desktop pass clicked a dozen controls, and a
      // leftover open mega-menu silently intercepts the mobile hamburger click.
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
      } catch (err) { warn('mobile-rest', `reload before the mobile pass failed: ${errMsg(err)}`); }
      await page.setViewportSize(mobile).catch(() => {});
      await settle(page, 300);
      await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
      await freeze(page);
      await ensureHelpers(page);
      const mDismissed = await dismissOverlays(page, stateTimeoutMs).catch(() => []);
      let mobileBase = null;
      const mRest = await runState('mobile-rest', mobile, async () => {
        const snap = await snapshot(page);
        mobileBase = snap;
        const regions = await page.evaluate((k) => window.__sweep.regions(k), ['announcement', 'header', isPdp ? 'pdp-buybox' : 'hero', 'product-card', 'footer']);
        const logo = await page.evaluate(() => window.__sweep.logoGeometry());
        return {
          trigger: { selector: null, action: `viewport ${mobile.width}x${mobile.height}, scrolled to top` },
          snapshot: snap,
          nav: snap.nav,
          logo,
          regions,
          computed: Object.values(regions).flatMap((r) => (r && r.nodes) || []),
          box: regions.header?.box || null,
          domFragment: regions.header?.fragment || null,
          dismissedOverlays: mDismissed,
        };
      });
      const mBase = mRest ? mRest.snapshot : mobileBase;
      await runState('mobile-drawer-open', mobile, async (cap) => openDrawer(page, mBase, cap, warn));
      await page.setViewportSize(desktop).catch(() => {});
    }
  }

  timings.totalMs = nowMs() - started;
  return { states, warnings, timings };
}

/* --------------------------------------------------------- state implementations */

/**
 * Per-node computed-style diff across two measurements of the same subtree, keyed by path.
 * Layout-only jitter (sub-pixel width/height) is dropped so a real state change is legible.
 */
export function subtreeDeltas(beforeNodes, afterNodes) {
  if (!beforeNodes || !afterNodes) return [];
  const IGNORE = new Set(['width', 'height', 'transition-property']);
  const byPath = new Map(beforeNodes.map((n) => [n.path, n]));
  const out = [];
  for (const after of afterNodes) {
    const before = byPath.get(after.path);
    if (!before) continue;
    const delta = styleDelta(before.style, after.style) || {};
    const meaningful = {};
    for (const [k, v] of Object.entries(delta)) {
      if (IGNORE.has(k)) continue;
      const fromN = parseFloat(v.from);
      const toN = parseFloat(v.to);
      if (Number.isFinite(fromN) && Number.isFinite(toN) && Math.abs(fromN - toN) < 1.5 &&
        String(v.from).endsWith('px') && String(v.to).endsWith('px')) continue;
      meaningful[k] = v;
    }
    const attrDelta = {};
    for (const k of new Set([...Object.keys(before.attrs || {}), ...Object.keys(after.attrs || {})])) {
      if ((before.attrs || {})[k] !== (after.attrs || {})[k]) {
        attrDelta[k] = { from: (before.attrs || {})[k] ?? null, to: (after.attrs || {})[k] ?? null };
      }
    }
    if (Object.keys(meaningful).length || Object.keys(attrDelta).length) {
      out.push({ path: after.path, tag: after.tag, text: after.text, style: meaningful, attrs: attrDelta });
    }
  }
  return out;
}

/**
 * "Did the element this trigger CLAIMS to control actually open?" — the strongest verification
 * available, because it is declared by the page itself (aria-controls / <details> body) and does
 * not care how the panel is positioned or animated.
 */
async function ariaOpenCheck(page, triggerPath) {
  const targetPath = await page.evaluate((p) => window.__sweep.ariaControlled(p), triggerPath).catch(() => null);
  if (!targetPath) return null;
  const before = await page.evaluate((p) => window.__sweep.describe(p), targetPath).catch(() => null);
  return {
    targetPath,
    before,
    async after() {
      const now = await page.evaluate((p) => window.__sweep.describe(p), targetPath).catch(() => null);
      if (!now) return { opened: false, now: null };
      const wasHidden = !before || !before.rendered;
      const movedIn = Boolean(before && before.rendered &&
        (Math.abs(now.box.x - before.box.x) > 40 || Math.abs(now.box.y - before.box.y) > 40 ||
          now.area > before.area * 1.4));
      return { opened: Boolean(now.rendered && (wasHidden || movedIn)), now, wasHidden, movedIn };
    },
  };
}

/** Numeric/string diff between two computed-style maps. */
function styleDelta(before, after) {
  if (!before || !after) return null;
  const out = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[k] !== after[k]) out[k] = { from: before[k] ?? null, to: after[k] ?? null };
  }
  return out;
}

/**
 * drawer-open / mobile-drawer-open.
 *
 * Tries each candidate menu trigger in rank order and VERIFIES success by re-measuring nav
 * geometry: off-canvas anchors (cx outside [0, vw]) must come on-screen, or a new panel
 * containing several links must appear. This is the Moxie case: cx -220 -> on-screen.
 */
async function openDrawer(page, baseSnap, cap, warn, used = new Set()) {
  await ensureHelpers(page);
  const before = baseSnap || await snapshot(page);
  // If the nav is already inline and visible, there is no drawer to open. Say so instead of
  // clicking something until a panel appears and calling that a drawer (Chumbak at 1440:
  // 47 of 55 nav anchors are on-screen at rest — that is an inline nav with dropdowns).
  const navRatio = before.nav.count ? before.nav.onscreenCount / before.nav.count : 0;
  if (before.nav.onscreenCount >= 3 && navRatio >= 0.6) {
    throw new Error(`nav is inline at rest (${before.nav.onscreenCount}/${before.nav.count} anchors on-screen, minCx ${before.nav.minCx}) — no drawer to open`);
  }
  const all = await page.evaluate(() => window.__sweep.triggers('menu'));
  const cands = all.filter((c) => !used.has(c.path));
  if (!cands.length) throw new Error('no menu/hamburger trigger candidate found in the header band');
  const attempts = [];
  const t0 = nowMs();
  for (const cand of cands.slice(0, 4)) {
    // Two click modes per candidate: a real mouse press first, then a dispatched
    // el.click(). Themes that bind the handler to a child glyph, or park the
    // trigger under an invisible overlay, swallow the mouse press but honour the
    // dispatch — and a candidate that fails both is genuinely not the drawer.
    for (const mode of ['auto', 'dispatch']) {
      if (nowMs() - t0 > cap - 1500) break;
      const aria = await ariaOpenCheck(page, cand.path);
      const click = await clickPath(page, cand.path, { mode });
      // A click that never landed must not be scored: lazy content arriving in the same 400ms
      // window would otherwise be credited as "the drawer opened".
      if (!click.ok) { attempts.push({ path: cand.path, why: cand.why, how: click.how, success: false, note: 'click did not land' }); break; }
      await settle(page, 420);
      const ariaResult = aria ? await aria.after() : null;
      const after = await snapshot(page);
      const { appeared, moved } = diffPanels(before, after);
      let navPanel = [...appeared, ...moved].filter((p) => p.linkCount >= 3).sort((a, b) => b.linkCount - a.linkCount)[0] || null;
      if (!navPanel && ariaResult?.opened && ariaResult.now.linkCount >= 3) {
        navPanel = { ...ariaResult.now, path: aria.targetPath, box: ariaResult.now.contentBox || ariaResult.now.box };
      }
      const cameOnscreen = after.nav.onscreenCount - before.nav.onscreenCount;
      const minCxMoved = before.nav.minCx !== null && after.nav.minCx !== null
        ? after.nav.minCx - before.nav.minCx : 0;
      const crossedZero = before.nav.minCx !== null && before.nav.minCx < 0 &&
        after.nav.minCx !== null && after.nav.minCx >= 0;
      const success = cameOnscreen >= 2 || Boolean(navPanel) || crossedZero;
      attempts.push({
        path: cand.path, score: cand.score, why: cand.why, how: click.how, clickMode: mode,
        navOnscreenBefore: before.nav.onscreenCount,
        navOnscreenAfter: after.nav.onscreenCount,
        navMinCxBefore: before.nav.minCx,
        navMinCxAfter: after.nav.minCx,
        panelAppeared: Boolean(navPanel),
        ariaControls: aria ? { target: aria.targetPath, opened: Boolean(ariaResult?.opened), links: ariaResult?.now?.linkCount ?? null } : null,
        success,
      });
      if (success) {
        // Is this an off-canvas DRAWER, or a dropdown panel on an inline nav? Deciding by
        // "some links appeared" mislabels boat's desktop mega-menu as a drawer.
        const ratioAfter = after.nav.count ? after.nav.onscreenCount / after.nav.count : 0;
        const labelledMenuTrigger = cand.why.some((w) => w.includes('attr/label/href match'));
        const drawerLike = crossedZero || (ratioAfter >= 0.8 && cameOnscreen >= 3) ||
          (labelledMenuTrigger && cameOnscreen >= 3) || Boolean(ariaResult?.opened && ariaResult.wasHidden);
        const panelPath = navPanel ? navPanel.path : (after.nav.items.find((i) => i.onscreen)?.path || null);
        const drawerRoot = navPanel ? navPanel.path : await page.evaluate(() => {
          const items = window.__sweep.navAnchors().filter((a) => window.__sweep.rendered(a));
          if (!items.length) return null;
          let p = items[0];
          let hops = 0;
          while (p && hops < 6) {
            if (p.querySelectorAll('a').length >= Math.min(3, items.length)) return window.__sweep.cssPath(p);
            p = p.parentElement; hops += 1;
          }
          return window.__sweep.cssPath(items[0]);
        }).catch(() => panelPath);
        const detail = drawerRoot ? await page.evaluate((p) => window.__sweep.measure(p, 40, 3), drawerRoot).catch(() => null) : null;
        const triggerNode = await page.evaluate((p) => window.__sweep.measureOne(p), cand.path).catch(() => null);
        return {
          trigger: {
            selector: cand.path,
            action: 'click menu/hamburger trigger',
            how: click.how,
            identifiedBy: cand.why,
            box: cand.box,
          },
          opened: true,
          attempts,
          verification: {
            method: ariaResult?.opened
              ? `aria-controls target "${aria.targetPath.split('>').slice(-1)[0]}" became visible`
              : (navPanel ? 'new panel with >=3 links appeared' : 'off-canvas nav anchors moved on-screen'),
            ariaControls: aria ? { target: aria.targetPath, opened: Boolean(ariaResult?.opened) } : null,
            navBefore: {
              count: before.nav.count, onscreen: before.nav.onscreenCount, offscreen: before.nav.offscreenCount,
              minCx: before.nav.minCx, medianCx: before.nav.medianCx,
              sample: before.nav.items.slice(0, 6).map((i) => ({ text: i.text, cx: i.box.cx, onscreen: i.onscreen })),
            },
            navAfter: {
              count: after.nav.count, onscreen: after.nav.onscreenCount, offscreen: after.nav.offscreenCount,
              minCx: after.nav.minCx, medianCx: after.nav.medianCx,
              sample: after.nav.items.slice(0, 6).map((i) => ({ text: i.text, cx: i.box.cx, onscreen: i.onscreen })),
            },
            deltaOnscreen: cameOnscreen,
            deltaMinCx: minCxMoved,
            navMoved: cameOnscreen >= 2 || crossedZero,
          },
          drawerLike,
          archetype: drawerLike ? 'off-canvas drawer nav' : 'panel/dropdown reveal on an inline nav',
          drawerPath: drawerRoot,
          // Contents come from the post-open nav geometry, not from the panel subtree: a deep
          // theme wrapper can push the anchors below any sane BFS depth and report zero links.
          links: after.nav.items.map((i) => ({ text: i.text, href: i.href, box: i.box, onscreen: i.onscreen })),
          computed: [triggerNode, ...(detail?.nodes || [])].filter(Boolean),
          box: detail?.box || (navPanel ? navPanel.box : null),
          domFragment: detail?.fragment || null,
        };
      }
      // undo before the next click (same candidate via dispatch, or the next candidate)
      await clickPath(page, cand.path, { mode }).catch(() => {});
      await page.keyboard.press('Escape').catch(() => {});
      await settle(page, 250);
    }
  }
  warn('drawer-open', `tried ${attempts.length} trigger candidate(s); none moved the nav on-screen or revealed a link panel`);
  const reason = attempts.map((a) => `${a.path.split('>').slice(-2).join('>')} (${(a.why || []).join('; ')}) -> onscreen ${a.navOnscreenBefore}->${a.navOnscreenAfter}`).join(' | ');
  throw new Error(`no verified drawer open. ${clampText(reason, 400)}`);
}

/**
 * cart-open / search-open / account-open — one icon trigger, verified by what appears.
 * `account` may navigate; that is detected and recorded rather than treated as a failure.
 */
async function openIconPanel(page, baseSnap, kind, cap, warn, used = new Set()) {
  await ensureHelpers(page);
  const before = baseSnap || await snapshot(page);
  const all = await page.evaluate((k) => window.__sweep.triggers(k), kind);
  // A trigger already proven to be (say) the search control must not be re-reported as the
  // account control just because its ranking regex also matched.
  const cands = all.filter((c) => !used.has(c.path));
  if (!cands.length) {
    throw new Error(all.length
      ? `no unused ${kind} trigger candidate (top ${all.length} already claimed by another control)`
      : `no ${kind} trigger candidate found`);
  }

  // A search box that is ALREADY visible has no open state to capture. That is a finding, not
  // a failure: record the resting input instead of hunting for an overlay that cannot appear.
  if (kind === 'search' && before.visibleSearchInputs > 0) {
    const inputPath = await page.evaluate(() => {
      const el = Array.from(document.querySelectorAll('input[type="search"],input[name*="q" i],[role="searchbox"]'))
        .find((n) => window.__sweep.rendered(n));
      return el ? window.__sweep.cssPath(el) : null;
    }).catch(() => null);
    const detail = inputPath ? await page.evaluate((p) => window.__sweep.measure(p, 8, 1), inputPath).catch(() => null) : null;
    return {
      trigger: { selector: inputPath, action: 'none', identifiedBy: ['search input already rendered at rest'] },
      opened: false,
      via: 'search input visible at rest — no overlay state exists',
      alwaysVisible: true,
      computed: detail?.nodes || [],
      box: detail?.box || null,
      domFragment: detail?.fragment || null,
    };
  }
  const attempts = [];
  const t0 = nowMs();
  for (const cand of cands.slice(0, 3)) {
    if (nowMs() - t0 > cap - 1500) break;
    for (const mode of ['auto', 'dispatch']) {
      if (nowMs() - t0 > cap - 1500) break;
      const urlBefore = page.url();
      const aria = await ariaOpenCheck(page, cand.path);
      const click = await clickPath(page, cand.path, { mode });
      if (!click.ok) { attempts.push({ path: cand.path, why: cand.why, how: click.how, success: false, note: 'click did not land' }); break; }
      await settle(page, kind === 'cart' ? 620 : 460);
      // Account/login controls usually NAVIGATE. Give the navigation a beat to commit before
      // deciding nothing happened, otherwise the state is scored on a page still in flight.
      if (kind === 'account') await page.waitForLoadState('domcontentloaded', { timeout: 1500 }).catch(() => {});
      let navigated = false;
      try { navigated = page.url() !== urlBefore; } catch { /* ignore */ }
      if (navigated) {
        await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {});
        await freeze(page);
        await ensureHelpers(page);
        const landed = await snapshot(page).catch(() => null);
        const regions = await page.evaluate(() => window.__sweep.regions(['header'])).catch(() => ({}));
        return {
          trigger: { selector: cand.path, action: `click ${kind} icon`, how: click.how, identifiedBy: cand.why, box: cand.box },
          opened: true,
          via: 'navigation',
          navigatedTo: page.url(),
          attempts,
          computed: regions.header?.nodes || [],
          box: landed?.header?.box || null,
          domFragment: regions.header?.fragment || null,
        };
      }
      const ariaResult = aria ? await aria.after() : null;
      const after = await snapshot(page);
      const { appeared, moved } = diffPanels(before, after);
      const pool = [...appeared, ...moved];
      if (ariaResult?.opened && !pool.some((p) => p.path === aria.targetPath)) {
        pool.push({ ...ariaResult.now, path: aria.targetPath, box: ariaResult.now.contentBox || ariaResult.now.box });
      }
      const vp = page.viewportSize() || { width: 1440, height: 900 };
      // Side-drawer geometry: a tall, narrow, fixed panel flush against a viewport edge.
      const drawerish = (p) => p.position === 'fixed' && p.box.h >= vp.height * 0.6 &&
        p.box.w <= vp.width * 0.6 && (p.box.x + p.box.w >= vp.width - 8 || p.box.x <= 8);
      let panel = null;
      if (kind === 'cart') {
        // Tight wording only. A loose /bag/ test matched Chumbak's "Bags & Accessories" nav
        // dropdown and recorded a mega-menu as the cart drawer.
        const CART_PANEL = /your (cart|bag)|shopping (cart|bag)|cart is empty|bag is empty|cart is feeling|subtotal|proceed to checkout|view cart|checkout/i;
        panel = pool.filter((p) => CART_PANEL.test(p.text) || (p.hasPrice && /cart|bag|basket/i.test(p.text)) ||
          (drawerish(p) && /cart|bag|basket|empty/i.test(p.text)) ||
          (ariaResult?.opened && p.path === aria.targetPath && /cart|bag|basket/i.test(aria.targetPath)))
          .sort((a, b) => b.area - a.area)[0] || null;
      } else if (kind === 'search') {
        panel = pool.filter((p) => p.inputCount > 0).sort((a, b) => b.area - a.area)[0] || null;
        if (!panel && after.visibleSearchInputs > before.visibleSearchInputs) {
          panel = pool.sort((a, b) => b.area - a.area)[0] || null;
        }
      } else {
        // Account: a bare input is not enough (a search modal has two). Demand account wording.
        panel = pool.filter((p) => /log ?in|sign ?in|sign ?up|account|password|register|my orders/i.test(p.text))
          .sort((a, b) => b.area - a.area)[0] || null;
      }
      const focusIsInput = kind === 'search' &&
        (after.focused?.tag === 'input' || after.focused?.type === 'search') &&
        after.focused?.path !== before.focused?.path;
      const searchAppeared = kind === 'search' && after.visibleSearchInputs > before.visibleSearchInputs;
      const success = Boolean(panel) || focusIsInput || searchAppeared;
      attempts.push({
        path: cand.path, why: cand.why, how: click.how, success,
        panelsBefore: before.panels.length, panelsAfter: after.panels.length,
        searchInputsBefore: before.visibleSearchInputs, searchInputsAfter: after.visibleSearchInputs,
        ariaControls: aria ? {
          target: aria.targetPath,
          opened: Boolean(ariaResult?.opened),
          renderedBefore: aria.before?.rendered ?? null,
          renderedAfter: ariaResult?.now?.rendered ?? null,
        } : null,
      });
      if (success) {
        const detailPath = panel ? panel.path : (after.focused?.path || null);
        const detail = detailPath ? await page.evaluate((p) => window.__sweep.measure(p, 34, 3), detailPath).catch(() => null) : null;
        const triggerNode = await page.evaluate((p) => window.__sweep.measureOne(p), cand.path).catch(() => null);
        return {
          trigger: { selector: cand.path, action: `click ${kind} icon`, how: click.how, identifiedBy: cand.why, box: cand.box },
          opened: true,
          via: panel
            ? (ariaResult?.opened && panel.path === aria.targetPath
              ? 'aria-controls target became visible' : 'panel appeared')
            : (focusIsInput ? 'search input focused' : 'search input became visible'),
          panel: panel ? {
            path: panel.path, box: panel.box, area: panel.area, zIndex: panel.zIndex,
            position: panel.position, hasPrice: panel.hasPrice, linkCount: panel.linkCount,
            inputCount: panel.inputCount, text: clampText(panel.text, 160),
          } : null,
          attempts,
          computed: [triggerNode, ...(detail?.nodes || [])].filter(Boolean),
          box: detail?.box || panel?.box || null,
          domFragment: detail?.fragment || null,
        };
      }
      await page.keyboard.press('Escape').catch(() => {});
      await settle(page, 220);
    }
  }

  // Last resort for account: follow the control's own href. Deterministic, and the landed page
  // IS the account state. (Read-only: the sweep never types into a login form.)
  //
  // UNTRUSTED INPUT: `href` is an attribute off the merchant's page and is resolved
  // and navigated to as-is. It is matched only on wording, not on scheme or origin,
  // so a hostile storefront could point this at another host — or at a non-http
  // scheme — and have the sweep record what it finds there. Everything downstream
  // treats the result as one more measurement, and this module is not on the clone
  // path today; a scheme/origin allowlist (as in capture.mjs::discoverPages) is the
  // fix before anything automated calls sweepSite on arbitrary URLs.
  if (kind === 'account') {
    const href = cands.map((c) => c.attrs && c.attrs.href).find((h) => h && /account|login|signin|sign-in|customer/i.test(h));
    if (href) {
      try {
        const target = new URL(href, page.url()).toString();
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 12_000 });
        await freeze(page);
        await ensureHelpers(page);
        await settle(page, 300);
        const landed = await snapshot(page);
        const regions = await page.evaluate(() => window.__sweep.regions(['header'])).catch(() => ({}));
        const formPath = await page.evaluate(() => {
          const f = Array.from(document.querySelectorAll('form')).find((x) => window.__sweep.rendered(x) &&
            x.querySelector('input[type="email"],input[type="password"],input[name="customer[email]"]'));
          return f ? window.__sweep.cssPath(f) : null;
        }).catch(() => null);
        const form = formPath ? await page.evaluate((p) => window.__sweep.measure(p, 22, 3), formPath).catch(() => null) : null;
        return {
          trigger: { selector: cands[0].path, action: 'follow account control href', identifiedBy: cands[0].why, href },
          opened: true,
          via: 'navigation (href followed)',
          navigatedTo: page.url(),
          attempts,
          computed: [...(form?.nodes || []), ...(regions.header?.nodes || [])],
          box: form?.box || landed?.header?.box || null,
          domFragment: form?.fragment || regions.header?.fragment || null,
        };
      } catch (err) {
        warn('account-open', `href follow to ${clampText(href, 80)} failed: ${errMsg(err)}`);
      }
    }
  }
  let diagnostic = '';
  // A trigger that declares aria-controls for an id that is not in the DOM is the clearest
  // possible explanation of a non-opening panel (Chumbak's cart icon points at #cart-drawer,
  // which the theme never renders on the home page).
  const danglingAria = await page.evaluate((paths) => paths.map((p) => {
    const el = window.__sweep.byPath(p);
    const id = el && el.getAttribute ? el.getAttribute('aria-controls') : null;
    if (!id) return null;
    return document.getElementById(id) ? null : id;
  }).filter(Boolean), cands.map((c) => c.path)).catch(() => []);
  if (danglingAria.length) {
    diagnostic = ` — the trigger declares aria-controls="${danglingAria[0]}" but no element with that id exists in the DOM`;
  }
  if (kind === 'account' && !diagnostic) {
    const links = await page.evaluate(() => Array.from(document.querySelectorAll('a[href*="account" i],a[href*="login" i],a[href*="signin" i]'))
      .slice(0, 4).map((a) => ({ href: a.getAttribute('href'), rendered: window.__sweep.rendered(a) }))).catch(() => []);
    if (links.length && !links.some((l) => l.rendered)) {
      diagnostic = ` — the only account links on the page (${links.map((l) => l.href).join(', ')}) are not rendered at ${page.viewportSize()?.width}px, i.e. this viewport exposes no account control outside the drawer`;
    }
  }
  warn(`${kind}-open`, `tried ${attempts.length} candidate(s); nothing verifiable appeared${diagnostic}`);
  throw new Error(`no verified ${kind} panel${diagnostic}. tried: ${clampText(attempts.map((a) => a.path.split('>').slice(-2).join('>')).join(', '), 240)}`);
}

/* ------------------------------------------------------------------- sweepSite */

/**
 * Own a browser, load `url`, sweep the home page, then discover one PDP and sweep its
 * product states. Always closes the browser.
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.timeoutMs] total budget (default 60000; 120000+ recommended to reach
 *   every state including the PDP pass and the mobile pass)
 * @param {{width:number,height:number}[]} [opts.viewports]
 * @param {boolean} [opts.pdp] set false to skip PDP discovery
 * @returns {Promise<{url:string,states:object[],warnings:object[],timings:object,pages:object[]}>}
 */
export async function sweepSite(url, {
  signal,
  timeoutMs = 60_000,
  viewports = DEFAULT_VIEWPORTS,
  stateTimeoutMs = DEFAULT_STATE_TIMEOUT_MS,
  pdp = true,
  screenshots = true,
} = {}) {
  const started = nowMs();
  const deadline = started + timeoutMs;
  const warnings = [];
  const states = [];
  const pages = [];
  const timings = { totalMs: 0, budgetMs: timeoutMs, navMs: 0, homeMs: 0, pdpMs: 0 };
  let browser = null;

  const aborted = () => Boolean(signal && signal.aborted);

  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--disable-blink-features=AutomationControlled', '--force-prefers-reduced-motion'],
    });
    const context = await browser.newContext({
      viewport: viewports[0] || DEFAULT_VIEWPORTS[0],
      userAgent: UA,
      locale: 'en-IN',
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
      bypassCSP: true,
    });
    context.setDefaultTimeout(12_000);
    await context.addInitScript(({ css }) => {
      const add = () => {
        if (document.getElementById('__sweep_freeze')) return;
        const s = document.createElement('style');
        s.id = '__sweep_freeze';
        s.textContent = css;
        (document.head || document.documentElement).appendChild(s);
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add, { once: true });
      else add();
    }, { css: FREEZE_CSS });

    const page = await context.newPage();
    const t0 = nowMs();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(25_000, timeoutMs) });
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {
      warnings.push({ state: 'load', page: 'site', message: 'networkidle not reached in 8s — measured anyway' });
    });
    await page.evaluate(() => (document.fonts ? document.fonts.ready : true)).catch(() => {});
    timings.navMs = nowMs() - t0;

    if (aborted()) {
      warnings.push({ state: 'abort', message: 'aborted by signal before the home sweep' });
      timings.totalMs = nowMs() - started;
      return { url, states, warnings, timings, pages };
    }

    // ---- home pass: everything except the PDP-only states
    const homeBudget = pdp ? Math.max(8_000, Math.floor((deadline - nowMs()) * 0.72)) : (deadline - nowMs());
    const h0 = nowMs();
    const home = await sweepPage(page, {
      viewports,
      timeoutMs: Math.max(5_000, Math.min(homeBudget, deadline - nowMs())),
      stateTimeoutMs,
      screenshots,
    });
    timings.homeMs = nowMs() - h0;
    for (const s of home.states) states.push({ ...s, page: 'home', pageUrl: s.url });
    for (const w of home.warnings) warnings.push({ ...w, page: 'home' });
    timings.home = home.timings;
    pages.push({ page: 'home', url: page.url(), states: home.states.map((s) => s.name) });

    // ---- PDP pass
    if (pdp && !aborted() && deadline - nowMs() > 9_000) {
      let pdpUrl = null;
      // Same untrusted-href caveat as the account fallback above: this is a link
      // off the merchant's home page and it is navigated to without an origin or
      // scheme check.
      try {
        pdpUrl = await page.evaluate(() => {
          const pick = (sel) => Array.from(document.querySelectorAll(sel))
            .map((a) => a.href)
            .find((h) => h && !/\/collections\/.+\/products\/?$/.test(h));
          return pick('a[href*="/products/"]') || pick('a[href*="/product/"]') ||
            pick('a[href*="/p/"]') || pick('a[href*="-p-"]') || null;
        });
      } catch { pdpUrl = null; }
      if (!pdpUrl) {
        warnings.push({ state: 'pdp-*', message: 'no PDP link found on the home page — PDP states skipped', skipped: true });
      } else {
        const p0 = nowMs();
        try {
          await page.goto(pdpUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
          await page.waitForLoadState('networkidle', { timeout: 6_000 }).catch(() => {});
          const pdpSweep = await sweepPage(page, {
            viewports: [viewports[0] || DEFAULT_VIEWPORTS[0]],
            timeoutMs: Math.max(4_000, deadline - nowMs()),
            stateTimeoutMs,
            states: ['pdp-rest', 'pdp-variant-selected', 'pdp-accordion-open'],
            screenshots,
          });
          for (const s of pdpSweep.states) states.push({ ...s, page: 'pdp', pageUrl: pdpUrl });
          for (const w of pdpSweep.warnings) warnings.push({ ...w, page: 'pdp' });
          timings.pdp = pdpSweep.timings;
          pages.push({ page: 'pdp', url: pdpUrl, states: pdpSweep.states.map((s) => s.name) });
        } catch (err) {
          warnings.push({ state: 'pdp-*', message: `PDP pass failed: ${errMsg(err)}`, page: 'pdp' });
        }
        timings.pdpMs = nowMs() - p0;
      }
    } else if (pdp) {
      warnings.push({ state: 'pdp-*', message: `PDP pass skipped: ${Math.max(0, deadline - nowMs())}ms of budget left`, skipped: true });
    }

    timings.totalMs = nowMs() - started;
    return { url, states, warnings, timings, pages };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

/* --------------------------------------------------------------- introspection */

/** Compact, printable summary. Callers print; this module never does. */
export function summariseSweep(sweep) {
  return {
    url: sweep.url || null,
    totalMs: sweep.timings?.totalMs ?? null,
    states: (sweep.states || []).map((s) => ({
      name: s.name,
      page: s.page || 'home',
      viewport: `${s.viewport.width}x${s.viewport.height}`,
      ok: true,
      detail: s.name.includes('drawer')
        ? `nav onscreen ${s.verification?.navBefore?.onscreen} -> ${s.verification?.navAfter?.onscreen}, minCx ${s.verification?.navBefore?.minCx} -> ${s.verification?.navAfter?.minCx}`
        : s.name === 'nav-hover' ? `${s.hoverStyleChanges} hover style change(s), ${s.megaMenus} panel(s)`
          : s.name === 'sticky-header' ? `sticky=${s.sticky} compact=${s.compact} h ${s.heightBefore}->${s.heightAfter}`
            : s.name === 'pdp-variant-selected' ? `priceChanged=${s.priceChanged} imageChanged=${s.imageChanged}`
              : s.via || (s.regions ? `${Object.entries(s.regions).filter(([, v]) => v.found).length} regions` : ''),
      nodes: (s.computed || []).length,
      screenshotBytes: s.screenshot ? s.screenshot.length : 0,
    })),
    failures: (sweep.warnings || []).filter((w) => w.failed || w.skipped)
      .map((w) => ({ state: w.state, page: w.page || 'home', why: w.message })),
    notes: (sweep.warnings || []).filter((w) => !w.failed && !w.skipped)
      .map((w) => ({ state: w.state, page: w.page || 'home', note: w.message })),
  };
}
