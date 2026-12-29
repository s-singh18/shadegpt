"use client";
// Your private balance on shade_pool, for the account drawer and the pool page's "Private balance"
// tab. It is held 1:1 in the pool program's custody accounts, apart from the pool's liquidity: it
// isn't lent out and earns nothing there. The amounts are decrypted in this tab and checked against
// the commitment the chain stores, so they can't be faked by our server.
import { useState } from "react";
import { useAction } from "@/lib/client/action";
import { SHADE_POOL, claimRent, unclaimedCount } from "@/lib/client/shadePool";
import { useApp } from "../Providers";
import { Loading } from "../ui";
import { type Move, ShieldPanel } from "./ShieldForm";
import { usePrivateBalance } from "./common";

export function PrivateBalanceBody({ hidden = false }: { hidden?: boolean }) {
  const { accountId, requireWallet } = useApp();
  const { pool } = usePrivateBalance();
  const [move, setMove] = useState<Move | null>(null);
  const rent = useAction();

  if (!SHADE_POOL) return null;
  if (!accountId) return <p className="text-sm text-dim">Connect a wallet to see your private balance.</p>;
  if (!pool) return <Loading label="Reading the pool…" />;
  if (!pool.state) return <p className="text-sm text-dim">No pool on this cluster yet.</p>;
  const owed = unclaimedCount(accountId);

  return (
    <section aria-label="Private balance" className="space-y-4 text-sm" data-testid="private-balance">
      <ShieldPanel move={move} setMove={setMove} hidden={hidden} />
      <p className="text-xs text-faint">Shielded funds are held 1:1 for you and your agents to trade. They earn no fees unless you add them to a pool.</p>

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
    </section>
  );
}
