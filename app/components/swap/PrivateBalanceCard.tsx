"use client";
// Your private balance on shade_pool. Shielding and unshielding are public (amount and wallet); what
// you hold afterwards, and every swap in between, is not. Private balances are held 1:1 in the pool
// program's custody accounts, apart from the pool's liquidity: they aren't lent out and earn nothing
// there. The balance shown here is decrypted in this tab and checked against the commitment the chain
// stores, so it can't be faked by our server. The Swap page shows it as a card; the pool page embeds
// the same body in its "Private balance" tab.
import { LEDGER_ACCOUNT_BYTES, depositFromWalletIxs, initLedgerIx, ledgerAddress, unwrapSolIxs, withdrawSettled, withdrawToWalletIxs } from "@shade/shared/shadePool";
import { address, createNoopSigner } from "@solana/kit";
import { useState } from "react";
import { useWalletHoldings } from "@/lib/client/hooks";
import { SHADE_POOL, claimRent, ledgerPublicKey, unclaimedCount, unlockLedgerKey } from "@/lib/client/shadePool";
import { useAction } from "@/lib/client/action";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Loading, Pill, fmtUnits } from "../ui";
import { type Side, human, parseAmount, usePrivateBalance, useShadeAction } from "./common";

const input = "w-full min-w-0 rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono";
/** SOL left in the wallet for fees and computation rent after a Max shield. */
const SOL_FEE_RESERVE = 0.02;
/** Rent for a new ledger account (plus Solana's 128-byte account overhead). */
const LEDGER_RENT_SOL = ((LEDGER_ACCOUNT_BYTES + 128) * 6960) / 1e9;

function SideSelect({ value, onChange, label }: { value: Side; onChange: (s: Side) => void; label: string }) {
  return (
    <select aria-label={label} className="rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5" value={value} onChange={(e) => onChange(e.target.value as Side)}>
      <option value="USDC">USDC</option>
      <option value="SOL">SOL</option>
    </select>
  );
}

/** The card, for the Swap page. */
export function PrivateBalanceCard() {
  return <PrivateBalance />;
}

/** The same content without the card, for the pool page's tab. */
export function PrivateBalanceBody() {
  return <PrivateBalance embedded />;
}

/** The card's chrome, or a plain section with the same header extras when embedded. */
function Shell({ embedded, aside, action, children }: { embedded?: boolean; aside?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode }) {
  if (!embedded)
    return (
      <Card title="Private balance" titleAside={aside} action={action}>
        {children}
      </Card>
    );
  return (
    <section aria-label="Private balance">
      {(aside || action) && (
        <div className="mb-3 flex items-center justify-between gap-3">
          <div className="flex">{aside}</div>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

function PrivateBalance({ embedded }: { embedded?: boolean }) {
  const { accountId, requireWallet } = useApp();
  const { pool, ledger, key, balance, unreadable } = usePrivateBalance();
  const holdings = useWalletHoldings();
  const { send, step, busy, error, setError } = useShadeAction();
  const rent = useAction();
  const [depSide, setDepSide] = useState<Side>("USDC");
  const [depText, setDepText] = useState("");
  const [wdSide, setWdSide] = useState<Side>("USDC");
  const [wdText, setWdText] = useState("");
  const [unlocking, setUnlocking] = useState(false);

  if (!SHADE_POOL) return null;
  if (!accountId)
    return (
      <Shell embedded={embedded}>
        <p className="text-sm text-dim">Connect a wallet to see your private balance.</p>
      </Shell>
    );
  if (!pool)
    return (
      <Shell embedded={embedded}>
        <Loading label="Reading the pool…" />
      </Shell>
    );
  const s = pool.state;
  if (!s)
    return (
      <Shell embedded={embedded}>
        <p className="text-sm text-dim">No pool on this cluster yet.</p>
      </Shell>
    );
  const cfg = SHADE_POOL;
  const owner = createNoopSigner(address(accountId));
  const wallet = holdings.data?.amounts;
  const walletHas = (side: Side) => (wallet ? (side === "SOL" ? Math.max(0, wallet.SOL - SOL_FEE_RESERVE) : wallet.USDC) : 0);
  const ready = !!pool.mxeKey && pool.compDefsReady && s.flowSeeded && !s.exitMode;
  const pending = !!ledger && ledger.pendingSince !== 0n;
  const settled = !ledger || withdrawSettled(ledger, s);

  async function unlock() {
    setUnlocking(true);
    setError(null);
    try {
      await unlockLedgerKey(await requireWallet());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setUnlocking(false);
    }
  }

  const deposit = () => {
    const amount = parseAmount(depText, depSide);
    if (!amount || !key) return;
    const isBase = depSide === "SOL";
    void step(
      "deposit",
      async (offset) => {
        const ixs = await depositFromWalletIxs({ cfg, owner, pool: pool.address, custody: isBase ? s.custodyBase : s.custodyQuote, offset, isBase, amount });
        // The first shield also creates your ledger, under the key this tab derived.
        if (ledger) return ixs;
        const l = await ledgerAddress(cfg.programId, pool.address, accountId);
        return [initLedgerIx({ programId: cfg.programId, owner: accountId, pool: pool.address, ledger: l, x25519: ledgerPublicKey(key) }), ...ixs];
      },
      `Shielded ${fmtUnits(human(amount, depSide))} ${depSide}`,
      "Shielding into your private balance…",
    ).then((ok) => ok && setDepText(""));
  };

  const withdraw = () => {
    const amount = parseAmount(wdText, wdSide);
    if (!amount) return;
    const isBase = wdSide === "SOL";
    void step(
      "withdraw",
      (offset) => withdrawToWalletIxs({ cfg, owner, pool: pool.address, offset, isBase, amount }),
      `Unshielded ${fmtUnits(human(amount, wdSide))} ${wdSide}`,
      "Unshielding to your wallet…",
    ).then(async (ok) => {
      if (!ok) return;
      setWdText("");
      // The tokens arrive as wrapped SOL when the callback lands: unwrap them to plain SOL.
      if (isBase) await send("unwrap", () => unwrapSolIxs(owner), "Unwrapped to SOL");
    });
  };

  const depAmount = parseAmount(depText, depSide);
  const wdAmount = parseAmount(wdText, wdSide);
  const owed = unclaimedCount(accountId);

  return (
    <Shell
      embedded={embedded}
      aside={key && balance ? <Pill tone="good">✓ verified</Pill> : undefined}
      action={
        !key ? (
          <Button variant="ghost" className="px-2.5 py-1 text-xs" loading={unlocking} disabled={unlocking} onClick={() => void unlock()}>
            Unlock
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-4 text-sm" data-testid="private-balance">
        <table className="w-full font-mono text-sm">
          <thead>
            <tr className="text-left text-xs text-faint">
              <th className="font-normal" />
              <th className="text-right font-normal">Private</th>
              <th className="text-right font-normal">Wallet</th>
            </tr>
          </thead>
          <tbody>
            {(["SOL", "USDC"] as const).map((a) => (
              <tr key={a}>
                <td className="py-1 text-dim">{a}</td>
                <td className="py-1 text-right">{!key ? "locked" : balance ? fmtUnits(human(balance[a], a)) : ledger ? "—" : "0"}</td>
                <td className="py-1 text-right text-dim">{wallet ? fmtUnits(wallet[a]) : "…"}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <p className="text-xs text-faint">Your private balance stays yours 1:1 and is what you (and your agent) trade. It isn&apos;t pool liquidity and earns no fees: add it to the pool on a pool page to earn the fee.</p>

        {!key && (
          <p className="text-xs text-dim">
            Unlocking asks your wallet to sign one message. Your balance key is derived from it in this tab and is never sent anywhere; the same wallet always gets the same key.
          </p>
        )}
        {unreadable && <p className="text-xs text-warn">This private balance doesn&apos;t open with this wallet&apos;s key.</p>}
        {pending && <p className="text-xs text-dim">A request on your balance is in flight. The Arcium cluster usually answers within seconds.</p>}

        {key && ready && (
          <>
            <div className="space-y-2 border-t border-dashed border-line pt-3">
              <p className="text-xs text-faint">Shield from your wallet{!ledger && ` (creates your private balance: about ${LEDGER_RENT_SOL.toFixed(4)} SOL of rent)`}. The amount is public; what you do with it is not.</p>
              <div className="flex gap-2">
                <SideSelect value={depSide} onChange={setDepSide} label="Shield asset" />
                <input aria-label="Shield amount" inputMode="decimal" placeholder="0.0" className={input} value={depText} onChange={(e) => setDepText(e.target.value)} />
                <Button variant="ghost" className="px-2 text-xs" onClick={() => setDepText(String(walletHas(depSide)))}>
                  Max
                </Button>
              </div>
              <Button className="w-full" loading={busy === "deposit"} disabled={!!busy || pending || !depAmount || human(depAmount, depSide) > walletHas(depSide) + 1e-12} onClick={deposit}>
                Shield
              </Button>
            </div>

            {ledger?.funded && (
              <div className="space-y-2 border-t border-dashed border-line pt-3">
                <p className="text-xs text-faint">Unshield to your wallet (the amount is public)</p>
                <div className="flex gap-2">
                  <SideSelect value={wdSide} onChange={setWdSide} label="Unshield asset" />
                  <input aria-label="Unshield amount" inputMode="decimal" placeholder="0.0" className={input} value={wdText} onChange={(e) => setWdText(e.target.value)} />
                  {balance && (
                    <Button variant="ghost" className="px-2 text-xs" onClick={() => setWdText(String(human(balance[wdSide], wdSide)))}>
                      Max
                    </Button>
                  )}
                </div>
                <Button
                  variant="ghost"
                  className="w-full"
                  loading={busy === "withdraw" || busy === "unwrap"}
                  disabled={!!busy || pending || !settled || !wdAmount || (!!balance && wdAmount > balance[wdSide])}
                  onClick={withdraw}
                >
                  Unshield
                </Button>
                {!settled && <p className="text-xs text-faint">Waiting for the epoch of your last swap to settle (about a minute) before tokens can leave the pool.</p>}
                {wdSide === "SOL" && <p className="text-xs text-faint">SOL arrives wrapped, then your wallet signs once more to unwrap it.</p>}
              </div>
            )}
          </>
        )}

        {owed > 0 && (
          <p className="text-xs text-faint">
            {owed} computation deposit{owed === 1 ? "" : "s"} to reclaim (returned with your next action, or{" "}
            <button
              type="button"
              className="text-accent underline"
              disabled={!!rent.busy}
              onClick={() => void rent.run("rent", async () => claimRent(await requireWallet()), { success: (sig) => (sig ? "Rent reclaimed" : null) })}
            >
              now
            </button>
            ).
          </p>
        )}
        <ErrorNote error={error} />
      </div>
    </Shell>
  );
}
