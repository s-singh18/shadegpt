// Market: balances, prices and solver quotes. Two implementations:
//   MockMarket: an in-memory ledger (new accounts start with 10,000 USDC) and drifting prices.
//              Mock execution moves balances here, so a portfolio evolves in development.
//   LiveMarket: 1Click API for prices and quotes, intents.near for balances.
//
// Balances: live mode reads the account's intents.near multi-token balance (mt_batch_balance_of).
// That balance is NOT confidential. When NEAR Intents Confidential Mode exposes its balance API,
// it plugs in here and balanceSource becomes "confidential". Nothing else changes.
import fs from "node:fs";
import path from "node:path";
import {
  ASSETS,
  ASSET_INFO,
  type Amounts,
  type Asset,
  type QuoteSummary,
  assetByAssetId,
  fromBaseUnits,
  priceImpactBps,
  sha256Hex,
  toBaseUnits,
  zeroAmounts,
} from "@shade/shared";
import type { AgentConfig } from "../config";
import { fetchJson } from "./http";
import { viewFunction } from "./near";

export interface QuoteRequest {
  accountId: string;
  fromAsset: Asset;
  toAsset: Asset;
  /** Human units of fromAsset. */
  amountIn: number;
  slippageBps: number;
  execution: "fast" | "best_price";
  /** dry = price only. false = a real quote with a deposit address, for execution. */
  dry: boolean;
}

export interface Quote extends QuoteSummary {
  depositAddress: string | null;
}

export interface Market {
  balanceSource: "confidential" | "intents-public" | "testnet-public" | "vault-public" | "ledger-private" | "mock";
  balances(accountId: string): Promise<Amounts>;
  /**
   * Many accounts' balances in as few RPC calls as the venue allows (the loop reads every account
   * each tick). An account whose read failed maps to its Error; the caller reads it again alone.
   * Optional: a market without it is read one account at a time.
   */
  balancesMany?(accountIds: string[]): Promise<Map<string, Amounts | Error>>;
  prices(): Promise<Amounts>;
  quote(req: QuoteRequest): Promise<Quote>;
}

/**
 * The account has a balance the agent is allowed to trade but can't read yet (shade_pool: the
 * owner named this enclave's key, and the program re-seals the agent's copy only at the ledger's
 * next MPC step). The loop holds with this message rather than treating the balance as zero.
 */
export class BalanceUnreadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BalanceUnreadableError";
  }
}

/** The most addresses one Solana getMultipleAccounts call takes. */
export const MAX_ACCOUNTS_PER_RPC = 100;

/** Splits xs into runs of at most n. */
export function chunks<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/** How long a dry quote counts as fresh for the guardrails. */
export const QUOTE_TTL_MS = 60_000;

// ---- mock --------------------------------------------------------------------------------------

interface LedgerFile {
  accounts: Record<string, Amounts>;
  prices: Amounts;
}

export class MockMarket implements Market {
  readonly balanceSource = "mock" as const;
  private ledger: LedgerFile;

  constructor(
    private readonly file: string | null,
    private readonly opts: { walk: boolean; startingUsdc: number; feeBps: number } = { walk: true, startingUsdc: 10_000, feeBps: 15 },
  ) {
    const fresh: LedgerFile = { accounts: {}, prices: { USDC: 1, NEAR: 3.2, ETH: 3400, SOL: 165 } };
    this.ledger = file && fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as LedgerFile) : fresh;
  }

  private save(): void {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.ledger), { mode: 0o600 });
  }

  private account(accountId: string): Amounts {
    this.ledger.accounts[accountId] ??= { ...zeroAmounts(), USDC: this.opts.startingUsdc };
    return this.ledger.accounts[accountId];
  }

  async balances(accountId: string): Promise<Amounts> {
    const a = { ...this.account(accountId) };
    this.save();
    return a;
  }

  async balancesMany(accountIds: string[]): Promise<Map<string, Amounts | Error>> {
    const out = new Map<string, Amounts | Error>(accountIds.map((id) => [id, { ...this.account(id) }]));
    this.save();
    return out;
  }

  /** Each read drifts prices a little (±0.6%), so take-profit and drawdown can happen in dev. */
  async prices(): Promise<Amounts> {
    if (this.opts.walk) {
      for (const a of ASSETS) {
        if (a === "USDC") continue;
        this.ledger.prices[a] *= 1 + (Math.random() - 0.5) * 0.012;
      }
      this.save();
    }
    return { ...this.ledger.prices };
  }

  setPrice(asset: Asset, price: number): void {
    this.ledger.prices[asset] = price;
  }

  async quote(req: QuoteRequest): Promise<Quote> {
    const p = this.ledger.prices;
    const inUsd = req.amountIn * p[req.fromAsset];
    const outUsd = inUsd * (1 - this.opts.feeBps / 10_000);
    const amountOut = outUsd / p[req.toAsset];
    const raw = { ...req, inUsd, outUsd, at: Date.now() };
    return {
      provider: "mock",
      fromAsset: req.fromAsset,
      toAsset: req.toAsset,
      amountIn: toBaseUnits(req.fromAsset, req.amountIn),
      amountOut: toBaseUnits(req.toAsset, amountOut),
      minAmountOut: toBaseUnits(req.toAsset, amountOut * (1 - req.slippageBps / 10_000)),
      amountInUsd: inUsd,
      amountOutUsd: outUsd,
      slippageToleranceBps: req.slippageBps,
      priceImpactBps: priceImpactBps(inUsd, outUsd),
      expiresAt: Date.now() + QUOTE_TTL_MS,
      quoteHash: sha256Hex(JSON.stringify(raw)),
      depositAddress: req.dry ? null : `mock-deposit-${sha256Hex(JSON.stringify(raw)).slice(0, 16)}`,
    };
  }

  /** Mock settlement: move balances as the quote says. */
  settle(accountId: string, q: Quote): void {
    const acct = this.account(accountId);
    const sold = fromBaseUnits(q.fromAsset, q.amountIn);
    if (sold > acct[q.fromAsset] + 1e-9) throw new Error("mock ledger: insufficient balance");
    acct[q.fromAsset] = Math.max(0, acct[q.fromAsset] - sold);
    acct[q.toAsset] += fromBaseUnits(q.toAsset, q.amountOut);
    this.save();
  }
}

// ---- live (1Click + intents.near) ------------------------------------------------------------

interface OneClickToken {
  assetId: string;
  price: number;
}

interface OneClickQuoteResponse {
  quote: {
    depositAddress?: string;
    amountIn: string;
    amountOut: string;
    minAmountOut: string;
    amountInUsd: string;
    amountOutUsd: string;
    deadline?: string;
  };
}

export class LiveMarket implements Market {
  readonly balanceSource = "intents-public" as const;
  private priceCache: { at: number; prices: Amounts } | null = null;

  constructor(private readonly cfg: AgentConfig) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.cfg.oneClick.jwt) h.Authorization = `Bearer ${this.cfg.oneClick.jwt}`;
    return h;
  }

  async balances(accountId: string): Promise<Amounts> {
    const ids = ASSETS.map((a) => ASSET_INFO[a].assetId);
    const raw = await viewFunction<string[]>(this.cfg.nearRpcUrl, this.cfg.intentsContract, "mt_batch_balance_of", {
      account_id: accountId,
      token_ids: ids,
    });
    const out = zeroAmounts();
    ASSETS.forEach((a, i) => (out[a] = fromBaseUnits(a, raw[i] ?? "0")));
    return out;
  }

  async prices(): Promise<Amounts> {
    if (this.priceCache && Date.now() - this.priceCache.at < 30_000) return { ...this.priceCache.prices };
    const tokens = await fetchJson<OneClickToken[]>(`${this.cfg.oneClick.baseUrl}/v0/tokens`, { headers: this.headers() });
    const out = zeroAmounts();
    for (const t of tokens) {
      const a = assetByAssetId(t.assetId);
      if (a && Number.isFinite(t.price)) out[a] = t.price;
    }
    for (const a of ASSETS) if (!(out[a] > 0)) throw new Error(`1Click has no price for ${a}`);
    this.priceCache = { at: Date.now(), prices: out };
    return { ...out };
  }

  async quote(req: QuoteRequest): Promise<Quote> {
    const body = {
      dry: req.dry,
      swapType: "EXACT_INPUT",
      slippageTolerance: req.slippageBps, // basis points: the user's lever, passed straight through
      originAsset: ASSET_INFO[req.fromAsset].assetId,
      depositType: "INTENTS",
      destinationAsset: ASSET_INFO[req.toAsset].assetId,
      amount: toBaseUnits(req.fromAsset, req.amountIn),
      refundTo: req.accountId,
      refundType: "INTENTS",
      recipient: req.accountId,
      recipientType: "INTENTS",
      deadline: new Date(Date.now() + 10 * 60_000).toISOString(),
      quoteWaitingTimeMs: req.execution === "fast" ? 0 : 3000,
    };
    const raw = await fetchJson<OneClickQuoteResponse>(`${this.cfg.oneClick.baseUrl}/v0/quote`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      timeoutMs: 15_000,
    });
    const q = raw.quote;
    const inUsd = Number(q.amountInUsd);
    const outUsd = Number(q.amountOutUsd);
    const deadline = q.deadline ? Date.parse(q.deadline) : Number.POSITIVE_INFINITY;
    return {
      provider: "1click",
      fromAsset: req.fromAsset,
      toAsset: req.toAsset,
      amountIn: q.amountIn,
      amountOut: q.amountOut,
      minAmountOut: q.minAmountOut,
      amountInUsd: inUsd,
      amountOutUsd: outUsd,
      slippageToleranceBps: req.slippageBps,
      priceImpactBps: priceImpactBps(inUsd, outUsd),
      expiresAt: Math.min(deadline, Date.now() + QUOTE_TTL_MS),
      quoteHash: sha256Hex(JSON.stringify(raw)),
      depositAddress: q.depositAddress ?? null,
    };
  }
}
