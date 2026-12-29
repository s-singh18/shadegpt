"use client";
// The account sidebar: open it from your address in the header. Everything here belongs to your
// wallet, not to one agent: what the wallet holds, the trading account every agent trades from, and
// the agent's access to it. Where the private pool is deployed (devnet), the trading account is your
// private balance (held in shade_pool, decrypted in this browser only), and funds left in the old
// public vault can move across. Elsewhere it is the public vault (shade_vault).
import { type ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useAction } from "@/lib/client/action";
import { useSnapshot, useVault, useWalletHoldings } from "@/lib/client/hooks";
import { SHADE_POOLS } from "@/lib/client/pools";
import { SHADE_POOL } from "@/lib/client/shadePool";
import { PRIMARY_ASSET, SOLANA_CLUSTER, shownAssets } from "@/lib/client/solana";
import { PreviewNote } from "../game";
import { useApp } from "../Providers";
import { Drawer, InfoTip, Spinner, cx, fmtUnits, usd } from "../ui";
import { AgentLedgerCard } from "../swap/AgentLedgerCard";
import { PrivateBalanceBody } from "../swap/PrivateBalanceCard";
import { human, usePrivateBalance } from "../swap/common";
import { positionValue } from "../pool/stats";
import { DayChange, Holdings, MASK, type Snapshot } from "./Holdings";
import { MoveToPrivate } from "./MoveToPrivate";
import { VaultCard } from "./VaultCard";
import { VaultDelegateCard } from "./VaultDelegateCard";
import { AgentWalletsBody, agentWalletsOf } from "./AgentWallets";
import { AiCreditsBody, AiCreditsSync } from "../credits/AiCredits";
import { useAiCredits } from "../credits/useAiCredits";

type Section = "trading" | "access" | "agents" | "credits";

interface AccountDrawerState {
  /** Open the sidebar, optionally scrolled to a section. */
  openAccount(section?: Section): void;
}

const Ctx = createContext<AccountDrawerState | null>(null);

export function useAccountDrawer(): AccountDrawerState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAccountDrawer outside AccountDrawerProvider");
  return v;
}

const HIDE_KEY = "shadegpt.hideBalances";

const HIDE_EVENT = "shadegpt:hide-balances";

function subscribeHidden(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(HIDE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(HIDE_EVENT, onChange);
  };
}

/** The hide/show flag, kept in localStorage so it survives a reload. */
function useHideBalances(): [boolean, () => void] {
  const hidden = useSyncExternalStore(
    subscribeHidden,
    () => localStorage.getItem(HIDE_KEY) === "1",
    () => false,
  );
  const toggle = useCallback(() => {
    localStorage.setItem(HIDE_KEY, localStorage.getItem(HIDE_KEY) === "1" ? "0" : "1");
    window.dispatchEvent(new Event(HIDE_EVENT));
  }, []);
  return [hidden, toggle];
}

type Tab = "wallet" | "activity";

export function AccountDrawerProvider({ children }: { children: ReactNode }) {
  const { accountId } = useApp();
  const [open, setOpen] = useState(false);
  const [section, setSection] = useState<Section | null>(null);
  const [tab, setTab] = useState<Tab>("wallet");
  const openAccount = useCallback((s?: Section) => {
    setSection(s ?? null);
    if (s) setTab("wallet");
    setOpen(true);
  }, []);
  const value = useMemo(() => ({ openAccount }), [openAccount]);
  return (
    <Ctx.Provider value={value}>
      {children}
      {accountId && <AiCreditsSync key={accountId} accountId={accountId} />}
      {accountId && <AccountDrawer open={open} section={section} tab={tab} setTab={setTab} accountId={accountId} onClose={() => setOpen(false)} />}
    </Ctx.Provider>
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex size-9 items-center justify-center rounded-sm border border-line-bright text-dim transition hover:border-accent/60 hover:text-accent"
    >
      {children}
    </button>
  );
}

function EyeIcon({ off }: { off: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
      {off && <path d="M3 3l18 18" />}
    </svg>
  );
}

function AccountSection({ id, title, open, aside, children }: { id: Section; title: string; open: boolean; aside?: ReactNode; children: ReactNode }) {
  return (
    <details id={`account-${id}`} open={open || undefined} className="rounded-md border border-line-bright/70 bg-panel-2/40">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3">
        <span className="font-pixel text-[10px] uppercase fire-text">▸ {title}</span>
        {aside}
      </summary>
      <div className="border-t border-dashed border-line px-4 py-4">{children}</div>
    </details>
  );
}

/** The agents' own trading wallets (Leverage Trader, LP): their on-chain balances. Absent until an agent has reported one. */
function AgentWalletsSection({ data, hidden, open }: { data: ReturnType<typeof useSnapshot>["data"]; hidden: boolean; open: boolean }) {
  const wallets = agentWalletsOf(data?.snapshot);
  if (wallets.length === 0) return null;
  return (
    <AccountSection id="agents" title="Agent trading wallets" open={open} aside={<span className="text-xs text-faint">{wallets.length}</span>}>
      <AgentWalletsBody wallets={wallets} hidden={hidden} />
    </AccountSection>
  );
}

/** Today's AI allowance. Absent when this agent doesn't meter AI, or hasn't answered. */
function AiCreditsSection({ hidden, open }: { hidden: boolean; open: boolean }) {
  const { data } = useAiCredits();
  if (!data?.enabled) return null;
  return (
    <AccountSection id="credits" title="AI credits" open={open} aside={<span className="text-xs text-faint">{hidden ? MASK : (data.account?.tier ?? "Free")}</span>}>
      <AiCreditsBody hidden={hidden} />
    </AccountSection>
  );
}

/** What the vault holds, visible without opening the section. */
function VaultBalance({ hidden }: { hidden: boolean }) {
  const { data, error } = useVault();
  if (!data)
    return error ? (
      <span className="text-xs text-bad" title={error} data-testid="vault-balance">
        couldn&apos;t read
      </span>
    ) : (
      <span className="text-xs text-faint">…</span>
    );
  if (!data.state) return <span className="text-xs text-faint">not created</span>;
  return (
    <span className="font-mono text-sm tabular-nums" data-testid="vault-balance">
      {hidden ? MASK : shownAssets(data.amounts).map((a) => `${fmtUnits(data.amounts[a])} ${a}`).join(" · ")}
    </span>
  );
}

/** Your private balance at a glance (tradable), and what you have in the pool if anything. */
function PrivateSummary({ hidden }: { hidden: boolean }) {
  const { key, ledger, balance, shares, pool } = usePrivateBalance();
  if (!key) return <span className="text-xs text-faint">locked</span>;
  if (pool && !ledger) return <span className="text-xs text-faint">nothing shielded</span>;
  if (!balance) return <span className="text-xs text-faint">…</span>;
  const reserve = pool && shares ? positionValue(pool, shares).usd : 0;
  const text = `${fmtUnits(human(balance.SOL, "SOL"))} SOL · ${fmtUnits(human(balance.USDC, "USDC"))} USDC${reserve > 0 ? ` · ${usd(reserve)} in the pool` : ""}`;
  return (
    <span className="font-mono text-sm tabular-nums" data-testid="private-summary">
      {hidden ? MASK : text}
    </span>
  );
}

/** Pool shares can't be traded; say where they are and link to the pool to move them. */
function ReserveNote() {
  const { shares, pool } = usePrivateBalance();
  const listed = SHADE_POOLS[0];
  if (!pool || !shares || !listed) return null;
  return (
    <p className="text-xs text-dim">
      {usd(positionValue(pool, shares).usd)} is in the pool, earning the fee. Agents can&apos;t trade it until you withdraw it to your private balance:{" "}
      <a href={`/pool/${listed.pair}`} className="text-accent underline">
        manage on the pool page
      </a>
      .
    </p>
  );
}

/**
 * The headline. Live: the connected wallet's SOL, read from the chain. The vault and the agent's
 * view of it have their own sections, so they never show here. Mock: the agent's sample snapshot.
 */
function AccountTotal({ s, hidden, live }: { s: Snapshot | null; hidden: boolean; live: boolean }) {
  const { data: wallet, error } = useWalletHoldings();
  if (live) {
    const sol = wallet ? `${fmtUnits(wallet.amounts[PRIMARY_ASSET])} ${PRIMARY_ASSET}` : error ? "—" : "…";
    return (
      <>
        <div className="text-3xl font-semibold tabular-nums" data-testid="account-total">
          {hidden ? MASK : sol}
        </div>
        <span className="text-xs text-faint">in your wallet</span>
      </>
    );
  }
  return (
    <div className="text-3xl font-semibold tabular-nums" data-testid="account-total">
      {s ? (hidden ? MASK : usd(s.valueUsd)) : "—"}
    </div>
  );
}

/** The connected wallet's own balances, read from the chain. */
function WalletLine({ hidden }: { hidden: boolean }) {
  const { data, error } = useWalletHoldings();
  const { data: vault } = useVault();
  // With no vault, Holdings above already lists the wallet.
  if (vault && !vault.state) return null;
  if (!data)
    return (
      <p className="text-xs text-faint" data-testid="wallet-holdings">
        {error ? `Couldn't read your wallet: ${error}` : "Reading your wallet…"}
      </p>
    );
  return (
    <p className="text-xs text-dim" data-testid="wallet-holdings">
      In your wallet: {shownAssets(data.amounts).map((a) => `${hidden ? MASK : fmtUnits(data.amounts[a])} ${a}`).join(" · ")}
    </p>
  );
}

function AccountDrawer({
  open,
  section,
  tab,
  setTab,
  accountId,
  onClose,
}: {
  open: boolean;
  section: Section | null;
  tab: Tab;
  setTab: (t: Tab) => void;
  accountId: string;
  onClose: () => void;
}) {
  const { disconnect, deposits, wallet } = useApp();
  const { data } = useSnapshot();
  const [hidden, toggleHidden] = useHideBalances();
  const [copied, setCopied] = useState(false);
  const { run, busy } = useAction();
  const bodyRef = useRef<HTMLDivElement>(null);
  // An error snapshot (balances unavailable) carries no real numbers, so the headline treats it as
  // absent ("—") rather than showing $0.00; Holdings renders the dated error in its place.
  const s = data?.snapshot && !data.snapshot.error ? data.snapshot : null;
  // Live: the headline and holdings are the connected wallet's own balances. The vault and the
  // agent's snapshot are shown only in their own sections, and the mock ledger's snapshot here.
  const live = deposits === "live";

  useEffect(() => {
    if (!open || !section) return;
    requestAnimationFrame(() => bodyRef.current?.querySelector(`#account-${section}`)?.scrollIntoView({ block: "start", behavior: "smooth" }));
  }, [open, section]);

  const copy = async () => {
    await navigator.clipboard.writeText(accountId);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <Drawer open={open} onClose={onClose} label="Account">
      <div className="border-b border-line p-5">
        <div className="flex items-start justify-between gap-3">
          <button type="button" onClick={() => void copy()} className="flex min-w-0 items-center gap-2 font-mono text-xs text-dim hover:text-text" title="Copy account id">
            <span className="truncate">{hidden ? MASK : accountId}</span>
            <span aria-hidden>{copied ? "✓" : "⧉"}</span>
          </button>
          <div className="flex shrink-0 gap-2">
            <IconButton label={hidden ? "Show balances" : "Hide balances"} onClick={toggleHidden}>
              <EyeIcon off={hidden} />
            </IconButton>
            <IconButton label="Close" onClick={onClose}>
              ✕
            </IconButton>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap items-baseline gap-3">
          <AccountTotal s={s ?? null} hidden={hidden} live={live} />
          {s && !live && <DayChange s={s} hidden={hidden} />}
        </div>
        <div className="relative mt-1 flex items-center gap-2 text-xs text-faint">
          <span>
            {live ? "Your wallet" : "Mock ledger · shared by all your agents"}
            {wallet ? ` · ${wallet.name}` : ""} · Solana {SOLANA_CLUSTER}
          </span>
          <InfoTip label="How your agents share funds">
            <span className="block">
              Every agent you run trades the same {SHADE_POOL ? "private balance" : "vault"}, and each one stays inside its own levers and the on-chain caps you set.
            </span>
            <span className="block">What you keep in your wallet is not at risk: the agent holds no key for it.</span>
          </InfoTip>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => void run("signout", disconnect, { success: "Signed out", errorTitle: "Couldn't sign out", then: onClose })}
            disabled={!!busy}
            aria-busy={busy === "signout" || undefined}
            className="inline-flex items-center gap-2 rounded-sm border border-line-bright px-3 py-1.5 text-sm hover:border-bad/60 hover:text-bad disabled:cursor-progress disabled:opacity-80"
          >
            {busy === "signout" && <Spinner />}
            Sign out
          </button>
        </div>
      </div>

      <div role="tablist" aria-label="Account" className="flex border-b border-line">
        {(["wallet", "activity"] as const).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={cx("-mb-px flex-1 border-b-2 py-3 font-pixel text-[10px] uppercase transition", tab === t ? "border-coin coin-text" : "border-transparent text-dim hover:text-text")}
          >
            {t}
          </button>
        ))}
      </div>

      <div ref={bodyRef} className="flex-1 space-y-4 p-5">
        {tab === "wallet" ? (
          <>
            {deposits === "mock" && (
              <PreviewNote>
                The agent trades a mock ledger in this deployment: the holdings below are sample balances, not your trading account. Your trading account and wallet below are real {SOLANA_CLUSTER}{" "}
                accounts.
              </PreviewNote>
            )}
            <Holdings data={data} hidden={hidden} />
            {open && <AiCreditsSection hidden={hidden} open={section === "credits"} />}
            {!live && <WalletLine hidden={hidden} />}
            {SHADE_POOL ? (
              <>
                <AccountSection id="trading" title="Private balance" open aside={<PrivateSummary hidden={hidden} />}>
                  <div className="space-y-3">
                    <MoveToPrivate hidden={hidden} />
                    <PrivateBalanceBody hidden={hidden} />
                    <ReserveNote />
                  </div>
                </AccountSection>
                <AccountSection id="access" title="Agent access" open={section === "access"}>
                  <PrivateAgentAccess />
                </AccountSection>
                <AgentWalletsSection data={data} hidden={hidden} open={section === "agents"} />
              </>
            ) : (
              <>
                <AccountSection id="trading" title="Trading vault" open={section === "trading"} aside={<VaultBalance hidden={hidden} />}>
                  <VaultCard hidden={hidden} />
                </AccountSection>
                <AccountSection id="access" title="Agent access" open={section === "access"}>
                  <VaultDelegateCard />
                </AccountSection>
                <AgentWalletsSection data={data} hidden={hidden} open={section === "agents"} />
              </>
            )}
          </>
        ) : (
          <PreviewNote>Account activity (deposits, withdrawals and every agent&apos;s trades in one feed) is coming. For now, each agent&apos;s page shows its own activity log.</PreviewNote>
        )}
      </div>
    </Drawer>
  );
}

/** The ledger delegate card, or what to do first when there is no private balance yet. */
function PrivateAgentAccess() {
  const { ledger, pool } = usePrivateBalance();
  if (!pool) return <p className="text-xs text-faint">Reading the pool…</p>;
  if (!ledger) return <p className="text-sm text-dim">Shield some SOL or USDC first (Private balance, above). Then name your agent here, with the caps it trades under.</p>;
  return <AgentLedgerCard />;
}
