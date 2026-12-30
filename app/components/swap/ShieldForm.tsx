"use client";
// Your two balances, and moving funds between them. Wallet: public, anyone can look it
// up. Shielded: private, and what swaps and agents spend. The moves themselves are public (amount and
// wallet); what you hold afterwards, and every swap in between, is not. Shown on the
// swap page, in the account drawer and on the pool page.
import { type Side as Asset, shieldIxs, unshieldIxs } from "@shade/shared/privateAccount";
import { claimToWalletIxs } from "@shade/shared/shadeHub";
import { unwrapSolIxs } from "@shade/shared/shadePool";
import { address, createNoopSigner } from "@solana/kit";
import { useEffect, useRef, useState } from "react";
import { useShadePool, useWalletHoldings } from "@/lib/client/hooks";
import { SHADE_POOL, ledgerPublicKey, ledgerRentSol, openLedger, readLedger } from "@/lib/client/shadePool";
import { useApp } from "../Providers";
import { MASK } from "../account/Holdings";
import { OldBalanceCard } from "../pool/OldBalanceCard";
import { Button, ErrorNote, cx, fmtUnits } from "../ui";
import { type Side, decimalsOf, human, parseAmount, usePrivateBalance, useShadeAction, useUnlock } from "./common";
import { amountText, walletSpendable } from "./funding";

const assetOf = (side: Side): Asset => (side === "SOL" ? "base" : "quote");

/** Shielding and unshielding, with what each needs to know first. */
function useShield() {
  const { accountId } = useApp();
  const { pool, ledger, key, balance, unreadable } = usePrivateBalance();
  const holdings = useWalletHoldings();
  const { send, step, busy, error } = useShadeAction();
  const s = pool?.state ?? null;
  const wallet = holdings.data?.amounts ?? null;

  const shield = async (side: Side, amount: bigint): Promise<boolean> => {
    if (!SHADE_POOL || !pool || !s || !key || !accountId) return false;
    const cfg = SHADE_POOL;
    return step(
      "shield",
      async (offset) => {
        // The first shield also opens your private balance, under the key this tab derived.
        const owner = createNoopSigner(address(accountId));
        return shieldIxs({ cfg, owner, pool: { address: pool.address, state: s }, account: ledger, side: assetOf(side), offset, amount, x25519: ledgerPublicKey(key) });
      },
      `Shielded ${fmtUnits(human(amount, side))} ${side}`,
      "Shielding into your private balance…",
    );
  };

  const unwrap = () => send("unwrap", () => unwrapSolIxs(createNoopSigner(address(accountId!))), "Unwrapped to SOL");

  const unshield = async (side: Side, amount: bigint): Promise<boolean> => {
    if (!SHADE_POOL || !pool || !s || !accountId) return false;
    const cfg = SHADE_POOL;
    const isBase = side === "SOL";
    const owner = createNoopSigner(address(accountId));
    // On a pool with perps, a liquidation check cancels an unshield in flight: it lands, and moves nothing.
    const verify = async () => {
      const l = await readLedger(accountId);
      const now = l && key && pool.mxeKey ? openLedger(l, key, pool.mxeKey) : null;
      if (now?.verified && balance && (isBase ? now.base : now.quote) >= balance[side]) throw new Error("A liquidation check on one of your positions cancelled this unshield. Your funds are still in your private balance; try again.");
    };
    const ok = await step(
      "unshield",
      (offset) => unshieldIxs({ cfg, owner, pool: { address: pool.address, state: s }, account: ledger, side: assetOf(side), offset, amount }),
      `Unshielded ${fmtUnits(human(amount, side))} ${side}`,
      "Unshielding to your wallet…",
      undefined,
      pool.perps ? { verify } : undefined,
    );
    // The tokens arrive as wrapped SOL when the callback lands: unwrap them to plain SOL. If that
    // fails the unshield still happened, and the wrapped SOL stays on screen with its own button.
    if (ok && isBase) await unwrap();
    return ok;
  };

  return {
    shield,
    unshield,
    unwrap,
    /** SOL left in the wallet as wrapped SOL, which the wallet balance leaves out. */
    wrapped: holdings.data?.wrappedSol ?? 0,
    busy,
    error,
    key,
    ledger,
    /** Shielded funds in base units: zero before the first shield, null while locked or unreadable. */
    shielded: (side: Side) => (balance ? balance[side] : key && pool && !ledger ? 0n : null),
    wallet,
    unreadable,
    /** What the wallet can shield, in base units; null while unread. */
    spendable: (side: Side) => (wallet ? walletSpendable(wallet[side], side) : null),
    ready: !!pool && !!s && !!pool.mxeKey && pool.compDefsReady && s.flowSeeded && !s.exitMode,
    pending: !!ledger && ledger.pendingSince !== 0n,
    settled: (side: Side) => !ledger || ledger.settled[assetOf(side)],
    /** Tokens a request left waiting for you in the hub, in base units. */
    claimable: (side: Side) => ledger?.claimable[assetOf(side)] ?? 0n,
    claim: (side: Side) => send(`claim-${side}`, () => claimToWalletIxs({ programId: SHADE_POOL!.programId, owner: createNoopSigner(address(accountId!)), mint: side === "SOL" ? s!.baseMint : s!.quoteMint }), `Claimed ${side} to your wallet`),
    onHub: !!s?.onHub,
    pool,
  };
}

/** The swap card asking for funds: which token, and how much the swap is short by. */
export interface ShieldAsk {
  side: Side;
  need?: bigint;
  /** A new value brings the wallet's amount field into view again. */
  at: number;
}

const SIDES = ["USDC", "SOL"] as const;

export function ShieldIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={cx("size-4 shrink-0", className)} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
      <path d="M12 3l8 3v6c0 4.5-3.2 7.8-8 9-4.8-1.2-8-4.5-8-9V6z" />
      <path d="M8.5 12l2.5 2.5 4.5-5" strokeLinecap="round" />
    </svg>
  );
}

export function WalletIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={cx("size-4 shrink-0", className)} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
      <path d="M4 7h16v12H4zM4 7l11-3v3" />
      <path d="M16 13h.01" strokeLinecap="round" strokeWidth="3" />
    </svg>
  );
}

interface PocketProps {
  /** The shielded balance, which moves funds out to the wallet; otherwise the wallet, which shields. */
  out?: boolean;
  shield: ReturnType<typeof useShield>;
  side: Side;
  setSide: (side: Side) => void;
  hidden: boolean;
  locked: boolean;
  unlock: () => void;
  unlocking: boolean;
  /** What a swap is waiting for, in the selected token. */
  need?: bigint;
  /** Changes when the swap card asks for funds. */
  askedAt?: number;
  onDone?: () => void;
}

/** One balance in the selected token, with the amount to move out of it. */
function Pocket({ out = false, shield: sh, side, setSide, hidden, locked, unlock, unlocking, need, askedAt, onDone }: PocketProps) {
  const input = useRef<HTMLInputElement>(null);
  // Asked for by the swap button, which on a phone sits a screen above this field.
  useEffect(() => {
    if (!askedAt) return;
    input.current?.scrollIntoView({ block: "center" });
    input.current?.focus({ preventScroll: true });
  }, [askedAt]);
  // The typed amount belongs to one token: another token starts empty.
  const [typed, setTyped] = useState<{ side: Side; text: string }>({ side, text: "" });
  const text = typed.side === side ? typed.text : "";
  const setText = (t: string) => setTyped({ side, text: t });
  const { busy, key, ledger, wallet, ready, pending, onHub } = sh;
  const settled = sh.settled(side);
  const amount = parseAmount(text, side);
  const max = out ? sh.shielded(side) : sh.spendable(side);
  const verb = out ? "Unshield" : "Shield";
  const working = busy === (out ? "unshield" : "shield");
  const opens = !out && !!key && !ledger;
  const [rent, setRent] = useState<number | null>(null);
  useEffect(() => {
    if (opens) ledgerRentSol(onHub).then(setRent, () => {}); // the note reads fine without the number
  }, [opens, onHub]);

  let label = verb;
  let disabled = true;
  if (working) label = out ? "Unshielding…" : "Shielding…";
  else if (!ready) label = "Pool not available";
  else if (busy || pending || locked) label = "Finishing last request…";
  else if (out && !settled) label = "Epoch settling…";
  else if (max === null) label = out ? "Can't read this balance" : "Reading your wallet…";
  else if (amount && amount > max) label = out ? `Not enough shielded ${side}` : `Not enough ${side}`;
  else disabled = max === 0n;

  const submit = async () => {
    if (!amount) return input.current?.focus();
    if (await (out ? sh.unshield : sh.shield)(side, amount)) {
      setText("");
      onDone?.();
    }
  };

  const hasPerps = !!useShadePool().data?.perps;
  const shielded = sh.shielded(side);
  const held = out ? (shielded === null ? null : human(shielded, side)) : (wallet?.[side] ?? null);
  // Where both balances land, so the direction is never in doubt.
  const after =
    amount && max !== null && amount <= max && wallet && shielded !== null
      ? { wallet: wallet[side] + (out ? 1 : -1) * human(amount, side), shielded: human(out ? shielded - amount : shielded + amount, side) }
      : null;
  const small = "w-full px-2 py-2 text-xs";

  return (
    <div data-testid={out ? "pocket-shielded" : "pocket-wallet"} className={cx("flex min-w-0 flex-col gap-3 rounded-xl border p-3", out ? "border-cyan/50 bg-cyan/5" : "border-line-bright/70 bg-panel-2/40")}>
      <div>
        <p className={cx("flex items-center gap-1.5 text-sm font-semibold", out ? "text-cyan" : "text-text")}>
          {out ? <ShieldIcon /> : <WalletIcon />}
          {out ? "Shielded" : "Wallet"}
        </p>
        <p className="text-xs text-faint">{!out ? "Public. Anyone can see it." : hasPerps ? "Private. Swaps and perps use this." : "Private. Swaps use this."}</p>
      </div>

      {out && !key ? (
        <p className="flex-1 font-mono text-sm text-dim">Locked</p>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate font-mono text-xl tabular-nums" data-testid="pocket-balance">
            {hidden ? MASK : held === null ? (out ? "—" : "…") : fmtUnits(held)}
          </span>
          <select
            aria-label={out ? "Shielded token" : "Wallet token"}
            className="shrink-0 rounded-md border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-sm disabled:opacity-40"
            value={side}
            disabled={!!busy}
            onChange={(e) => setSide(e.target.value as Side)}
          >
            {SIDES.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </div>
      )}

      {!key ? (
        <Button variant="ghost" className={small} loading={unlocking} onClick={unlock}>
          {unlocking ? "Check your wallet…" : out ? "Unlock to view" : "Unlock to shield"}
        </Button>
      ) : (
        <>
          <div className="flex items-center gap-2 rounded-md border border-line bg-panel-2/70 px-2.5 py-2 focus-within:border-accent/60">
            <input
              ref={input}
              aria-label={`Amount of ${side} to ${verb.toLowerCase()}`}
              inputMode="decimal"
              placeholder="0.0"
              className="w-0 min-w-0 flex-1 bg-transparent font-mono text-sm outline-none placeholder:text-faint"
              value={text}
              disabled={!!busy}
              onChange={(e) => setText(e.target.value.replace(",", "."))}
            />
            {max !== null && max > 0n && (
              <button type="button" disabled={!!busy} className="font-mono text-xs text-accent hover:underline disabled:opacity-40" onClick={() => setText(amountText(max, side))}>
                Max
              </button>
            )}
          </div>
          {need !== undefined && (
            <p className="text-xs text-dim">
              Your swap needs at least {amountText(need, side)} {side} more. Shield extra: this amount is public, so an exact match would hint at your order size.
            </p>
          )}
          <Button variant="ghost" className={small} loading={working} disabled={disabled} onClick={() => void submit()}>
            {label}
          </Button>
          {amount && (
            <div className="space-y-1 text-xs text-faint">
              {after && !hidden && (
                <p className="font-mono text-dim" data-testid="shield-after">
                  After: wallet {fmtUnits(after.wallet)} · <span className="text-cyan">shielded {fmtUnits(after.shielded)}</span> {side}
                </p>
              )}
              <p>
                The amount you {verb.toLowerCase()} is public.
                {opens && ` Your first shield also pays ${rent === null ? "some" : `about ${rent.toFixed(4)}`} SOL of rent to open the balance.`}
                {out && !settled && " Your last swap has to settle first, about a minute."}
                {out && side === "SOL" && " SOL needs a second signature, to unwrap it."}
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

interface ShieldPanelProps {
  /** Funds the swap card is waiting for. */
  ask?: ShieldAsk | null;
  /** The ask was met, or another token was picked. */
  onAskDone?: () => void;
  hidden?: boolean;
  /** Something else is using the balance (a swap in flight), so moves wait. */
  locked?: boolean;
  onBusy?: (busy: boolean) => void;
}

/** The two balances, each showing one token at a time (the same one), each moving funds to the other. */
export function ShieldPanel({ ask, onAskDone, hidden = false, locked = false, onBusy }: ShieldPanelProps) {
  const { accountId } = useApp();
  const shield = useShield();
  const { unlock, unlocking, error } = useUnlock();
  const [picked, setPicked] = useState<Side>("USDC");
  const side = ask?.side ?? picked;
  const moving = !!shield.busy;
  useEffect(() => onBusy?.(moving), [onBusy, moving]);
  if (!accountId) return null;
  const { busy, unreadable } = shield;
  const pick = (a: Side) => {
    setPicked(a);
    onAskDone?.();
  };
  const pocket = { shield, side, setSide: pick, hidden, locked, unlock: () => void unlock(), unlocking };
  return (
    <div className="space-y-3">
      {/* Side by side where both fit, stacked in a narrow card. */}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-3">
        <Pocket {...pocket} need={ask?.need} askedAt={ask?.at} onDone={() => pick(side)} />
        <Pocket {...pocket} out />
      </div>
      <ErrorNote error={shield.error ?? error} />
      {/* Not while a request is pending: unwrapping closes the account an unshield is about to pay into. */}
      {shield.wrapped > 0 && !shield.pending && (
        <div className="space-y-2 rounded-xl border border-warn/40 bg-warn/5 p-3" data-testid="wrapped-sol">
          <p className="text-xs text-dim">
            Your wallet also holds {hidden ? MASK : fmtUnits(shield.wrapped)} <span className="text-text">wrapped SOL</span>. Unwrap it to use it as SOL.
          </p>
          <Button variant="ghost" className="w-full px-2 py-1.5 text-xs" loading={busy === "unwrap"} disabled={!!busy || locked} onClick={() => void shield.unwrap()}>
            Unwrap to SOL
          </Button>
        </div>
      )}
      {SIDES.filter((a) => shield.claimable(a) > 0n).map((a) => (
        <div key={a} className="flex items-center justify-between gap-3 rounded-xl border border-warn/40 bg-warn/5 p-3" data-testid="claimable">
          <p className="text-xs text-dim">
            {hidden ? MASK : fmtUnits(human(shield.claimable(a), a))} {a} couldn&apos;t be delivered and is waiting for you.
          </p>
          <Button variant="ghost" className="px-2 py-1.5 text-xs" loading={busy === `claim-${a}`} disabled={!!busy || locked} onClick={() => void shield.claim(a)}>
            Claim
          </Button>
        </div>
      ))}
      {unreadable && <p className="text-xs text-warn">This private balance doesn&apos;t open with this wallet&apos;s key.</p>}
      {SHADE_POOL && shield.pool?.state && (
        <OldBalanceCard cfg={SHADE_POOL} pool={shield.pool.address} state={shield.pool.state} mxeKey={shield.pool.mxeKey} base={{ symbol: "SOL", decimals: decimalsOf("SOL") }} quote={{ symbol: "USDC", decimals: decimalsOf("USDC") }} />
      )}
    </div>
  );
}
