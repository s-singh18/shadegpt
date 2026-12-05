// Testnet trading against Rhea Finance (ex-Ref) instead of NEAR Intents.
//
// Why this exists: NEAR Intents is not deployed on testnet — intents.testnet is an empty account
// with no contract — and the 1Click API is mainnet-only. So LiveMarket/LiveExecutor cannot run on
// testnet at all. This pair implements the same Market and Executor interfaces against Rhea's
// testnet V1 AMM, so loop.ts, the guardrails and the approval flow are untouched.
//
// Rhea's testnet exchange is ref-finance-101.testnet (its docs list it under "Testnet
// Contracts"; the mainnet counterpart v2.ref-finance.near kept its name through the rebrand).
// That deploy is old enough that get_pools_by_tokens is MethodNotFound, so the pool id is
// explicit config rather than discovered.
//
// Balances here are PUBLIC. Nothing about testnet mode is confidential; it exists to prove the
// decision → approval → signed execution path end to end.
import {
  type Amounts,
  type Asset,
  TESTNET_REF_POOL_ID,
  TESTNET_TOKENS,
  type TradeProposal,
  fromUnits,
  isTestnetAsset,
  priceImpactBps,
  sha256Hex,
  toUnits,
  zeroAmounts,
} from "@shade/shared";
import type { AgentConfig } from "../config";
import type { Executor, ExecutionResult } from "./execution";
import { type Market, QUOTE_TTL_MS, type Quote, type QuoteRequest } from "./market";
import { nearRpc, viewFunction } from "./near";
import { ONE_YOCTO, TGAS, type Action, accessKeyNonce, broadcast, latestBlockHash, signTransaction } from "./nearTx";

/** Gas for an ft_transfer_call that triggers a swap. Rhea's own UI attaches 180 TGas. */
const SWAP_GAS = 180n * TGAS;
/** near_deposit is a cheap wrap; 30 TGas is ample. */
const WRAP_GAS = 30n * TGAS;
/** Leave this much native NEAR unwrapped for gas, whatever the model proposes. */
const GAS_RESERVE_NEAR = 0.5;

interface PoolView {
  token_account_ids: string[];
  amounts: string[];
  total_fee: number;
}

export class RefTestnetMarket implements Market {
  readonly balanceSource = "testnet-public" as const;
  private priceCache: { at: number; prices: Amounts } | null = null;

  constructor(private readonly cfg: AgentConfig) {}

  private get poolId(): number {
    return this.cfg.refPoolId || TESTNET_REF_POOL_ID;
  }

  /**
   * Native NEAR plus wNEAR, reported as one NEAR balance. The executor wraps on demand, so
   * splitting them in the dashboard would make a wrap look like a loss. The gas reserve is
   * subtracted so the model never sees NEAR it is not allowed to spend.
   */
  async balances(accountId: string): Promise<Amounts> {
    const [account, wnear, usdc] = await Promise.all([
      nearRpc<{ amount: string }>(this.cfg.nearRpcUrl, "query", {
        request_type: "view_account",
        finality: "final",
        account_id: accountId,
      }),
      this.ftBalance(TESTNET_TOKENS.NEAR.tokenId, accountId, TESTNET_TOKENS.NEAR.decimals),
      this.ftBalance(TESTNET_TOKENS.USDC.tokenId, accountId, TESTNET_TOKENS.USDC.decimals),
    ]);
    const native = fromUnits(account.amount, 24);
    const out = zeroAmounts();
    out.NEAR = Math.max(0, native - GAS_RESERVE_NEAR) + wnear;
    out.USDC = usdc;
    return out; // ETH and SOL stay 0: no testnet liquidity
  }

  private async ftBalance(tokenId: string, accountId: string, decimals: number): Promise<number> {
    try {
      const raw = await viewFunction<string>(this.cfg.nearRpcUrl, tokenId, "ft_balance_of", { account_id: accountId });
      return fromUnits(raw, decimals);
    } catch {
      return 0; // unregistered account: the token reports nothing rather than zero
    }
  }

  /**
   * Prices come from the pool's own reserves, not an external feed. That keeps prices and quotes
   * consistent — a quote can never disagree with the price the decision was made on — and there
   * is no testnet price oracle worth trusting anyway. USDC is the unit of account, so it is 1.
   */
  async prices(): Promise<Amounts> {
    if (this.priceCache && Date.now() - this.priceCache.at < 30_000) return { ...this.priceCache.prices };
    const pool = await this.pool();
    const usdcIdx = pool.token_account_ids.indexOf(TESTNET_TOKENS.USDC.tokenId);
    const nearIdx = pool.token_account_ids.indexOf(TESTNET_TOKENS.NEAR.tokenId);
    if (usdcIdx < 0 || nearIdx < 0) throw new Error(`pool ${this.poolId} is not the wNEAR/USDC pool`);
    const usdcReserve = fromUnits(pool.amounts[usdcIdx] ?? "0", TESTNET_TOKENS.USDC.decimals);
    const nearReserve = fromUnits(pool.amounts[nearIdx] ?? "0", TESTNET_TOKENS.NEAR.decimals);
    if (!(usdcReserve > 0) || !(nearReserve > 0)) throw new Error(`pool ${this.poolId} has no liquidity`);
    const prices = zeroAmounts();
    prices.USDC = 1;
    prices.NEAR = usdcReserve / nearReserve;
    this.priceCache = { at: Date.now(), prices };
    return { ...prices };
  }

  private pool(): Promise<PoolView> {
    return viewFunction<PoolView>(this.cfg.nearRpcUrl, this.cfg.refContract, "get_pool", { pool_id: this.poolId });
  }

  async quote(req: QuoteRequest): Promise<Quote> {
    if (!isTestnetAsset(req.fromAsset) || !isTestnetAsset(req.toAsset)) {
      throw new Error(`testnet mode trades NEAR and USDC only (got ${req.fromAsset}->${req.toAsset})`);
    }
    if (req.fromAsset === req.toAsset) throw new Error("quote needs two different assets");
    const from = TESTNET_TOKENS[req.fromAsset];
    const to = TESTNET_TOKENS[req.toAsset];
    const amountIn = toUnits(req.amountIn, from.decimals);
    // get_return is the pool's own constant-product maths including fees: the amount the swap
    // would actually produce right now, not an indicative price.
    const amountOut = await viewFunction<string>(this.cfg.nearRpcUrl, this.cfg.refContract, "get_return", {
      pool_id: this.poolId,
      token_in: from.tokenId,
      amount_in: amountIn,
      token_out: to.tokenId,
    });
    if (!/^\d+$/.test(amountOut) || amountOut === "0") throw new Error("Rhea returned no output for this size");
    // Floor division on BigInt: min_amount_out must be an exact integer string for the contract,
    // and rounding down is the safe direction.
    const minAmountOut = ((BigInt(amountOut) * BigInt(10_000 - req.slippageBps)) / 10_000n).toString();
    const prices = await this.prices();
    const inUsd = req.amountIn * prices[req.fromAsset];
    const outUsd = fromUnits(amountOut, to.decimals) * prices[req.toAsset];
    return {
      provider: "rhea-testnet",
      fromAsset: req.fromAsset,
      toAsset: req.toAsset,
      amountIn,
      amountOut,
      minAmountOut,
      amountInUsd: inUsd,
      amountOutUsd: outUsd,
      slippageToleranceBps: req.slippageBps,
      priceImpactBps: priceImpactBps(inUsd, outUsd),
      expiresAt: Date.now() + QUOTE_TTL_MS,
      quoteHash: sha256Hex(JSON.stringify({ p: this.poolId, amountIn, amountOut, minAmountOut, at: Date.now() })),
      // No deposit address in this model: the executor calls the contract directly.
      depositAddress: null,
    };
  }
}

/** The swap message Rhea's V1 AMM expects inside ft_transfer_call. Exported for tests. */
export function buildSwapMsg(args: { poolId: number; tokenIn: string; tokenOut: string; amountIn: string; minAmountOut: string }): string {
  return JSON.stringify({
    force: 0,
    actions: [
      {
        pool_id: args.poolId,
        token_in: args.tokenIn,
        token_out: args.tokenOut,
        // amount_in is required. Rhea's SDK always emits it, and omitting it makes the
        // contract treat the transfer as a deposit and refund it — a silent no-op that looks
        // like a successful trade.
        amount_in: args.amountIn,
        min_amount_out: args.minAmountOut,
      },
    ],
  });
}

export class RefTestnetExecutor implements Executor {
  constructor(
    private readonly cfg: AgentConfig,
    private readonly market: Market,
    private readonly keyForReceiver: (accountId: string, receiverId: string) => { secretKey: Uint8Array; publicKey: string },
  ) {}

  async execute({ accountId, proposal, quote: approved }: Parameters<Executor["execute"]>[0]): Promise<ExecutionResult> {
    if (!isTestnetAsset(proposal.fromAsset) || !isTestnetAsset(proposal.toAsset)) {
      return { status: "failed", intentHash: null, settled: false, note: "Testnet mode trades NEAR and USDC only." };
    }
    // Re-quote and refuse if it got worse than what the user approved. Same guard as
    // LiveExecutor: the approved quote may be up to a minute old.
    const fresh = await this.market.quote({
      accountId,
      fromAsset: proposal.fromAsset,
      toAsset: proposal.toAsset,
      amountIn: proposal.amountIn,
      slippageBps: approved.slippageToleranceBps,
      execution: "best_price",
      dry: false,
    });
    if (BigInt(fresh.minAmountOut) < BigInt(approved.minAmountOut)) {
      return { status: "failed", intentHash: null, settled: false, note: "Execution quote was worse than the approved quote." };
    }

    const from = TESTNET_TOKENS[proposal.fromAsset];
    const to = TESTNET_TOKENS[proposal.toAsset];

    // Storage registration is a hard prerequisite: an ft_transfer_call to an unregistered
    // receiver fails, and on some tokens the sender must be registered too. Check before
    // spending gas, and say which contract is missing rather than failing opaquely.
    const unregistered = await this.unregistered(accountId, [from.tokenId, to.tokenId]);
    if (unregistered.length) {
      return {
        status: "failed",
        intentHash: null,
        settled: false,
        note: `Account is not storage-registered on ${unregistered.join(", ")}. Run the testnet setup step first.`,
      };
    }

    const plan: { receiverId: string; actions: Action[] }[] = [];

    // Selling NEAR means selling wNEAR, so wrap whatever is short. Wrapping is a separate
    // transaction because it uses a different access key (one key per receiver_id).
    if (proposal.fromAsset === "NEAR") {
      const held = await this.ftBalanceRaw(from.tokenId, accountId);
      const need = BigInt(fresh.amountIn) - held;
      if (need > 0n) {
        plan.push({ receiverId: from.tokenId, actions: [{ kind: "functionCall", methodName: "near_deposit", args: {}, gas: WRAP_GAS, deposit: need }] });
      }
    }

    plan.push({
      receiverId: from.tokenId,
      actions: [
        {
          kind: "functionCall",
          methodName: "ft_transfer_call",
          args: {
            receiver_id: this.cfg.refContract,
            amount: fresh.amountIn,
            msg: buildSwapMsg({
              poolId: this.cfg.refPoolId || TESTNET_REF_POOL_ID,
              tokenIn: from.tokenId,
              tokenOut: to.tokenId,
              amountIn: fresh.amountIn,
              minAmountOut: fresh.minAmountOut,
            }),
          },
          gas: SWAP_GAS,
          deposit: ONE_YOCTO,
        },
      ],
    });

    if (!this.cfg.executionEnabled) {
      // Still build and sign, so a dry run exercises serialization, nonces and key scoping.
      try {
        for (const step of plan) await this.sign(accountId, step.receiverId, step.actions);
      } catch (e) {
        return { status: "failed", intentHash: null, settled: false, note: `Signing failed: ${(e as Error).message}` };
      }
      return { status: "simulated", intentHash: fresh.quoteHash, settled: false, note: "EXECUTION_ENABLED=0: transaction signed, not broadcast." };
    }

    let lastHash: string | null = null;
    for (const [i, step] of plan.entries()) {
      try {
        const { signed } = await this.sign(accountId, step.receiverId, step.actions);
        const r = await broadcast(this.cfg.nearRpcUrl, signed);
        lastHash = r.txHash || lastHash;
        if (r.failure) {
          const what = i < plan.length - 1 ? "Wrap" : "Swap";
          return { status: "failed", intentHash: lastHash, settled: false, note: `${what} failed on chain: ${r.failure}` };
        }
      } catch (e) {
        return { status: "failed", intentHash: lastHash, settled: false, note: `Broadcast failed: ${(e as Error).message}` };
      }
    }
    // The swap settles inside the same transaction, unlike an intent handed to a solver.
    return { status: "submitted", intentHash: lastHash, settled: true, note: null };
  }

  private async sign(accountId: string, receiverId: string, actions: Action[]) {
    const key = this.keyForReceiver(accountId, receiverId);
    const [nonce, blockHash] = await Promise.all([
      accessKeyNonce(this.cfg.nearRpcUrl, accountId, key.publicKey).catch(() => {
        throw new Error(`no access key for ${receiverId} on ${accountId}: run the testnet setup step`);
      }),
      latestBlockHash(this.cfg.nearRpcUrl),
    ]);
    return signTransaction({ signerId: accountId, receiverId, publicKey: key.publicKey, nonce: nonce + 1n, blockHash, actions }, key.secretKey);
  }

  private async ftBalanceRaw(tokenId: string, accountId: string): Promise<bigint> {
    try {
      return BigInt(await viewFunction<string>(this.cfg.nearRpcUrl, tokenId, "ft_balance_of", { account_id: accountId }));
    } catch {
      return 0n;
    }
  }

  private async unregistered(accountId: string, tokenIds: string[]): Promise<string[]> {
    const missing: string[] = [];
    for (const id of new Set(tokenIds)) {
      try {
        const r = await viewFunction<{ total: string } | null>(this.cfg.nearRpcUrl, id, "storage_balance_of", { account_id: accountId });
        if (r === null) missing.push(id);
      } catch {
        missing.push(id);
      }
    }
    return missing;
  }
}
