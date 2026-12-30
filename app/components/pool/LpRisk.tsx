// What someone adding to the SOL/USDC pool has to know about perps before they do. The numbers are from
// solana/pool/scripts/perps-sim.ts (solana/pool/perps-sim.json, solana/pool/README.md "Perps (v3)").
export function LpRisk({ live }: { live: boolean }) {
  return (
    <section aria-label="Leverage risk" data-testid="lp-risk" className="space-y-2 rounded-md border border-warn/40 bg-warn/5 p-3 text-xs text-dim">
      <h3 className="font-semibold text-warn">{live ? "This pool backs leveraged trades" : "Planned: this pool will back leveraged trades"}</h3>
      <p>
        {live ? "Its providers take" : "Once perps start, its providers will take"} the other side of every SOL, BTC and ETH trade. When traders win, they are paid from the pool. When they lose, the pool keeps it, plus fees. You can lose
        most of what you add.
      </p>
      <p>
        <span className="text-text">Strong rallies are the worst case.</span> In our simulation, with longs filling the pool all year, providers ended 2021 with 4% of what simply holding the same SOL and USDC would have given them, and 2023
        with 24%. In the other four years they ended between 6% behind and 30% ahead.
      </p>
      <details>
        <summary className="cursor-pointer text-text">What stays private</summary>
        <p className="mt-1">
          Nobody can read an order&apos;s market, side or size on chain. The enclave that runs liquidations can read every position. Each market&apos;s totals are public once per epoch, so a trader who is alone in an epoch can be worked out from
          the change.
        </p>
      </details>
      {live && <p>Part of the pool is held back for open trades, so a large withdrawal may have to wait or go out as the other asset.</p>}
    </section>
  );
}
