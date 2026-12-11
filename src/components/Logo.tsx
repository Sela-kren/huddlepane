/**
 * The HuddlePane mark: three stacked, offset cards with a prompt chevron on
 * the front card. Original artwork; uses `currentColor`.
 */
export function DeckMark({ className, title }: { className?: string; title?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <rect x="18" y="6" width="38" height="28" rx="5" fill="currentColor" opacity="0.35" />
      <rect x="12" y="14" width="40" height="30" rx="5" fill="currentColor" opacity="0.6" />
      <rect x="6" y="22" width="42" height="34" rx="5" fill="currentColor" />
      <path
        d="M15 33l7 6-7 6"
        stroke="var(--deck-mark-cut, #1f1f1f)"
        strokeWidth="3.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M26 46h12"
        stroke="var(--deck-mark-cut, #1f1f1f)"
        strokeWidth="3.5"
        strokeLinecap="round"
      />
    </svg>
  );
}
