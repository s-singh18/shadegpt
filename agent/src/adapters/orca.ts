// Orca Whirlpools, for LP strategies. THE ONLY FILE THAT IMPORTS THE ORCA SDK.
//
// Only the SDK's *Instructions builders are used: never its send helpers (openConcentratedPosition,
// swap, closePosition, ...) and never its global setters (setRpc, setPayerFromBytes,
// setDefaultFunder), which hold process-wide state. The signer and the slippage are passed on every
// call: swapInstructions would otherwise build quietly for a placeholder address.
//
// Behind EXECUTION_ENABLED, checked here: off, every transaction is built, signed and simulated,
// never sent. LP_SIMULATE_AS (execution off only) reads and simulates as another, funded address
// with a noop signer and sigVerify off, so a dry run can exercise the real decisions before the LP
// wallet is funded. Mainnet only (config refuses LP_VENUE=orca elsewhere).
import {
  closePositionInstructions,
  fetchConcentratedLiquidityPool,
  fetchPositionsForOwner,
  openPositionInstructions,
  swapInstructions,
} from "@orca-so/whirlpools";
import { type LpPool, type OrcaLpPool, amountsForLiquidity, tickToPrice } from "@shade/shared";
import { address, createNoopSigner, createSolanaRpc } from "@solana/kit";
import type { LpBalances, LpPoolState, LpPositionState, LpSignatureStatus, LpSigner, LpTxResult, LpVenue } from "./lpVenue";
import { type ChainVenueConfig, failed, fromRaw, readOwner, sendInstructions, signatureStatus, signerFor, splBalances, toRaw } from "./solanaTx";

export type OrcaVenueConfig = ChainVenueConfig;

const humanL = (raw: bigint, pool: LpPool) => Number(raw) * 10 ** (-(pool.decimalsA + pool.decimalsB) / 2);

function orcaPool(pool: LpPool): OrcaLpPool {
  if (pool.venue !== "orca") throw new Error(`${pool.name} is a ${pool.venue} pool, not an Orca one`);
  return pool;
}

export class OrcaLpVenue implements LpVenue {
  readonly kind = "orca" as const;
  private readonly rpc;

  constructor(private readonly cfg: OrcaVenueConfig) {
    this.rpc = createSolanaRpc(cfg.rpcUrl);
  }

  private readOwner(owner: string) {
    return readOwner(this.cfg, owner);
  }

  async pool(pool: LpPool): Promise<LpPoolState> {
    const { feeGrowthA: _a, feeGrowthB: _b, tick: _t, ...state } = await this.poolGrowth(pool);
    return state;
  }

  /**
   * The pool state plus what a paper position needs to earn the real fees (adapters/paperLp.ts):
   * the global fee-growth counters (Q64.64 per unit of raw liquidity, net of the protocol fee) and
   * the current tick. One read, no transaction.
   */
  async poolGrowth(pool: LpPool): Promise<LpPoolState & { feeGrowthA: bigint; feeGrowthB: bigint; tick: number }> {
    const p = await fetchConcentratedLiquidityPool(this.rpc, address(pool.mintA), address(pool.mintB), orcaPool(pool).tickSpacing);
    if (!p.initialized || p.address !== pool.address) throw new Error(`Orca returned a different pool for ${pool.name}`);
    return {
      address: pool.address,
      price: p.price,
      activeLiquidity: humanL(p.liquidity, pool),
      feeRate: p.feeRate / 1e6,
      protocolFeeRate: p.protocolFeeRate / 1e4,
      feeGrowthA: p.feeGrowthGlobalA,
      feeGrowthB: p.feeGrowthGlobalB,
      tick: p.tickCurrentIndex,
    };
  }

  async position(owner: string, pool: LpPool, price: number): Promise<LpPositionState | null> {
    const all = await fetchPositionsForOwner(this.rpc, this.readOwner(owner));
    const mine = all.find((p) => !p.isPositionBundle && p.data.whirlpool === pool.address);
    if (!mine || mine.isPositionBundle) return null;
    const d = mine.data;
    const lower = tickToPrice(d.tickLowerIndex, pool.decimalsA, pool.decimalsB);
    const upper = tickToPrice(d.tickUpperIndex, pool.decimalsA, pool.decimalsB);
    const L = humanL(d.liquidity, pool);
    const { a, b } = amountsForLiquidity(L, price, lower, upper);
    // The stored fees are only as fresh as the position's last update: the close quote has them current.
    let feesA = fromRaw(d.feeOwedA, pool.decimalsA);
    let feesB = fromRaw(d.feeOwedB, pool.decimalsB);
    try {
      const q = await closePositionInstructions(this.rpc, d.positionMint, { authority: createNoopSigner(this.readOwner(owner)), slippageToleranceBps: 100 });
      feesA = fromRaw(q.feesQuote.feeOwedA, pool.decimalsA);
      feesB = fromRaw(q.feesQuote.feeOwedB, pool.decimalsB);
    } catch {
      // keep the stored figures
    }
    return { mint: d.positionMint, lowerPrice: lower, upperPrice: upper, liquidity: L, amountA: a, amountB: b, feesA, feesB };
  }

  async balances(owner: string, pool: LpPool): Promise<LpBalances> {
    return splBalances(this.rpc, this.readOwner(owner), pool);
  }

  async quoteOpenRent(owner: string, pool: LpPool, lower: number, upper: number, budget: { a: number; b: number }): Promise<number> {
    const r = await openPositionInstructions(
      this.rpc,
      address(pool.address),
      { tokenMaxA: toRaw(budget.a, pool.decimalsA), tokenMaxB: toRaw(budget.b, pool.decimalsB) },
      lower,
      upper,
      { funder: createNoopSigner(this.readOwner(owner)), slippageToleranceBps: 100 },
    );
    return Number(r.initializationCost) / 1e9;
  }

  async quoteSwap(owner: string, pool: LpPool, aToB: boolean, amountIn: number): Promise<{ amountOut: number; impactBps: number }> {
    const inDec = aToB ? pool.decimalsA : pool.decimalsB;
    const outDec = aToB ? pool.decimalsB : pool.decimalsA;
    const r = await swapInstructions(this.rpc, { inputAmount: toRaw(amountIn, inDec), mint: address(aToB ? pool.mintA : pool.mintB) }, address(pool.address), {
      signer: createNoopSigner(this.readOwner(owner)),
      slippageToleranceBps: 100,
    });
    const est = "tokenEstOut" in r.quote ? r.quote.tokenEstOut : 0n;
    const amountOut = fromRaw(est, outDec);
    const { price } = await this.pool(pool);
    const fair = (aToB ? amountIn * price : amountIn / price) * (1 - pool.feeRate);
    // Impact against the pool price, net of the pool's own fee.
    return { amountOut, impactBps: fair > 0 ? Math.max(0, ((fair - amountOut) / fair) * 10_000) : Number.POSITIVE_INFINITY };
  }

  async open(s: LpSigner, pool: LpPool, lower: number, upper: number, budget: { a: number; b: number }, slippageBps: number): Promise<LpTxResult> {
    try {
      const signer = await signerFor(this.cfg, s);
      const r = await openPositionInstructions(
        this.rpc,
        address(pool.address),
        { tokenMaxA: toRaw(budget.a, pool.decimalsA), tokenMaxB: toRaw(budget.b, pool.decimalsB) },
        lower,
        upper,
        { funder: signer, slippageToleranceBps: slippageBps },
      );
      return { ...(await this.send(signer, r.instructions, 400_000)), positionMint: r.positionMint };
    } catch (e) {
      return failed(e);
    }
  }

  async close(s: LpSigner, _pool: LpPool, positionMint: string, slippageBps: number): Promise<LpTxResult> {
    try {
      const signer = await signerFor(this.cfg, s);
      const r = await closePositionInstructions(this.rpc, address(positionMint), { authority: signer, slippageToleranceBps: slippageBps });
      return await this.send(signer, r.instructions, 300_000);
    } catch (e) {
      return failed(e);
    }
  }

  async swap(s: LpSigner, pool: LpPool, aToB: boolean, amountIn: number, slippageBps: number): Promise<LpTxResult> {
    try {
      const signer = await signerFor(this.cfg, s);
      const inDec = aToB ? pool.decimalsA : pool.decimalsB;
      const r = await swapInstructions(this.rpc, { inputAmount: toRaw(amountIn, inDec), mint: address(aToB ? pool.mintA : pool.mintB) }, address(pool.address), {
        signer,
        slippageToleranceBps: slippageBps,
      });
      return await this.send(signer, r.instructions, 200_000);
    } catch (e) {
      return failed(e);
    }
  }

  async signatureStatus(signature: string): Promise<LpSignatureStatus> {
    return signatureStatus(this.rpc, signature);
  }

  private send(signer: Parameters<typeof sendInstructions>[2], ixs: Parameters<typeof sendInstructions>[3], units: number): Promise<LpTxResult> {
    return sendInstructions(this.rpc, this.cfg, signer, ixs, units);
  }
}
