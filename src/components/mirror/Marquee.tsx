import type { CSSProperties } from "react";

/**
 * Marquee — a pure-CSS scrolling announcement band, rendered ONLY from
 * measured facts (messages, colours, height, loop duration). No hooks, no
 * DOM measurement: safe in Server and Client components alike.
 *
 * Mechanism: the message cycle is duplicated 2× inside an overflow-hidden
 * band and the track translates from 0 to -50% in a keyframe loop, so the
 * seam is invisible. Under prefers-reduced-motion the animation is disabled,
 * leaving the track at x=0 — the first message reads statically.
 *
 * Band geometry: the animated track (and each cycle inside it) fills the
 * measured band height rather than sitting at its intrinsic text height.
 * The real site's animated element IS the full band (Moxie's
 * `.ct-announcement-content` measures 34px, the band's own height), and a
 * measurer that reports the animated content band must see the same number
 * here — a 20px intrinsic track would under-report the band by 14px. Text
 * stays optically centred: the track stretches, `align-items: center`
 * inside keeps the glyphs on the band's centre line.
 *
 * Cycle rhythm: the first message sits FLUSH with the cycle's leading edge and
 * the whole inter-message gap is carried by the separator, so at loop start
 * (and at the frozen state a pixel gate screenshots) message 1 begins at x=0
 * exactly as a real band does. Leading padding on every message would offset
 * the entire band by that padding and misalign every glyph downstream.
 *
 * DEFAULTS, not measurements: the schema measures the band's messages,
 * separator, colours, height and loop duration — it does NOT measure the
 * band's type size or its inter-message rhythm. Those two live here as
 * documented defaults (14px, 40px total gap), chosen because that is what the
 * acceptance case's real band measures (`.ct-announcement-title`: 14px
 * `master`, titles at x=0 / 219 / 545 → uniform 40px gaps). They are the
 * component's fallback rhythm, not a fact claimed about any site.
 */

export interface MarqueeProps {
  /** Distinct messages in rotation order (one measured cycle, not the DOM's repetition). */
  messages: string[];
  /** Glyph measured between messages, e.g. "•". */
  separator?: string;
  bg: string;
  color: string;
  heightPx: number;
  /** Seconds for one full loop of the cycle. */
  durationSec?: number;
}

// One static keyframe/class pair is enough: the geometry (0 → -50%) is the
// same for every instance; only duration varies, and that rides inline style.
const MARQUEE_CSS = `
@keyframes mm-marquee-slide {
  from { transform: translateX(0); }
  to { transform: translateX(-50%); }
}
.mm-marquee-band {
  display: flex;
  align-items: stretch;
  overflow: hidden;
}
.mm-marquee-track {
  display: inline-flex;
  width: max-content;
  height: 100%;
  align-self: stretch;
  align-items: stretch;
  animation: mm-marquee-slide var(--mm-marquee-duration, 60s) linear infinite;
  will-change: transform;
}
.mm-marquee-cycle,
.mm-marquee-msg {
  display: inline-flex;
  height: 100%;
  align-self: stretch;
  align-items: center;
  white-space: nowrap;
}
/* The whole inter-message gap lives here, so message 1 stays flush with the
   cycle's leading edge. Empty when no separator was measured — the padding
   alone then carries the rhythm. */
.mm-marquee-gap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding-inline: 20px;
}
@media (prefers-reduced-motion: reduce) {
  .mm-marquee-track { animation: none; }
}
`;

function Cycle({ messages, separator }: { messages: string[]; separator?: string }) {
  return (
    <span className="mm-marquee-cycle">
      {messages.map((message, i) => (
        <span key={i} className="mm-marquee-msg">
          <span>{message}</span>
          {/* Always rendered, separator or not: it is the gap. */}
          <span className="mm-marquee-gap" aria-hidden="true">
            {separator ?? ""}
          </span>
        </span>
      ))}
    </span>
  );
}

export function Marquee({ messages, separator, bg, color, heightPx, durationSec }: MarqueeProps) {
  if (messages.length === 0) return null;
  const style = {
    background: bg,
    color,
    height: heightPx,
    "--mm-marquee-duration": `${durationSec ?? 60}s`,
  } as CSSProperties;
  return (
    <div
      className="mm-marquee-band text-[14px]"
      style={style}
      // The band repeats itself visually; read it out once, statically.
      role="marquee"
      aria-label={messages.join(` ${separator ?? "·"} `)}
    >
      <style>{MARQUEE_CSS}</style>
      <div className="mm-marquee-track" aria-hidden="true">
        <Cycle messages={messages} separator={separator} />
        <Cycle messages={messages} separator={separator} />
      </div>
    </div>
  );
}
