// Meteora DLMM, for LP strategies. THE ONLY FILE THAT IMPORTS THE METEORA SDK (@meteora-ag/dlmm,
// pinned: it builds on the same @solana/kit as the rest of the agent).
//
// Only the SDK's instruction builders and quotes are used; transactions go through solanaTx.ts,
// behind EXECUTION_ENABLED like Orca's: off, every transaction is built, signed by the SDK's own
// keypairs, and simulated, never sent. LP_SIMULATE_AS reads and simulates as a funded address.
//
// The mapping onto LpVenue:
// - Token X is A and token Y is B; the pool's price is its active bin's (B per A).
// - A range [lower, upper] covers the bins dlmmBinRange gives. A position read back reports the
//   lower edge of its first bin and the upper edge of its last, so it is never narrower.
// - Liquidity is spread with the Spot shape (even across bins), the closest to an Orca range, so
//   the rules and the backtests mean the same thing on either venue. Curve and Bid-Ask are later.
// - DLMM has no single liquidity number: positions and the active bin report the concentrated-
//   liquidity L that holds the same value over the same range, which is what the evaluation's
//   value and LVR estimates need.
// - At most LP_MAX_DLMM_BINS bins: one position account, opened and filled in one transaction.
//   The guardrails reject wider ranges (lp_range_too_wide); open() refuses them too.
import DLMM, { StrategyType } from "@meteora-ag/dlmm";
import { LP_MAX_DLMM_BINS, type LpPool, type MeteoraLpPool, dlmmBinPrice, dlmmBinRange, liquidityForValue } from "@shade/shared";
import { address, createSolanaRpc, generateKeyPairSigner, type Instruction, type TransactionSigner } from "@solana/kit";
import type { LpBalances, LpPoolState, LpPositionState, LpSignatureStatus, LpSigner, LpTxResult, LpVenue } from "./lpVenue";
import { type ChainVenueConfig, failed, fromRaw, readOwner, sendInstructions, signatureStatus, signerFor, splBalances, toRaw } from "./solanaTx";

/** Compute units for an open: measured 545k for 69 bins (2026-12-27), with headroom. */
export const openUnits = (bins: number) => Math.min(1_400_000, 150_000 + 8_000 * bins);

function meteoraPool(pool: LpPool): MeteoraLpPool {
  if (pool.venue !== "meteora") throw new Error(`${pool.name} is a ${pool.venue} pool, not a Meteora one`);
  return pool;
}

/** The concentrated-liquidity L that holds `valueB` over [lower, upper] at `price`. */
function equivalentL(valueB: number, price: number, lower: number, upper: number): number {
  return valueB > 0 && upper > lower ? liquidityForValue(valueB, price, lower, upper) : 0;
}

export class MeteoraLpVenue implements LpVenue {
  readonly kind = "meteora" as const;
  private readonly rpc;
  private readonly pairs = new Map<string, { dlmm: DLMM; at: number }>();

  constructor(
    private readonly cfg: ChainVenueConfig,
    private readonly opts: { cacheMs?: number; now?: () => number } = {},
  ) {
    this.rpc = createSolanaRpc(cfg.rpcUrl);
  }

  /** The SDK's pair, its state at most cacheMs old (an open or a swap always refreshes it first). */
  private async pair(pool: LpPool, fresh = false): Promise<DLMM> {
    const p = meteoraPool(pool);
    const now = (this.opts.now ?? Date.now)();
    const hit = this.pairs.get(p.address);
    if (hit) {
      if (fresh || now - hit.at > (this.opts.cacheMs ?? 10_000)) {
        await hit.dlmm.refetchStates();
        hit.at = now;
      }
      return hit.dlmm;
    }
    const dlmm = await DLMM.create(this.rpc, address(p.address));
    const lb = dlmm.lbPair;
    if (lb.tokenXMint !== p.mintA || lb.tokenYMint !== p.mintB || lb.binStep !== p.binStep) {
      throw new Error(`Meteora pair ${p.address.slice(0, 8)}… is not ${p.name} (mints or bin step differ)`);
    }
    this.pairs.set(p.address, { dlmm, at: now });
    return dlmm;
  }

  async pool(pool: LpPool): Promise<LpPoolState> {
    const p = meteoraPool(pool);
    const d = await this.pair(p);
    const active = await d.getActiveBin();
    const price = dlmmBinPrice(p, active.binId);
    const next = dlmmBinPrice(p, active.binId + 1);
    const value = fromRaw(active.xAmount, p.decimalsA) * price + fromRaw(active.yAmount, p.decimalsB);
    const fees = d.getFeeInfo();
    return {
      address: p.address,
      price,
      // The active bin's reserves, as the L that would hold them across that one bin.
      activeLiquidity: equivalentL(value, Math.sqrt(price * next), price, next),
      // The base fee: the dynamic part comes in bursts, and the gate should not count on it.
      feeRate: fees.baseFeeRatePercentage.toNumber() / 100,
      protocolFeeRate: fees.protocolFeePercentage.toNumber() / 100,
    };
  }

  async position(owner: string, pool: LpPool, price: number): Promise<LpPositionState | null> {
    const p = meteoraPool(pool);
    const d = await this.pair(p);
    const { userPositions } = await d.getPositionsByUserAndLbPair(readOwner(this.cfg, owner));
    const mine = userPositions[0];
    if (!mine) return null;
    const pd = mine.positionData;
    const lower = dlmmBinPrice(p, pd.lowerBinId);
    const upper = dlmmBinPrice(p, pd.upperBinId + 1);
    const amountA = Number(pd.totalXAmount) / 10 ** p.decimalsA;
    const amountB = Number(pd.totalYAmount) / 10 ** p.decimalsB;
    return {
      mint: mine.publicKey,
      lowerPrice: lower,
      upperPrice: upper,
      liquidity: equivalentL(amountA * price + amountB, price, lower, upper),
      amountA,
      amountB,
      feesA: fromRaw(pd.feeX, p.decimalsA),
      feesB: fromRaw(pd.feeY, p.decimalsB),
    };
  }

  balances(owner: string, pool: LpPool): Promise<LpBalances> {
    return splBalances(this.rpc, readOwner(this.cfg, owner), pool);
  }

  async quoteOpenRent(_owner: string, pool: LpPool, lower: number, upper: number, _budget?: { a: number; b: number }): Promise<number> {
    const p = meteoraPool(pool);
    const d = await this.pair(p);
    const { minBinId, maxBinId } = dlmmBinRange(p, lower, upper);
    const q = await d.quoteCreatePosition({ strategy: { minBinId, maxBinId, strategyType: StrategyType.Spot } });
    // Bin arrays (about 0.052 SOL each) and the bitmap extension are never refunded; the position's rent is.
    return q.binArrayCost + q.bitmapExtensionCost;
  }

  async quoteSwap(_owner: string, pool: LpPool, aToB: boolean, amountIn: number): Promise<{ amountOut: number; impactBps: number }> {
    const p = meteoraPool(pool);
    const d = await this.pair(p);
    const q = d.swapQuote(toRaw(amountIn, aToB ? p.decimalsA : p.decimalsB), aToB, 100, await d.getBinArrayForSwap(aToB));
    const amountOut = fromRaw(q.outAmount, aToB ? p.decimalsB : p.decimalsA);
    const price = dlmmBinPrice(p, d.lbPair.activeId);
    const fair = (aToB ? amountIn * price : amountIn / price) * (1 - p.feeRate);
    // Impact against the pool price, net of the base fee (a dynamic fee shows up as impact).
    return { amountOut, impactBps: fair > 0 ? Math.max(0, ((fair - amountOut) / fair) * 10_000) : Number.POSITIVE_INFINITY };
  }

  async open(s: LpSigner, pool: LpPool, lower: number, upper: number, budget: { a: number; b: number }, slippageBps: number): Promise<LpTxResult> {
    try {
      const p = meteoraPool(pool);
      const { minBinId, maxBinId, bins } = dlmmBinRange(p, lower, upper);
      if (bins > LP_MAX_DLMM_BINS) return failed(new Error(`The range spans ${bins} bins; a position holds at most ${LP_MAX_DLMM_BINS}.`));
      const d = await this.pair(p, true);
      const signer = await signerFor(this.cfg, s);
      const position = await generateKeyPairSigner();
      const r = await d.initializePositionAndAddLiquidityByStrategy({
        positionPubKey: position,
        totalXAmount: toRaw(budget.a, p.decimalsA),
        totalYAmount: toRaw(budget.b, p.decimalsB),
        strategy: { minBinId, maxBinId, strategyType: StrategyType.Spot },
        user: signer,
        // The SDK takes a percentage and turns it into how many bins the price may move before the deposit fails.
        slippage: slippageBps / 100,
      });
      return { ...(await sendInstructions(this.rpc, this.cfg, signer, r.instructions, openUnits(bins))), positionMint: position.address };
    } catch (e) {
      return failed(e);
    }
  }

  async close(s: LpSigner, pool: LpPool, positionMint: string, _slippageBps: number): Promise<LpTxResult> {
    try {
      const d = await this.pair(pool, true);
      const signer = await signerFor(this.cfg, s);
      const position = await d.getPosition(address(positionMint));
      const pd = position.positionData;
      const holds = Number(pd.totalXAmount) > 0 || Number(pd.totalYAmount) > 0 || pd.feeX > 0n || pd.feeY > 0n;
      // Withdraw everything, claim the fees and close (its rent comes back); an empty position only closes.
      const txs = holds
        ? await d.removeLiquidity({ user: signer, position: position.publicKey, fromBinId: pd.lowerBinId, toBinId: pd.upperBinId, bps: 10_000, shouldClaimAndClose: true })
        : [await d.closePosition({ owner: signer, position })];
      return await this.sendAll(signer, txs.map((t) => t.instructions), 400_000);
    } catch (e) {
      return failed(e);
    }
  }

  async swap(s: LpSigner, pool: LpPool, aToB: boolean, amountIn: number, slippageBps: number): Promise<LpTxResult> {
    try {
      const p = meteoraPool(pool);
      const d = await this.pair(p, true);
      const signer = await signerFor(this.cfg, s);
      const inAmount = toRaw(amountIn, aToB ? p.decimalsA : p.decimalsB);
      const q = d.swapQuote(inAmount, aToB, slippageBps, await d.getBinArrayForSwap(aToB));
      const r = await d.swap({
        inToken: address(aToB ? p.mintA : p.mintB),
        outToken: address(aToB ? p.mintB : p.mintA),
        inAmount,
        minOutAmount: q.minOutAmount,
        lbPair: d.pubkey,
        user: signer,
        binArraysPubkey: q.binArraysPubkey,
      });
      return await sendInstructions(this.rpc, this.cfg, signer, r.instructions, 300_000);
    } catch (e) {
      return failed(e);
    }
  }

  signatureStatus(signature: string): Promise<LpSignatureStatus> {
    return signatureStatus(this.rpc, signature);
  }

  /** Several transactions in order, each settled before the next; the first failure stops the rest. */
  private async sendAll(signer: TransactionSigner, txs: Instruction[][], units: number): Promise<LpTxResult> {
    const signatures: string[] = [];
    let last: LpTxResult = { status: "simulated", signatures: [], settled: false, note: "Nothing to send." };
    for (const ixs of txs) {
      last = await sendInstructions(this.rpc, this.cfg, signer, ixs, units);
      signatures.push(...last.signatures);
      if (last.status === "failed" || (last.status === "submitted" && !last.settled)) break;
    }
    const note = txs.length > 1 ? `${txs.length} transactions${last.note ? `; ${last.note}` : ""}` : last.note;
    return { ...last, signatures, note };
  }
}
