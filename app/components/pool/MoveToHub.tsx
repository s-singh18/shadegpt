"use client";
// The pool's LP moves it to the hub (migrate_pool_to_hub), so it trades from the one private balance every
// hub pool shares. Shown only to that wallet, on a pool from before the hub, once the program has the hub.
import { hubMoveBlock, initHubCustodyIx, migratePoolToHubIx, usersShares } from "@shade/shared/shadeHub";
import type { PoolState } from "@shade/shared/shadePool";
import { useState } from "react";
import { type HubMove, readHubMove, readPoolState } from "@/lib/client/ammPools";
import { useHubMove } from "@/lib/client/hooks";
import { SHADE_POOL } from "@/lib/client/shadePool";
import { useApp } from "../Providers";
import { useShadeAction } from "../swap/common";
import { Button, ErrorNote } from "../ui";

const blockOf = (s: PoolState, hub: HubMove, hasPerps: boolean) => hubMoveBlock(s, { hubReady: !!hub.newCustody, circuitsReady: hub.circuitsReady, hasPerps });

export function MoveToHub({ pool, state: s, hasPerps, reload }: { pool: string; state: PoolState; hasPerps: boolean; /** The pool's poll keys. */ reload: string[] }) {
  const { accountId } = useApp();
  const mine = !!accountId && accountId === s.lpAuthority && !s.onHub;
  const { data: hub } = useHubMove(mine ? pool : null, s);
  const { send, busy, error } = useShadeAction(reload);
  const [sure, setSure] = useState(false);
  if (!mine || !SHADE_POOL || !hub?.newCustody) return null;
  const programId = SHADE_POOL.programId;
  const block = blockOf(s, hub, hasPerps);
  const users = usersShares(s);

  const move = () =>
    void send(
      "hub",
      async () => {
        // An order or a new share may have landed since the last poll, and this can't be undone: check again.
        const [fresh, now] = await Promise.all([readPoolState(pool), readHubMove(s)]);
        const blocked = blockOf(fresh, now, hasPerps);
        if (blocked) throw new Error(blocked);
        const custody = now.newCustody!.map((mint) => initHubCustodyIx({ programId, payer: accountId, mint }));
        return Promise.all([...custody, migratePoolToHubIx({ programId, lpAuthority: accountId, pool, baseMint: fresh.baseMint, quoteMint: fresh.quoteMint })]);
      },
      "The pool is on the hub",
    );

  return (
    <div className="space-y-3 text-sm" data-testid="move-to-hub">
      <p className="text-xs text-faint">
        This pool still keeps its own private balances. On the hub, it trades from one private balance that works in every pool there. Balances left in this pool don&apos;t move: their owners can only
        withdraw them.
      </p>
      {block && <p className="text-xs text-warn">{block}</p>}
      {users > 0n && s.totalShares > 0n && <p className="text-xs text-faint">That is {((Number(users) / Number(s.totalShares)) * 100).toFixed(2)}% of the pool.</p>}
      <label className="flex items-start gap-2 text-xs text-dim">
        <input type="checkbox" className="mt-0.5" checked={sure} onChange={(e) => setSure(e.target.checked)} />
        <span>I understand that this can&apos;t be undone.</span>
      </label>
      <Button variant="ghost" className="w-full" loading={busy === "hub"} disabled={!!busy || !!block || !sure} onClick={move}>
        Move to the hub
      </Button>
      <ErrorNote error={error} />
    </div>
  );
}
