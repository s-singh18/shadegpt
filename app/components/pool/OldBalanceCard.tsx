"use client";
// Money still in this pool's own ledger from before the pool moved to the shared balance. It can only be
// withdrawn: the pool no longer trades against these ledgers. Shows nothing for everyone else.
import { openAccount, ledgerAccount } from "@shade/shared/privateAccount";
import { WSOL_MINT } from "@shade/shared";
import { type PoolState, type ShadePoolConfig, unwrapSolIxs, withdrawToWalletIxs } from "@shade/shared/shadePool";
import { address, createNoopSigner } from "@solana/kit";
import { unitsText } from "@/lib/client/curveTrade";
import { pollKeys, useLedgerKey, useOldLedger } from "@/lib/client/hooks";
import { readOldLedger } from "@/lib/client/shadePool";
import { useApp } from "../Providers";
import { useShadeAction } from "../swap/common";
import { Button, Card, ErrorNote } from "../ui";

interface Token {
  symbol: string;
  decimals: number;
}

export function OldBalanceCard({ cfg, pool, state, mxeKey, base, quote }: { cfg: ShadePoolConfig; pool: string; state: PoolState; mxeKey: Uint8Array | null; base: Token; quote: Token }) {
  const { accountId } = useApp();
  const key = useLedgerKey();
  const old = useOldLedger(state.onHub ? pool : null).data ?? null;
  const { step, send, busy, error, setError } = useShadeAction(accountId ? [pollKeys.oldLedger(pool, accountId), pollKeys.walletHoldings(accountId), pollKeys.curveWallet(pool, accountId)] : []);
  if (!old || !accountId) return null;

  const open = (l: typeof old) => {
    const o = key && mxeKey ? openAccount(ledgerAccount(l, { address: pool, state }), key, mxeKey) : null;
    return o?.verified ? o : null;
  };
  const held = open(old);
  if (held && held.base === 0n && held.quote === 0n) return null;

  const withdraw = async (isBase: boolean, amount: bigint, t: Token) => {
    const owner = createNoopSigner(address(accountId));
    const outcome = { left: null as bigint | null };
    const ok = await step(
      isBase ? "old-base" : "old-quote",
      (offset) => withdrawToWalletIxs({ cfg, owner, pool, offset, isBase, amount }),
      () => (outcome.left !== null && outcome.left < amount ? `Withdrew ${unitsText(amount, t.decimals)} ${t.symbol}` : null),
      "Withdrawing to your wallet…",
      async () => {
        const now = await readOldLedger(pool, accountId);
        if (!now || now.pendingSince !== 0n) return false;
        const o = open(now);
        outcome.left = o && (isBase ? o.base : o.quote);
        return true;
      },
    );
    if (!ok) return;
    if (outcome.left === null || outcome.left >= amount) return setError("The withdrawal didn't go through, and nothing moved. Try again.");
    // It arrives as wrapped SOL: close that account so the wallet holds plain SOL.
    if ((isBase ? state.baseMint : state.quoteMint) === WSOL_MINT) await send("unwrap", () => unwrapSolIxs(owner), "Unwrapped to SOL");
  };

  return (
    <Card title="Older balance in this pool" flat className="rounded-md border border-warn/40 bg-warn/5 p-5">
      <div className="space-y-3 text-sm" data-testid="old-balance">
        <p className="text-dim">
          This pool now trades from one private balance shared by every pool. What you shielded here before the move can&apos;t trade: withdraw it to your wallet, then shield it again to use it.
        </p>
        {!key ? (
          <p className="text-xs text-faint">Unlock your balance to see and withdraw it.</p>
        ) : !held ? (
          <p className="text-xs text-warn">This older balance doesn&apos;t open with this wallet&apos;s key.</p>
        ) : (
          ([[true, held.base, base], [false, held.quote, quote]] as const)
            .filter(([, amount]) => amount > 0n)
            .map(([isBase, amount, t]) => (
              <div key={t.symbol} className="flex items-center justify-between gap-3">
                <span className="font-mono tabular-nums">
                  {unitsText(amount, t.decimals)} {t.symbol}
                </span>
                <Button
                  variant="ghost"
                  className="px-3 py-1.5 text-xs"
                  loading={busy === (isBase ? "old-base" : "old-quote")}
                  disabled={!!busy || old.pendingSince !== 0n || !mxeKey}
                  onClick={() => void withdraw(isBase, amount, t)}
                >
                  Withdraw all
                </Button>
              </div>
            ))
        )}
        <ErrorNote error={error} />
      </div>
    </Card>
  );
}
