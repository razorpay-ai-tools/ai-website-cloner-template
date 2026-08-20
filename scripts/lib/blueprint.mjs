/**
 * blueprint.mjs — LayoutBlueprint: the site's ARCHETYPE, measured from real geometry.
 *
 * Stage 2 of the replication engine (see specs/replication-engine.md). The single
 * rule here: every archetype claim comes from `getBoundingClientRect` +
 * `getComputedStyle` on the RENDERED page. Nothing is inferred from class names,
 * CSS variable names, or theme guesses. Two production bugs motivated that rule:
 *
 *   - moxiebeauty.in was rendered logo-left + inline-nav by our template, when the
 *     real geometry at 1440px says logo box cx = 720 (dead centre) and the nav
 *     links sit at cx = -220 (off-canvas drawer).
 *   - Chumbak's "brand colour" came out as a Judge.me review-widget teal, because
 *     it was picked by CSS-variable name. Here the palette is ranked by PIXEL-AREA
 *     COVERAGE of computed colours, and known third-party widget subtrees
 *     (Judge.me / Yotpo / Loox / chat bubbles / consent bars) are excluded outright.
 *
 * Two exports:
 *   blueprintProbe()          -> STRING of a self-contained in-page function, so
 *                                capture.mjs can `page.evaluate('(' + src + ')(opts)')`.
 *                                It closes over NOTHING; everything it needs is
 *                                declared inside it.
 *   summariseBlueprint(raw)   -> normalises probe output (one viewport, or
 *                                `{desktop, mobile}`) into the spec's shape.
 *
 * House rules inherited from clone-core.mjs: no console.*, no process.exit, no fs,
 * no npm dependencies, no import.meta.url.
 */

// ---------------------------------------------------------------------------
// The in-page probe
// ---------------------------------------------------------------------------

/**
 * Runs inside the page. MUST stay self-contained — it is stringified and
 * evaluated in a fresh realm, so it cannot reference anything in this module.
 *
 * @param {{pageKind?: string, maxElements?: number}} [opts]
 */
function magicMirrorBlueprintProbe(opts) {
  opts = opts || {};
  var MAX_ELEMENTS = opts.maxElements || 6000;
  var warnings = [];
  var W = window.innerWidth || 1440;
  var H = window.innerHeight || 900;
  var docW = Math.max(document.documentElement.scrollWidth || 0, W);
  var docH = Math.max(document.documentElement.scrollHeight || 0, H);

  // -- third-party widgets we must never sample from ------------------------
  var THIRD_PARTY = [
    "jdgm", "judgeme", "judge-me", "yotpo", "okendo", "loox", "stamped",
    "reviewsio", "trustpilot", "shopify-chat", "gorgias", "tidio", "intercom",
    "zendesk", "freshchat", "crisp", "whatsapp", "wa-widget", "onetrust",
    "cookieyes", "cookieconsent", "gdpr", "limespot", "wiser", "rebuy",
    "privy", "klaviyo-form", "mailmunch", "optimonk", "wisepops", "pushowl",
    "webengage", "moengage", "clevertap", "shiprocket", "gokwik", "razorpay",
    "juspay", "simpl", "snapmint", "flexiti", "shopflo", "trackier",
  ];

  function looksThirdParty(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.tagName;
    if (tag === "IFRAME" || tag === "NOSCRIPT" || tag === "TEMPLATE") return true;
    var id = (el.id || "") + " ";
    var cls = typeof el.className === "string" ? el.className : "";
    var hay = (id + cls).toLowerCase();
    if (!hay.trim()) return false;
    for (var i = 0; i < THIRD_PARTY.length; i++) {
      if (hay.indexOf(THIRD_PARTY[i]) !== -1) return true;
    }
    return false;
  }

  var tpCache = new WeakMap();
  function inThirdParty(el) {
    var chain = [];
    var node = el;
    var depth = 0;
    while (node && node.nodeType === 1 && depth < 40) {
      if (tpCache.has(node)) {
        var known = tpCache.get(node);
        for (var k = 0; k < chain.length; k++) tpCache.set(chain[k], known);
        return known;
      }
      if (looksThirdParty(node)) {
        for (var j = 0; j < chain.length; j++) tpCache.set(chain[j], true);
        tpCache.set(node, true);
        return true;
      }
      chain.push(node);
      node = node.parentElement;
      depth++;
    }
    for (var m = 0; m < chain.length; m++) tpCache.set(chain[m], false);
    return false;
  }

  // -- geometry / style helpers --------------------------------------------
  function rnd(n) { return Math.round(n * 10) / 10; }

  function box(el) {
    var r = el.getBoundingClientRect();
    return {
      x: rnd(r.left),
      y: rnd(r.top + window.scrollY),
      w: rnd(r.width),
      h: rnd(r.height),
      cx: rnd(r.left + r.width / 2),
      cy: rnd(r.top + window.scrollY + r.height / 2),
    };
  }

  var styleCache = new WeakMap();
  function cs(el) {
    var s = styleCache.get(el);
    if (!s) { s = window.getComputedStyle(el); styleCache.set(el, s); }
    return s;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    var s = cs(el);
    if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse") return false;
    if (parseFloat(s.opacity) < 0.05) return false;
    return true;
  }

  /** In the layout but pushed outside the viewport horizontally (drawer nav). */
  function isOffCanvas(el) {
    var r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) return false;
    return r.right <= 2 || r.left >= W - 2;
  }

  function side(cx, width) {
    var w = width || W;
    var ratio = cx / w;
    if (ratio < 0.4) return "left";
    if (ratio > 0.6) return "right";
    return "center";
  }

  function txt(el, limit) {
    if (!el) return "";
    var t = el.textContent || "";
    t = t.replace(/\s+/g, " ").trim();
    return limit ? t.slice(0, limit) : t;
  }

  /**
   * RENDERED text only. textContent happily returns the contents of an inline
   * <style> tag (that is how an announcement bar's label came back as CSS) and
   * concatenates visually hidden spans (Dawn's "Sold out" inside "Add to cart").
   * innerText respects rendering; textContent is only the fallback.
   */
  function vtxt(el, limit) {
    if (!el) return "";
    var t = "";
    try { t = el.innerText || ""; } catch { t = ""; }
    if (!t) {
      var clone = el.cloneNode(true);
      var junk = clone.querySelectorAll ? clone.querySelectorAll("style, script, noscript, template") : [];
      for (var j = 0; j < junk.length; j++) junk[j].parentNode.removeChild(junk[j]);
      t = clone.textContent || "";
    }
    t = t.replace(/\s+/g, " ").trim();
    return limit ? t.slice(0, limit) : t;
  }

  /** Every hint string an element carries, lowercased — for kind classification. */
  function hints(el) {
    var parts = [];
    parts.push(el.getAttribute("href") || "");
    parts.push(el.getAttribute("aria-label") || "");
    parts.push(el.getAttribute("title") || "");
    parts.push(el.getAttribute("name") || "");
    parts.push(el.getAttribute("data-testid") || "");
    parts.push(el.getAttribute("data-action") || "");
    parts.push(el.id || "");
    parts.push(typeof el.className === "string" ? el.className : "");
    var svg = el.querySelector ? el.querySelector("svg") : null;
    if (svg) {
      var st = svg.querySelector("title");
      if (st) parts.push(st.textContent || "");
      parts.push(svg.getAttribute("class") || "");
      var use = svg.querySelector("use");
      if (use) parts.push(use.getAttribute("href") || use.getAttribute("xlink:href") || "");
    }
    var img = el.querySelector ? el.querySelector("img") : null;
    if (img) { parts.push(img.getAttribute("alt") || ""); parts.push(img.getAttribute("src") || ""); }
    parts.push(txt(el, 60));
    return parts.join(" ").toLowerCase();
  }

  // -- colour helpers ------------------------------------------------------
  function parseColour(str) {
    if (!str) return null;
    var m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.%]+))?\s*\)$/i.exec(str.trim());
    if (!m) return null;
    var a = 1;
    if (m[4] !== undefined) {
      a = m[4].indexOf("%") !== -1 ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    }
    var r = Math.round(parseFloat(m[1]));
    var g = Math.round(parseFloat(m[2]));
    var b = Math.round(parseFloat(m[3]));
    if (!(a > 0)) return null;
    function hx(n) { return ("0" + Math.max(0, Math.min(255, n)).toString(16)).slice(-2); }
    return { hex: "#" + hx(r) + hx(g) + hx(b), r: r, g: g, b: b, a: Math.round(a * 100) / 100 };
  }

  function hsl(c) {
    var r = c.r / 255, g = c.g / 255, b = c.b / 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b);
    var l = (max + min) / 2;
    var d = max - min;
    var s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
    var h = 0;
    if (d !== 0) {
      if (max === r) h = 60 * (((g - b) / d) % 6);
      else if (max === g) h = 60 * ((b - r) / d + 2);
      else h = 60 * ((r - g) / d + 4);
    }
    if (h < 0) h += 360;
    return { h: Math.round(h), s: Math.round(s * 100) / 100, l: Math.round(l * 100) / 100 };
  }

  function isChromatic(c) {
    var x = hsl(c);
    return x.s >= 0.15 && x.l > 0.08 && x.l < 0.94;
  }

  function hexToRgb(hex) {
    if (!hex || hex.charAt(0) !== "#" || hex.length !== 7) return null;
    return {
      r: parseInt(hex.slice(1, 3), 16),
      g: parseInt(hex.slice(3, 5), 16),
      b: parseInt(hex.slice(5, 7), 16),
      a: 1,
    };
  }

  // -- element sweep (single pass, bounded) --------------------------------
  var all = document.body ? document.body.querySelectorAll("*") : [];
  var elements = [];
  var truncated = false;
  for (var i = 0; i < all.length; i++) {
    if (elements.length >= MAX_ELEMENTS) { truncated = true; break; }
    elements.push(all[i]);
  }
  if (truncated) warnings.push("element-sweep-truncated-at-" + MAX_ELEMENTS);

  var bgArea = {};      // hex -> px^2 of own (non-child-covered) background
  var textArea = {};    // hex -> approximate ink px^2
  var borderArea = {};  // hex -> px^2 of border strokes
  var buttonArea = {};  // hex -> px^2 of button backgrounds
  var buttonSample = {};
  var linkArea = {};
  var sizeArea = {};    // px font-size -> ink area
  var familyArea = {};  // font-family stack -> ink area

  function bump(map, key, amount) {
    if (!key || !(amount > 0)) return;
    map[key] = (map[key] || 0) + amount;
  }

  /**
   * The colour a control is actually painted in. Chumbak's "ADD TO CART" has a
   * transparent background of its own — the charcoal fill comes from a wrapper —
   * so reading only the button's own backgroundColor reports nothing.
   */
  function paintedBackground(el) {
    var node4 = el, d4 = 0;
    while (node4 && node4.nodeType === 1 && d4 < 4) {
      var s10 = cs(node4);
      var own = parseColour(s10.backgroundColor);
      if (own && own.a >= 0.5) return { hex: own.hex, via: d4 === 0 ? "self" : "ancestor" };
      var bi2 = s10.backgroundImage;
      if (bi2 && bi2 !== "none") {
        var gm = /rgba?\([^)]+\)/.exec(bi2);
        if (gm) {
          var gc2 = parseColour(gm[0]);
          if (gc2 && gc2.a >= 0.5) return { hex: gc2.hex, via: d4 === 0 ? "self-gradient" : "ancestor-gradient" };
        }
      }
      node4 = node4.parentElement; d4++;
    }
    return null;
  }

  function isButtonish(el, s) {
    var tag = el.tagName;
    if (tag === "BUTTON") return true;
    if (tag === "INPUT" && /^(submit|button)$/i.test(el.type || "")) return true;
    if (el.getAttribute("role") === "button") return true;
    if (tag === "A") {
      var bg = parseColour(s.backgroundColor);
      var padY = parseFloat(s.paddingTop) + parseFloat(s.paddingBottom);
      if (bg && bg.a > 0.5 && padY >= 8) return true;
    }
    return false;
  }

  // NOTE: walked in REVERSE document order on purpose. Own-background area is
  // `area - (area of direct children that paint over it)`, so children must be
  // measured before their parent or every parent would claim its full box.
  var opaqueBg = new WeakMap();
  for (var e = elements.length - 1; e >= 0; e--) {
    var el = elements[e];
    if (inThirdParty(el)) continue;
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    var s = cs(el);
    if (s.display === "none" || s.visibility === "hidden") continue;
    var alpha = parseFloat(s.opacity);
    if (!(alpha > 0.05)) continue;
    // clip to the document rectangle so off-canvas drawers do not skew coverage
    var left = Math.max(0, r.left), top = Math.max(0, r.top + window.scrollY);
    var right = Math.min(docW, r.right), bottom = Math.min(docH, r.bottom + window.scrollY);
    var area = Math.max(0, right - left) * Math.max(0, bottom - top);
    if (area <= 0) continue;

    var bgc = parseColour(s.backgroundColor);
    if (bgc && bgc.a >= 0.5) {
      opaqueBg.set(el, area);
      // own area = area minus the area of direct children that paint over it
      var covered = 0;
      var kids = el.children;
      for (var kk = 0; kk < kids.length; kk++) {
        var kv = opaqueBg.get(kids[kk]);
        if (kv) covered += kv;
      }
      var own = Math.max(area * 0.05, area - covered);
      bump(bgArea, bgc.hex, own * bgc.a);
      if (isButtonish(el, s)) {
        bump(buttonArea, bgc.hex, area);
        if (!buttonSample[bgc.hex]) buttonSample[bgc.hex] = txt(el, 40);
      }
    } else {
      if (bgc) bump(bgArea, bgc.hex, area * bgc.a * 0.5);
      // a transparent <button> whose fill lives on a wrapper still has a colour
      if (isButtonish(el, s)) {
        var painted = paintedBackground(el);
        if (painted) {
          bump(buttonArea, painted.hex, area);
          if (!buttonSample[painted.hex]) buttonSample[painted.hex] = txt(el, 40);
        }
      }
    }

    // border strokes
    var bw = ["borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth"];
    var bc = ["borderTopColor", "borderRightColor", "borderBottomColor", "borderLeftColor"];
    for (var bi = 0; bi < 4; bi++) {
      var wpx = parseFloat(s[bw[bi]]);
      if (wpx >= 0.5) {
        var col = parseColour(s[bc[bi]]);
        if (col) bump(borderArea, col.hex, wpx * (bi % 2 === 0 ? r.width : r.height));
      }
    }

    // ink area: only nodes with their own text
    var direct = 0;
    for (var n = 0; n < el.childNodes.length; n++) {
      var cn = el.childNodes[n];
      if (cn.nodeType === 3) {
        var tv = (cn.nodeValue || "").replace(/\s+/g, " ").trim();
        direct += tv.length;
      }
    }
    if (direct > 0) {
      var fsz = parseFloat(s.fontSize) || 16;
      var ink = direct * fsz * fsz * 0.32; // glyph box area proxy
      var tc = parseColour(s.color);
      if (tc) bump(textArea, tc.hex, ink * tc.a);
      bump(sizeArea, String(Math.round(fsz)), ink);
      bump(familyArea, s.fontFamily, ink);
      if (el.tagName === "A" && tc) bump(linkArea, tc.hex, ink);
    }
  }

  function rank(map, limit) {
    var out = [];
    var total = 0;
    for (var k in map) if (Object.prototype.hasOwnProperty.call(map, k)) total += map[k];
    for (var k2 in map) {
      if (!Object.prototype.hasOwnProperty.call(map, k2)) continue;
      out.push({ value: k2, area: Math.round(map[k2]), ratio: total ? Math.round((map[k2] / total) * 1000) / 1000 : 0 });
    }
    out.sort(function (a, b) { return b.area - a.area; });
    return out.slice(0, limit || 10);
  }

  var bgRank = rank(bgArea, 10);
  var textRank = rank(textArea, 8);
  var buttonRank = rank(buttonArea, 8);
  var linkRank = rank(linkArea, 6);
  var borderRank = rank(borderArea, 6);

  var pageBg = null;
  var bodyBg = document.body ? parseColour(cs(document.body).backgroundColor) : null;
  var htmlBg = parseColour(cs(document.documentElement).backgroundColor);
  if (bodyBg && bodyBg.a >= 0.5) pageBg = bodyBg.hex;
  else if (htmlBg && htmlBg.a >= 0.5) pageBg = htmlBg.hex;
  else if (bgRank.length) pageBg = bgRank[0].value;

  // The accent is whichever chromatic colour actually paints the most CTA pixels.
  // Never a CSS variable name — that is how a Judge.me teal became Chumbak's brand.
  var accent = null, accentSource = null;
  for (var ba = 0; ba < buttonRank.length; ba++) {
    var cand = hexToRgb(buttonRank[ba].value);
    if (cand && isChromatic(cand) && buttonRank[ba].value !== pageBg) {
      accent = buttonRank[ba].value; accentSource = "button-background"; break;
    }
  }
  if (!accent) {
    for (var la = 0; la < linkRank.length; la++) {
      var lc = hexToRgb(linkRank[la].value);
      if (lc && isChromatic(lc)) { accent = linkRank[la].value; accentSource = "link-colour"; break; }
    }
  }
  if (!accent) {
    for (var bb = 0; bb < bgRank.length; bb++) {
      var gc = hexToRgb(bgRank[bb].value);
      if (gc && isChromatic(gc)) { accent = bgRank[bb].value; accentSource = "background-coverage"; break; }
    }
  }
  if (!accent) { accent = buttonRank.length ? buttonRank[0].value : null; accentSource = accent ? "button-background-achromatic" : null; }

  // -- header --------------------------------------------------------------
  function firstFamily(stack) {
    if (!stack) return null;
    var f = String(stack).split(",")[0].trim().replace(/^["']|["']$/g, "");
    return f || null;
  }

  function findLogo(scopeEl) {
    var origin = location.origin;
    var cands = [];
    var pool = (scopeEl || document).querySelectorAll("a[href], [class*='logo'], [id*='logo'], [class*='Logo'], [class*='brand'], .header__heading-link");
    for (var p = 0; p < pool.length && p < 400; p++) {
      var a = pool[p];
      if (inThirdParty(a)) continue;
      if (!isVisible(a)) continue;
      // Measure the LOGO MEDIA, not the anchor. A full-width anchor around a
      // left-aligned mark would otherwise report cx = W/2 and fake "center".
      var media = a.querySelector ? a.querySelector("img, svg, picture") : null;
      var target = a;
      if (media && isVisible(media)) {
        var mb = box(media);
        if (mb.w >= 12 && mb.h >= 8) target = media;
      }
      var b = box(target);
      if (b.y > 320) continue;
      if (b.w > W * 0.75) continue;
      if (b.w < 12 || b.h < 8) continue;
      var href = a.getAttribute ? a.getAttribute("href") : null;
      var isHome = false;
      if (href) {
        try {
          var u = new URL(href, location.href);
          isHome = u.origin === origin && (u.pathname === "/" || u.pathname === "");
        } catch { isHome = false; }
      }
      var hay = ((a.id || "") + " " + (typeof a.className === "string" ? a.className : "")).toLowerCase();
      var named = hay.indexOf("logo") !== -1 || hay.indexOf("brand") !== -1;
      var score = 0;
      if (isHome) score += 4;
      if (media) score += 3;
      if (named) score += 3;
      if (a.tagName === "H1" || a.closest && a.closest("h1")) score += 1;
      if (b.y < 140) score += 2;
      if (score < 4) continue;
      cands.push({ el: a, score: score, box: b, kind: media ? (media.tagName === "IMG" ? "image" : media.tagName.toLowerCase()) : "text" });
    }
    cands.sort(function (a, b2) {
      if (b2.score !== a.score) return b2.score - a.score;
      return a.box.y - b2.box.y;
    });
    return cands.length ? cands[0] : null;
  }

  function findHeader(logo) {
    var explicit = [];
    var sel = ["header", "[role='banner']", ".site-header", "#header", ".header", "#shopify-section-header", ".navbar", "#masthead"];
    for (var si = 0; si < sel.length; si++) {
      var list;
      try { list = document.querySelectorAll(sel[si]); } catch { continue; }
      for (var q = 0; q < list.length; q++) {
        var cand = list[q];
        if (inThirdParty(cand)) continue;
        if (!isVisible(cand)) continue;
        var b = box(cand);
        if (b.y > 340 || b.w < W * 0.6 || b.h < 24 || b.h > 400) continue;
        if (logo && !cand.contains(logo.el)) continue;
        explicit.push({ el: cand, box: b });
      }
    }
    if (explicit.length) {
      explicit.sort(function (a, b3) { return (a.box.w * a.box.h) - (b3.box.w * b3.box.h); });
      return explicit[0];
    }
    if (logo) {
      var node = logo.el;
      var depth = 0;
      while (node && node.parentElement && depth < 10) {
        node = node.parentElement;
        depth++;
        var nb = box(node);
        if (nb.w >= W * 0.85 && nb.h <= 320 && nb.y <= 320) return { el: node, box: nb };
      }
    }
    return null;
  }

  var logo = findLogo(null);
  var headerHit = findHeader(logo);
  if (!headerHit) warnings.push("header-not-located");
  var headerEl = headerHit ? headerHit.el : null;
  var headerBox = headerHit ? headerHit.box : null;

  // Header icons are resolved BEFORE nav links, because the account and cart
  // icons are themselves anchors with short labels ("Log in", "Cart"). Counting
  // them as nav links is what made moxiebeauty report nav:'both' when its real
  // archetype is a pure drawer.
  var ICON_KINDS = [
    { kind: "search", re: /search|magnif|\bfind\b|predictive-search/ },
    { kind: "account", re: /account|login|log-in|sign-?in|profile|\buser\b|my-?account|customer/ },
    { kind: "cart", re: /\bcart\b|\bbag\b|basket|checkout|minicart|side-?cart/ },
    { kind: "wishlist", re: /wishlist|wish-?list|favou?rite|\bheart\b|saved-?item/ },
    { kind: "menu", re: /hamburger|burger|menu-?(toggle|open|drawer|icon|button)|drawer-?toggle|nav-?toggle|\btoggle-?nav\b|open-?menu/ },
    { kind: "location", re: /pincode|pin-?code|delivery|store-?locator|location/ },
  ];
  var icons = [];
  var iconEls = new WeakSet();
  if (headerEl) {
    // Pass 1 covers real controls. Pass 2 (below) sweeps any element, because
    // plenty of storefronts build their cart out of a <div onClick>.
    var iconPool = headerEl.querySelectorAll(
      "a, button, [role='button'], summary, label, input[type='search'], input[placeholder]"
    );
    var byKind = {};
    var byKindEl = {};
    for (var ip = 0; ip < iconPool.length && ip < 300; ip++) {
      var ic = iconPool[ip];
      if (inThirdParty(ic)) continue;
      var visible = isVisible(ic);
      var offc = isOffCanvas(ic);
      if (!visible && !offc) continue;
      var ib = box(ic);
      var isSearchField = ic.tagName === "INPUT";
      if (!isSearchField && (ib.w > 220 || ib.h > 120)) continue;
      if (isSearchField && ib.h > 80) continue;
      var hay2 = hints(ic) + " " + (ic.getAttribute("placeholder") || "").toLowerCase();
      var label2 = txt(ic, 24);
      var hasGlyph = !!(ic.querySelector && (ic.querySelector("svg") || ic.querySelector("img")));
      if (!hasGlyph && !isSearchField && label2.length > 12) continue;
      for (var ck = 0; ck < ICON_KINDS.length; ck++) {
        if (!ICON_KINDS[ck].re.test(hay2)) continue;
        var kind = ICON_KINDS[ck].kind;
        var entry = {
          kind: kind,
          // an off-canvas control is not "left" in any useful sense — it is in
          // the drawer, and the widget-injector needs to know that
          side: offc ? "drawer" : side(ib.cx, W),
          box: ib,
          label: label2 || null,
          glyph: isSearchField ? "input" : hasGlyph ? (ic.querySelector("svg") ? "svg" : "img") : "text",
          visible: visible,
          offCanvas: offc,
        };
        var prev = byKind[kind];
        // keep the visible, smallest, top-most representative of each kind
        if (!prev ||
          (entry.visible && !prev.visible) ||
          (entry.visible === prev.visible && (entry.box.w * entry.box.h) < (prev.box.w * prev.box.h))) {
          byKind[kind] = entry;
          byKindEl[kind] = ic;
        }
        iconEls.add(ic);
        break;
      }
    }

    // Pass 2: for kinds still missing, accept ANY small glyph-bearing node.
    // bewakoof renders its cart and search as plain divs, so pass 1 misses them.
    var missing = [];
    for (var mk2 = 0; mk2 < ICON_KINDS.length; mk2++) {
      if (!byKind[ICON_KINDS[mk2].kind]) missing.push(ICON_KINDS[mk2]);
    }
    if (missing.length) {
      var loose = headerEl.querySelectorAll("div[class], span[class], li[class], [data-testid], [onclick]");
      for (var lp = 0; lp < loose.length && lp < 500; lp++) {
        var le = loose[lp];
        if (inThirdParty(le) || iconEls.has(le)) continue;
        if (!isVisible(le)) continue;
        var lbx = box(le);
        if (lbx.w < 12 || lbx.w > 120 || lbx.h < 12 || lbx.h > 80) continue;
        if (!le.querySelector("svg, img")) continue;
        var lhay = hints(le);
        for (var lm = 0; lm < missing.length; lm++) {
          var lkind = missing[lm].kind;
          if (byKind[lkind]) continue;
          if (!missing[lm].re.test(lhay)) continue;
          byKind[lkind] = {
            kind: lkind,
            side: side(lbx.cx, W),
            box: lbx,
            label: txt(le, 24) || null,
            glyph: le.querySelector("svg") ? "svg" : "img",
            visible: true,
            offCanvas: false,
            loose: true,
          };
          iconEls.add(le);
          break;
        }
      }
    }

    for (var kn in byKind) if (Object.prototype.hasOwnProperty.call(byKind, kn)) icons.push(byKind[kn]);
    // left-to-right, but on-canvas icons always rank before off-canvas ones
    // (an off-canvas drawer icon has a negative x and would otherwise sort first)
    icons.sort(function (a, b4) {
      if (a.offCanvas !== b4.offCanvas) return a.offCanvas ? 1 : -1;
      return a.box.x - b4.box.x;
    });
    for (var oi = 0; oi < icons.length; oi++) icons[oi].order = oi;
  }

  // Logo fallback: an SPA header whose wordmark is neither an <a href="/"> nor
  // class-named "logo" (bewakoof's mobile header). Take the biggest glyph in the
  // header band that is not already a known icon — still measured, never guessed.
  if (!logo && headerEl) {
    var marks = headerEl.querySelectorAll("img, svg");
    var bestMark = null;
    for (var mm = 0; mm < marks.length && mm < 60; mm++) {
      var mk3 = marks[mm];
      if (inThirdParty(mk3) || !isVisible(mk3)) continue;
      var ownedByIcon = false;
      var mp = mk3, mpd = 0;
      while (mp && mpd < 4) { if (iconEls.has(mp)) { ownedByIcon = true; break; } mp = mp.parentElement; mpd++; }
      if (ownedByIcon) continue;
      var mkb = box(mk3);
      if (mkb.w < 24 || mkb.h < 8 || mkb.w > W * 0.6 || mkb.h > 140) continue;
      if (!bestMark || (mkb.w * mkb.h) > (bestMark.box.w * bestMark.box.h)) {
        bestMark = { el: mk3, box: mkb, kind: mk3.tagName === "IMG" ? "image" : "svg" };
      }
    }
    if (bestMark) {
      logo = bestMark;
      warnings.push("logo-resolved-via-header-glyph-fallback");
    }
  }

  // -- nav: inline, drawer, or both — decided by where the links actually are --
  var navLinks = [];
  var navScopes = [];
  if (headerEl) navScopes.push(headerEl);
  var globalNavs = document.querySelectorAll("nav, [role='navigation'], [class*='menu-drawer'], [class*='mobile-nav'], [id*='nav-drawer'], [class*='nav-drawer']");
  for (var gn = 0; gn < globalNavs.length && gn < 40; gn++) navScopes.push(globalNavs[gn]);

  var seenNav = new WeakSet();
  for (var ns = 0; ns < navScopes.length; ns++) {
    var scope = navScopes[ns];
    if (!scope || inThirdParty(scope)) continue;
    var links = scope.querySelectorAll("a[href]");
    for (var li = 0; li < links.length && li < 300; li++) {
      var lnk = links[li];
      if (seenNav.has(lnk)) continue;
      seenNav.add(lnk);
      if (inThirdParty(lnk)) continue;
      if (iconEls.has(lnk)) continue;                 // cart / account / search
      if (logo && logo.el && (lnk === logo.el || lnk.contains(logo.el))) continue;
      var label = txt(lnk, 40);
      if (!label || label.length > 34) continue;
      var lb = box(lnk);
      var vis = isVisible(lnk);
      var off = isOffCanvas(lnk);
      var state;
      if (off) state = "off-canvas";
      else if (!vis) state = "hidden";
      else if (headerBox && lb.y > headerBox.y + headerBox.h + 8) state = "below-header";
      else state = "inline";
      navLinks.push({ label: label, state: state, cx: lb.cx, cy: lb.cy, w: lb.w, h: lb.h });
    }
  }

  var inlineNav = navLinks.filter(function (n2) { return n2.state === "inline"; });
  var offNav = navLinks.filter(function (n3) { return n3.state === "off-canvas" || n3.state === "hidden"; });
  var hasMenuIcon = false;
  for (var mk = 0; mk < icons.length; mk++) if (icons[mk].kind === "menu" && icons[mk].visible) hasMenuIcon = true;
  var navMode = "none";
  if (inlineNav.length >= 3 && offNav.length >= 3) navMode = "both";
  else if (inlineNav.length >= 3) navMode = "inline";
  else if (offNav.length >= 2 && (hasMenuIcon || inlineNav.length < 3)) navMode = "drawer";
  else if (inlineNav.length >= 2) navMode = "inline";
  var navSide = null;
  if (navMode === "inline" || navMode === "both") {
    var sum = 0;
    for (var iv = 0; iv < inlineNav.length; iv++) sum += inlineNav[iv].cx;
    navSide = inlineNav.length ? side(sum / inlineNav.length, W) : null;
  } else if (navMode === "drawer") {
    navSide = "drawer";
  }

  // sticky?
  var sticky = false, stickyVia = null;
  if (headerEl) {
    var sn = headerEl, sd = 0;
    while (sn && sn.nodeType === 1 && sd < 6) {
      var sp = cs(sn).position;
      if (sp === "sticky" || sp === "fixed") { sticky = true; stickyVia = sn === headerEl ? "self" : "ancestor"; break; }
      sn = sn.parentElement; sd++;
    }
  }

  // announcement bar above the header
  var announcement = null;
  if (headerBox) {
    var annPool = document.querySelectorAll("body *");
    for (var ap = 0; ap < annPool.length && ap < 1200; ap++) {
      var an = annPool[ap];
      if (inThirdParty(an)) continue;
      if (headerEl && (headerEl.contains(an) || an.contains(headerEl))) continue;
      if (!isVisible(an)) continue;
      var ab = box(an);
      if (ab.w < W * 0.8) continue;
      if (ab.h < 14 || ab.h > 96) continue;
      if (ab.y + ab.h > headerBox.y + 4) continue;
      var at = vtxt(an, 160);
      if (!at) continue;
      var abg = parseColour(cs(an).backgroundColor);
      var candidate = { text: at, height: ab.h, y: ab.y, background: abg ? abg.hex : null, colour: (parseColour(cs(an).color) || {}).hex || null };
      if (!announcement || candidate.y < announcement.y) announcement = candidate;
    }
  }

  // -- typography ----------------------------------------------------------
  function biggestHeading() {
    var pool = document.querySelectorAll("h1, h2, .h1, .h2, [class*='title'], [class*='heading']");
    var best = null;
    for (var hp = 0; hp < pool.length && hp < 200; hp++) {
      var hh = pool[hp];
      if (inThirdParty(hh)) continue;
      if (!isVisible(hh)) continue;
      if (headerEl && headerEl.contains(hh)) continue;
      if (!txt(hh, 4)) continue;
      var sz = parseFloat(cs(hh).fontSize) || 0;
      var rank2 = (hh.tagName === "H1" ? 1000 : hh.tagName === "H2" ? 500 : 0) + sz;
      if (!best || rank2 > best.rank) best = { el: hh, rank: rank2, size: sz };
    }
    return best;
  }
  var headingHit = biggestHeading();
  var headingStack = headingHit ? cs(headingHit.el).fontFamily : null;
  var bodyStack = document.body ? cs(document.body).fontFamily : null;
  // the family that actually carries the most ink wins as "body"
  var famRank = rank(familyArea, 6);
  if (famRank.length) {
    var topFam = famRank[0].value;
    if (topFam && (!bodyStack || firstFamily(bodyStack) === "-apple-system" || /system-ui/i.test(bodyStack))) bodyStack = topFam;
  }
  var headingWeights = [];
  var hwPool = document.querySelectorAll("h1, h2, h3");
  for (var hw = 0; hw < hwPool.length && hw < 80; hw++) {
    if (!isVisible(hwPool[hw])) continue;
    var wv = cs(hwPool[hw]).fontWeight;
    if (wv && headingWeights.indexOf(wv) === -1) headingWeights.push(wv);
  }
  var scale = rank(sizeArea, 12).map(function (s2) { return Number(s2.value); }).sort(function (a, b5) { return b5 - a; });

  // -- product links + grid ------------------------------------------------
  var PRODUCT_RE = /\/products?\/[^/?#]+|\/p\/[^/?#]+|\/pd\/[^/?#]+|\/dp\/[^/?#]+|\/item\/[^/?#]+/i;
  var COLLECTION_RE = /\/collections?\/[^/?#]+|\/category\/[^/?#]+|\/categories\/[^/?#]+|\/shop\/[^/?#]+|\/c\/[^/?#]+/i;

  function absolute(href) {
    try { return new URL(href, location.href).href; } catch { return null; }
  }

  var anchors = document.querySelectorAll("a[href]");
  var productLinks = [];
  var collectionLinks = [];
  var navHrefs = [];
  for (var ai = 0; ai < anchors.length && ai < 4000; ai++) {
    var an2 = anchors[ai];
    if (inThirdParty(an2)) continue;
    var raw = an2.getAttribute("href");
    if (!raw || raw.charAt(0) === "#" || /^(mailto|tel|javascript|whatsapp):/i.test(raw)) continue;
    var abs = absolute(raw);
    if (!abs) continue;
    var u2;
    try { u2 = new URL(abs); } catch { continue; }
    if (u2.origin !== location.origin) continue;
    var vis2 = isVisible(an2);
    var ab2 = box(an2);
    var hasImg = !!(an2.querySelector && an2.querySelector("img, picture, source, svg"));
    var label3 = txt(an2, 60);
    var inNav = false;
    for (var nsx = 0; nsx < navScopes.length; nsx++) {
      if (navScopes[nsx] && navScopes[nsx].contains && navScopes[nsx].contains(an2)) { inNav = true; break; }
    }
    var rec = { url: u2.origin + u2.pathname, label: label3, visible: vis2, hasImage: hasImg, inNav: inNav, y: ab2.y, area: Math.round(ab2.w * ab2.h) };
    if (PRODUCT_RE.test(u2.pathname)) { rec.el = an2; productLinks.push(rec); }
    else if (COLLECTION_RE.test(u2.pathname)) collectionLinks.push(rec);
    if (inNav && label3 && label3.length <= 34) navHrefs.push(rec);
  }

  function findGrid() {
    var seeds = [];
    for (var pl = 0; pl < productLinks.length; pl++) if (productLinks[pl].el) seeds.push(productLinks[pl].el);
    if (seeds.length < 3) {
      // no product-shaped URLs — fall back to image links, which is how
      // non-Shopify SPAs (bewakoof-style paths) still expose a grid
      for (var ai2 = 0; ai2 < anchors.length && ai2 < 3000 && seeds.length < 60; ai2++) {
        var a3 = anchors[ai2];
        if (inThirdParty(a3) || !isVisible(a3)) continue;
        if (headerEl && headerEl.contains(a3)) continue;
        if (!a3.querySelector || !a3.querySelector("img")) continue;
        var b6 = box(a3);
        if (b6.w < 90 || b6.h < 90) continue;
        seeds.push(a3);
      }
    }
    if (seeds.length < 3) return null;
    // Track DISTINCT product hrefs per container. Counting anchors instead would
    // let a single card (image link + title link + quick-add link, all the same
    // product) masquerade as a three-item grid.
    var containers = new Map();
    var hrefs = new Map();
    for (var s3 = 0; s3 < seeds.length; s3++) {
      var seedHref = seeds[s3].getAttribute ? (seeds[s3].getAttribute("href") || String(s3)) : String(s3);
      var node2 = seeds[s3], d2 = 0;
      while (node2 && node2.parentElement && d2 < 9) {
        node2 = node2.parentElement;
        d2++;
        var set = containers.get(node2);
        if (!set) { set = new Set(); containers.set(node2, set); }
        set.add(seeds[s3]);
        var hset = hrefs.get(node2);
        if (!hset) { hset = new Set(); hrefs.set(node2, hset); }
        hset.add(seedHref);
      }
    }
    // Rank candidate containers DEEPEST first. Taking the container with the MOST
    // products instead picks an outer wrapper, and then "cards" come out as whole
    // rows — that is how a bewakoof 3-up grid measured as 1 column with a 1.78
    // card aspect. Then walk the ranking until one actually yields cards: on
    // thesouledstore the deepest hits are a Swiper track whose single child is
    // the wrapper, and the real grid is two levels out.
    var candidates = [];
    containers.forEach(function (set2, cel) {
      var hset2 = hrefs.get(cel);
      if (!hset2 || hset2.size < 3) return;
      if (!isVisible(cel)) return;
      var cb = box(cel);
      if (cb.w < 200 || cb.h < 120) return;
      // an off-canvas carousel track is not the page's grid
      if (cb.x + cb.w < 8 || cb.x > W - 8) return;
      var depth = 0, dn = cel;
      while (dn.parentElement) { dn = dn.parentElement; depth++; }
      candidates.push({ el: cel, links: set2, box: cb, depth: depth, distinct: hset2.size });
    });
    if (!candidates.length) return null;
    candidates.sort(function (a, b6) {
      if (b6.depth !== a.depth) return b6.depth - a.depth;
      return b6.distinct - a.distinct;
    });

    var best = null;
    var cards = [];
    for (var cn2 = 0; cn2 < candidates.length && cn2 < 24; cn2++) {
      var cand3 = candidates[cn2];
      // cards = direct children of the container that hold at least one seed
      var trial = [];
      var seedList = [];
      cand3.links.forEach(function (sv) { seedList.push(sv); });
      var kids2 = cand3.el.children;
      for (var k3 = 0; k3 < kids2.length; k3++) {
        var kid = kids2[k3];
        var holds = false;
        for (var sl = 0; sl < seedList.length; sl++) {
          if (kid === seedList[sl] || kid.contains(seedList[sl])) { holds = true; break; }
        }
        if (!holds) continue;
        if (!isVisible(kid)) continue;
        trial.push({ el: kid, box: box(kid) });
      }
      if (trial.length >= 3) { best = cand3; cards = trial; break; }
    }
    if (!best) return null;

    // A 6-card track inside a 4-card-wide carousel is NOT a 6-column grid.
    // Works for both kinds of carousel: overflow-scroll tracks, and Swiper-style
    // tracks that are transform-slid inside an `overflow: hidden` viewport.
    var spanLeft = Infinity, spanRight = -Infinity;
    for (var sp2 = 0; sp2 < cards.length; sp2++) {
      spanLeft = Math.min(spanLeft, cards[sp2].box.x);
      spanRight = Math.max(spanRight, cards[sp2].box.x + cards[sp2].box.w);
    }
    var cardSpan = spanRight - spanLeft;
    var scrollEl = null;
    var sc = best.el, scd = 0;
    while (sc && scd < 4) {
      var so = cs(sc);
      var clipped = !/visible/.test(so.overflowX) || !/visible/.test(so.overflow);
      if (clipped && sc.clientWidth > 0 && sc.clientWidth + 8 < cardSpan) { scrollEl = sc; break; }
      sc = sc.parentElement; scd++;
    }
    var viewBox = null;
    if (scrollEl) {
      var sb = scrollEl.getBoundingClientRect();
      viewBox = { left: sb.left, right: sb.left + scrollEl.clientWidth };
    }
    return { el: best.el, box: best.box, cards: cards, scrollEl: scrollEl, viewBox: viewBox };
  }

  var gridHit = findGrid();
  var grid = null;
  if (gridHit) {
    // group cards into rows by their top edge
    var rows = {};
    for (var ci = 0; ci < gridHit.cards.length; ci++) {
      var cbox0 = gridHit.cards[ci].box;
      if (gridHit.viewBox) {
        // in a carousel, only count what is actually on screen
        if (cbox0.cx < gridHit.viewBox.left - 4 || cbox0.cx > gridHit.viewBox.right + 4) continue;
      }
      var key = String(Math.round(cbox0.y / 12));
      rows[key] = (rows[key] || 0) + 1;
    }
    var counts2 = [];
    for (var rk in rows) if (Object.prototype.hasOwnProperty.call(rows, rk)) counts2.push(rows[rk]);
    counts2.sort(function (a, b7) { return b7 - a; });
    var rowCount = counts2.length;
    var columns = counts2.length ? counts2[0] : 1;
    // mode of row lengths is more robust than max when the last row is short
    var freq = {};
    for (var c2 = 0; c2 < counts2.length; c2++) freq[counts2[c2]] = (freq[counts2[c2]] || 0) + 1;
    var bestFreq = 0;
    for (var f2 in freq) {
      if (!Object.prototype.hasOwnProperty.call(freq, f2)) continue;
      if (freq[f2] > bestFreq || (freq[f2] === bestFreq && Number(f2) > columns)) { bestFreq = freq[f2]; columns = Number(f2); }
    }

    var aspects = [];
    var imgAspects = [];
    var widths = [];
    for (var cj = 0; cj < gridHit.cards.length; cj++) {
      var cbx = gridHit.cards[cj].box;
      if (cbx.w > 0) widths.push(cbx.w);
      if (cbx.h > 0) aspects.push(cbx.w / cbx.h);
      var cimg = gridHit.cards[cj].el.querySelector("img");
      if (cimg && isVisible(cimg)) {
        var ibx = box(cimg);
        if (ibx.h > 0) imgAspects.push(ibx.w / ibx.h);
      }
    }
    function median(arr) {
      if (!arr.length) return null;
      var a4 = arr.slice().sort(function (x, y) { return x - y; });
      return Math.round(a4[Math.floor(a4.length / 2)] * 1000) / 1000;
    }

    // badge position, from the first card that has an absolutely-placed label
    var badgePosition = null, badgeLabel = null;
    for (var cb2 = 0; cb2 < gridHit.cards.length && !badgePosition; cb2++) {
      var card = gridHit.cards[cb2];
      var cabs = card.el.querySelectorAll("*");
      for (var q2 = 0; q2 < cabs.length && q2 < 120; q2++) {
        var node3 = cabs[q2];
        var s4 = cs(node3);
        if (s4.position !== "absolute" && s4.position !== "fixed") continue;
        if (!isVisible(node3)) continue;
        var bl = vtxt(node3, 26);
        if (!bl || bl.length > 24) continue;
        var nb2 = box(node3);
        if (nb2.w * nb2.h > card.box.w * card.box.h * 0.4) continue;
        var vpos = (nb2.cy - card.box.y) < card.box.h / 2 ? "top" : "bottom";
        var hpos = (nb2.cx - card.box.x) < card.box.w / 2 ? "left" : "right";
        badgePosition = vpos + "-" + hpos; badgeLabel = bl; break;
      }
    }

    // hover behaviour, inferred from what the card is holding in reserve
    var hoverBehaviour = "none";
    var c0 = gridHit.cards[0].el;
    var cimgs = c0.querySelectorAll("img");
    var hiddenSecond = false;
    for (var hi = 1; hi < cimgs.length && hi < 4; hi++) {
      var s5 = cs(cimgs[hi]);
      if (parseFloat(s5.opacity) < 0.5 || s5.visibility === "hidden") { hiddenSecond = true; break; }
    }
    if (hiddenSecond) hoverBehaviour = "image-swap";
    else {
      var quick = c0.querySelectorAll("button, [role='button'], a");
      for (var qi = 0; qi < quick.length && qi < 30; qi++) {
        var qt = txt(quick[qi], 30).toLowerCase();
        if (/add to (cart|bag)|quick (add|view|shop)|\+ add/.test(qt) && !isVisible(quick[qi])) { hoverBehaviour = "quick-add"; break; }
      }
      if (hoverBehaviour === "none") {
        var tr = cs(c0).transition + " " + cs(c0).transitionProperty;
        if (/transform|scale|all/.test(tr)) hoverBehaviour = "transform";
      }
    }

    var gap = null;
    for (var gi = 1; gi < gridHit.cards.length; gi++) {
      var p1 = gridHit.cards[gi - 1].box, p2 = gridHit.cards[gi].box;
      if (Math.abs(p1.y - p2.y) < 12 && p2.x > p1.x) { gap = Math.round(p2.x - (p1.x + p1.w)); break; }
    }

    // Cross-check the row count against arithmetic: N cards of width w cannot be
    // one visible row if N*w overflows the container. Catches DOM-fixed rows and
    // transform carousels that the overflow test misses.
    var cardWidth = median(widths);
    var viewWidth = gridHit.viewBox ? (gridHit.viewBox.right - gridHit.viewBox.left) : gridHit.box.w;
    var columnsFromWidth = null;
    if (cardWidth && cardWidth > 0 && viewWidth > 0) {
      var g3 = gap && gap > 0 ? gap : 0;
      columnsFromWidth = Math.max(1, Math.round((viewWidth + g3) / (cardWidth + g3)));
      if (columns * cardWidth > viewWidth * 1.08) columns = columnsFromWidth;
    }

    grid = {
      columns: columns,
      columnsFromWidth: columnsFromWidth,
      cardWidth: cardWidth,
      rows: rowCount,
      cardCount: gridHit.cards.length,
      cardAspect: median(aspects),
      imageAspect: median(imgAspects),
      badgePosition: badgePosition,
      badgeLabel: badgeLabel,
      hoverBehaviour: hoverBehaviour,
      gap: gap,
      scroller: !!gridHit.scrollEl,
      containerBox: gridHit.box,
      containerWidth: gridHit.viewBox ? Math.round(gridHit.viewBox.right - gridHit.viewBox.left) : gridHit.box.w,
    };
  }

  // -- page kind -----------------------------------------------------------
  function findCtas() {
    var out = [];
    var pool = document.querySelectorAll("button, a, input[type='submit'], [role='button']");
    for (var pi = 0; pi < pool.length && pi < 800; pi++) {
      var b8 = pool[pi];
      if (inThirdParty(b8)) continue;
      var vis3 = isVisible(b8);
      // rendered label where possible: Dawn hides a "Sold out" span inside the
      // button, and textContent would report `Add to cart Sold out`
      var label4 = b8.tagName === "INPUT" ? (b8.value || "") : (vis3 ? vtxt(b8, 40) : txt(b8, 40));
      label4 = label4.replace(/\s+/g, " ").trim();
      var low = label4.toLowerCase();
      var aria = (b8.getAttribute("aria-label") || "").toLowerCase();
      var probe2 = low + " " + aria + " " + ((b8.getAttribute("name") || "") + "").toLowerCase();
      var kind = null;
      if (/add to (cart|bag|basket)|add-to-cart|addtocart/.test(probe2) || low === "add") kind = "atc";
      else if (/buy it now|buy now|shop now pay|checkout now|proceed to (checkout|pay)|order now/.test(probe2)) kind = "buynow";
      if (!kind) continue;
      var bb2 = box(b8);
      if (bb2.w < 40 && !vis3) continue;
      var s6 = cs(b8);
      out.push({
        el: b8,
        kind: kind, label: label4 || null, box: bb2, visible: vis3,
        background: (parseColour(s6.backgroundColor) || {}).hex || null,
        colour: (parseColour(s6.color) || {}).hex || null,
        radius: s6.borderTopLeftRadius,
        fixed: s6.position === "fixed",
        width: bb2.w,
      });
    }
    return out;
  }

  var ctas = findCtas();
  /** The page's main Add-to-cart: the widest visible one. */
  var primaryAtc = null;
  for (var pa = 0; pa < ctas.length; pa++) {
    if (ctas[pa].kind !== "atc" || !ctas[pa].visible) continue;
    if (!primaryAtc || ctas[pa].box.w > primaryAtc.box.w) primaryAtc = ctas[pa];
  }
  var priceRe = /(?:₹|Rs\.?|INR|\$|€|£)\s?\d[\d,]*(?:\.\d{1,2})?/;
  /**
   * Price nodes are matched on their WHOLE text, not just their own text nodes.
   * Modern Shopify themes split the amount (`<sale-price>₹<span>1,299</span>`),
   * so a direct-text-only match found nothing at all on Chumbak.
   */
  function findPrice() {
    var pools = [
      "[class*='rice'],[class*='money'],[class*='Money'],[data-price],[itemprop='price']," +
        "sale-price,compare-at-price,price-list,price,bdi",
      "span,p,div,h1,h2,h3,strong,b",
    ];
    for (var poolIx = 0; poolIx < pools.length; poolIx++) {
      var pool;
      try { pool = document.querySelectorAll(pools[poolIx]); } catch { continue; }
      var best = null;
      for (var pj = 0; pj < pool.length && pj < 6000; pj++) {
        var pe = pool[pj];
        if (pe.children && pe.children.length > 3) continue;
        var t4 = txt(pe, 40);
        if (!t4 || t4.length > 24 || !priceRe.test(t4)) continue;
        if (inThirdParty(pe)) continue;
        if (headerEl && headerEl.contains(pe)) continue;
        if (!isVisible(pe)) continue;
        var pb = box(pe);
        if (pb.y > H * 1.8) continue;
        var s7 = cs(pe);
        var sz2 = parseFloat(s7.fontSize) || 0;
        var struck = /line-through/.test(s7.textDecorationLine || s7.textDecoration || "");
        // the live price outranks the struck-through compare-at price
        var score2 = sz2 - pb.y / 200 - (struck ? 100 : 0);
        if (!best || score2 > best.score) {
          best = {
            score: score2, text: t4, box: pb, fontSize: sz2,
            weight: s7.fontWeight, colour: (parseColour(s7.color) || {}).hex || null,
            strikethrough: struck,
          };
        }
      }
      if (best) { delete best.score; return best; }
    }
    return null;
  }

  var visibleAtc = ctas.filter(function (c3) { return c3.kind === "atc" && c3.visible; });
  var h1s = document.querySelectorAll("h1");
  var pathname = location.pathname;
  var pageKind = opts.pageKind || null;
  if (!pageKind) {
    if (PRODUCT_RE.test(pathname)) pageKind = "pdp";
    else if (COLLECTION_RE.test(pathname)) pageKind = "collection";
    else if (pathname === "/" || pathname === "") pageKind = "home";
    else if (visibleAtc.length === 1 && h1s.length >= 1) pageKind = "pdp";
    else if (grid && grid.cardCount >= 8) pageKind = "collection";
    else pageKind = "other";
  }

  // -- sections ------------------------------------------------------------
  function sectionRoots() {
    var shopify = document.querySelectorAll(".shopify-section, [id^='shopify-section-']");
    if (shopify.length >= 3) return shopify;
    var main = document.querySelector("main, #MainContent, [role='main']");
    if (main && main.children.length >= 3) return main.children;
    var secs = document.querySelectorAll("body > section, body > div > section");
    if (secs.length >= 3) return secs;
    return document.body ? document.body.children : [];
  }

  function classifySection(el2) {
    if (el2.tagName === "FOOTER" || el2.querySelector("footer")) return "footer";
    if (headerEl && (el2.contains(headerEl) || headerEl.contains(el2))) return "header";
    var t2 = txt(el2, 600).toLowerCase();
    // "buybox" means THE buy box — the section holding the page's primary ATC.
    // A quick-add button inside a product card does not make a section a buybox.
    if (pageKind === "pdp" && primaryAtc && primaryAtc.el && el2.contains(primaryAtc.el)) return "buybox";
    if (/you may also like|similar product|related product|recommend|complete the look|pairs? well|frequently bought|shop the look|upgrade your routine/.test(t2)) return "recommendations";
    if (/review|rating|customer photo|verified buyer/.test(t2)) return "reviews";
    if (/frequently asked|\bfaq\b/.test(t2)) return "faq";
    if (gridHit && (el2.contains(gridHit.el) || el2 === gridHit.el)) return "product-grid";
    if (el2.querySelectorAll("details, [aria-expanded]").length >= 2) return "accordion";
    if (el2.querySelector("input[type='email']")) return "newsletter";
    if (/free (shipping|delivery)|cash on delivery|easy return|100% (authentic|genuine)|secure payment|\bcod\b/.test(t2)) return "trust";
    if (/description|about (this|the) product|product detail|ingredient|how to use|key benefit|specification/.test(t2)) return "description";
    var vids = el2.querySelectorAll("video");
    var imgs2 = el2.querySelectorAll("img");
    var b9 = box(el2);
    if ((vids.length || imgs2.length) && b9.h >= H * 0.45) return "hero";
    if (imgs2.length && b9.h < H * 0.45) return "banner";
    return "content";
  }

  function collectSections(roots) {
    var out2 = [];
    for (var ri = 0; ri < roots.length && ri < 40; ri++) {
      var root = roots[ri];
      if (!root || root.nodeType !== 1) continue;
      if (inThirdParty(root)) continue;
      if (!isVisible(root)) continue;
      var rb = box(root);
      if (rb.h < 60) continue;
      out2.push({ el: root, kind: classifySection(root), y: rb.y, height: rb.h, id: root.id || null });
    }
    return out2;
  }

  var sections = collectSections(sectionRoots());
  // An SPA that wraps the whole page in one div yields a single "section".
  // Descend into the tallest band repeatedly and keep whichever level splits the
  // page into the most real bands.
  var probing = sections;
  for (var descend = 0; descend < 5 && probing.length < 6; descend++) {
    var tallest = null;
    for (var ts = 0; ts < probing.length; ts++) {
      if (!tallest || probing[ts].height > tallest.height) tallest = probing[ts];
    }
    if (!tallest || !tallest.el || !tallest.el.children.length) break;
    var deeper = collectSections(tallest.el.children);
    if (!deeper.length) break;
    if (deeper.length > sections.length) sections = deeper;
    probing = deeper;
  }
  sections.sort(function (a, b10) { return a.y - b10.y; });
  for (var sx = 0; sx < sections.length; sx++) delete sections[sx].el;

  // -- pdp block -----------------------------------------------------------
  var pdp = null;
  if (pageKind === "pdp") {
    var atc = primaryAtc || (ctas.length ? ctas[0] : null);
    var atcEl = atc ? atc.el : null;
    // buy box = the tightest ancestor of the ATC that is narrower than the page
    var buyBox = null, buyBoxEl = null;
    if (atcEl) {
      var bn = atcEl, bd = 0;
      while (bn && bn.parentElement && bd < 10) {
        bn = bn.parentElement; bd++;
        var bbx = box(bn);
        if (bbx.w >= 260 && bbx.w <= W * 0.62 && bbx.h >= 120) { buyBoxEl = bn; buyBox = bbx; }
        if (bbx.w > W * 0.8) break;
      }
    }

    // gallery
    var mainImg = null;
    var bigImgs = [];
    var imgPool = document.querySelectorAll("img, video");
    for (var mi = 0; mi < imgPool.length && mi < 400; mi++) {
      var im = imgPool[mi];
      if (inThirdParty(im)) continue;
      if (headerEl && headerEl.contains(im)) continue;
      if (!isVisible(im)) continue;
      var imb = box(im);
      if (imb.y > H * 2.2) continue;
      if (buyBoxEl && buyBoxEl.contains(im)) continue;
      if (imb.w >= 200 && imb.h >= 200) {
        bigImgs.push({ el: im, box: imb });
        if (!mainImg || (imb.w * imb.h) > (mainImg.box.w * mainImg.box.h)) mainImg = { el: im, box: imb };
      }
    }
    var thumbs = [];
    if (mainImg) {
      for (var ti = 0; ti < imgPool.length && ti < 400; ti++) {
        var th = imgPool[ti];
        if (inThirdParty(th) || th === mainImg.el) continue;
        if (headerEl && headerEl.contains(th)) continue;
        if (!isVisible(th)) continue;
        var tb = box(th);
        if (tb.w < 32 || tb.w > 190 || tb.h < 32 || tb.h > 240) continue;
        var nearX = tb.cx > mainImg.box.x - 260 && tb.cx < mainImg.box.x + mainImg.box.w + 260;
        var nearY = tb.cy > mainImg.box.y - 160 && tb.cy < mainImg.box.y + mainImg.box.h + 260;
        if (nearX && nearY) thumbs.push(tb);
      }
    }
    var arrangement = "unknown", galleryBox = null;
    if (mainImg) {
      galleryBox = { x: mainImg.box.x, y: mainImg.box.y, w: mainImg.box.w, h: mainImg.box.h };
      for (var tj = 0; tj < thumbs.length; tj++) {
        var t3 = thumbs[tj];
        galleryBox.x = Math.min(galleryBox.x, t3.x);
        galleryBox.y = Math.min(galleryBox.y, t3.y);
        galleryBox.w = Math.max(galleryBox.w, t3.x + t3.w - galleryBox.x);
        galleryBox.h = Math.max(galleryBox.h, t3.y + t3.h - galleryBox.y);
      }
      galleryBox.w = rnd(galleryBox.w); galleryBox.h = rnd(galleryBox.h);
      galleryBox.cx = rnd(galleryBox.x + galleryBox.w / 2);
      if (thumbs.length >= 2) {
        var leftOf = 0, rightOf = 0, below = 0;
        for (var tk = 0; tk < thumbs.length; tk++) {
          if (thumbs[tk].cx < mainImg.box.x + 4) leftOf++;
          else if (thumbs[tk].cx > mainImg.box.x + mainImg.box.w - 4) rightOf++;
          if (thumbs[tk].cy > mainImg.box.y + mainImg.box.h - 8) below++;
        }
        if (leftOf >= thumbs.length - 1) arrangement = "thumbs-left";
        else if (rightOf >= thumbs.length - 1) arrangement = "thumbs-right";
        else if (below >= thumbs.length - 1) arrangement = "thumbs-below";
        else arrangement = "thumbs-below";
      } else {
        var stackedCount = 0, seenTops = [];
        for (var bi2 = 0; bi2 < bigImgs.length; bi2++) {
          var yTop = Math.round(bigImgs[bi2].box.y / 20);
          if (seenTops.indexOf(yTop) === -1) { seenTops.push(yTop); stackedCount++; }
        }
        var carouselMarker = document.querySelector(".swiper, .flickity-viewport, .splide, [class*='carousel'], [class*='slider'], .swiper-pagination, .flickity-page-dots");
        if (stackedCount >= 2) arrangement = "stacked";
        else if (carouselMarker) arrangement = "carousel";
        else arrangement = "single";
      }
    }

    // -- variant selector ---------------------------------------------------
    // Found as GROUPS of same-row siblings, not by class name. Measuring the
    // group is what distinguishes "Full Size | Travel Size" pills from the
    // hidden <select> Shopify keeps around as a no-JS fallback.
    var variantSelector = "none";
    var variantOptions = [];
    var variantGroups = [];
    var vScope = buyBoxEl || document.body;
    if (vScope) {
      var selects = vScope.querySelectorAll("select");
      var visibleSelect = null;
      for (var vs = 0; vs < selects.length; vs++) {
        if (isVisible(selects[vs]) && box(selects[vs]).w >= 60) { visibleSelect = selects[vs]; break; }
      }
      var vpool = vScope.querySelectorAll("div, ul, fieldset, [role='radiogroup'], variant-radios, variant-selects");
      for (var vp = 0; vp < vpool.length && vp < 900; vp++) {
        var container = vpool[vp];
        if (inThirdParty(container) || !isVisible(container)) continue;
        var kids3 = container.children;
        if (kids3.length < 2 || kids3.length > 14) continue;
        var rowY = null, chips = [], swatchLike = 0;
        var uniform = true;
        for (var kc = 0; kc < kids3.length; kc++) {
          var chip = kids3[kc];
          if (!isVisible(chip)) { uniform = false; break; }
          var chipBox = box(chip);
          if (chipBox.w < 18 || chipBox.w > 240 || chipBox.h < 18 || chipBox.h > 72) { uniform = false; break; }
          if (rowY === null) rowY = chipBox.y;
          else if (Math.abs(chipBox.y - rowY) > 10) { uniform = false; break; }
          var chipStyle = cs(chip);
          var chipBg = parseColour(chipStyle.backgroundColor);
          var chipImg = chipStyle.backgroundImage && chipStyle.backgroundImage !== "none";
          var bordered = parseFloat(chipStyle.borderTopWidth) >= 0.5 || parseFloat(chipStyle.outlineWidth) >= 1;
          var chipText = vtxt(chip, 26);
          // the chip must read as a control, not as plain copy
          if (!bordered && !chipImg && !(chipBg && chipBg.a > 0.35)) {
            var innerControl = chip.querySelector("input, label, button");
            if (!innerControl) { uniform = false; break; }
            if (!chipText) { uniform = false; break; }
          }
          // a chip carrying a price is a product card, not a variant control
          if (priceRe.test(chipText) || chipText.length > 20) { uniform = false; break; }
          if (!chipText && (chipImg || (chipBg && chipBg.a > 0.5))) swatchLike++;
          chips.push(chipText);
        }
        if (!uniform || chips.length < 2) continue;
        if (box(container).w > W * 0.5) continue;
        // label: the nearest short text just above the group. Must read like an
        // option name ("Size", "Colour:") — not a stray sentence.
        var groupLabel = null;
        var labelOk = function (s9) {
          if (!s9) return null;
          var trimmed = s9.replace(/[:：]\s*$/, "").trim();
          if (trimmed.length < 2 || trimmed.length > 18) return null;
          if (trimmed.split(" ").length > 2) return null;
          if (!/^[A-Za-z][A-Za-z /&'-]*$/.test(trimmed)) return null;
          return trimmed;
        };
        var prevSib = container.previousElementSibling;
        if (prevSib && isVisible(prevSib)) groupLabel = labelOk(vtxt(prevSib, 30));
        if (!groupLabel && container.parentElement) {
          var legend = container.parentElement.querySelector("legend, label, .form__label");
          if (legend && isVisible(legend)) groupLabel = labelOk(vtxt(legend, 30));
        }
        variantGroups.push({
          label: groupLabel,
          values: chips.filter(function (v) { return !!v; }),
          count: chips.length,
          swatchLike: swatchLike,
          box: box(container),
        });
        if (variantGroups.length >= 6) break;
      }
      // pick the most specific group as the archetype
      if (variantGroups.length) {
        var chosen = variantGroups[0];
        for (var vg = 1; vg < variantGroups.length; vg++) {
          if (variantGroups[vg].box.w < chosen.box.w) chosen = variantGroups[vg];
        }
        variantSelector = chosen.swatchLike >= Math.max(2, chosen.count - 1) ? "swatch" : "pills";
        for (var vg2 = 0; vg2 < variantGroups.length; vg2++) {
          if (variantGroups[vg2].label && variantOptions.indexOf(variantGroups[vg2].label) === -1) {
            variantOptions.push(variantGroups[vg2].label);
          }
        }
      } else if (visibleSelect) {
        variantSelector = "dropdown";
        var selLabel = visibleSelect.getAttribute("name") || visibleSelect.getAttribute("aria-label");
        if (selLabel) variantOptions.push(selLabel);
      }
    }

    // accordions
    var accordions = [];
    var accPool = document.querySelectorAll("summary, [aria-expanded], [class*='accordion'] [class*='title'], [class*='accordion'] button, [class*='collapsible'] button, [data-accordion] button");
    for (var acc = 0; acc < accPool.length && acc < 120; acc++) {
      var ae = accPool[acc];
      if (inThirdParty(ae)) continue;
      if (headerEl && headerEl.contains(ae)) continue;
      if (!isVisible(ae)) continue;
      var at2 = vtxt(ae, 60);
      if (!at2 || at2.length < 3 || at2.length > 60) continue;
      if (accordions.indexOf(at2) === -1) accordions.push(at2);
    }

    // sticky add-to-cart bar
    var stickyAtcBar = false;
    for (var ca = 0; ca < ctas.length; ca++) {
      if (!ctas[ca].fixed) continue;
      if (ctas[ca].box.h > 0 && ctas[ca].kind) { stickyAtcBar = true; break; }
    }
    if (!stickyAtcBar) {
      var fixedPool = document.querySelectorAll("[class*='sticky'], [class*='fixed'], [class*='floating']");
      for (var fp = 0; fp < fixedPool.length && fp < 80; fp++) {
        var fe = fixedPool[fp];
        if (inThirdParty(fe)) continue;
        var fs = cs(fe);
        if (fs.position !== "fixed" && fs.position !== "sticky") continue;
        if (!/add to (cart|bag)|buy now/i.test(txt(fe, 200))) continue;
        var fb = box(fe);
        if (fb.w >= W * 0.5) { stickyAtcBar = true; break; }
      }
    }

    // trust row
    var trustRow = null;
    var trustPool = document.querySelectorAll("ul, div");
    for (var tp = 0; tp < trustPool.length && tp < 1500 && !trustRow; tp++) {
      var te = trustPool[tp];
      if (inThirdParty(te) || !isVisible(te)) continue;
      var tkids = te.children;
      if (tkids.length < 3 || tkids.length > 6) continue;
      var sameTop = true, withGlyph = 0, labels = [];
      var firstY = null;
      for (var tc = 0; tc < tkids.length; tc++) {
        if (!isVisible(tkids[tc])) { sameTop = false; break; }
        var tkb = box(tkids[tc]);
        if (firstY === null) firstY = tkb.y;
        else if (Math.abs(tkb.y - firstY) > 14) { sameTop = false; break; }
        if (tkids[tc].querySelector("img, svg")) withGlyph++;
        var lt = vtxt(tkids[tc], 44);
        if (lt) labels.push(lt);
      }
      if (!sameTop || withGlyph < 3) continue;
      var joined = labels.join(" ").toLowerCase();
      if (!/free (shipping|delivery)|cash on delivery|\bcod\b|return|authentic|genuine|secure|warranty|exchange|dermat|cruelty|vegan|made in/.test(joined)) continue;
      trustRow = { present: true, items: labels, box: box(te) };
    }

    // The PDP's CTAs are the ones in the buy box (plus any sticky bar). Every
    // other "Add to cart" on the page belongs to a recommendation card.
    var pdpCtas = [];
    var ctaSeen = {};
    for (var cc = 0; cc < ctas.length; cc++) {
      var c5 = ctas[cc];
      var inBuyBox = buyBoxEl && c5.el && buyBoxEl.contains(c5.el);
      if (!inBuyBox && !c5.fixed && c5 !== primaryAtc) continue;
      if (!c5.visible && !c5.fixed) continue;
      // an upsell card's small "add to cart" also lives inside the buy box column
      if (inBuyBox && c5 !== primaryAtc && buyBox && c5.box.w < buyBox.w * 0.5) continue;
      var ck2 = c5.kind + "|" + (c5.label || "") + "|" + Math.round(c5.box.w);
      if (ctaSeen[ck2]) continue;
      ctaSeen[ck2] = 1;
      pdpCtas.push({
        label: c5.label, kind: c5.kind, box: c5.box, background: c5.background,
        colour: c5.colour, radius: c5.radius, visible: c5.visible,
        primary: c5 === primaryAtc, sticky: c5.fixed,
      });
      if (pdpCtas.length >= 6) break;
    }

    pdp = {
      gallery: arrangement,
      galleryBox: galleryBox,
      thumbCount: thumbs.length,
      variantSelector: variantSelector,
      variantOptions: variantOptions,
      variantGroups: variantGroups.map(function (g2) { return { label: g2.label, values: g2.values, box: g2.box }; }),
      priceBlock: findPrice(),
      ctas: pdpCtas,
      accordions: accordions,
      stickyAtcBar: stickyAtcBar,
      trustRow: trustRow || { present: false, items: [] },
      buyBox: buyBox,
      sections: sections.map(function (s8) { return s8.kind; }),
      title: h1s.length ? txt(h1s[0], 120) : null,
    };
  }

  // -- platform ------------------------------------------------------------
  function detectPlatform() {
    var markers = [];
    var id = "generic", theme = null, themeId = null, confidence = 0.3;
    var html = document.documentElement.outerHTML;
    // First 400 KB of the rendered document, not the <head>: platform markers
    // live in body classes and CDN URLs too. Capped because a hydrated SPA can
    // serialise to tens of megabytes and every branch below regex-scans this.
    var sample = html.slice(0, 400000);
    if (window.Shopify || /cdn\.shopify\.com|shopify-section|\/cdn\/shop\//.test(sample)) {
      id = "shopify"; confidence = 0.95; markers.push("shopify");
      try {
        if (window.Shopify && window.Shopify.theme) {
          theme = window.Shopify.theme.name || window.Shopify.theme.theme_name || null;
          themeId = window.Shopify.theme.id || null;
          if (window.Shopify.theme.schema_name) theme = window.Shopify.theme.schema_name;
        }
      } catch { markers.push("shopify-theme-unreadable"); }
      if (!theme) {
        var tm = /Shopify\.theme\s*=\s*\{[^}]*"(?:schema_)?name"\s*:\s*"([^"]+)"/.exec(sample);
        if (tm) theme = tm[1];
      }
    } else if (/wp-content\/plugins\/woocommerce|woocommerce-page|class="[^"]*woocommerce/.test(sample) || document.body.className.indexOf("woocommerce") !== -1) {
      id = "woocommerce"; confidence = 0.9; markers.push("woocommerce");
    } else if (/Magento_|mage\/|static\/version\d+\/frontend/.test(sample)) {
      id = "magento"; confidence = 0.8; markers.push("magento");
    } else if (/cdn\d*\.bigcommerce\.com|bigcommerce/.test(sample)) {
      id = "bigcommerce"; confidence = 0.8; markers.push("bigcommerce");
    } else if (/static\.parastorage\.com|wix-?code|_wixCssStates/.test(sample)) {
      id = "wix"; confidence = 0.8; markers.push("wix");
    } else if (/squarespace|static1\.squarespace\.com/.test(sample)) {
      id = "squarespace"; confidence = 0.8; markers.push("squarespace");
    } else if (/__NEXT_DATA__|\/_next\/static/.test(sample)) {
      id = "nextjs"; confidence = 0.6; markers.push("nextjs");
    } else if (/data-reactroot|__NUXT__|ng-version/.test(sample)) {
      id = "spa"; confidence = 0.5; markers.push("spa");
    }
    if (window.Shopify && window.Shopify.shop) markers.push("shop:" + window.Shopify.shop);
    return { id: id, theme: theme, themeId: themeId ? String(themeId) : null, confidence: confidence, markers: markers };
  }

  // -- link discovery output ----------------------------------------------
  function dedupe(list, limit) {
    var seen = {}, out = [];
    for (var d3 = 0; d3 < list.length; d3++) {
      var u3 = list[d3].url;
      if (!u3 || seen[u3]) continue;
      seen[u3] = 1;
      out.push({ url: u3, label: list[d3].label, visible: list[d3].visible, hasImage: list[d3].hasImage, inNav: list[d3].inNav, inGrid: !!list[d3].inGrid, y: list[d3].y, area: list[d3].area });
      if (out.length >= (limit || 40)) break;
    }
    return out;
  }

  for (var pg = 0; pg < productLinks.length; pg++) {
    if (gridHit && productLinks[pg].el && gridHit.el.contains(productLinks[pg].el)) productLinks[pg].inGrid = true;
  }
  var gridAnchors = [];
  if (gridHit) {
    for (var gc = 0; gc < gridHit.cards.length && gridAnchors.length < 12; gc++) {
      var ga = gridHit.cards[gc].el.querySelector("a[href]");
      if (!ga) continue;
      var gh = ga.getAttribute("href");
      var gabs = absolute(gh);
      if (!gabs) continue;
      var gu;
      try { gu = new URL(gabs); } catch { continue; }
      if (gu.origin !== location.origin) continue;
      gridAnchors.push({ url: gu.origin + gu.pathname, label: txt(ga, 60), visible: isVisible(ga), hasImage: !!ga.querySelector("img"), inNav: false, inGrid: true, y: box(ga).y, area: 0 });
    }
  }

  return {
    ok: true,
    url: location.href,
    pathname: pathname,
    pageKind: pageKind,
    viewport: { width: W, height: H },
    document: { width: docW, height: docH },
    platform: detectPlatform(),
    header: {
      found: !!headerEl,
      box: headerBox,
      height: headerBox ? headerBox.h : null,
      sticky: sticky,
      stickyVia: stickyVia,
      logo: logo ? { side: side(logo.box.cx, W), box: logo.box, kind: logo.kind } : null,
      nav: navMode,
      navSide: navSide,
      navCounts: { inline: inlineNav.length, offCanvasOrHidden: offNav.length, total: navLinks.length },
      navSample: navLinks.slice(0, 24),
      icons: icons,
      announcementAbove: !!announcement,
      announcement: announcement,
    },
    grid: grid,
    type: {
      headingFamilyStack: headingStack,
      headingFamily: firstFamily(headingStack),
      headingSize: headingHit ? headingHit.size : null,
      bodyFamilyStack: bodyStack,
      bodyFamily: firstFamily(bodyStack),
      baseSize: document.body ? parseFloat(cs(document.body).fontSize) : null,
      headingWeights: headingWeights,
      scale: scale,
      familyCoverage: famRank,
    },
    colour: {
      page: pageBg,
      ink: textRank.length ? textRank[0].value : null,
      accent: accent,
      accentSource: accentSource,
      backgrounds: bgRank,
      texts: textRank,
      buttons: buttonRank.map(function (b11) { return { value: b11.value, area: b11.area, ratio: b11.ratio, sample: buttonSample[b11.value] || null }; }),
      links: linkRank,
      borders: borderRank,
      // the primary CTA's real paint, even when it is achromatic and so loses the
      // accent vote — the mirror still has to render the button in this colour
      cta: primaryAtc && primaryAtc.el ? (function () {
        var painted2 = paintedBackground(primaryAtc.el);
        return {
          background: painted2 ? painted2.hex : null,
          backgroundVia: painted2 ? painted2.via : null,
          colour: primaryAtc.colour,
          label: primaryAtc.label,
          box: primaryAtc.box,
        };
      })() : null,
    },
    pdp: pdp,
    sections: sections,
    links: {
      products: dedupe(productLinks, 40),
      collections: dedupe(collectionLinks, 40),
      nav: dedupe(navHrefs, 40),
      gridFirst: gridAnchors,
    },
    counts: {
      elements: elements.length,
      anchors: anchors.length,
      productLinks: productLinks.length,
      collectionLinks: collectionLinks.length,
      images: document.images ? document.images.length : 0,
      iframes: document.querySelectorAll("iframe").length,
    },
    warnings: warnings,
  };
}

/**
 * The probe as source text, ready for `page.evaluate('(' + src + ')(opts)')`.
 * @returns {string}
 */
export function blueprintProbe() {
  return magicMirrorBlueprintProbe.toString();
}

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

function num(n) {
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function normaliseHeader(h) {
  if (!h) return null;
  return {
    logo: h.logo
      ? { side: h.logo.side, box: h.logo.box, kind: h.logo.kind }
      : null,
    nav: h.nav || "none",
    navSide: h.navSide || null,
    navCounts: h.navCounts || null,
    navLabels: (h.navSample || [])
      .filter(function (n) { return n.state === "inline"; })
      .map(function (n) { return n.label; })
      .slice(0, 12),
    drawerLabels: (h.navSample || [])
      .filter(function (n) { return n.state !== "inline"; })
      .map(function (n) { return n.label; })
      .slice(0, 12),
    icons: (h.icons || []).map(function (i) {
      return { kind: i.kind, side: i.side, order: num(i.order), box: i.box, label: i.label, glyph: i.glyph, visible: i.visible !== false };
    }),
    sticky: !!h.sticky,
    height: num(h.height),
    box: h.box || null,
    announcementAbove: !!h.announcementAbove,
    announcement: h.announcement || null,
    found: h.found !== false,
  };
}

function normaliseGrid(g) {
  if (!g) return null;
  return {
    columns: num(g.columns),
    columnsFromWidth: num(g.columnsFromWidth),
    cardWidth: num(g.cardWidth),
    rows: num(g.rows),
    scroller: !!g.scroller,
    cardAspect: num(g.cardAspect),
    imageAspect: num(g.imageAspect),
    badgePosition: g.badgePosition || null,
    badgeLabel: g.badgeLabel || null,
    hoverBehaviour: g.hoverBehaviour || "none",
    gap: num(g.gap),
    cardCount: num(g.cardCount),
    containerWidth: num(g.containerWidth),
    containerBox: g.containerBox || null,
  };
}

function normaliseType(t) {
  if (!t) return null;
  return {
    headingFamily: t.headingFamily || null,
    headingFamilyStack: t.headingFamilyStack || null,
    bodyFamily: t.bodyFamily || null,
    bodyFamilyStack: t.bodyFamilyStack || null,
    headingWeights: t.headingWeights || [],
    scale: t.scale || [],
    baseSize: num(t.baseSize),
    headingSize: num(t.headingSize),
    familyCoverage: t.familyCoverage || [],
  };
}

function normaliseColour(c) {
  if (!c) return null;
  function list(rows) {
    return (rows || []).map(function (r) {
      var out = { colour: r.value, area: num(r.area), ratio: num(r.ratio) };
      if (r.sample) out.sample = r.sample;
      return out;
    });
  }
  return {
    page: c.page || null,
    ink: c.ink || null,
    accent: c.accent || null,
    accentSource: c.accentSource || null,
    cta: c.cta || null,
    palette: list(c.backgrounds).concat(list(c.buttons)).slice(0, 14),
    backgrounds: list(c.backgrounds),
    texts: list(c.texts),
    buttons: list(c.buttons),
    links: list(c.links),
    borders: list(c.borders),
  };
}

function normalisePdp(p) {
  if (!p) return null;
  return {
    gallery: p.gallery || "unknown",
    galleryBox: p.galleryBox || null,
    thumbCount: num(p.thumbCount),
    variantSelector: p.variantSelector || "none",
    variantOptions: p.variantOptions || [],
    variantGroups: p.variantGroups || [],
    priceBlock: p.priceBlock || null,
    ctas: (p.ctas || []).map(function (c) {
      return {
        label: c.label, kind: c.kind, box: c.box, background: c.background,
        colour: c.colour, radius: c.radius, visible: c.visible !== false,
        primary: !!c.primary, sticky: !!c.sticky,
      };
    }),
    accordions: p.accordions || [],
    stickyAtcBar: !!p.stickyAtcBar,
    trustRow: p.trustRow || { present: false, items: [] },
    buyBox: p.buyBox || null,
    sections: p.sections || [],
    title: p.title || null,
  };
}

/** A short, comparable archetype id — the learning store's `archetypes.json` key. */
export function archetypeId(bp) {
  if (!bp) return "unknown";
  var parts = [];
  var h = bp.header;
  if (h && h.logo) parts.push("logo-" + h.logo.side);
  else parts.push("logo-unknown");
  parts.push("nav-" + (h ? h.nav : "unknown"));
  if (h && h.icons && h.icons.length) {
    parts.push("icons-" + h.icons.map(function (i) { return i.kind[0]; }).join(""));
  }
  if (h && h.sticky) parts.push("sticky");
  if (h && h.announcementAbove) parts.push("ann");
  if (bp.grid && bp.grid.columns) parts.push("grid-" + bp.grid.columns);
  if (bp.pdp) parts.push("pdp-" + bp.pdp.gallery + "-" + bp.pdp.variantSelector);
  return parts.join("+");
}

/**
 * Normalise probe output into the spec's LayoutBlueprint shape.
 *
 * Accepts either a single-viewport probe result, or `{desktop, mobile}` (which
 * is what capture.mjs produces, so the mobile archetype is recorded too).
 *
 * @param {object} raw
 */
export function summariseBlueprint(raw) {
  if (!raw) return { ok: false, warnings: ["blueprint-probe-returned-nothing"] };

  var desktop = raw.desktop || (raw.viewport ? raw : null);
  var mobile = raw.mobile || null;
  if (!desktop) return { ok: false, warnings: ["blueprint-probe-shape-unrecognised"] };
  if (desktop.error) {
    return { ok: false, warnings: ["blueprint-probe-failed: " + desktop.error] };
  }

  var out = {
    ok: true,
    url: desktop.url || null,
    pageKind: desktop.pageKind || "other",
    viewport: desktop.viewport || null,
    document: desktop.document || null,
    platform: desktop.platform || null,
    header: normaliseHeader(desktop.header),
    grid: normaliseGrid(desktop.grid),
    type: normaliseType(desktop.type),
    colour: normaliseColour(desktop.colour),
    pdp: normalisePdp(desktop.pdp),
    sections: (desktop.sections || []).map(function (s) { return s.kind; }),
    sectionDetail: desktop.sections || [],
    links: desktop.links || { products: [], collections: [], nav: [], gridFirst: [] },
    counts: desktop.counts || null,
    warnings: (desktop.warnings || []).slice(),
  };

  if (mobile && !mobile.error) {
    out.mobile = {
      viewport: mobile.viewport || null,
      header: normaliseHeader(mobile.header),
      grid: normaliseGrid(mobile.grid),
      type: normaliseType(mobile.type),
      pdp: normalisePdp(mobile.pdp),
      sections: (mobile.sections || []).map(function (s) { return s.kind; }),
      warnings: mobile.warnings || [],
    };
    out.mobile.archetypeId = archetypeId(out.mobile);
  } else if (mobile && mobile.error) {
    out.mobile = null;
    out.warnings.push("mobile-probe-failed: " + mobile.error);
  } else {
    out.mobile = null;
  }

  out.archetypeId = archetypeId(out);

  // honest self-checks — these are what the QA loop reads before trusting a blueprint
  if (!out.header || !out.header.found) out.warnings.push("header-unresolved");
  if (out.header && !out.header.logo) out.warnings.push("logo-unresolved");
  if (out.header && out.header.nav === "none") out.warnings.push("nav-unresolved");
  if (!out.grid && (out.pageKind === "home" || out.pageKind === "collection")) out.warnings.push("product-grid-unresolved");
  if (out.colour && !out.colour.accent) out.warnings.push("accent-unresolved");
  if (out.type && !out.type.bodyFamily) out.warnings.push("body-font-unresolved");

  return out;
}

const blueprint = { blueprintProbe, summariseBlueprint, archetypeId };
export default blueprint;
