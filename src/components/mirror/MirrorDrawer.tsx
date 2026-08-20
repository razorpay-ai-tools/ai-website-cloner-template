"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { MirrorNavItem } from "@/mirrors/schema";

/**
 * MirrorDrawer — hamburger button + off-canvas nav panel, for sites whose
 * measured navMode is "drawer" (nav links resolve outside the viewport
 * behind a menu control). Owns its open state so the server-rendered header
 * can drop it in as a leaf: it receives only plain data.
 *
 * A11y: the trigger carries aria-label="Menu" + aria-expanded; the panel is
 * role=dialog aria-modal; the first link takes focus on open and focus returns
 * to the trigger on close; Esc and a backdrop click both close. Focus is NOT
 * trapped — Tab still walks out into the page behind the panel.
 */

export interface MirrorDrawerProps {
  nav: MirrorNavItem[];
  /** Measured side the hamburger sits on; the panel slides from the same side. */
  side?: "left" | "right";
  /** Measured hit-target of the hamburger, px. */
  sizePx?: number;
  brandName: string;
}

const DRAWER_CSS = `
@keyframes mm-drawer-in-left { from { transform: translateX(-100%); } to { transform: translateX(0); } }
@keyframes mm-drawer-in-right { from { transform: translateX(100%); } to { transform: translateX(0); } }
@media (prefers-reduced-motion: reduce) {
  .mm-drawer-panel { animation: none !important; }
}
`;

export function MirrorDrawer({ nav, side = "left", sizePx = 44, brandName }: MirrorDrawerProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const firstLinkRef = useRef<HTMLAnchorElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    firstLinkRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, close]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label="Menu"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
        className="flex shrink-0 items-center justify-center text-[var(--mirror-ink)] transition hover:opacity-70"
        style={{ width: sizePx, height: sizePx }}
      >
        <svg
          viewBox="0 0 24 24"
          className="h-6 w-6"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M4 6.5h16M4 12h16M4 17.5h16" />
        </svg>
      </button>

      {open ? (
        <div className="fixed inset-0 z-50">
          <style>{DRAWER_CSS}</style>
          {/* Backdrop — click anywhere outside the panel to close. */}
          <div className="absolute inset-0 bg-black/40" onClick={close} aria-hidden="true" />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`${brandName} menu`}
            className={`mm-drawer-panel absolute top-0 flex h-full w-[380px] max-w-[85vw] flex-col overflow-y-auto bg-[var(--mirror-surface)] text-[var(--mirror-ink)] shadow-xl ${
              side === "right" ? "right-0" : "left-0"
            }`}
            style={{
              animation: `${side === "right" ? "mm-drawer-in-right" : "mm-drawer-in-left"} 0.25s ease-out`,
            }}
          >
            <div className={`flex ${side === "right" ? "justify-start" : "justify-end"} px-4 pt-4`}>
              <button
                type="button"
                aria-label="Close menu"
                onClick={close}
                className="flex h-11 w-11 items-center justify-center transition hover:opacity-70"
              >
                <svg
                  viewBox="0 0 24 24"
                  className="h-5 w-5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.5}
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d="M5 5l14 14M19 5L5 19" />
                </svg>
              </button>
            </div>
            <nav className="flex flex-col gap-1 px-8 pb-10 pt-2">
              {nav.map((item, i) => (
                // Index-keyed: scraped navs repeat labels, and this list never
                // reorders.
                <a
                  key={i}
                  ref={i === 0 ? firstLinkRef : undefined}
                  href={item.href ?? "#"}
                  onClick={close}
                  className="py-2.5 text-[20px] font-medium capitalize transition hover:opacity-70"
                >
                  {item.label}
                </a>
              ))}
            </nav>
          </div>
        </div>
      ) : null}
    </>
  );
}
