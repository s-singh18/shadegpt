"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useApp } from "./Providers";
import { EnclaveBadge } from "./EnclaveBadge";
import { Button, cx } from "./ui";

const NAV = [
  { href: "/vault", label: "Vault" },
  { href: "/strategy", label: "Strategy" },
  { href: "/approvals", label: "Approvals" },
] as const;

export function Header() {
  const { accountId, connect, disconnect, connecting, ready } = useApp();
  const path = usePathname();
  return (
    <header className="sticky top-0 z-30 border-b border-line bg-ink/80 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-4 px-4 sm:px-6">
        <Link href="/" className="flex items-center gap-2 font-semibold tracking-tight">
          <span aria-hidden className="grid h-6 w-6 place-items-center rounded-md bg-gradient-to-br from-accent to-accent-2 text-[11px] text-ink">◐</span>
          Shade Vaults
        </Link>
        {accountId && (
          <nav className="hidden items-center gap-1 sm:flex">
            {NAV.map((n) => (
              <Link
                key={n.href}
                href={n.href}
                className={cx("rounded-md px-3 py-1.5 text-sm", path.startsWith(n.href) ? "bg-panel-2 text-text" : "text-dim hover:text-text")}
              >
                {n.label}
              </Link>
            ))}
          </nav>
        )}
        <div className="ml-auto flex items-center gap-3">
          <EnclaveBadge />
          {!ready ? null : accountId ? (
            <div className="flex items-center gap-2">
              <span className="hidden max-w-[14rem] truncate font-mono text-xs text-dim md:inline" title={accountId}>
                {accountId}
              </span>
              <Button variant="ghost" onClick={() => void disconnect()}>
                Sign out
              </Button>
            </div>
          ) : (
            <Button onClick={() => void connect()} disabled={connecting}>
              {connecting ? "Connecting…" : "Connect wallet"}
            </Button>
          )}
        </div>
      </div>
      {accountId && (
        <nav className="flex gap-1 border-t border-line px-4 py-1.5 sm:hidden">
          {NAV.map((n) => (
            <Link key={n.href} href={n.href} className={cx("rounded-md px-3 py-1 text-sm", path.startsWith(n.href) ? "bg-panel-2" : "text-dim")}>
              {n.label}
            </Link>
          ))}
        </nav>
      )}
    </header>
  );
}
