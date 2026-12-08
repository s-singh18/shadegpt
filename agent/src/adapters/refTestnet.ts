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
//
// Everything on chain here happens as the user's TRADING ACCOUNT — the NEAR-implicit account of
// the enclave's per-user trading key — never as their own account. See
// packages/shared/src/trading.ts: a FunctionCall key cannot attach a deposit, and every action in
// a swap needs one, so the agent's key must be full access — which is only safe on an account the
// user funds deliberately and can withdraw from at will. Hence nothing here trades until the
// user's recovery key is on that account (see tradingAccount.ts).
import {
  type Amounts,
  type Asset,
  TESTNET_GAS_RESERVE_NEAR,
  TESTNET_REF_POOL_ID, buildSwapMsg,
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
import { fullAccessKeysQuorum, nearRpc, rpcErrorCode, viewFunction } from "./near";
import { ONE_YOCTO, TGAS, type Action, type TxSigner, broadcast, signTransaction } from "./nearTx";
import { type TradingAccount, type TradingAccountResolver, hasRecoveryKey } from "./tradingAccount";

/** Gas for an ft_transfer_call that triggers a swap. Rhea's own UI attaches 180 TGas. */
const SWAP_GAS = 180n * TGAS;
/** near_deposit is a cheap wrap; 30 TGas is ample. */
const WRAP_GAS = 30n * TGAS;
/** Leave this much native NEAR unwrapped for gas, whatever the model proposes. */
const GAS_RESERVE_NEAR = TESTNET_GAS_RESERVE_NEAR;

interface PoolView {
  token_account_ids: string[];
  amounts: string[];
  total_fee: number;
}

/** How long a positive "the user's recovery key is on the account" answer is trusted. */
const RECOVERY_CACHE_MS = 30_000;

/**
 * Whether the trading account carries a key other than the agent's, i.e. the user can recover
 * the funds without the enclave. Read from every check RPC (they must agree); throws when they
 * fail or disagree. Only a "yes" is cached, so a missing key is noticed on the next read.
 */
export class RecoveryCheck {
  private readonly yes = new Map<string, number>();
  constructor(
    private readonly cfg: AgentConfig,
    private readonly now: () => number = Date.now,
  ) {}

  async has(acct: TradingAccount): Promise<boolean> {
    const at = this.yes.get(acct.accountId);
    if (at !== undefined && this.now() - at < RECOVERY_CACHE_MS) return true;
    const keys = await fullAccessKeysQuorum(this.cfg.nearRpcCheckUrls, acct.accountId);
    const ok = keys !== null && hasRecoveryKey(keys, acct.publicKey);
    if (ok) this.yes.set(acct.accountId, this.now());
    else this.yes.delete(acct.accountId);
    return ok;
  }
}

export class RefTestnetMarket implements Market {
  readonly balanceSource = "testnet-public" as const;
  private priceCache: { at: number; prices: Amounts } | null = null;

  constructor(
    private readonly cfg: AgentConfig,
    private readonly resolve: TradingAccountResolver,
    readonly recovery: RecoveryCheck = new RecoveryCheck(cfg),
  ) {}

  private get poolId(): number {
    return this.cfg.refPoolId || TESTNET_REF_POOL_ID;
  }

  /**
   * Native NEAR plus wNEAR, reported as one NEAR balance. The executor wraps on demand, so
   * splitting them in the dashboard would make a wrap look like a loss. The gas reserve is
   * subtracted so the model never sees NEAR it is not allowed to spend.
   *
   * Reads the TRADING ACCOUNT, not `accountId`. That is what makes the guardrails measure
   * agent capital: every limit in guardrails.ts works off these numbers, so a user's own holdings
   * are invisible to the model and to allocation maths alike. An account that is not funded yet
   * reads as zero, and the guardrails reject on insufficient balance.
   *
   * So does a funded account that does not yet carry the user's recovery key. The implicit id is
   * public, so anyone — the user included, too early — can fund it before activation; until the
   * user could withdraw without the enclave, the agent treats the balance as untradeable.
   */
  async balances(accountId: string): Promise<Amounts> {
    const acct = this.resolve(accountId);
    const tradingId = acct.accountId;
    if (!(await this.recovery.has(acct))) return zeroAmounts();
    const [account, wnear, usdc] = await Promise.all([
      nearRpc<{ amount: string }>(this.cfg.nearRpcUrl, "query", {
        request_type: "view_account",
        finality: "final",
        account_id: tradingId,
      }).catch((e: unknown) => {
        // Only "the account does not exist" means a zero balance. Every other failure is the
        // RPC's, and reporting it as zero would seal an all-zero snapshot the guardrails and the
        // drawdown check would then treat as a real 100% loss. Fail the tick instead.
        if (rpcErrorCode(e) === "UNKNOWN_ACCOUNT") return { amount: "0" };
        throw e;
      }),
      this.ftBalance(TESTNET_TOKENS.NEAR.tokenId, tradingId, TESTNET_TOKENS.NEAR.decimals),
      this.ftBalance(TESTNET_TOKENS.USDC.tokenId, tradingId, TESTNET_TOKENS.USDC.decimals),
    ]);
    const native = fromUnits(account.amount, 24);
    const out = zeroAmounts();
    out.NEAR = Math.max(0, native - GAS_RESERVE_NEAR) + wnear;
    out.USDC = usdc;
    return out; // ETH and SOL stay 0: no testnet liquidity
  }

  /**
   * The account's NEP-141 balance. Both testnet tokens answer "0" for an account they have never
   * seen, so the only failure that legitimately means zero is a token that panics instead of
   * answering. Anything else — a timeout, a rate limit, a 5xx — throws: an unread balance must
   * never reach the model or the guardrails as a zero.
   */
  private async ftBalance(tokenId: string, accountId: string, decimals: number): Promise<number> {
    try {
      const raw = await viewFunction<string>(this.cfg.nearRpcUrl, tokenId, "ft_balance_of", { account_id: accountId });
      return fromUnits(raw, decimals);
    } catch (e) {
      if (rpcErrorCode(e) === "CONTRACT_EXECUTION_ERROR") return 0; // unregistered: no record to report
      throw e;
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

export { buildSwapMsg };

export class RefTestnetExecutor implements Executor {
  constructor(
    private readonly cfg: AgentConfig,
    private readonly market: Market,
    private readonly resolve: TradingAccountResolver,
    private readonly signer: TxSigner,
    private readonly recovery: RecoveryCheck = new RecoveryCheck(cfg),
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
    // Every action below is signed by, and spends from, the trading account.
    const acct = this.resolve(accountId);
    const tradingId = acct.accountId;

    // Storage registration is a hard prerequisite: an ft_transfer_call to an unregistered
    // receiver fails, and on some tokens the sender must be registered too. Check before
    // spending gas, and say which contract is missing rather than failing opaquely.
    const unregistered = await this.unregistered(tradingId, [from.tokenId, to.tokenId]);
    if (unregistered.length) {
      return {
        status: "failed",
        intentHash: null,
        settled: false,
        note: `${tradingId} is not storage-registered on ${unregistered.join(", ")}. Set up the agent trading account first.`,
      };
    }

    const actions: Action[] = [];

    // Selling NEAR means selling wNEAR, so wrap whatever is short. This goes in the SAME
    // transaction as the swap: wrap.testnet is the receiver of both, actions run in order, and
    // keeping them together is what makes this safe. Two transactions would have to read the
    // nonce again between them, and accessKeyNonce reads at `finality: "final"` while
    // broadcast_tx_commit returns a couple of blocks earlier — so the second would reuse the
    // first's nonce and be rejected. Together they also cannot half-apply, leaving stray wNEAR.
    if (proposal.fromAsset === "NEAR") {
      const held = await this.ftBalanceRaw(from.tokenId, tradingId);
      const need = BigInt(fresh.amountIn) - held;
      if (need > 0n) {
        actions.push({ kind: "functionCall", methodName: "near_deposit", args: {}, gas: WRAP_GAS, deposit: need });
      }
    }

    actions.push({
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
    });

    // A footgun guard, not a security control: the agent's key is full access and could remove
    // the user's key or move everything regardless; trust in that rests on attestation. What this
    // prevents is trading while the user has no way to recover the funds without the enclave —
    // e.g. before activation, or after an enclave upgrade changed the key and so the account.
    let recoverable: boolean;
    try {
      recoverable = await this.recovery.has(acct);
    } catch {
      return { status: "failed", intentHash: null, settled: false, note: "Could not confirm your recovery key on the trading account (RPC endpoints failed or disagree)." };
    }
    const waiting = "Waiting for the agent to add your recovery key to the trading account.";

    if (!this.cfg.executionEnabled) {
      // Still build and sign, so a dry run exercises serialization, nonces and key scoping.
      try {
        await this.signer.withNonce(tradingId, acct.publicKey, async (nonce, blockHash) => ({
          value: this.sign(acct, from.tokenId, actions, nonce, blockHash),
          broadcast: false,
        }));
      } catch (e) {
        return { status: "failed", intentHash: null, settled: false, note: `Signing failed: ${signingError(e, tradingId)}` };
      }
      const note = "EXECUTION_ENABLED=0: transaction signed, not broadcast." + (recoverable ? "" : ` A live run would refuse: ${waiting}`);
      return { status: "simulated", intentHash: fresh.quoteHash, settled: false, note };
    }
    if (!recoverable) return { status: "failed", intentHash: null, settled: false, note: waiting };

    let txHash: string | null = null;
    try {
      const r = await this.signer.withNonce(tradingId, acct.publicKey, async (nonce, blockHash) => {
        const signed = this.sign(acct, from.tokenId, actions, nonce, blockHash);
        return { value: await broadcast(this.cfg.nearRpcUrl, signed, tradingId), broadcast: true };
      });
      txHash = r.txHash || null;
      if (r.pending) return { status: "submitted", intentHash: txHash, settled: false, note: "Sent; the outcome was not known yet when the RPC stopped waiting." };
      if (r.failure) return { status: "failed", intentHash: txHash, settled: false, note: `Swap failed on chain: ${r.failure}` };
    } catch (e) {
      return { status: "failed", intentHash: txHash, settled: false, note: `Broadcast failed: ${signingError(e, tradingId)}` };
    }
    // The swap settles inside the same transaction, unlike an intent handed to a solver.
    return { status: "submitted", intentHash: txHash, settled: true, note: null };
  }

  /**
   * One full-access key on the trading account serves every receiver, so unlike the old
   * per-contract function-call keys there is nothing to look up per receiver — and, the key being
   * full access, these actions can attach the deposits a swap requires.
   */
  private sign(acct: TradingAccount, receiverId: string, actions: Action[], nonce: bigint, blockHash: Uint8Array) {
    return signTransaction({ signerId: acct.accountId, receiverId, publicKey: acct.publicKey, nonce, blockHash, actions }, acct.secretKey);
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

/** A missing key is the setup state users actually hit, so say that plainly. */
function signingError(e: unknown, tradingId: string): string {
  const code = rpcErrorCode(e);
  if (code === "UNKNOWN_ACCESS_KEY" || code === "UNKNOWN_ACCOUNT") return `the agent has no key on ${tradingId}: fund the trading account first`;
  return (e as Error).message;
}
