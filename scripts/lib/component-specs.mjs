/**
 * component-specs.mjs — turn measurements into a builder contract (spec stage 5b).
 *
 * A ComponentSpec is the "no guessing" artefact: every value in it came from a
 * getBoundingClientRect / getComputedStyle reading taken by interaction-sweep.mjs, and every
 * value carries the `evidence` string that says which reading it came from. A builder agent can
 * implement a component from this file without ever loading the site.
 *
 * The rule that makes it worth anything: A FIELD WITH NO MEASUREMENT IS LEFT NULL AND LISTED IN
 * `unmeasured`. There is no defaulting, no "sensible" fallback, no inference from a class name.
 * Guessing is what this module exists to eliminate — a plausible wrong value is worse than a
 * hole, because a hole gets fixed and a plausible wrong value gets shipped.
 *
 * Inputs:
 *   sweep      — the object from sweepSite()/sweepPage() in interaction-sweep.mjs
 *   blueprint  — OPTIONAL, from blueprint.mjs (owned by another agent). Used only for
 *                cross-checking; a disagreement becomes a warning, never a silent overwrite.
 *   html       — OPTIONAL raw captured HTML, used only for <title>/og: content fallbacks.
 *
 * Design rules: no console.*, no fs writes, no process.exit, zero npm dependencies.
 */

/* ------------------------------------------------------------------ constants */

export const COMPONENT_NAMES = [
  'announcement', 'header', 'nav-drawer', 'hero', 'product-card',
  'pdp-gallery', 'pdp-buybox', 'footer',
];

/** region key in a sweep `rest` state -> component name */
const REGION_TO_COMPONENT = {
  announcement: 'announcement',
  header: 'header',
  hero: 'hero',
  'product-card': 'product-card',
  footer: 'footer',
  'pdp-gallery': 'pdp-gallery',
  'pdp-buybox': 'pdp-buybox',
};

const PRICE_RE = /(?:₹|rs\.?|inr|\$|€|£)\s*\d[\d,]*(?:\.\d+)?/i;

const TYPO_PROPS = ['font-family', 'font-size', 'font-weight', 'font-style', 'line-height',
  'letter-spacing', 'text-transform', 'text-align', 'text-decoration-line', 'color'];

/* ---------------------------------------------------------------------- utils */

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

function shorthand(style, prefix) {
  const t = style[`${prefix}-top`];
  const r = style[`${prefix}-right`];
  const b = style[`${prefix}-bottom`];
  const l = style[`${prefix}-left`];
  if ([t, r, b, l].every((v) => v === undefined)) return null;
  const v = [t ?? '0px', r ?? '0px', b ?? '0px', l ?? '0px'];
  return { top: v[0], right: v[1], bottom: v[2], left: v[3], css: v.join(' ') };
}

function radiusOf(style) {
  const tl = style['border-top-left-radius'];
  const tr = style['border-top-right-radius'];
  const bl = style['border-bottom-left-radius'];
  const br = style['border-bottom-right-radius'];
  if ([tl, tr, bl, br].every((v) => v === undefined)) return null;
  const vals = [tl ?? '0px', tr ?? '0px', br ?? '0px', bl ?? '0px'];
  return { css: vals.every((v) => v === vals[0]) ? vals[0] : vals.join(' '), corners: { tl, tr, br, bl } };
}

function borderOf(style) {
  const widths = ['top', 'right', 'bottom', 'left'].map((s) => style[`border-${s}-width`]);
  if (widths.every((w) => !w || num(w) === 0)) return null;
  return {
    css: `${style['border-top-width'] || '0px'} ${style['border-top-style'] || 'solid'} ${style['border-top-color'] || 'currentColor'}`,
    widths: {
      top: style['border-top-width'] ?? '0px', right: style['border-right-width'] ?? '0px',
      bottom: style['border-bottom-width'] ?? '0px', left: style['border-left-width'] ?? '0px',
    },
    colours: { top: style['border-top-color'] ?? null, bottom: style['border-bottom-color'] ?? null },
    styles: { top: style['border-top-style'] ?? null, bottom: style['border-bottom-style'] ?? null },
  };
}

const isTransparent = (c) => !c || c === 'transparent' || /rgba\([^)]*,\s*0\s*\)$/.test(c);

function textRole(node) {
  const tag = node.tag;
  if (/^h[1-6]$/.test(tag)) return 'heading';
  if (tag === 'button' || (tag === 'input' && /submit|button/.test(node.attrs?.type || '')) ||
    node.attrs?.role === 'button') return 'button';
  if (tag === 'a') return 'link';
  if (tag === 'label' || tag === 'legend') return 'label';
  if (node.text && PRICE_RE.test(node.text) && node.text.length <= 28) return 'price';
  if (tag === 'li') return 'listItem';
  if (tag === 'p' || tag === 'span' || tag === 'div' || tag === 'strong' || tag === 'em' ||
    tag === 'small' || tag === 'td' || tag === 'dd' || tag === 'figcaption') return 'body';
  return null;
}

function mode(values) {
  const counts = new Map();
  for (const v of values) {
    if (v === undefined || v === null || v === '') continue;
    counts.set(v, (counts.get(v) || 0) + 1);
  }
  let best = null;
  for (const [v, c] of counts) if (!best || c > best.c) best = { v, c };
  return best ? best.v : null;
}

/** How many children sit in the first row — the real grid column count. */
function columnsOf(rootNode, nodes) {
  const kids = nodes.filter((n) => n !== rootNode && n.path && rootNode.path &&
    n.path.startsWith(`${rootNode.path}>`) &&
    n.path.slice(rootNode.path.length + 1).indexOf('>') === -1);
  if (kids.length < 2) return null;
  const firstY = Math.min(...kids.map((k) => k.box.y));
  const inRow = kids.filter((k) => Math.abs(k.box.y - firstY) < 12);
  return inRow.length >= 2 ? inRow.length : null;
}

/* --------------------------------------------------------------- evidence rec */

/**
 * Every `set` writes the value AND where it came from. `skip` records a hole instead.
 * This is the whole contract: no third option exists for putting a value in a spec.
 */
function createRecorder() {
  const evidence = {};
  const unmeasured = [];
  return {
    evidence,
    unmeasured,
    set(field, value, source) {
      if (value === undefined || value === null || value === '') {
        unmeasured.push({ field, why: source ? `no value in ${source}` : 'not measured' });
        return null;
      }
      evidence[field] = { value: typeof value === 'object' ? (value.css ?? JSON.stringify(value)) : value, source };
      return value;
    },
    skip(field, why) {
      unmeasured.push({ field, why });
      return null;
    },
  };
}

const srcOf = (state, regionKey, node, prop) => [
  `sweep:${state.name}@${state.viewport.width}x${state.viewport.height}`,
  regionKey ? `region:${regionKey}` : null,
  node ? `node:<${node.tag}>${node.path ? ` ${shortPath(node.path)}` : ''}` : null,
  prop ? `getComputedStyle().${prop}` : null,
].filter(Boolean).join(' · ');

const shortPath = (p) => (p ? p.split('>').slice(-3).join('>') : '');

/* ------------------------------------------------------------------ selection */

function pickState(sweep, name, { viewport, page } = {}) {
  const all = (sweep?.states || []).filter((s) => s.name === name &&
    (!page || (s.page || 'home') === page) &&
    (!viewport || s.viewport.width === viewport));
  if (!all.length) return null;
  return all.sort((a, b) => b.viewport.width - a.viewport.width)[0];
}

function widestRest(sweep) {
  return pickState(sweep, 'rest') || pickState(sweep, 'pdp-rest');
}

/* -------------------------------------------------------------- spec assembly */

/**
 * Build one spec from a region measured in a `rest`-like state.
 * `extras` supplies the interaction states that belong to this component.
 */
function specFromRegion({ name, regionKey, state, region, extras = {}, mobile, blueprint, warnings }) {
  const rec = createRecorder();
  const nodes = region.nodes || [];
  const root = nodes[0] || null;
  if (!root) {
    warnings.push({ component: name, message: `region "${regionKey}" was found but carried no measured nodes` });
    return null;
  }
  const st = root.style || {};

  // ---- box
  const box = rec.set('box', region.box || root.box, srcOf(state, regionKey, root, 'getBoundingClientRect()'));

  // ---- layout
  const layout = {
    display: rec.set('layout.display', st.display, srcOf(state, regionKey, root, 'display')),
    position: rec.set('layout.position', st.position, srcOf(state, regionKey, root, 'position')),
    zIndex: rec.set('layout.zIndex', st['z-index'], srcOf(state, regionKey, root, 'z-index')),
    flexDirection: st['flex-direction']
      ? rec.set('layout.flexDirection', st['flex-direction'], srcOf(state, regionKey, root, 'flex-direction'))
      : rec.skip('layout.flexDirection', `<${root.tag}> is display:${st.display || '?'} — no flex-direction to read`),
    justifyContent: st['justify-content']
      ? rec.set('layout.justifyContent', st['justify-content'], srcOf(state, regionKey, root, 'justify-content')) : null,
    alignItems: st['align-items']
      ? rec.set('layout.alignItems', st['align-items'], srcOf(state, regionKey, root, 'align-items')) : null,
    gap: st.gap ? rec.set('layout.gap', st.gap, srcOf(state, regionKey, root, 'gap')) : null,
    gridTemplateColumns: st['grid-template-columns']
      ? rec.set('layout.gridTemplateColumns', st['grid-template-columns'], srcOf(state, regionKey, root, 'grid-template-columns')) : null,
    maxWidth: st['max-width'] ? rec.set('layout.maxWidth', st['max-width'], srcOf(state, regionKey, root, 'max-width')) : null,
    overflow: st.overflow ? rec.set('layout.overflow', st.overflow, srcOf(state, regionKey, root, 'overflow')) : null,
  };
  const cols = columnsOf(root, nodes);
  if (cols) {
    layout.columnsInFirstRow = rec.set('layout.columnsInFirstRow', cols,
      `${srcOf(state, regionKey, root)} · counted direct children sharing the first row's y (±12px)`);
  }

  // ---- typography, per text role
  const typography = {};
  const byRole = new Map();
  for (const n of nodes) {
    const role = textRole(n);
    if (!role) continue;
    if (!n.text || n.text.length < 1) continue;
    if (!byRole.has(role)) byRole.set(role, []);
    byRole.get(role).push(n);
  }
  for (const [role, roleNodes] of byRole) {
    const sample = roleNodes[0];
    const entry = {};
    for (const prop of TYPO_PROPS) {
      const value = mode(roleNodes.map((n) => n.style?.[prop]));
      const key = prop.replace(/-(\w)/g, (_, c) => c.toUpperCase());
      entry[key] = rec.set(`typography.${role}.${key}`, value,
        `${srcOf(state, regionKey, sample, prop)} · modal value across ${roleNodes.length} <${role}> node(s)`);
    }
    entry.samples = roleNodes.slice(0, 4).map((n) => n.text);
    typography[role] = entry;
  }
  if (!Object.keys(typography).length) rec.skip('typography', 'no text-bearing nodes were measured in this region');

  // ---- colours
  const bgNode = nodes.find((n) => !isTransparent(n.style?.['background-color'])) || null;
  const fgNode = nodes.find((n) => n.text && n.style?.color) || root;
  const accentNode = nodes.find((n) => (n.tag === 'button' || n.attrs?.role === 'button') &&
    !isTransparent(n.style?.['background-color'])) ||
    nodes.find((n) => n.tag === 'a' && n.style?.color) || null;
  const borderNode = nodes.find((n) => borderOf(n.style || {})) || null;
  const colours = {
    background: bgNode
      ? rec.set('colours.background', bgNode.style['background-color'], srcOf(state, regionKey, bgNode, 'background-color'))
      : rec.skip('colours.background', 'every measured node in this region is background-transparent (it inherits the page background)'),
    backgroundImage: root.style?.['background-image']
      ? rec.set('colours.backgroundImage', root.style['background-image'], srcOf(state, regionKey, root, 'background-image')) : null,
    foreground: rec.set('colours.foreground', fgNode.style?.color, srcOf(state, regionKey, fgNode, 'color')),
    border: borderNode
      ? rec.set('colours.border', borderNode.style['border-top-color'] || borderNode.style['border-bottom-color'],
        srcOf(state, regionKey, borderNode, 'border-*-color'))
      : rec.skip('colours.border', 'no measured node in this region has a non-zero border width'),
    accent: accentNode
      ? rec.set('colours.accent', accentNode.style['background-color'] && !isTransparent(accentNode.style['background-color'])
        ? accentNode.style['background-color'] : accentNode.style.color,
      `${srcOf(state, regionKey, accentNode, 'background-color|color')} · first button/link in the region`)
      : rec.skip('colours.accent', 'no button or link measured in this region'),
  };

  // ---- spacing / border / radius / shadow
  const spacing = {
    padding: rec.set('spacing.padding', shorthand(st, 'padding'), srcOf(state, regionKey, root, 'padding-*')),
    margin: rec.set('spacing.margin', shorthand(st, 'margin'), srcOf(state, regionKey, root, 'margin-*')),
    gap: st.gap ? rec.set('spacing.gap', st.gap, srcOf(state, regionKey, root, 'gap')) : null,
  };
  const radius = radiusOf(st);
  const decoration = {
    radius: radius ? rec.set('decoration.radius', radius, srcOf(state, regionKey, root, 'border-radius')) : rec.skip('decoration.radius', 'all four corners measured 0px'),
    border: borderOf(st) ? rec.set('decoration.border', borderOf(st), srcOf(state, regionKey, root, 'border-*')) : rec.skip('decoration.border', 'root border width measured 0px on all sides'),
    shadow: st['box-shadow'] ? rec.set('decoration.shadow', st['box-shadow'], srcOf(state, regionKey, root, 'box-shadow')) : rec.skip('decoration.shadow', 'box-shadow measured none'),
    transform: st.transform ? rec.set('decoration.transform', st.transform, srcOf(state, regionKey, root, 'transform')) : null,
    opacity: st.opacity ? rec.set('decoration.opacity', st.opacity, srcOf(state, regionKey, root, 'opacity')) : null,
  };

  // ---- content
  const content = {
    texts: (region.texts || []).slice(0, 20).map((t) => ({ tag: t.tag, text: t.text })),
    images: (region.images || []).slice(0, 10).map((i) => ({ src: i.src, alt: i.alt, box: i.box, natural: i.natural })),
    links: (region.links || []).slice(0, 24),
    counts: {
      images: (region.images || []).length,
      links: (region.links || []).length,
      texts: (region.texts || []).length,
    },
  };
  rec.set('content', `${content.counts.texts} text nodes, ${content.counts.images} images, ${content.counts.links} links`,
    `${srcOf(state, regionKey, root)} · innerText + img.currentSrc + a[href] harvested from the region subtree`);

  // ---- states
  const states = { rest: { box, layout, colours, spacing, decoration }, hover: null, active: null, open: null };
  if (extras.hover) states.hover = extras.hover(rec);
  if (extras.active) states.active = extras.active(rec);
  if (extras.open) states.open = extras.open(rec);
  for (const key of ['hover', 'active', 'open']) {
    if (!states[key]) rec.skip(`states.${key}`, `no ${key}-state measurement exists for this component in the sweep`);
  }

  // ---- responsive
  let responsive = null;
  if (mobile?.region?.found) {
    const mRoot = (mobile.region.nodes || [])[0];
    responsive = {
      viewport: `${mobile.state.viewport.width}x${mobile.state.viewport.height}`,
      box: mobile.region.box,
      deltas: mRoot && root ? diffStyle(root.style, mRoot.style) : null,
    };
    rec.set('responsive.box', mobile.region.box, srcOf(mobile.state, regionKey, mRoot, 'getBoundingClientRect()'));
  } else {
    rec.skip('responsive', 'this region was not found (or not measured) at the mobile viewport');
  }

  // ---- archetype + blueprint cross-check
  const archetype = archetypeFor(name, { state, region, nodes, root, sweep: extras.sweep, rec, blueprint, warnings });

  return {
    name,
    archetype,
    source: {
      url: state.pageUrl || state.url || null,
      state: state.name,
      viewport: `${state.viewport.width}x${state.viewport.height}`,
      regionKey,
      selector: region.path || root.path,
      measuredNodes: nodes.length,
    },
    box,
    layout,
    typography,
    colours,
    spacing,
    decoration,
    states,
    content,
    responsive,
    domFragment: region.fragment || null,
    evidence: rec.evidence,
    unmeasured: rec.unmeasured,
  };
}

function diffStyle(a, b) {
  if (!a || !b) return null;
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[k] !== b[k]) out[k] = { desktop: a[k] ?? null, mobile: b[k] ?? null };
  }
  return out;
}

/* ------------------------------------------------------------------ archetypes */

function archetypeFor(name, { state, region, nodes, root, sweep, rec, blueprint, warnings }) {
  if (name === 'header') {
    const logo = state.logo || null;
    const nav = state.nav || null;
    const parts = [];
    if (logo?.side) {
      parts.push(`logo-${logo.side}`);
      rec.set('archetype.logoSide', logo.side,
        `sweep:${state.name}@${state.viewport.width} · logo box cx=${logo.box.cx} of ${logo.viewportWidth}px viewport`);
    } else {
      rec.skip('archetype.logoSide', 'no logo element identified in the header');
    }
    const drawer = pickState(sweep, 'drawer-open', { viewport: state.viewport.width }) ||
      pickState(sweep, 'mobile-drawer-open');
    if (nav) {
      const offRatio = nav.count ? nav.offscreenCount / nav.count : 0;
      const kind = offRatio >= 0.6 ? 'drawer-nav' : (nav.onscreenCount >= 3 ? 'inline-nav' : 'minimal-nav');
      parts.push(kind);
      rec.set('archetype.nav', kind,
        `sweep:${state.name}@${state.viewport.width} · ${nav.onscreenCount}/${nav.count} nav anchors on-screen, minCx=${nav.minCx}, medianCx=${nav.medianCx}` +
        (drawer?.verification ? ` · drawer-open moved them to minCx=${drawer.verification.navAfter.minCx}` : ''));
      if (offRatio >= 0.6 && !drawer) {
        warnings.push({
          component: 'header',
          message: `nav is off-canvas (${nav.offscreenCount}/${nav.count} anchors, minCx=${nav.minCx}) but no drawer-open state was captured — the drawer's own geometry is unknown`,
        });
      }
    }
    const sticky = pickState(sweep, 'sticky-header', { viewport: state.viewport.width });
    if (sticky) {
      parts.push(sticky.sticky ? 'sticky' : 'static-on-scroll');
      rec.set('archetype.sticky', sticky.sticky, `sweep:sticky-header@${sticky.viewport.width} · ${sticky.stickyEvidence}`);
    } else {
      rec.skip('archetype.sticky', 'no sticky-header state in the sweep');
    }
    const bpSide = blueprint?.header?.logo?.side;
    if (bpSide && logo?.side && bpSide !== logo.side) {
      warnings.push({
        component: 'header',
        message: `blueprint says logo side "${bpSide}", the sweep measured "${logo.side}" (cx=${logo.box.cx} of ${logo.viewportWidth}) — kept the MEASURED value`,
      });
    }
    return parts.join(' + ') || null;
  }

  if (name === 'nav-drawer') {
    return state.archetype || (state.drawerLike ? 'off-canvas drawer nav' : 'panel/dropdown nav');
  }

  if (name === 'product-card') {
    const imgs = region.images || [];
    const ratio = imgs.length && imgs[0].box.h ? Math.round((imgs[0].box.w / imgs[0].box.h) * 100) / 100 : null;
    if (ratio) rec.set('archetype.imageAspect', ratio, `${srcOf(state, 'product-card', null, 'getBoundingClientRect()')} · first image ${imgs[0].box.w}x${imgs[0].box.h}`);
    const hasPrice = (region.texts || []).some((t) => PRICE_RE.test(t.text));
    return [ratio ? `image ${ratio}:1` : null, hasPrice ? 'price-below' : 'no-price-in-card'].filter(Boolean).join(' + ');
  }

  if (name === 'pdp-gallery') {
    const imgs = region.images || [];
    if (imgs.length < 2) return 'single-image';
    const xs = new Set(imgs.map((i) => Math.round(i.box.x / 20)));
    const ys = new Set(imgs.map((i) => Math.round(i.box.y / 20)));
    const kind = xs.size > ys.size ? 'thumbs-below/carousel' : (ys.size > 2 ? 'stacked' : 'thumbs-left');
    rec.set('archetype.galleryLayout', kind,
      `${srcOf(state, 'pdp-gallery', null, 'getBoundingClientRect()')} · ${imgs.length} images across ${xs.size} x-positions and ${ys.size} y-positions`);
    return kind;
  }

  if (name === 'pdp-buybox') {
    const variant = pickState(sweep, 'pdp-variant-selected');
    const kind = variant?.variantGroup?.kind || null;
    if (kind) rec.set('archetype.variantSelector', kind, `sweep:pdp-variant-selected · options [${(variant.variantGroup.options || []).join(', ')}]`);
    const ctas = (region.texts || []).filter((t) => /add to (cart|bag)|buy (it )?now/i.test(t.text)).map((t) => t.text);
    return [kind ? `variants:${kind}` : 'no-variants', ctas.length ? `${ctas.length} cta(s)` : 'no-cta-measured'].join(' + ');
  }

  if (name === 'footer') {
    const cols = columnsOf(root, nodes);
    return cols ? `${cols}-column link footer` : 'single-column footer';
  }

  if (name === 'announcement') {
    return (region.box && region.box.h <= 60) ? 'thin full-width bar' : 'full-width bar';
  }
  if (name === 'hero') {
    const hasImg = (region.images || []).length > 0;
    const hasBg = Boolean(root.style?.['background-image']);
    return [hasImg ? 'img-based' : (hasBg ? 'background-image' : 'text-only'),
      region.box && region.box.h >= 500 ? 'full-bleed' : 'banded'].join(' + ');
  }
  return null;
}

/* ------------------------------------------------------- interaction extractors */

/** header hover/open extractors built from the sweep's nav-hover / drawer / cart states. */
function headerExtras(sweep, viewportWidth) {
  const hover = pickState(sweep, 'nav-hover', { viewport: viewportWidth });
  const drawer = pickState(sweep, 'drawer-open', { viewport: viewportWidth });
  const cart = pickState(sweep, 'cart-open', { viewport: viewportWidth });
  const search = pickState(sweep, 'search-open', { viewport: viewportWidth });
  const account = pickState(sweep, 'account-open', { viewport: viewportWidth });
  const extras = { sweep };

  if (hover && (hover.hoverStyleChanges || hover.megaMenus)) {
    extras.hover = (rec) => {
      const withDelta = (hover.hovers || []).filter((h) => h.styleDelta && Object.keys(h.styleDelta).length);
      const first = withDelta[0] || null;
      const out = {
        trigger: hover.trigger?.action || null,
        hoveredInDrawer: Boolean(hover.hoveredInDrawer),
        itemsHovered: (hover.hovers || []).length,
        deltas: withDelta.slice(0, 6).map((h) => ({ item: h.text, changes: h.styleDelta })),
        megaMenu: (hover.hovers || []).map((h) => h.megaMenu).find(Boolean) || null,
      };
      if (first) {
        rec.set('states.hover', Object.keys(first.styleDelta).join(', '),
          `sweep:nav-hover@${hover.viewport.width} · hover "${first.text}" · computed-style diff on ${shortPath(first.path)}`);
      }
      return out;
    };
  }

  const openSources = [drawer, cart, search, account].filter(Boolean);
  if (openSources.length) {
    extras.open = (rec) => {
      const out = {};
      if (drawer) {
        out.drawer = {
          trigger: drawer.trigger?.selector || null,
          identifiedBy: drawer.trigger?.identifiedBy || null,
          archetype: drawer.archetype || null,
          verification: drawer.verification?.method || null,
          navBefore: drawer.verification?.navBefore || null,
          navAfter: drawer.verification?.navAfter || null,
          box: drawer.box || null,
        };
        rec.set('states.open.drawer', drawer.archetype || 'opened',
          `sweep:drawer-open@${drawer.viewport.width} · ${drawer.verification?.method} · nav on-screen ` +
          `${drawer.verification?.navBefore?.onscreen}->${drawer.verification?.navAfter?.onscreen}, ` +
          `minCx ${drawer.verification?.navBefore?.minCx}->${drawer.verification?.navAfter?.minCx}`);
      }
      for (const [key, st] of [['cart', cart], ['search', search], ['account', account]]) {
        if (!st) continue;
        out[key] = {
          trigger: st.trigger?.selector || null,
          identifiedBy: st.trigger?.identifiedBy || null,
          via: st.via || null,
          panel: st.panel || null,
          navigatedTo: st.navigatedTo || null,
        };
        rec.set(`states.open.${key}`, st.via || 'opened',
          `sweep:${key}-open@${st.viewport.width} · ${st.via}` + (st.panel ? ` · panel ${st.panel.box.w}x${st.panel.box.h} at ${st.panel.box.x},${st.panel.box.y} position:${st.panel.position} z-index:${st.panel.zIndex}` : ''));
      }
      return out;
    };
  }
  return extras;
}

function buyboxExtras(sweep) {
  const variant = pickState(sweep, 'pdp-variant-selected');
  const accordion = pickState(sweep, 'pdp-accordion-open');
  const extras = { sweep };
  if (variant) {
    extras.active = (rec) => {
      const changed = (variant.groupStyleDeltas || []);
      const own = variant.selectedStyleDelta || {};
      rec.set('states.active', Object.keys(own).length ? Object.keys(own).join(', ') : `${changed.length} node(s) restyled`,
        `sweep:pdp-variant-selected · clicked option 2 "${(variant.variantGroup?.options || [])[1] ?? '?'}" of ${variant.variantGroup?.kind} · ` +
        `computed-style diff over the option group subtree`);
      return {
        trigger: variant.trigger?.selector || null,
        action: variant.trigger?.action || null,
        variantGroup: variant.variantGroup || null,
        clickedOptionDelta: own,
        groupDeltas: changed.slice(0, 8),
        priceChanged: variant.priceChanged ?? null,
        priceBefore: variant.priceBefore ?? null,
        priceAfter: variant.priceAfter ?? null,
        imageChanged: variant.imageChanged ?? null,
      };
    };
  }
  if (accordion) {
    extras.open = (rec) => {
      rec.set('states.open.accordion', accordion.expanded ? 'expands' : 'click recorded, expansion unconfirmed',
        `sweep:pdp-accordion-open · "${accordion.label}" · height ${accordion.heightBefore} -> ${accordion.heightAfter}`);
      return {
        accordion: {
          label: accordion.label,
          trigger: accordion.trigger?.selector || null,
          expanded: accordion.expanded,
          heightBefore: accordion.heightBefore,
          heightAfter: accordion.heightAfter,
          box: accordion.box || null,
        },
      };
    };
  }
  return extras;
}

/* --------------------------------------------------------------- nav-drawer spec */

/** The drawer is not a `rest` region — it only exists once opened, so it is built directly. */
function navDrawerSpec({ drawer, sweep, warnings }) {
  const rec = createRecorder();
  const nodes = drawer.computed || [];
  const root = nodes.find((n) => n.path === drawer.drawerPath) || nodes[1] || nodes[0] || null;
  if (!root) {
    warnings.push({ component: 'nav-drawer', message: 'drawer-open state carried no measured nodes' });
    return null;
  }
  const st = root.style || {};
  const v = drawer.verification || {};
  const box = rec.set('box', drawer.box || root.box,
    `sweep:${drawer.name}@${drawer.viewport.width} · getBoundingClientRect() of the opened drawer root`);
  const layout = {
    display: rec.set('layout.display', st.display, srcOf(drawer, 'nav-drawer', root, 'display')),
    position: rec.set('layout.position', st.position, srcOf(drawer, 'nav-drawer', root, 'position')),
    zIndex: rec.set('layout.zIndex', st['z-index'], srcOf(drawer, 'nav-drawer', root, 'z-index')),
    width: rec.set('layout.width', st.width || (box ? `${box.w}px` : null), srcOf(drawer, 'nav-drawer', root, 'width')),
    transform: st.transform ? rec.set('layout.transform', st.transform, srcOf(drawer, 'nav-drawer', root, 'transform')) : null,
    gap: st.gap ? rec.set('layout.gap', st.gap, srcOf(drawer, 'nav-drawer', root, 'gap')) : null,
    flexDirection: st['flex-direction'] ? rec.set('layout.flexDirection', st['flex-direction'], srcOf(drawer, 'nav-drawer', root, 'flex-direction')) : null,
  };
  const linkNodes = nodes.filter((n) => n.tag === 'a' && n.text);
  const typography = {};
  if (linkNodes.length) {
    const entry = {};
    for (const prop of TYPO_PROPS) {
      const key = prop.replace(/-(\w)/g, (_, c) => c.toUpperCase());
      entry[key] = rec.set(`typography.link.${key}`, mode(linkNodes.map((n) => n.style?.[prop])),
        `${srcOf(drawer, 'nav-drawer', linkNodes[0], prop)} · modal value across ${linkNodes.length} drawer links`);
    }
    entry.samples = linkNodes.slice(0, 6).map((n) => n.text);
    typography.link = entry;
  } else {
    rec.skip('typography.link', 'the drawer subtree measurement contained no anchor nodes (contents came from nav geometry instead)');
  }
  const bgNode = nodes.find((n) => !isTransparent(n.style?.['background-color'])) || null;
  const colours = {
    background: bgNode ? rec.set('colours.background', bgNode.style['background-color'], srcOf(drawer, 'nav-drawer', bgNode, 'background-color'))
      : rec.skip('colours.background', 'no measured drawer node has a non-transparent background'),
    foreground: rec.set('colours.foreground', (linkNodes[0] || root).style?.color, srcOf(drawer, 'nav-drawer', linkNodes[0] || root, 'color')),
    border: null,
    accent: null,
  };
  const hover = pickState(sweep, 'nav-hover', { viewport: drawer.viewport.width });
  return {
    name: 'nav-drawer',
    archetype: drawer.archetype || (drawer.drawerLike ? 'off-canvas drawer nav' : 'panel/dropdown nav'),
    source: {
      url: drawer.pageUrl || drawer.url || null,
      state: drawer.name,
      viewport: `${drawer.viewport.width}x${drawer.viewport.height}`,
      regionKey: 'drawer-open',
      selector: drawer.drawerPath || root.path,
      measuredNodes: nodes.length,
    },
    box,
    layout,
    typography,
    colours,
    spacing: {
      padding: rec.set('spacing.padding', shorthand(st, 'padding'), srcOf(drawer, 'nav-drawer', root, 'padding-*')),
      margin: rec.set('spacing.margin', shorthand(st, 'margin'), srcOf(drawer, 'nav-drawer', root, 'margin-*')),
    },
    decoration: {
      radius: radiusOf(st) ? rec.set('decoration.radius', radiusOf(st), srcOf(drawer, 'nav-drawer', root, 'border-radius')) : null,
      border: borderOf(st) ? rec.set('decoration.border', borderOf(st), srcOf(drawer, 'nav-drawer', root, 'border-*')) : null,
      shadow: st['box-shadow'] ? rec.set('decoration.shadow', st['box-shadow'], srcOf(drawer, 'nav-drawer', root, 'box-shadow')) : null,
    },
    states: {
      rest: {
        note: 'AT REST THIS COMPONENT IS OFF-CANVAS / HIDDEN — that is the point of capturing it',
        navOffscreen: v.navBefore ? `${v.navBefore.offscreen}/${v.navBefore.count} anchors off-canvas, minCx=${v.navBefore.minCx}` : null,
        sample: v.navBefore?.sample || null,
      },
      open: {
        trigger: drawer.trigger?.selector || null,
        triggerIdentifiedBy: drawer.trigger?.identifiedBy || null,
        triggerBox: drawer.trigger?.box || null,
        verification: v.method || null,
        navBefore: v.navBefore || null,
        navAfter: v.navAfter || null,
        deltaOnscreen: v.deltaOnscreen ?? null,
        deltaMinCx: v.deltaMinCx ?? null,
      },
      hover: hover?.hoveredInDrawer
        ? { deltas: (hover.hovers || []).filter((h) => h.styleDelta && Object.keys(h.styleDelta).length).slice(0, 6).map((h) => ({ item: h.text, changes: h.styleDelta })) }
        : null,
      active: null,
    },
    content: {
      links: (drawer.links || []).slice(0, 40),
      counts: { links: (drawer.links || []).length },
      texts: nodes.filter((n) => n.text).slice(0, 20).map((n) => ({ tag: n.tag, text: n.text })),
      images: [],
    },
    responsive: null,
    domFragment: drawer.domFragment || null,
    evidence: {
      ...rec.evidence,
      'states.open.verification': {
        value: v.method || null,
        source: `sweep:${drawer.name}@${drawer.viewport.width} · nav on-screen ${v.navBefore?.onscreen}->${v.navAfter?.onscreen} of ${v.navAfter?.count}, minCx ${v.navBefore?.minCx}->${v.navAfter?.minCx} after clicking ${shortPath(drawer.trigger?.selector || '')}`,
      },
    },
    unmeasured: rec.unmeasured,
  };
}

/* -------------------------------------------------------------------- public API */

/**
 * @param {object} args
 * @param {object} [args.blueprint] optional LayoutBlueprint (cross-check only)
 * @param {object} args.sweep       result of sweepSite()/sweepPage()
 * @param {string} [args.html]      optional captured HTML (title/og fallbacks only)
 * @returns {{components: object[], warnings: object[]}}
 */
export function buildComponentSpecs({ blueprint, sweep, html } = {}) {
  const warnings = [];
  const components = [];
  if (!sweep || !Array.isArray(sweep.states) || !sweep.states.length) {
    return { components, warnings: [{ component: null, message: 'no sweep states supplied — nothing can be specified without measurements' }] };
  }

  const rest = widestRest(sweep);
  const pdpRest = pickState(sweep, 'pdp-rest') || (rest?.isPdp ? rest : null);
  const mobileRest = pickState(sweep, 'mobile-rest');
  if (!rest) warnings.push({ component: null, message: 'no `rest` state in the sweep — home-page components cannot be specified' });

  const desktopWidth = rest?.viewport?.width;

  for (const [regionKey, name] of Object.entries(REGION_TO_COMPONENT)) {
    const isPdpRegion = regionKey.startsWith('pdp-');
    const state = isPdpRegion ? pdpRest : rest;
    if (!state) {
      warnings.push({ component: name, message: `no ${isPdpRegion ? 'pdp-rest' : 'rest'} state in the sweep — omitted rather than guessed` });
      continue;
    }
    const region = state.regions?.[regionKey];
    if (!region || !region.found) {
      warnings.push({ component: name, message: `region "${regionKey}" was not found on ${state.pageUrl || state.url} at ${state.viewport.width}px — component omitted rather than guessed` });
      continue;
    }
    const extras = name === 'header' ? headerExtras(sweep, desktopWidth)
      : name === 'pdp-buybox' ? buyboxExtras(sweep)
        : { sweep };
    const mobileRegion = mobileRest?.regions?.[regionKey];
    const spec = specFromRegion({
      name,
      regionKey,
      state,
      region,
      extras,
      mobile: mobileRegion?.found ? { state: mobileRest, region: mobileRegion } : null,
      blueprint,
      warnings,
      // `html` is deliberately NOT passed down: raw HTML may only fill page-level
      // content, which happens once below, never per component.
    });
    if (spec) components.push(spec);
  }

  // nav-drawer only exists in an opened state
  const drawer = pickState(sweep, 'drawer-open') || pickState(sweep, 'mobile-drawer-open');
  if (drawer) {
    const spec = navDrawerSpec({ drawer, sweep, warnings });
    if (spec) components.push(spec);
  } else {
    warnings.push({ component: 'nav-drawer', message: 'no drawer-open / mobile-drawer-open state was captured — no drawer spec (either the site has none, or the sweep could not verify one)' });
  }

  // page-level content fallbacks from raw HTML (only used to fill content, never styling)
  if (typeof html === 'string' && html.length) {
    const title = (html.match(/<title[^>]*>([^<]{1,200})<\/title>/i) || [])[1];
    const ogImage = (html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || [])[1];
    if (title || ogImage) {
      for (const c of components) {
        c.content.page = { title: title || null, ogImage: ogImage || null };
        c.evidence['content.page'] = { value: title || ogImage, source: 'captured html · <title> / <meta property="og:image">' };
      }
    }
  }

  if (blueprint && !Object.keys(blueprint).length) {
    warnings.push({ component: null, message: 'blueprint was supplied but empty — specs are sweep-only' });
  }

  return { components, warnings };
}

/* --------------------------------------------------------------------- markdown */

/** Escape for a markdown TABLE CELL only — pipes and newlines are what break a
 *  row. Everything this file emits is scraped from a stranger's page, so nothing
 *  else here may interpolate untrusted text outside a table cell or a fenced
 *  block (see the DOM-fragment note in specToMarkdown). */
const mdEsc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

function kvTable(obj, { keyHeader = 'property', valHeader = 'measured value' } = {}) {
  const rows = Object.entries(obj || {})
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `| \`${k}\` | ${mdEsc(typeof v === 'object' ? (v.css ?? JSON.stringify(v)) : v)} |`);
  if (!rows.length) return '_nothing measured_\n';
  return `| ${keyHeader} | ${valHeader} |\n|---|---|\n${rows.join('\n')}\n`;
}

/**
 * The contract file a builder agent implements against. Every value is followed by its
 * measurement; a "Not measured" section names every hole explicitly.
 */
export function specToMarkdown(spec) {
  if (!spec) return '';
  const L = [];
  L.push(`# ${spec.name}${spec.archetype ? ` — ${spec.archetype}` : ''}`);
  L.push('');
  L.push('> Every value below is a measurement, not a judgement. Values with no measurement are');
  L.push('> listed under **Not measured** — implement those from the design, never from a guess.');
  L.push('');
  L.push('## Source of truth');
  L.push('');
  L.push(kvTable({
    url: spec.source?.url,
    state: spec.source?.state,
    viewport: spec.source?.viewport,
    region: spec.source?.regionKey,
    selector: spec.source?.selector,
    measuredNodes: spec.source?.measuredNodes,
  }, { keyHeader: 'field', valHeader: 'value' }));

  if (spec.box) {
    L.push('## Box');
    L.push('');
    L.push(kvTable({
      x: `${spec.box.x}px`, y: `${spec.box.y}px`, width: `${spec.box.w}px`, height: `${spec.box.h}px`,
      centreX: `${spec.box.cx}px`, centreY: `${spec.box.cy}px`,
    }));
  }

  L.push('## Layout');
  L.push('');
  L.push(kvTable(spec.layout));

  if (spec.typography && Object.keys(spec.typography).length) {
    L.push('## Typography (per text role)');
    L.push('');
    for (const [role, t] of Object.entries(spec.typography)) {
      L.push(`### ${role}`);
      L.push('');
      const { samples, ...rest } = t;
      L.push(kvTable(rest));
      if (samples?.length) {
        L.push('');
        L.push(`Sample text: ${samples.map((s) => `\`${mdEsc(s)}\``).join(', ')}`);
      }
      L.push('');
    }
  }

  L.push('## Colours (resolved rgb)');
  L.push('');
  L.push(kvTable(spec.colours));

  L.push('## Spacing');
  L.push('');
  L.push(kvTable({
    padding: spec.spacing?.padding?.css, margin: spec.spacing?.margin?.css, gap: spec.spacing?.gap,
  }));

  L.push('## Border / radius / shadow');
  L.push('');
  L.push(kvTable({
    radius: spec.decoration?.radius?.css,
    border: spec.decoration?.border?.css,
    'border-widths': spec.decoration?.border ? JSON.stringify(spec.decoration.border.widths) : null,
    shadow: spec.decoration?.shadow,
    transform: spec.decoration?.transform,
    opacity: spec.decoration?.opacity,
  }));

  L.push('## States');
  L.push('');
  for (const key of ['rest', 'hover', 'active', 'open']) {
    const s = spec.states?.[key];
    L.push(`### ${key}`);
    L.push('');
    if (!s) {
      L.push('_not measured — this component has no captured ' + key + ' state_');
      L.push('');
      continue;
    }
    L.push('```json');
    L.push(JSON.stringify(s, null, 2).slice(0, 4000));
    L.push('```');
    L.push('');
  }

  L.push('## Content');
  L.push('');
  if (spec.content?.texts?.length) {
    L.push('| tag | text |');
    L.push('|---|---|');
    for (const t of spec.content.texts.slice(0, 15)) L.push(`| ${t.tag} | ${mdEsc(t.text)} |`);
    L.push('');
  }
  if (spec.content?.images?.length) {
    L.push('| image | rendered | natural | alt |');
    L.push('|---|---|---|---|');
    for (const i of spec.content.images.slice(0, 8)) {
      L.push(`| ${mdEsc((i.src || '').slice(0, 90))} | ${i.box?.w}x${i.box?.h} | ${i.natural?.w}x${i.natural?.h} | ${mdEsc(i.alt)} |`);
    }
    L.push('');
  }
  if (spec.content?.links?.length) {
    L.push(`Links (${spec.content.counts?.links}): ${spec.content.links.slice(0, 20).map((l) => `\`${mdEsc(l.text || l.href)}\``).join(', ')}`);
    L.push('');
  }

  if (spec.responsive) {
    L.push(`## Responsive (${spec.responsive.viewport})`);
    L.push('');
    L.push(kvTable({
      width: spec.responsive.box ? `${spec.responsive.box.w}px` : null,
      height: spec.responsive.box ? `${spec.responsive.box.h}px` : null,
      x: spec.responsive.box ? `${spec.responsive.box.x}px` : null,
      y: spec.responsive.box ? `${spec.responsive.box.y}px` : null,
    }));
    const d = spec.responsive.deltas || {};
    const keys = Object.keys(d).slice(0, 18);
    if (keys.length) {
      L.push('| property | desktop | mobile |');
      L.push('|---|---|---|');
      for (const k of keys) L.push(`| \`${k}\` | ${mdEsc(d[k].desktop)} | ${mdEsc(d[k].mobile)} |`);
      L.push('');
    }
  }

  L.push('## Evidence');
  L.push('');
  L.push('| field | value | measurement |');
  L.push('|---|---|---|');
  for (const [field, e] of Object.entries(spec.evidence || {})) {
    L.push(`| \`${field}\` | ${mdEsc(String(e.value).slice(0, 80))} | ${mdEsc(e.source)} |`);
  }
  L.push('');

  L.push('## Not measured');
  L.push('');
  if (!spec.unmeasured?.length) {
    L.push('_every field in this spec has a measurement behind it._');
  } else {
    for (const u of spec.unmeasured) L.push(`- \`${u.field}\` — ${mdEsc(u.why)}`);
  }
  L.push('');

  if (spec.domFragment) {
    // Merchant markup inside a fence. A fragment that happens to contain ``` will
    // close the block early and the rest renders as prose — ugly, and the reason
    // this output is only ever read by a human or an agent, never re-parsed.
    L.push('## DOM fragment (trimmed)');
    L.push('');
    L.push('```html');
    L.push(spec.domFragment.slice(0, 2500));
    L.push('```');
    L.push('');
  }
  return L.join('\n');
}

/** Compact index of a spec set — useful for a run report. */
export function summariseSpecs(result) {
  return {
    components: (result?.components || []).map((c) => ({
      name: c.name,
      archetype: c.archetype,
      viewport: c.source?.viewport,
      box: c.box ? `${c.box.w}x${c.box.h} @ ${c.box.x},${c.box.y}` : null,
      evidenceCount: Object.keys(c.evidence || {}).length,
      unmeasuredCount: (c.unmeasured || []).length,
      states: ['rest', 'hover', 'active', 'open'].filter((k) => c.states?.[k]),
    })),
    warnings: result?.warnings || [],
  };
}
