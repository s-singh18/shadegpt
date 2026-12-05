"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense } from "react";
import { useAccountDrawer } from "./account/AccountDrawer";
import { useApp } from "./Providers";
import { EnclaveBadge } from "./EnclaveBadge";
import { Button, cx } from "./ui";

// Every tab is browsable signed out; pages that need a wallet gate themselves.
const NAV = [
  { href: "/agents", label: "Agents", isNew: true, open: true },
  { href: "/vaults", label: "Vaults", isNew: true, open: true },
  { href: "/earn", label: "Earn", isNew: true, open: true },
] as const;

function NewTag() {
  return <span className="ml-1.5 rounded-sm bg-good/15 px-1 py-0.5 font-mono text-[9px] normal-case leading-none text-good">New</span>;
}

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

// usePathname is request-time data on dynamic routes (/agents/[id]), so it reads inside Suspense.
function ActiveNav({ accountId, mobile }: { accountId: string | null; mobile?: boolean }) {
  return <NavLinks path={usePathname()} accountId={accountId} mobile={mobile} />;
}

function NavLinks({ path, accountId, mobile }: { path: string; accountId: string | null; mobile?: boolean }) {
  const items = NAV.filter((n) => n.open || accountId);
  const active = (href: string) => path.startsWith(href);
  if (mobile)
    return (
      <nav className="flex gap-1 overflow-x-auto border-t border-line px-4 py-1.5 sm:hidden">
        {items.map((n) => (
          <Link
            key={n.href}
            href={n.href}
            className={cx("border-b-2 px-3 py-1 font-pixel text-[9px] uppercase", active(n.href) ? "border-accent text-accent" : "border-transparent text-dim")}
          >
            {n.label}
          </Link>
        ))}
      </nav>
    );
  return (
    <nav className="hidden items-center gap-1 sm:flex">
      {items.map((n) => (
        <Link
          key={n.href}
          href={n.href}
          className={cx(
            "flex items-center border-b-2 px-3 py-1.5 font-pixel text-[10px] uppercase transition",
            active(n.href) ? "border-accent text-accent neon-text" : "border-transparent text-dim hover:text-text",
          )}
        >
          {n.label}
          {n.isNew && <NewTag />}
        </Link>
      ))}
    </nav>
  );
}

export function Header() {
  const { accountId, connect, connecting, ready } = useApp();
  const { openAccount } = useAccountDrawer();
  return (
    <header className="sticky top-0 z-30 border-b border-cyan/25 bg-ink/85 shadow-[0_1px_18px_-6px_rgb(139_108_240/0.45)] backdrop-blur">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-2 px-3 sm:gap-4 sm:px-6">
        <Link href="/" className="flex shrink-0 items-center gap-1.5 sm:gap-2.5" aria-label="ShadeNet AI home">
          <LogoMark />
          <span className="hidden font-pixel text-xs tracking-tight fire-text min-[400px]:inline">SHADENET</span>
          <span className="rounded-sm border border-coin/60 bg-coin/10 px-1 py-0.5 font-pixel text-[9px] leading-none coin-text">AI</span>
        </Link>
        {ready && (
          <Suspense fallback={<NavLinks path="" accountId={accountId} />}>
            <ActiveNav accountId={accountId} />
          </Suspense>
        )}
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
            <Button onClick={() => void connect()} disabled={connecting} aria-label={connecting ? "Connecting…" : "Connect wallet"} className="max-sm:px-2.5">
              {connecting ? "…" : (
                <>
                  Connect<span className="hidden sm:inline"> wallet</span>
                </>
              )}
            </Button>
          )}
        </div>
      </div>
      {ready && (
        <Suspense fallback={<NavLinks path="" accountId={accountId} mobile />}>
          <ActiveNav accountId={accountId} mobile />
        </Suspense>
      )}
    </header>
  );
}
