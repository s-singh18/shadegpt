"use client";
// The pool's epoch: orders batch for about a minute, then one settle reveals only the epoch's net
// flow and moves that net between users' private balances and the pool's liquidity. Settling is
// permissionless: the agent's keeper does it, and so can anyone here. The Swap page shows it as a
// card; the pool page embeds the body in its "Epoch" tab.
import { settleEpochIx } from "@shade/shared/shadePool";
import { SHADE_POOL, readPool } from "@/lib/client/shadePool";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Pill, useNow } from "../ui";
import { approxSecs, slotsToSecs, usePrivateBalance, useShadeAction } from "./common";

export function EpochCard() {
  return <Epoch />;
}

export function EpochBody() {
  return <Epoch embedded />;
}

function Epoch({ embedded }: { embedded?: boolean }) {
  const { accountId } = useApp();
  const { pool } = usePrivateBalance();
  const { step, busy, error } = useShadeAction();
  useNow(2000);
  if (!SHADE_POOL || !pool?.state) return null;
  const s = pool.state;
  const cfg = SHADE_POOL;
  const age = pool.slot > s.epochStartSlot ? pool.slot - s.epochStartSlot : 0n;
  const due = s.ordersInEpoch >= Math.max(s.minOrders, 1) && age >= s.epochSlots;
  const status = s.exitMode
    ? { tone: "bad" as const, label: "exit mode" }
    : !s.flowSeeded
      ? { tone: "warn" as const, label: "not started" }
      : s.settleSince !== 0n
        ? { tone: "accent" as const, label: "settling" }
        : s.closing
          ? { tone: "warn" as const, label: "closing" }
          : { tone: "good" as const, label: "open" };

  const settle = (first: boolean) =>
    void step(
      "settle",
      async (offset) => [await settleEpochIx({ cfg, payer: accountId!, pool: pool.address, offset })],
      first ? "First epoch started" : "Epoch settled",
      first ? "Starting the pool's first epoch…" : "Settling the epoch…",
      async () => {
        const p = (await readPool()).state;
        return !!p && p.flowSeeded && p.settleSince === 0n;
      },
    );

  const title = `Epoch ${s.epoch.toString()}`;
  const pill = <Pill tone={status.tone}>{status.label}</Pill>;
  const body = (
    <>
      <dl className="grid grid-cols-2 gap-y-1 font-mono text-xs text-dim">
        <dt>Orders this epoch</dt>
        <dd className="text-right">{s.ordersInEpoch}</dd>
        <dt>In flight</dt>
        <dd className="text-right">{s.swapsPending}</dd>
        <dt>Open for</dt>
        <dd className="text-right">{approxSecs(slotsToSecs(age))}</dd>
        <dt>Settles after</dt>
        <dd className="text-right">{approxSecs(slotsToSecs(s.epochSlots))}, with at least one order</dd>
      </dl>
      <p className="mt-3 text-xs text-faint">
        {s.ordersInEpoch === 1 ? "Only one order so far: if the epoch settles like this, its net is that order. " : ""}
        Settling reveals the epoch&apos;s net flow only, never who traded or how much each.
      </p>
      {accountId && s.flowSeeded && due && s.settleSince === 0n && !s.exitMode && (
        <Button variant="ghost" className="mt-3 w-full" loading={busy === "settle"} disabled={!!busy || (s.closing && s.swapsPending > 0)} onClick={() => settle(false)}>
          {s.swapsPending > 0 && !s.closing ? "Close epoch" : "Settle now"}
        </Button>
      )}
      {accountId && !s.flowSeeded && s.settleSince === 0n && pool.compDefsReady && pool.mxeKey && (
        <Button variant="ghost" className="mt-3 w-full" loading={busy === "settle"} disabled={!!busy} onClick={() => settle(true)}>
          Start first epoch
        </Button>
      )}
      <ErrorNote error={error} />
    </>
  );
  if (!embedded)
    return (
      <Card title={title} titleAside={pill}>
        {body}
      </Card>
    );
  return (
    <section aria-label={title}>
      <p className="mb-3 flex items-center gap-2 text-sm font-semibold">
        {title} {pill}
      </p>
      {body}
    </section>
  );
}
