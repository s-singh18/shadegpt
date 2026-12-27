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
import { type LpPool, amountsForLiquidity, tickToPrice } from "@shade/shared";
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import {
  type Address,
  type Instruction,
  type TransactionSigner,
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromPrivateKeyBytes,
  createNoopSigner,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import type { LpBalances, LpPoolState, LpPositionState, LpSignatureStatus, LpSigner, LpTxResult, LpVenue } from "./lpVenue";

const NATIVE_MINT = "So11111111111111111111111111111111111111112";

export interface OrcaVenueConfig {
  rpcUrl: string;
  executionEnabled: boolean;
  /** Execution off only: read and simulate as this funded address (noop signer, sigVerify off). */
  simulateAs: string | null;
  /** Priority fee, micro-lamports per compute unit. */
  priorityFeeMicroLamports: number;
}

const bigintSafe = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x));
const toRaw = (amount: number, decimals: number) => BigInt(Math.max(0, Math.floor(amount * 10 ** decimals)));
const fromRaw = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals;
const humanL = (raw: bigint, pool: LpPool) => Number(raw) * 10 ** (-(pool.decimalsA + pool.decimalsB) / 2);

export class OrcaLpVenue implements LpVenue {
  readonly kind = "orca" as const;
  private readonly rpc;

  constructor(private readonly cfg: OrcaVenueConfig) {
    this.rpc = createSolanaRpc(cfg.rpcUrl);
  }

  private get simulating(): boolean {
    return !this.cfg.executionEnabled;
  }

  /** Whose balances and positions to read: the simulate-as address in a dry run that names one. */
  private readOwner(owner: string): Address {
    return address(this.simulating && this.cfg.simulateAs ? this.cfg.simulateAs : owner);
  }

  /** The signer instructions are built for: the real key when live, a noop signer when simulating. */
  private async signerFor(s: LpSigner): Promise<TransactionSigner> {
    if (this.simulating) return createNoopSigner(this.readOwner(s.publicKey));
    const k = await createKeyPairSignerFromPrivateKeyBytes(s.secretKey);
    if (k.address !== s.publicKey) throw new Error("LP signer key does not match its address");
    return k;
  }

  async pool(pool: LpPool): Promise<LpPoolState> {
    const p = await fetchConcentratedLiquidityPool(this.rpc, address(pool.mintA), address(pool.mintB), pool.tickSpacing);
    if (!p.initialized || p.address !== pool.address) throw new Error(`Orca returned a different pool for ${pool.name}`);
    return {
      address: pool.address,
      price: p.price,
      activeLiquidity: humanL(p.liquidity, pool),
      feeRate: p.feeRate / 1e6,
      protocolFeeRate: p.protocolFeeRate / 1e4,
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
    const o = this.readOwner(owner);
    const sol = fromRaw((await this.rpc.getBalance(o, { commitment: "confirmed" }).send()).value, 9);
    const tokenOf = async (mint: string, decimals: number) => {
      const r = await this.rpc.getTokenAccountsByOwner(o, { mint: address(mint) }, { encoding: "jsonParsed", commitment: "confirmed" }).send();
      let raw = 0n;
      for (const acc of r.value) {
        const info = (acc.account.data as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info;
        raw += BigInt(info.tokenAmount.amount);
      }
      return fromRaw(raw, decimals);
    };
    const a = (await tokenOf(pool.mintA, pool.decimalsA)) + (pool.mintA === NATIVE_MINT ? sol : 0);
    const b = (await tokenOf(pool.mintB, pool.decimalsB)) + (pool.mintB === NATIVE_MINT ? sol : 0);
    return { a, b, sol };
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
      const signer = await this.signerFor(s);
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
      const signer = await this.signerFor(s);
      const r = await closePositionInstructions(this.rpc, address(positionMint), { authority: signer, slippageToleranceBps: slippageBps });
      return await this.send(signer, r.instructions, 300_000);
    } catch (e) {
      return failed(e);
    }
  }

  async swap(s: LpSigner, pool: LpPool, aToB: boolean, amountIn: number, slippageBps: number): Promise<LpTxResult> {
    try {
      const signer = await this.signerFor(s);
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
    const { value } = await this.rpc.getSignatureStatuses([signature as Parameters<typeof this.rpc.getSignatureStatuses>[0][number]]).send();
    const s = value[0];
    if (!s) return "unknown";
    if (s.err) return "failed";
    return s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? "confirmed" : "pending";
  }

  /** Add the compute budget, then simulate (execution off) or sign, send and wait up to ~30 s. */
  private async send(signer: TransactionSigner, ixs: Instruction[], units: number): Promise<LpTxResult> {
    const budget = [
      getSetComputeUnitLimitInstruction({ units }),
      getSetComputeUnitPriceInstruction({ microLamports: BigInt(this.cfg.priorityFeeMicroLamports) }),
    ];
    const { value: blockhash } = await this.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions([...budget, ...ixs], m),
    );
    if (this.simulating) {
      // The noop signer adds no signature; the SDK's own keypairs (position mint, temporary wSOL) do.
      const tx = await partiallySignTransactionMessageWithSigners(message);
      const { value } = await this.rpc
        .simulateTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" })
        .send();
      if (value.err) return { status: "failed", signatures: [], settled: false, note: `Simulation failed: ${bigintSafe(value.err).slice(0, 160)}` };
      return { status: "simulated", signatures: [], settled: false, note: `EXECUTION_ENABLED=0: simulated, not sent (${value.unitsConsumed ?? "?"} CU).` };
    }
    const tx = await signTransactionMessageWithSigners(message);
    const signature = getSignatureFromTransaction(tx);
    await this.rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }).send();
    for (let i = 0; i < 30; i++) {
      const { value } = await this.rpc.getSignatureStatuses([signature]).send();
      const st = value[0];
      if (st?.err) return { status: "failed", signatures: [signature], settled: false, note: `Failed on chain: ${bigintSafe(st.err).slice(0, 160)}` };
      if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") return { status: "submitted", signatures: [signature], settled: true, note: null };
      await new Promise((r) => setTimeout(r, 1000));
    }
    // Past ~30 s it may still land: submitted, not failed, and the next ticks wait for it.
    return { status: "submitted", signatures: [signature], settled: false, note: "Sent; not yet confirmed." };
  }
}

function failed(e: unknown): LpTxResult {
  return { status: "failed", signatures: [], settled: false, note: (e as Error).message.slice(0, 200) };
}
