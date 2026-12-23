"use client";
import Link from "next/link";
import { useAccountDrawer } from "./account/AccountDrawer";
import { useApp } from "./Providers";
import { EnclaveBadge } from "./EnclaveBadge";
import { SidebarMenuButton } from "./Sidebar";
import { Button } from "./ui";

/** 8-bit mark: a pixel visor ("shade") with a scanning eye. */
function LogoMark() {
  return (
    <svg aria-hidden viewBox="0 0 12 12" className="h-7 w-7 drop-shadow-[0_0_6px_rgb(255_138_61/0.6)]" shapeRendering="crispEdges">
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

export function Header() {
  const { accountId, connect, connecting, ready } = useApp();
  const { openAccount } = useAccountDrawer();
  return (
    <header className="sticky top-0 z-30 border-b border-cyan/25 bg-ink/85 shadow-[0_1px_18px_-6px_rgb(139_108_240/0.45)] backdrop-blur">
      <div className="flex h-14 items-center gap-2 px-3 sm:gap-4 sm:px-6">
        <SidebarMenuButton />
        <Link href="/" className="flex shrink-0 items-center gap-1.5 sm:gap-2.5" aria-label="ShadeGPT.AI home">
          <LogoMark />
          <span className="hidden font-pixel text-xs tracking-tight fire-text min-[400px]:inline">SHADEGPT</span>
          <span className="rounded-sm border border-coin/60 bg-coin/10 px-1 py-0.5 font-pixel text-[9px] leading-none coin-text">AI</span>
        </Link>
        <div className="ml-auto flex items-center gap-2 sm:gap-3">
          <EnclaveBadge />
          {!ready ? null : accountId ? (
            <button
              type="button"
              onClick={() => openAccount()}
              aria-label="Open account"
              title={accountId}
              data-testid="account-button"
              className="flex max-w-[9rem] items-center gap-2 rounded-sm border border-line-bright px-2.5 py-1.5 font-mono text-xs text-text transition hover:border-accent/60 hover:text-accent sm:max-w-[14rem]"
            >
              <span aria-hidden className="size-2 shrink-0 rounded-full bg-good shadow-[0_0_6px] shadow-good" />
              <span className="truncate">{accountId}</span>
              <span aria-hidden className="text-dim">▾</span>
            </button>
          ) : (
            <Button onClick={() => void connect()} loading={connecting} aria-label={connecting ? "Connecting…" : "Connect wallet"} className="max-sm:px-2.5">
              {/* The spinner alone on narrow screens, where the header has no room for the word. */}
              {connecting ? <span className="hidden sm:inline">Connecting…</span> : (
                <>
                  Connect<span className="hidden sm:inline"> wallet</span>
                </>
              )}
            </Button>
          )}
        </div>
      </div>
    </header>
  );
}
