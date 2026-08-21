/** Reversible, preview-only edits driven by Ray over the mirror bridge. */
export type PreviewCommand =
  | { kind: "banner-visibility"; visible: boolean }
  | { kind: "replace-text"; from: string; to: string }
  | { kind: "upsell-visibility"; visible: boolean }
  | { kind: "rotate-upsell" }
  | { kind: "add-note"; text: string }
  | { kind: "undo" }
  | { kind: "reset" };

export interface PreviewCommandResult {
  ok: boolean;
  bullets: string[];
}

const STYLE_ID = "mm-preview-customization-styles";
const UPSELL_ID = "mm-preview-upsell";
const NOTE_ID = "mm-preview-note";

const CUSTOM_CSS = `
#${UPSELL_ID} {
  position: fixed; right: 20px; bottom: 76px; z-index: 58; width: min(440px, calc(100vw - 40px));
  border: 1px solid color-mix(in srgb, var(--mirror-ink, #111) 16%, transparent);
  border-radius: 18px; padding: 14px; background: color-mix(in srgb, var(--mirror-surface, #fff) 94%, transparent);
  color: var(--mirror-ink, #111); box-shadow: 0 16px 45px rgba(0,0,0,.15); backdrop-filter: blur(14px);
}
#${UPSELL_ID}[hidden] { display: none; }
#${UPSELL_ID} strong { display: block; margin-bottom: 10px; font: 700 13px/1.2 inherit; }
#${UPSELL_ID} div { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 8px; }
#${UPSELL_ID} a { min-width: 0; border: 1px solid rgba(0,0,0,.1); border-radius: 12px; padding: 9px; color: inherit; background: white; text-decoration: none; }
#${UPSELL_ID} img { display: block; width: 100%; height: 70px; object-fit: contain; margin-bottom: 6px; }
#${UPSELL_ID} span { display: block; overflow: hidden; font: 600 11px/1.3 inherit; text-overflow: ellipsis; white-space: nowrap; }
#${NOTE_ID} { position: fixed; left: 50%; top: 18px; z-index: 58; transform: translateX(-50%); max-width: min(680px,calc(100vw - 40px)); padding: 11px 16px; border-radius: 999px; background: var(--mirror-ink,#111); color: var(--mirror-surface,#fff); box-shadow: 0 10px 30px rgba(0,0,0,.18); font: 650 13px/1.35 inherit; }
@media (prefers-reduced-motion: no-preference) { #${UPSELL_ID}, #${NOTE_ID} { animation: mm-preview-in .24s ease-out; } }
@keyframes mm-preview-in { from { opacity: 0; transform: translateY(8px); } }
`;

export function readPreviewCommand(value: unknown): PreviewCommand | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  switch (raw.kind) {
    case "banner-visibility":
    case "upsell-visibility":
      return typeof raw.visible === "boolean" ? { kind: raw.kind, visible: raw.visible } : null;
    case "replace-text":
      return typeof raw.from === "string" && typeof raw.to === "string" && raw.from.trim() && raw.to.trim()
        ? { kind: raw.kind, from: raw.from.trim().slice(0, 160), to: raw.to.trim().slice(0, 240) }
        : null;
    case "add-note":
      return typeof raw.text === "string" && raw.text.trim()
        ? { kind: raw.kind, text: raw.text.trim().slice(0, 240) }
        : null;
    case "rotate-upsell":
    case "undo":
    case "reset":
      return { kind: raw.kind };
    default:
      return null;
  }
}

type Undo = () => void;

/** Small pure history primitive, exported so undo/reset ordering is testable
 * without pretending Node has a storefront DOM. */
export function createUndoHistory() {
  const entries: Undo[] = [];
  return {
    push(undo: Undo) { entries.push(undo); },
    undo() {
      const action = entries.pop();
      if (!action) return false;
      action();
      return true;
    },
    reset() {
      const count = entries.length;
      for (const action of entries.splice(0).reverse()) action();
      return count;
    },
  };
}

interface Candidate { href: string; title: string; image?: string }

function productCandidates(): Candidate[] {
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const link of document.querySelectorAll<HTMLAnchorElement>("a[href*='/products/']")) {
    const href = link.href;
    if (!href || seen.has(href) || link.closest(`#${UPSELL_ID}`)) continue;
    const image = link.querySelector<HTMLImageElement>("img");
    const title = (link.querySelector("h1,h2,h3,h4,[data-product-title]")?.textContent || image?.alt || link.textContent || "")
      .replace(/\s+/g, " ").trim();
    if (!title) continue;
    seen.add(href);
    candidates.push({ href, title: title.slice(0, 80), ...(image?.src ? { image: image.src } : {}) });
  }
  return candidates;
}

function renderUpsell(offset: number): HTMLElement | null {
  const products = productCandidates();
  if (!products.length) return null;
  let rail = document.getElementById(UPSELL_ID);
  if (!rail) {
    rail = document.createElement("aside");
    rail.id = UPSELL_ID;
    rail.setAttribute("aria-label", "Preview upsell options");
    document.body.append(rail);
  }
  rail.replaceChildren();
  const heading = document.createElement("strong");
  heading.textContent = "Preview upsell · alternate picks";
  const grid = document.createElement("div");
  const count = Math.min(3, products.length);
  for (let index = 0; index < count; index += 1) {
    const product = products[(offset + index) % products.length];
    const link = document.createElement("a");
    link.href = product.href;
    if (product.image) {
      const image = document.createElement("img");
      image.src = product.image;
      image.alt = "";
      image.referrerPolicy = "no-referrer";
      link.append(image);
    }
    const title = document.createElement("span");
    title.textContent = product.title;
    link.append(title);
    grid.append(link);
  }
  rail.append(heading, grid);
  rail.hidden = false;
  return rail;
}

function textNodesMatching(query: string): Text[] {
  const results: Text[] = [];
  const needle = query.toLocaleLowerCase();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      const content = node.nodeValue?.trim();
      if (!parent || !content || !content.toLocaleLowerCase().includes(needle)) return NodeFilter.FILTER_REJECT;
      if (parent.closest(`script,style,noscript,textarea,#${UPSELL_ID},#${NOTE_ID},.mm-coach`)) return NodeFilter.FILTER_REJECT;
      if (parent.getClientRects().length === 0) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  while (walker.nextNode() && results.length < 20) results.push(walker.currentNode as Text);
  return results;
}

export function createPreviewCustomizer() {
  let upsellOffset = 0;
  const history = createUndoHistory();

  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CUSTOM_CSS;
  if (!document.getElementById(STYLE_ID)) document.head.append(style);

  const apply = (untrusted: unknown): PreviewCommandResult => {
    const command = readPreviewCommand(untrusted);
    if (!command) return { ok: false, bullets: ["I couldn’t safely apply that preview change."] };

    if (command.kind === "undo") {
      if (!history.undo()) return { ok: false, bullets: ["There’s no preview change to undo."] };
      return { ok: true, bullets: ["Undid the last preview change.", "Your source store was never modified."] };
    }
    if (command.kind === "reset") {
      if (!history.reset()) return { ok: true, bullets: ["The preview is already at its original state."] };
      return { ok: true, bullets: ["Reset every preview change.", "Your source store was never modified."] };
    }

    if (command.kind === "banner-visibility") {
      const banners = Array.from(document.querySelectorAll<HTMLElement>("[data-mm-surface='hero'], section[aria-label='Featured offers']"));
      if (!banners.length) return { ok: false, bullets: ["I couldn’t find a hero banner in this preview."] };
      const previous = banners.map((node) => ({ node, display: node.style.display }));
      for (const node of banners) node.style.display = command.visible ? "" : "none";
      history.push(() => previous.forEach(({ node, display }) => { node.style.display = display; }));
      return { ok: true, bullets: [`${command.visible ? "Restored" : "Removed"} the hero banner in this preview.`, "Say “undo” to reverse it."] };
    }

    if (command.kind === "replace-text") {
      const nodes = textNodesMatching(command.from);
      if (!nodes.length) return { ok: false, bullets: [`I couldn’t find visible text matching “${command.from}”.`] };
      const previous = nodes.map((node) => ({ node, value: node.nodeValue ?? "" }));
      const pattern = new RegExp(command.from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
      for (const node of nodes) node.nodeValue = (node.nodeValue ?? "").replace(pattern, command.to);
      history.push(() => previous.forEach(({ node, value }) => { node.nodeValue = value; }));
      return { ok: true, bullets: [`Changed ${nodes.length} visible text ${nodes.length === 1 ? "match" : "matches"}.`, "This is preview-only; say “undo” to reverse it."] };
    }

    if (command.kind === "add-note") {
      const existing = document.getElementById(NOTE_ID);
      const previous = existing?.textContent ?? null;
      const note = existing ?? document.createElement("div");
      note.id = NOTE_ID;
      note.setAttribute("role", "note");
      note.textContent = command.text;
      if (!existing) document.body.append(note);
      history.push(() => previous === null ? note.remove() : (note.textContent = previous));
      return { ok: true, bullets: ["Added the note to this preview.", "Say “undo” to remove it."] };
    }

    if (command.kind === "upsell-visibility") {
      const rail = document.getElementById(UPSELL_ID);
      if (!rail && !command.visible) return { ok: false, bullets: ["There isn’t a preview upsell to remove yet.", "Ask for alternate upsell options to create one."] };
      const target = rail ?? renderUpsell(upsellOffset);
      if (!target) return { ok: false, bullets: ["I couldn’t find enough store products to build an upsell preview."] };
      const previous = target.hidden;
      target.hidden = !command.visible;
      history.push(() => { target.hidden = previous; });
      return { ok: true, bullets: [`${command.visible ? "Restored" : "Removed"} the preview upsell.`, "The merchant store and checkout configuration are unchanged."] };
    }

    const previousRail = document.getElementById(UPSELL_ID);
    const previousMarkup = previousRail?.innerHTML ?? null;
    const previousHidden = previousRail?.hidden ?? false;
    const previousOffset = upsellOffset;
    upsellOffset += 3;
    const rail = renderUpsell(upsellOffset);
    if (!rail) {
      upsellOffset = previousOffset;
      return { ok: false, bullets: ["I couldn’t find enough store products to create alternate upsell options."] };
    }
    history.push(() => {
      upsellOffset = previousOffset;
      if (previousMarkup === null) rail.remove();
      else {
        rail.innerHTML = previousMarkup;
        rail.hidden = previousHidden;
      }
    });
    return { ok: true, bullets: ["Built alternate upsell options from this store’s visible catalogue.", "No conversion result is being claimed; this is a preview-only layout."] };
  };

  return {
    apply,
    dispose() {
      history.reset();
      document.getElementById(UPSELL_ID)?.remove();
      document.getElementById(NOTE_ID)?.remove();
      if (style.isConnected) style.remove();
    },
  };
}
