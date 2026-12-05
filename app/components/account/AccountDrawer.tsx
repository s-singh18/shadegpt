"use client";
// The account sidebar: open it from your account name in the header. Everything here belongs to
// your NEAR account, not to one agent: the confidential balance every agent trades from, the
// scoped keys that let agents trade, and funding. Balances are decrypted in this browser only.
import { type ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useSnapshot } from "@/lib/client/hooks";
import { NEAR_NETWORK } from "@/lib/client/wallet";
import { PreviewNote } from "../game";
import { useApp } from "../Providers";
import { Drawer, cx, usd } from "../ui";
import { AgentKeyCard } from "./AgentKeyCard";
import { DepositCard } from "./DepositCard";
import { DayChange, Holdings, MASK } from "./Holdings";
import { TestnetSetupCard } from "./TestnetSetupCard";

type Section = "access" | "fund";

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

const HIDE_KEY = "shadenet.hideBalances";

const HIDE_EVENT = "shadenet:hide-balances";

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

function AccountSection({ id, title, open, children }: { id: Section; title: string; open: boolean; children: ReactNode }) {
  return (
    <details id={`account-${id}`} open={open || undefined} className="rounded-md border border-line-bright/70 bg-panel-2/40">
      <summary className="cursor-pointer list-none px-4 py-3 font-pixel text-[10px] uppercase fire-text">▸ {title}</summary>
      <div className="border-t border-dashed border-line px-4 py-4">{children}</div>
    </details>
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
  const { disconnect } = useApp();
  const { data } = useSnapshot();
  const [hidden, toggleHidden] = useHideBalances();
  const [copied, setCopied] = useState(false);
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
            {s ? (hidden ? MASK : usd(s.valueUsd)) : "—"}
          </div>
          {s && <DayChange s={s} hidden={hidden} />}
        </div>
        <p className="mt-1 text-xs text-faint">Confidential balance · shared by all your agents</p>
        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => {
              setTab("wallet");
              const el = bodyRef.current?.querySelector<HTMLDetailsElement>("#account-fund");
              if (el) {
                el.open = true;
                el.scrollIntoView({ block: "start", behavior: "smooth" });
              }
            }}
            className="rounded-sm border border-line-bright px-3 py-1.5 text-sm hover:border-accent/60 hover:text-accent"
          >
            ↓ Fund
          </button>
          <button type="button" onClick={() => void disconnect().then(onClose)} className="rounded-sm border border-line-bright px-3 py-1.5 text-sm hover:border-bad/60 hover:text-bad">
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
            <Holdings data={data} hidden={hidden} />
            <AccountSection id="access" title="Trading access" open={section === "access"}>
              {NEAR_NETWORK === "testnet" ? <TestnetSetupCard flat /> : <AgentKeyCard flat />}
            </AccountSection>
            <AccountSection id="fund" title="Fund" open={section === "fund"}>
              <DepositCard flat />
            </AccountSection>
            <p className="text-xs text-faint">Your keys and balance are shared by every agent you run. Each agent still trades only inside its own levers.</p>
          </>
        ) : (
          <PreviewNote>Account activity (deposits, withdrawals and every agent&apos;s trades in one feed) is coming. For now, each agent&apos;s page shows its own activity log.</PreviewNote>
        )}
      </div>
    </Drawer>
  );
}
