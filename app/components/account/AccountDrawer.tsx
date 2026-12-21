"use client";
// The account sidebar: open it from your account name in the header. Everything here belongs to
// your NEAR account, not to one agent: the confidential balance every agent trades from, the
// the agent trading account that lets agents trade, and funding. Balances are decrypted in this
// browser only.
import { type ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useAction } from "@/lib/client/action";
import { useAccountHoldings, useSnapshot } from "@/lib/client/hooks";
import { NEAR_NETWORK } from "@/lib/client/wallet";
import { PreviewNote } from "../game";
import { useApp } from "../Providers";
import { Drawer, InfoTip, Spinner, cx, fmtUnits, usd } from "../ui";
import { AgentKeyCard } from "./AgentKeyCard";
import { DepositCard } from "./DepositCard";
import { chainTotalUsd } from "./ChainHoldings";
import { DayChange, Holdings, MASK } from "./Holdings";
import { WalletHoldings } from "./WalletHoldings";
import { RPC_URL, TestnetSetupCard } from "./TestnetSetupCard";
import { WithdrawCard } from "./WithdrawCard";
import { TestnetSetupProvider, useSharedTestnetSetup } from "./TestnetSetupProvider";

type Section = "access" | "fund" | "withdraw";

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
      <TestnetSetupProvider>
        {children}
        {accountId && <AccountDrawer open={open} section={section} tab={tab} setTab={setTab} accountId={accountId} onClose={() => setOpen(false)} />}
      </TestnetSetupProvider>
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

/** The agent trading account's balance, visible without opening the section. */
function TradingBalance({ hidden }: { hidden: boolean }) {
  const { data } = useSharedTestnetSetup();
  if (!data?.exists) return <span className="text-xs text-faint">{data ? "not funded" : "…"}</span>;
  return (
    <span className="font-mono text-sm tabular-nums" data-testid="trading-balance">
      {hidden ? MASK : `${fmtUnits(data.balanceNear)} NEAR`}
    </span>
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
  const { disconnect, deposits } = useApp();
  const { data } = useSnapshot();
  // On testnet the headline is YOUR wallet, read from the chain. The agent's sealed snapshot
  // describes the trading account, not this one, so it belongs in that account's own section.
  const testnet = NEAR_NETWORK === "testnet";
  const wallet = useAccountHoldings(RPC_URL, testnet ? accountId : null);
  const walletUsd = testnet ? chainTotalUsd(wallet.data) : null;
  const [hidden, toggleHidden] = useHideBalances();
  const [copied, setCopied] = useState(false);
  const { run, busy } = useAction();
  const bodyRef = useRef<HTMLDivElement>(null);
  const s = data?.snapshot;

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
          <div className="text-3xl font-semibold tabular-nums" data-testid="account-total">
            {testnet ? (walletUsd === null ? "—" : hidden ? MASK : usd(walletUsd)) : s ? (hidden ? MASK : usd(s.valueUsd)) : "—"}
          </div>
          {!testnet && s && <DayChange s={s} hidden={hidden} />}
        </div>
        <div className="relative mt-1 flex items-center gap-2 text-xs text-faint">
          <span>{testnet ? "Your wallet on NEAR testnet · the agent holds no key for it" : "Confidential balance · shared by all your agents"}</span>
          <InfoTip label="How your agents share funds">
            {testnet ? (
              <>
                <span className="block">Every agent you run trades the same trading-account balance, and each one stays inside its own levers.</span>
                <span className="block">What you keep in this wallet is not at risk: the agent holds no key for it.</span>
              </>
            ) : (
              <>
                <span className="block">Your keys and balance are shared by every agent you run.</span>
                <span className="block">Each agent still trades only inside its own levers.</span>
              </>
            )}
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
            {testnet ? <WalletHoldings data={wallet.data} hidden={hidden} /> : <Holdings data={data} hidden={hidden} />}
            <AccountSection
              id="access"
              title={testnet ? "Agent trading account" : "Trading access"}
              open={section === "access"}
              aside={testnet ? <TradingBalance hidden={hidden} /> : undefined}
            >
              {testnet ? (
                <>
                  {/* The agent's own view of this account: its day change and drawdown are
                      measured against the trading account, not your wallet. */}
                  {s && (
                    <p className="mb-3 text-xs">
                      <span className="text-faint">Agent&apos;s view: </span>
                      {hidden ? MASK : usd(s.valueUsd)} · <DayChange s={s} hidden={hidden} />
                    </p>
                  )}
                  <TestnetSetupCard flat hidden={hidden} />
                </>
              ) : (
                <AgentKeyCard flat />
              )}
            </AccountSection>
            {/* Account-wide, like trading access: one trading account serves every agent, so the
                control lives here and agent pages only link to it. */}
            {testnet && (
              <AccountSection id="withdraw" title="Withdraw" open={section === "withdraw"}>
                <WithdrawCard flat hidden={hidden} />
              </AccountSection>
            )}
            {deposits === "live" && !testnet && (
              <AccountSection id="fund" title="Fund" open={section === "fund"}>
                <DepositCard flat />
              </AccountSection>
            )}
          </>
        ) : (
          <PreviewNote>Account activity (deposits, withdrawals and every agent&apos;s trades in one feed) is coming. For now, each agent&apos;s page shows its own activity log.</PreviewNote>
        )}
      </div>
    </Drawer>
  );
}
