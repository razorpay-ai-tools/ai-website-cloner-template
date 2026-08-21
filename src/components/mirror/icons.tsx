// Header/utility icons redrawn from the live site's outline style (1.5px stroke).
const outlineProps = { fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" } as const;

export function SearchIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} {...outlineProps} aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.8-3.8" />
    </svg>
  );
}

export function UserIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} {...outlineProps} aria-hidden="true">
      <circle cx="12" cy="8" r="4" />
      <path d="M4 20c1.5-3.5 4.5-5 8-5s6.5 1.5 8 5" />
    </svg>
  );
}

export function HeartIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} {...outlineProps} aria-hidden="true">
      <path d="M12 20.5 4.6 13a4.9 4.9 0 0 1 0-7 4.7 4.7 0 0 1 6.8 0l.6.7.6-.7a4.7 4.7 0 0 1 6.8 0 4.9 4.9 0 0 1 0 7L12 20.5Z" />
    </svg>
  );
}

export function CartIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} {...outlineProps} aria-hidden="true">
      <path d="M6 7h12l-1 13H7L6 7Z" />
      <path d="M9 7a3 3 0 0 1 6 0" />
    </svg>
  );
}

export function StarIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
      <path d="m12 2.5 2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9 2.9-6Z" />
    </svg>
  );
}

export function CaretIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} {...outlineProps} aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}
