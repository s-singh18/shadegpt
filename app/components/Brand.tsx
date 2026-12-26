import Link from "next/link";

/** 8-bit mark: a pixel visor ("shade") with a scanning eye. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 12 12" className={className ?? "h-7 w-7 drop-shadow-[0_0_6px_rgb(255_138_61/0.6)]"} shapeRendering="crispEdges">
      <rect x="2" y="1" width="8" height="1" fill="var(--color-accent-2)" />
      <rect x="1" y="2" width="10" height="1" fill="var(--color-accent-2)" />
      <rect x="0" y="3" width="12" height="4" fill="var(--color-accent)" />
      <rect x="2" y="4" width="3" height="2" fill="var(--color-ink)" />
      <rect x="7" y="4" width="3" height="2" fill="var(--color-ink)" />
      <rect x="3" y="4" width="1" height="1" fill="var(--color-coin)" />
      <rect x="8" y="4" width="1" height="1" fill="var(--color-coin)" />
      <rect x="1" y="7" width="10" height="1" fill="var(--color-accent-2)" />
      <rect x="2" y="8" width="2" height="2" fill="var(--color-accent-2)" />
      <rect x="5" y="8" width="2" height="2" fill="var(--color-accent-2)" />
      <rect x="8" y="8" width="2" height="2" fill="var(--color-accent-2)" />
    </svg>
  );
}

/** The app's logo, linking home. The name is dropped when the sidebar is collapsed to its icon rail. */
export function Brand({ showName, onNavigate }: { showName: boolean; onNavigate?: () => void }) {
  return (
    <Link href="/" onClick={onNavigate} className="flex shrink-0 items-center gap-2" aria-label="ShadeGPT.AI home">
      <LogoMark />
      {showName && (
        <>
          <span className="font-pixel text-xs tracking-tight fire-text">SHADEGPT</span>
          <span className="rounded-sm border border-coin/60 bg-coin/10 px-1 py-0.5 font-pixel text-[9px] leading-none coin-text">AI</span>
        </>
      )}
    </Link>
  );
}
