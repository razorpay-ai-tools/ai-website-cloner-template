import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SiteShell } from "@/components/mirror/SiteShell";
import { getMirror, MIRRORS } from "@/mirrors/registry";
import { resolveSite } from "@/mirrors/resolve";

export function generateStaticParams() {
  return Object.keys(MIRRORS).map((site) => ({ site }));
}

export async function generateMetadata({ params }: { params: Promise<{ site: string }> }): Promise<Metadata> {
  const { site } = await params;
  const config = getMirror(site);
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
  const config = getMirror(site);
  if (!config) notFound();
  // Site chrome lives here so the home page and every PDP share it.
  return <SiteShell site={resolveSite(config)}>{children}</SiteShell>;
}
