// Execution: turns an approved, guardrail-checked trade into a signed intent.
//
// Live flow (MARKET=live): take a real 1Click quote (depositType INTENTS), so the solver gives a
// deposit address. Then sign a NEAR Intents `transfer` of amountIn from the user's intents balance
// to that address, as NEP-413, with the per-account agent key the user registered on
// intents.near. The solver settles the swap back into the user's intents balance.
// With EXECUTION_ENABLED=0 the intent is built and signed but not published ("simulated").
//
// The publish step (solver relay `publish_intent`) is UNVERIFIED against the live relay. Test it
// with a small amount on a funded account before enabling it for anyone.
import { randomBytes } from "@noble/hashes/utils.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import { ASSET_INFO, type TradeProposal, nep413Hash, sha256Hex, toB64 } from "@shade/shared";
import type { AgentConfig } from "../config";
import { fetchJson } from "./http";
import { type Market, MockMarket, type Quote } from "./market";

export interface ExecutionResult {
  status: "simulated" | "submitted" | "failed";
  intentHash: string | null;
  /** Fills that actually happened (mock settles immediately). */
  settled: boolean;
  note: string | null;
  /**
   * A short code for the outcome log, set when a refusal is a standing condition the model should
   * know about, e.g. `onchain_cap`: it won't clear by retrying. Absent means `execution_failed`.
   */
  reason?: string;
}

export interface Executor {
  execute(args: { accountId: string; agentKey: { secretKey: Uint8Array; publicKey: string }; proposal: TradeProposal; quote: Quote }): Promise<ExecutionResult>;
}

/** Signed NEP-413 intent payload for intents.near. Exported for tests. */
export function buildTransferIntent(accountId: string, quote: Quote, agentKey: { secretKey: Uint8Array; publicKey: string }, contract: string) {
  if (!quote.depositAddress) throw new Error("quote has no deposit address (dry quote?)");
  const message = JSON.stringify({
    signer_id: accountId,
    deadline: new Date(Math.min(quote.expiresAt, Date.now() + 5 * 60_000)).toISOString(),
    intents: [{ intent: "transfer", receiver_id: quote.depositAddress, tokens: { [ASSET_INFO[quote.fromAsset].assetId]: quote.amountIn } }],
  });
  const nonce = randomBytes(32);
  const hash = nep413Hash({ message, nonce, recipient: contract });
  const signature = ed25519.sign(hash, agentKey.secretKey);
  return {
    intentHash: sha256Hex(hash),
    signedData: {
      standard: "nep413",
      payload: { message, nonce: toB64(nonce), recipient: contract },
      public_key: agentKey.publicKey,
      signature: `ed25519:${base58.encode(signature)}`,
    },
  };
}

export class MockExecutor implements Executor {
  constructor(private readonly market: MockMarket) {}
  async execute({ accountId, quote }: Parameters<Executor["execute"]>[0]): Promise<ExecutionResult> {
    try {
      this.market.settle(accountId, quote);
      return { status: "simulated", intentHash: `mock-${quote.quoteHash.slice(0, 32)}`, settled: true, note: "Mock market: balances moved locally." };
    } catch (e) {
      return { status: "failed", intentHash: null, settled: false, note: (e as Error).message };
    }
  }
}

export class LiveExecutor implements Executor {
  constructor(
    private readonly cfg: AgentConfig,
    private readonly market: Market,
  ) {}

  async execute({ accountId, agentKey, proposal, quote: checked }: Parameters<Executor["execute"]>[0]): Promise<ExecutionResult> {
    // The checked quote was dry. Take a real one for the same trade, and refuse if it got worse.
    const real = await this.market.quote({
      accountId,
      fromAsset: proposal.fromAsset,
      toAsset: proposal.toAsset,
      amountIn: proposal.amountIn,
      slippageBps: checked.slippageToleranceBps,
      execution: "best_price",
      dry: false,
    });
    if (BigInt(real.minAmountOut) < BigInt(checked.minAmountOut)) {
      return { status: "failed", intentHash: null, settled: false, note: "Execution quote was worse than the approved quote." };
    }
    const { intentHash, signedData } = buildTransferIntent(accountId, real, agentKey, this.cfg.intentsContract);
    if (!this.cfg.executionEnabled) {
      return { status: "simulated", intentHash, settled: false, note: "EXECUTION_ENABLED=0: intent signed, not published." };
    }
    try {
      const r = await fetchJson<{ result?: { status?: string; intent_hash?: string }; error?: unknown }>(this.cfg.solverRelayUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "publish_intent", params: [{ quote_hashes: [], signed_data: signedData }] }),
        timeoutMs: 20_000,
      });
      if (r.error || r.result?.status !== "OK") return { status: "failed", intentHash, settled: false, note: "Solver relay refused the intent." };
      return { status: "submitted", intentHash: r.result.intent_hash ?? intentHash, settled: false, note: null };
    } catch (e) {
      return { status: "failed", intentHash, settled: false, note: `Publish failed: ${(e as Error).message}` };
    }
  }
}
