import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { MirrorBridge } from "@/components/mirror/MirrorBridge";
import { SiteShell } from "@/components/mirror/SiteShell";
import { mirrorFontStack, webfontCss, webfontFamily } from "@/mirrors/fonts";
import { findSite } from "@/mirrors/lookup";
import { MIRRORS } from "@/mirrors/registry";
import { resolveSite } from "@/mirrors/resolve";

// Runtime-cloned slugs exist only after the process started, so params outside
// generateStaticParams must render on demand instead of 404ing.
export const dynamicParams = true;
// Load-bearing: without it an on-demand param is frozen in the full route
// cache and re-cloning the same host keeps serving the first capture forever.
export const revalidate = 0;

export function generateStaticParams() {
  return Object.keys(MIRRORS).map((site) => ({ site }));
}

export async function generateMetadata({ params }: { params: Promise<{ site: string }> }): Promise<Metadata> {
  const { site } = await params;
  const config = await findSite(site);
  if (!config) return { robots: { index: false, follow: false } };
  return {
    title: config.meta.title,
    description: config.meta.description,
    // Unconditional: mirrors are demos and must never be indexed.
    robots: { index: false, follow: false },
  };
}

export default async function MirrorLayout({
  children,
  params,
}: Readonly<{ children: React.ReactNode; params: Promise<{ site: string }> }>) {
  const { site } = await params;
  const config = await findSite(site);
  if (!config) notFound();
  // Site chrome lives here so the home page and every PDP share it. The bridge
  // rides along in the same place for the same reason: the agent panel must be
  // able to spotlight an entry point and hear about a widget opening on the home
  // page and on every PDP, and it renders nothing.
  const shell = (
    <SiteShell site={resolveSite(config)}>
      <MirrorBridge />
      {children}
    </SiteShell>
  );

  // The SiteShell paints --mirror-surface on its OWN root div, but the document
  // ground behind it stays the app default (white). Anywhere that div doesn't
  // cover — a page shorter than the viewport, overscroll rubber-banding, the
  // gap under a tall PDP — the merchant's ground breaks to white, which on a
  // cream site like Moxie reads as a broken background. The measured page
  // ground is the honest answer for html/body too. Not a CSS var: the vars are
  // declared ON the shell div, so they don't resolve on an ancestor.
  const pageGround = config.chrome?.pageBg ?? config.tokens.surface;
  const ground = (
    <style
      dangerouslySetInnerHTML={{
        // requiredHex/optionalHex in runtime-store.ts and the authored configs'
        // own types keep this a #rrggbb literal, so it can't carry a `}`.
        __html: `html,body{background-color:${pageGround};}`,
      }}
    />
  );

  // typography.webfont is the merchant's REAL face, measured from the rendered
  // page (schema.ts MirrorWebfont). When present, load it via @font-face and
  // put it FIRST in the page stack; typography.render — the Google substitute
  // the SiteShell applies — stays right behind it, so the page is correct
  // while the real file loads and stays correct if it never arrives (the
  // browser fetches CSS-declared fonts in anonymous CORS mode; a CDN without
  // permissive ACAO headers, unlike Shopify's, will block the file).
  // webfontCss/webfontFamily sanitise everything interpolated below; a family
  // or source that fails sanitisation means no injection at all.
  const webfont = config.typography.webfont;
  const family = webfont ? webfontFamily(webfont) : null;
  const faces = webfont && family ? webfontCss(webfont) : "";
  if (!family || !faces) {
    return (
      <>
        {ground}
        {shell}
      </>
    );
  }

  // "sans-serif" caps the stack because mirrorFontStack's hashed families are
  // meaningless to a browser that somehow missed the next/font CSS.
  const stack = `"${family}", ${mirrorFontStack(config.typography.render)}, sans-serif`;
  return (
    // The SiteShell owns its root div and applies the next/font className to
    // it (a 0-1-0 class selector), so the override targets that div from a
    // wrapper: [data-mirror-webfont] > div is 0-1-1 and wins without
    // !important, leaving components free to set their own faces if they must.
    <div data-mirror-webfont={family}>
      {ground}
      <style
        dangerouslySetInnerHTML={{
          __html: `${faces}\n[data-mirror-webfont],[data-mirror-webfont]>div{font-family:${stack};}`,
        }}
      />
      {shell}
    </div>
  );
}
