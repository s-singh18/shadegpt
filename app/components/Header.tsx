"use client";
import { useAccountDrawer } from "./account/AccountDrawer";
import { useApp } from "./Providers";
import { EnclaveBadge } from "./EnclaveBadge";
import { SidebarMenuButton } from "./Sidebar";
import { Button } from "./ui";

// The logo and name live in the sidebar; on mobile they show in the menu drawer.
export function Header() {
  const { accountId, connect, connecting, ready } = useApp();
  const { openAccount } = useAccountDrawer();
  return (
    <header className="sticky top-0 z-30 border-b border-cyan/25 bg-ink/85 shadow-[0_1px_18px_-6px_rgb(139_108_240/0.45)] backdrop-blur">
      <div className="flex h-14 items-center gap-2 px-3 sm:gap-4 sm:px-6">
        <SidebarMenuButton />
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
