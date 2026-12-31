"use client";
// The pool page's admin section, live on devnet: create the SOL/USDC pool, and as its protocol LP
// seed the pool's liquidity or take some back. The protocol's shares are public and priced like everyone
// else's (at the pool's value per share), so it can take back only what its shares are worth.
// The LP is whichever wallet created the pool (init_pool is permissionless; an admin gate is a
// pre-mainnet item, solana/pool/README.md). Collapsed unless there is no pool yet.
import { setPerpsPausedIx } from "@shade/shared/shadePerps";
import { DEVNET_APP_POOL_PARAMS, checkPoolParams, initHubCustodyIx, initPoolIx, liquidityFromWalletIxs, worstSpreadBps } from "@shade/shared/shadePool";
import { address, createNoopSigner } from "@solana/kit";
import { useState } from "react";
import { pollKeys, useWalletHoldings } from "@/lib/client/hooks";
import { readHubFor } from "@/lib/client/ammPools";
import { postFreshPrice } from "@/lib/client/pyth";
import { SHADE_POOL, holdsOf, liquidityBlock, liquidityPrices, postsPrice, priceRefreshIxs } from "@/lib/client/shadePool";
import { SOLANA_CLUSTER, explorerUrl } from "@/lib/client/solana";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Loading, Mono, Pill, fmtUnits, useNow } from "../ui";
import { MoveToHub } from "./MoveToHub";
import { PerpsSetup } from "./PerpsSetup";
import { poolStats } from "./stats";
import { type Side, human, parseAmount, usePrivateBalance, useShadeAction } from "../swap/common";

const input = "w-full min-w-0 rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono";
/** The pool account plus its four token accounts, at devnet's rent rate. */
const CREATE_RENT_SOL = 0.0131;

export function LiquidityPanel() {
  const { accountId, connect } = useApp();
  const { pool } = usePrivateBalance();
  const holdings = useWalletHoldings();
  const { send, busy, error } = useShadeAction();
  const [side, setSide] = useState<Side>("SOL");
  const [text, setText] = useState("");
  const now = useNow(5_000);

  if (!SHADE_POOL) return null;
  const cfg = SHADE_POOL;
  const params = DEVNET_APP_POOL_PARAMS;
  const paramsError = checkPoolParams(params);
  const s = pool?.state ?? null;
  const isLp = !!s && !!accountId && s.lpAuthority === accountId;
  const amount = parseAmount(text, side);

  const price = pool?.pyth ? Number(pool.pyth.price) / 1e6 : s ? Number(s.price) / 1e6 : 0;
  const baseValue = pool ? human(pool.reserves.base, "SOL") * price : 0;
  const quoteValue = pool ? human(pool.reserves.quote, "USDC") : 0;
  const baseShare = baseValue + quoteValue > 0 ? (baseValue / (baseValue + quoteValue)) * 100 : null;
  const epochEmpty = !!s && s.ordersInEpoch === 0 && s.swapsPending === 0 && s.settleSince === 0n;

  const move = (add: boolean) => {
    if (!amount || !s || !pool) return;
    const lp = createNoopSigner(address(accountId!));
    const isBase = side === "SOL";
    void send(
      add ? "seed" : "remove",
      async () => {
        // Shares are priced at the pool's value, so base needs a fresh price (the program refuses
        // a stale one whenever base is moved or already in the pool).
        const needsPrice = isBase || pool.reserves.base > 0n;
        if (needsPrice && postsPrice(pool)) await postFreshPrice(liquidityPrices(pool));
        return liquidityFromWalletIxs({
          cfg,
          lp,
          pool: pool.address,
          reserveBase: s.reserveBase,
          reserveQuote: s.reserveQuote,
          add,
          isBase,
          amount,
          before: needsPrice ? await priceRefreshIxs(pool, liquidityPrices(pool)) : [],
        });
      },
      `${add ? "Added" : "Removed"} ${fmtUnits(human(amount, side))} ${side} ${add ? "to" : "from"} the pool`,
    ).then((ok) => ok && setText(""));
  };

  const protocolValue = s && s.totalShares > 0n ? (Number(s.protocolShares) / Number(s.totalShares)) * poolStats(pool!).lpUsd : 0;
  const holds = pool ? holdsOf(pool) : null;
  // Only what open trades can't need may leave (the program's `LockedByPerps`).
  const locked = !!holds && !!amount && amount > (side === "SOL" ? holds.free.base : holds.free.quote);
  const perpsBlock = pool ? liquidityBlock(pool, now / 1000) : null;

  return (
    <Card
      title="Pool admin (protocol LP)"
      collapsible
      defaultOpen={!!pool && !s}
      titleAside={s ? isLp ? <Pill tone="coin">you are the LP</Pill> : <Pill tone="dim">read only</Pill> : undefined}
    >
      {!pool ? (
        <Loading label="Reading the pool…" />
      ) : !s ? (
        <div className="space-y-3 text-sm">
          <p className="text-dim">
            No SOL/USDC pool on {SOLANA_CLUSTER} yet. Whoever creates it becomes its protocol LP and seeds the first liquidity; after that anyone can add from their private
            balance. The protocol LP never touches users&apos; private balances, which sit in separate accounts. Get devnet USDC from Circle&apos;s faucet (faucet.circle.com).
          </p>
          <dl className="grid grid-cols-2 gap-y-1 font-mono text-xs text-dim">
            <dt>Fee</dt>
            <dd className="text-right">{params.feeBps} bps each way</dd>
            <dt>Epoch</dt>
            <dd className="text-right">{params.epochSlots.toString()} slots (~1 min)</dd>
            <dt>Max price age</dt>
            <dd className="text-right">{params.maxPriceAgeSecs.toString()} s (Pyth SOL/USD)</dd>
            <dt>Widest spread</dt>
            <dd className="text-right">
              {worstSpreadBps(params)} of {params.maxSpreadBps} bps allowed
            </dd>
          </dl>
          {paramsError && <p className="text-xs text-bad">{paramsError}</p>}
          {accountId ? (
            <Button
              loading={busy === "create"}
              disabled={!!busy || !!paramsError}
              onClick={() =>
                void send(
                  "create",
                  async () => {
                    const hub = await readHubFor([cfg.baseMint, cfg.quoteMint]);
                    const custody = (hub?.newCustody ?? []).map((mint) => initHubCustodyIx({ programId: cfg.programId, payer: accountId, mint }));
                    const init = initPoolIx({
                      programId: cfg.programId,
                      payer: accountId,
                      baseMint: cfg.baseMint,
                      quoteMint: cfg.quoteMint,
                      params,
                      hub: !!hub,
                    });
                    return Promise.all([...custody, init]);
                  },
                  "Pool created",
                )
              }
            >
              Create pool
            </Button>
          ) : (
            <Button onClick={() => void connect()}>Connect wallet</Button>
          )}
          <p className="text-xs text-faint">
            About {CREATE_RENT_SOL} SOL of rent for the pool and its four token accounts. The program has no way to close a pool yet, so this rent stays locked.
          </p>
        </div>
      ) : (
        <div className="space-y-4 text-sm">
          <dl className="grid grid-cols-2 gap-y-1 font-mono text-xs text-dim">
            <dt>Liquidity</dt>
            <dd className="text-right">
              {fmtUnits(human(pool.reserves.base, "SOL"))} SOL · {fmtUnits(human(pool.reserves.quote, "USDC"))} USDC
            </dd>
            <dt>Liquidity value</dt>
            <dd className="text-right">${fmtUnits(baseValue + quoteValue)}</dd>
            {holds && (
              <>
                <dt>Owed to perp traders</dt>
                <dd className="text-right">${fmtUnits(human(holds.owed, "USDC"))}</dd>
                <dt>Free to take back</dt>
                <dd className="text-right">
                  {fmtUnits(human(holds.free.base, "SOL"))} SOL · {fmtUnits(human(holds.free.quote, "USDC"))} USDC
                </dd>
              </>
            )}
            <dt>SOL share</dt>
            <dd className="text-right">
              {baseShare === null ? "—" : `${baseShare.toFixed(1)}%`} (target {s.targetBaseBps / 100}%)
            </dd>
            <dt>Protocol shares</dt>
            <dd className="text-right">
              {s.totalShares > 0n ? `${((Number(s.protocolShares) / Number(s.totalShares)) * 100).toFixed(1)}%` : "—"} (≈ ${fmtUnits(protocolValue)})
            </dd>
            <dt>Users&apos; private balances</dt>
            <dd className="text-right">
              {fmtUnits(human(pool.custody.base, "SOL"))} SOL · {fmtUnits(human(pool.custody.quote, "USDC"))} USDC
            </dd>
            <dt>LP</dt>
            <dd className="text-right">
              <a href={explorerUrl("address", s.lpAuthority)} target="_blank" rel="noopener noreferrer" className="text-accent underline">
                <Mono>{s.lpAuthority.slice(0, 6)}…</Mono>
              </a>
            </dd>
            <dt>Fee · price age limit</dt>
            <dd className="text-right">
              {s.feeBps} bps · {s.maxPriceAgeSecs.toString()} s
            </dd>
          </dl>
          {!pool.compDefsReady && (
            <p className="text-xs text-warn">The pool&apos;s circuits aren&apos;t registered on this cluster yet (the test suite&apos;s first devnet run does it).</p>
          )}
          {pool.compDefsReady && !pool.mxeKey && <p className="text-xs text-warn">The Arcium cluster is still generating the pool&apos;s key.</p>}

          {isLp ? (
            <div className="space-y-2 border-t border-dashed border-line pt-3">
              <p className="text-xs text-faint">
                Add or take back protocol liquidity (from and to your wallet; SOL is wrapped and unwrapped for you). Taking back burns shares at the pool&apos;s value, never
                more than the protocol holds.
              </p>
              <div className="flex gap-2">
                <select
                  aria-label="Liquidity asset"
                  className="rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5"
                  value={side}
                  onChange={(e) => setSide(e.target.value as Side)}
                >
                  <option value="SOL">SOL</option>
                  <option value="USDC">USDC</option>
                </select>
                <input aria-label="Liquidity amount" inputMode="decimal" placeholder="0.0" className={input} value={text} onChange={(e) => setText(e.target.value)} />
              </div>
              {holdings.data && (
                <p className="font-mono text-xs text-faint">
                  Wallet: {fmtUnits(holdings.data.amounts.SOL)} SOL · {fmtUnits(holdings.data.amounts.USDC)} USDC
                </p>
              )}
              <div className="flex gap-2">
                <Button className="flex-1" loading={busy === "seed"} disabled={!!busy || !amount || s.exitMode || !!perpsBlock} onClick={() => move(true)}>
                  Add
                </Button>
                <Button variant="ghost" className="flex-1" loading={busy === "remove"} disabled={!!busy || !amount || !epochEmpty || locked || !!perpsBlock} onClick={() => move(false)}>
                  Take back
                </Button>
              </div>
              {locked && <p className="text-xs text-warn">More than is free: the rest is held for open perps trades.</p>}
              {perpsBlock && <p className="text-xs text-warn">{perpsBlock}</p>}
              {!s.onHub && (
                <div className="border-t border-dashed border-line pt-3 empty:hidden">
                  <MoveToHub pool={pool.address} state={s} hasPerps={!!pool.perps} reload={[pollKeys.shadePool()]} />
                </div>
              )}
              {!pool.perps && <PerpsSetup pool={pool} />}
              {pool.perps && (
                <div className="space-y-2 border-t border-dashed border-line pt-3">
                  <p className="text-xs text-faint">
                    {pool.perps.paused ? "New perps positions are paused." : "Pausing stops new perps positions at once."} Traders can still close and add collateral, and liquidations go on.
                  </p>
                  <Button
                    variant="ghost"
                    loading={busy === "pause"}
                    disabled={!!busy}
                    onClick={() =>
                      void send(
                        "pause",
                        async () => [await setPerpsPausedIx({ programId: cfg.programId, lpAuthority: accountId!, pool: pool.address, paused: !pool.perps!.paused })],
                        pool.perps!.paused ? "New positions resumed" : "New positions paused",
                      )
                    }
                  >
                    {pool.perps.paused ? "Resume new positions" : "Pause new positions"}
                  </Button>
                </div>
              )}
              {!epochEmpty && <p className="text-xs text-faint">Taking liquidity back waits for an empty epoch, so no order in flight can be counting on it.</p>}
            </div>
          ) : (
            <p className="text-xs text-faint">Only the protocol LP can add or take back liquidity from a wallet. Anyone can provide from their private balance (Provide tab).</p>
          )}
        </div>
      )}
      <ErrorNote error={error} />
    </Card>
  );
}
