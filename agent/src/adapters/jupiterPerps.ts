// Jupiter Perps (SOL-PERP), for perp strategies. THE ONLY FILE THAT TALKS TO JUPITER PERPS.
//
// Jupiter's API builds every transaction (docs/jupiter-perps-spike.md); the perp wallet's key signs
// it, so this file checks each one first and refuses on any mismatch:
//   - shape: the perp wallet pays the fee; every program and every perps instruction is on the
//     action's allow-list; token instructions only close or sync the wallet's own accounts;
//   - arguments: side, size, collateral, the price-slippage bound, the stop's trigger and direction,
//     and a fresh request time all match the quote;
//   - effects: a simulation shows the wallet's USDC moving by what the quote says and no more
//     (this covers the collateral swaps' loose floors: 5% on a long's open, none seen on its close).
// The signed transaction then goes to POST /transaction/execute, where Jupiter's keeper co-signs
// and sends it (or, when no keeper signature is needed, straight to the RPC).
//
// Behind EXECUTION_ENABLED, checked here: off, every transaction is built, checked, signed and
// simulated, never sent. PERP_SIMULATE_AS (execution off only) reads and simulates as another,
// funded address, so a dry run exercises real quotes before the perp wallet is funded.
//
// If Jupiter refuses on location (HTTP 451, or a 403 naming a region), every later call refuses
// too (`refusedReason`): the agent stops and never routes around it.
import { createHash } from "node:crypto";
import { PERP_FEE_PCT, type PerpSide } from "@shade/shared";
import {
  type Base64EncodedWireTransaction,
  address,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  decompileTransactionMessageFetchingLookupTables,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  partiallySignTransaction,
} from "@solana/kit";
import type {
  PerpBalances,
  PerpClosedPosition,
  PerpMarketState,
  PerpOpenQuote,
  PerpOpenRequest,
  PerpPositionState,
  PerpSignatureStatus,
  PerpSigner,
  PerpTxResult,
  PerpVenue,
} from "./perpVenue";

export const JUPITER_PERPS_API = "https://perps-api.jup.ag/v1";
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PERPS = "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
/** Every program a Jupiter Perps transaction may call (spike, 2026-12-27). */
const PROGRAMS = new Set([PERPS, COMPUTE_BUDGET, "11111111111111111111111111111111", TOKEN, ATA, "Ed25519SigVerify111111111111111111111111111", "DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e"]);
/** Most the transaction may pay in priority fees: 0.001 SOL. */
const MAX_PRIORITY_LAMPORTS = 1_000_000n;
/** Most SOL an open may spend on fees and rent (an open with its stop locks ~0.007 SOL of rent). */
const MAX_OPEN_SOL_LAMPORTS = 20_000_000n;
const REQUEST_TIME_SKEW_S = 120;

const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const disc = (name: string) => createHash("sha256").update(`global:${snake(name)}`).digest().subarray(0, 8).toString("hex");
export const JUP_IX = {
  setTokenLedger: disc("setTokenLedger"),
  preSwap: disc("instantIncreasePositionPreSwap"),
  increase: disc("instantIncreasePosition"),
  createTpsl: disc("instantCreateTpsl"),
  decrease2: disc("instantDecreasePosition2"),
  /** Unnamed; follows the decrease when a long closes to USDC (the swap back). */
  postSwap: "8b8deec529d3ac13",
} as const;
const ALLOWED: Record<JupExpect["kind"], Set<string>> = {
  open: new Set([JUP_IX.setTokenLedger, JUP_IX.preSwap, JUP_IX.increase, JUP_IX.createTpsl]),
  close: new Set([JUP_IX.setTokenLedger, JUP_IX.decrease2, JUP_IX.postSwap]),
  stop: new Set([JUP_IX.createTpsl]),
};
const REQUIRED: Record<JupExpect["kind"], string[]> = {
  open: [JUP_IX.increase, JUP_IX.createTpsl],
  close: [JUP_IX.decrease2],
  stop: [JUP_IX.createTpsl],
};

export interface DecodedIx {
  program: string;
  accounts: string[];
  data: Uint8Array;
}
export interface DecodedTx {
  feePayer: string;
  signers: string[];
  instructions: DecodedIx[];
}
export type JupExpect =
  | { kind: "open"; owner: string; side: PerpSide; sizeUsd: number; collateralUsd: number; entryPrice: number; stopPrice: number; maxSlippageBps: number; usdcAta: string; nowSec: number }
  | { kind: "close"; owner: string; position: string; nowSec: number }
  | { kind: "stop"; owner: string; position: string; side: PerpSide; stopPrice: number; usdcAta: string; nowSec: number };

const u64 = (d: Uint8Array, o: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(o, true);
const i64 = (d: Uint8Array, o: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).getBigInt64(o, true);
const raw6 = (usd: number) => BigInt(Math.round(usd * 1e6));
const hex8 = (d: Uint8Array) => Buffer.from(d.subarray(0, 8)).toString("hex");

/**
 * The checks before signing, pure: everything that is wrong with `tx` for the action `e`, as
 * sentences; empty when it may be signed. Account positions follow the public IDL for
 * instantIncreasePosition and instantCreateTpsl (owner 2, receivingAccount 3, position 6);
 * instantDecreasePosition2 reorders its accounts, so its are checked by membership.
 */
export function checkJupiterTx(tx: DecodedTx, e: JupExpect): string[] {
  const bad: string[] = [];
  if (tx.feePayer !== e.owner) bad.push(`fee payer ${tx.feePayer} is not the perp wallet`);
  if (!tx.signers.includes(e.owner)) bad.push("the perp wallet is not a signer");
  const perps = tx.instructions.filter((ix) => ix.program === PERPS);
  for (const ix of tx.instructions) {
    if (!PROGRAMS.has(ix.program)) bad.push(`unexpected program ${ix.program}`);
    if (ix.program === "11111111111111111111111111111111") bad.push("a top-level System instruction (could move SOL)");
    if (ix.program === TOKEN) {
      const op = ix.data[0];
      if (op === 9) {
        if (ix.accounts[1] !== e.owner || ix.accounts[2] !== e.owner) bad.push("a token account close that pays someone else");
      } else if (op !== 17) bad.push(`token instruction ${op} (only CloseAccount and SyncNative are expected)`);
    }
    if (ix.program === ATA && (ix.accounts[0] !== e.owner || ix.accounts[2] !== e.owner)) bad.push("a token account created for someone else");
    if (ix.program === COMPUTE_BUDGET && ix.data[0] === 3) {
      const limitIx = tx.instructions.find((x) => x.program === COMPUTE_BUDGET && x.data[0] === 2);
      const limit = limitIx ? BigInt(new DataView(limitIx.data.buffer, limitIx.data.byteOffset).getUint32(1, true)) : 200_000n;
      if ((u64(ix.data, 1) * limit) / 1_000_000n > MAX_PRIORITY_LAMPORTS) bad.push("a priority fee over 0.001 SOL");
    }
  }
  for (const ix of perps) if (!ALLOWED[e.kind].has(hex8(ix.data))) bad.push(`perps instruction ${hex8(ix.data)} is not allowed for ${e.kind}`);
  for (const need of REQUIRED[e.kind]) if (!perps.some((ix) => hex8(ix.data) === need)) bad.push(`missing perps instruction ${need}`);
  const fresh = (d: Uint8Array, o: number) => Math.abs(Number(i64(d, o)) - e.nowSec) <= REQUEST_TIME_SKEW_S;

  const tpsl = perps.find((ix) => hex8(ix.data) === JUP_IX.createTpsl);
  if (e.kind === "open" || e.kind === "stop") {
    if (tpsl) {
      // collateralUsdDelta u64, sizeUsdDelta u64, triggerPrice u64, triggerAboveThreshold bool, entirePosition bool, counter u64, requestTime i64
      if (tpsl.accounts[2] !== e.owner) bad.push("the stop's owner is not the perp wallet");
      if (tpsl.accounts[3] !== e.usdcAta) bad.push("the stop pays out to an account that is not the perp wallet's USDC");
      const trigger = u64(tpsl.data, 24);
      const want = raw6(e.stopPrice);
      if (trigger > want + 1n || trigger + 1n < want) bad.push(`stop trigger ${Number(trigger) / 1e6} is not the planned ${e.stopPrice.toFixed(6)}`);
      if ((tpsl.data[32] === 1) !== (e.side === "short")) bad.push("the trigger order is a take-profit, not a stop");
      if (!fresh(tpsl.data, 42)) bad.push("the stop's request time is stale");
      if (e.kind === "stop" && tpsl.accounts[6] !== e.position) bad.push("the stop is for another position");
    }
  }
  if (e.kind === "open") {
    const inc = perps.find((ix) => hex8(ix.data) === JUP_IX.increase);
    if (inc) {
      // sizeUsdDelta u64, collateralTokenDelta Option<u64>, side u8 (1 long, 2 short), priceSlippage u64, requestTime i64
      if (inc.accounts[2] !== e.owner) bad.push("the position's owner is not the perp wallet");
      const size = u64(inc.data, 8);
      const some = inc.data[16] === 1;
      const o = some ? 25 : 17;
      const side = inc.data[o] === 1 ? "long" : inc.data[o] === 2 ? "short" : "none";
      const slip = Number(u64(inc.data, o + 1)) / 1e6;
      if (side !== e.side) bad.push(`side ${side} is not the planned ${e.side}`);
      const wantSize = raw6(e.sizeUsd);
      if (size > wantSize + wantSize / 100n || size + wantSize / 100n < wantSize) bad.push(`size $${Number(size) / 1e6} is more than 1% from the quote's $${e.sizeUsd.toFixed(2)}`);
      const bound = (e.maxSlippageBps + 5) / 10_000;
      if (e.side === "long" ? !(slip > 0 && slip <= e.entryPrice * (1 + bound)) : !(slip >= e.entryPrice * (1 - bound))) {
        bad.push(`price-slippage bound ${slip} is outside ${e.maxSlippageBps} bps of the quoted ${e.entryPrice}`);
      }
      if (!fresh(inc.data, o + 9)) bad.push("the open's request time is stale");
      const collateral = raw6(e.collateralUsd);
      if (e.side === "short") {
        const delta = some ? u64(inc.data, 17) : null;
        if (delta === null || delta > collateral + 1n || delta + 1n < collateral) bad.push("the short's collateral is not the planned amount");
      } else {
        const pre = perps.find((ix) => hex8(ix.data) === JUP_IX.preSwap);
        if (some) bad.push("a long's collateral should come from its swap");
        if (!pre) bad.push("a long's open has no collateral swap");
        else if (u64(pre.data, 8) > collateral + 1n || u64(pre.data, 8) + 1n < collateral) bad.push("the long's swap spends more or less than the planned collateral");
      }
    }
  }
  if (e.kind === "close") {
    const dec = perps.find((ix) => hex8(ix.data) === JUP_IX.decrease2);
    if (dec) {
      // collateralUsdDelta u64, sizeUsdDelta u64, priceSlippage u64, entirePosition Option<bool>, requestTime i64, counter u64
      if (!dec.accounts.includes(e.owner)) bad.push("the close does not name the perp wallet");
      if (!dec.accounts.includes(e.position)) bad.push("the close is for another position");
      if (!(dec.data[32] === 1 && dec.data[33] === 1)) bad.push("the close is not for the entire position");
      if (!(u64(dec.data, 24) > 0n)) bad.push("the close has no price-slippage bound");
      if (!fresh(dec.data, 34)) bad.push("the close's request time is stale");
    }
    const iDec = perps.findIndex((ix) => hex8(ix.data) === JUP_IX.decrease2);
    const iPost = perps.findIndex((ix) => hex8(ix.data) === JUP_IX.postSwap);
    if (iPost >= 0 && iPost < iDec) bad.push("the swap back runs before the close");
  }
  return bad;
}

export class PerpVenueRefusedError extends Error {}

export interface JupiterPerpsConfig {
  rpcUrl: string;
  executionEnabled: boolean;
  /** Execution off only: read and simulate as this funded address. */
  simulateAs: string | null;
  apiBase?: string;
  now?: () => number;
}

interface IncreaseResponse {
  positionPubkey: string | null;
  quote: Record<string, string | null>;
  requireKeeperSignature: boolean;
  serializedTxBase64: string | null;
}
interface DecreaseResponse {
  positionPubkey: string;
  quote: Record<string, string>;
  requireKeeperSignature: boolean;
  serializedTxBase64: string;
}
interface TpslResponse {
  requireKeeperSignature: boolean;
  serializedTxBase64: string;
}
interface ApiPosition {
  positionPubkey: string;
  marketMint: string;
  side: PerpSide;
  size: string;
  collateral: string;
  entryPrice: string;
  liquidationPrice: string;
  borrowFeesUsd: string;
  closeFeesUsd: string;
  pnlBeforeFeesUsd: string;
  createdTime: number;
  tpslRequests: { requestType: string; triggerPrice: string; positionRequestPubkey: string }[];
}
interface ApiTrade {
  positionPubkey: string;
  side: PerpSide;
  action: string;
  orderType: string;
  price: string;
  pnl: string;
  createdTime: number;
}

export class JupiterPerpsVenue implements PerpVenue {
  readonly kind = "jupiter" as const;
  private readonly rpc;
  private readonly base: string;
  private refused: string | null = null;

  constructor(private readonly cfg: JupiterPerpsConfig) {
    this.rpc = createSolanaRpc(cfg.rpcUrl);
    this.base = cfg.apiBase ?? JUPITER_PERPS_API;
  }

  /** Set once Jupiter refuses on location; the agent stands down and stays down. */
  refusedReason(): string | null {
    return this.refused;
  }

  private get simulating(): boolean {
    return !this.cfg.executionEnabled;
  }

  private now(): number {
    return (this.cfg.now ?? Date.now)();
  }

  private readOwner(owner: string): string {
    return this.simulating && this.cfg.simulateAs ? this.cfg.simulateAs : owner;
  }

  readsAs(owner: string): string {
    return this.readOwner(owner);
  }

  private async api<T>(path: string, body?: unknown): Promise<T> {
    if (this.refused) throw new PerpVenueRefusedError(this.refused);
    const res = await fetch(`${this.base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (res.status === 451 || (res.status === 403 && /region|location|countr|restrict/i.test(text))) {
      this.refused = `Jupiter refused this location (HTTP ${res.status}). The agent stops and does not route around it.`;
      throw new PerpVenueRefusedError(this.refused);
    }
    // A validation error means the API changed: stop on it, never retry with another body shape.
    if (!res.ok) throw new Error(`Jupiter ${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
    return JSON.parse(text) as T;
  }

  private async usdcAta(owner: string): Promise<string> {
    const enc = getAddressEncoder();
    const [pda] = await getProgramDerivedAddress({ programAddress: address(ATA), seeds: [enc.encode(address(owner)), enc.encode(address(TOKEN)), enc.encode(address(USDC))] });
    return pda;
  }

  async market(market: string): Promise<PerpMarketState> {
    const [pool, stats] = await Promise.all([
      this.api<Record<string, string>>(`/pool-info?mint=${SOL}`),
      this.api<{ price: string }>(`/market-stats?mint=${SOL}`),
    ]);
    return {
      market,
      price: Number(stats.price),
      borrowPctPerHour: { long: Number(pool.longBorrowRatePercent), short: Number(pool.shortBorrowRatePercent) },
      feePct: Number(pool.openFeePercent ?? PERP_FEE_PCT),
    };
  }

  async positions(owner: string, _market = "SOL-PERP"): Promise<PerpPositionState[]> {
    const res = await this.api<{ dataList?: ApiPosition[] }>(`/positions?walletAddress=${this.readOwner(owner)}`);
    return (res.dataList ?? [])
      .filter((p) => p.marketMint === SOL && Number(p.size) > 0)
      .map((p) => {
        const sl = p.tpslRequests.find((r) => r.requestType === "sl");
        // Collateral is net of the open fee; what a close returns is collateral + P&L − close fee − borrow (− impact).
        return {
          address: p.positionPubkey,
          side: p.side,
          sizeUsd: Number(p.size),
          collateralUsd: Number(p.collateral),
          entryPrice: Number(p.entryPrice),
          liquidationPrice: Number(p.liquidationPrice),
          borrowOwedUsd: Number(p.borrowFeesUsd),
          unrealizedPnlUsd: Number(p.pnlBeforeFeesUsd) - Number(p.closeFeesUsd) - Number(p.borrowFeesUsd),
          stop: sl ? { price: Number(sl.triggerPrice) / 1e6, id: sl.positionRequestPubkey } : null,
          openedAt: p.createdTime * 1000,
        };
      });
  }

  async balances(owner: string): Promise<PerpBalances> {
    const who = address(this.readOwner(owner));
    const [sol, accts] = await Promise.all([
      this.rpc.getBalance(who).send(),
      this.rpc.getTokenAccountsByOwner(who, { mint: address(USDC) }, { encoding: "jsonParsed" }).send(),
    ]);
    let usdc = 0n;
    for (const a of accts.value) usdc += BigInt((a.account.data as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info.tokenAmount.amount);
    return { usdc: Number(usdc) / 1e6, sol: Number(sol.value) / 1e9 };
  }

  /** The body the live /v1 validator accepts (2026-12-27): the older field names, not the published docs'. */
  private increaseBody(owner: string, req: PerpOpenRequest, withTx: boolean) {
    return {
      walletAddress: owner,
      marketMint: SOL,
      inputMint: USDC,
      collateralMint: req.side === "long" ? SOL : USDC,
      side: req.side,
      leverage: (Math.floor(req.leverage * 10) / 10).toString(),
      maxSlippageBps: String(req.maxSlippageBps),
      collateralTokenDelta: raw6(req.collateralUsd).toString(),
      includeSerializedTx: withTx,
      tpsl: [{ desiredMint: USDC, triggerPrice: raw6(req.stopPrice).toString(), requestType: "sl", entirePosition: true }],
    };
  }

  async quoteOpen(owner: string, req: PerpOpenRequest): Promise<PerpOpenQuote> {
    const [r, m] = await Promise.all([
      this.api<IncreaseResponse>("/positions/increase", this.increaseBody(this.readOwner(owner), req, false)),
      this.market(req.market),
    ]);
    const q = r.quote;
    return {
      side: req.side,
      entryPrice: Number(q.entryPriceUsd),
      liquidationPrice: Number(q.liquidationPriceUsd),
      sizeUsd: Number(q.positionSizeUsd),
      collateralUsd: Number(q.positionCollateralSizeUsd),
      feesUsd: Number(q.openFeeUsd) + Number(q.priceImpactFeeUsd),
      impactBps: Number(q.priceImpactFeeBps),
      borrowPctPerHour: m.borrowPctPerHour[req.side],
    };
  }

  async open(signer: PerpSigner, req: PerpOpenRequest, quote: PerpOpenQuote): Promise<PerpTxResult> {
    try {
      const owner = this.readOwner(signer.publicKey);
      const r = await this.api<IncreaseResponse>("/positions/increase", this.increaseBody(owner, req, true));
      if (!r.serializedTxBase64) return failed("Jupiter returned no open transaction.");
      const usdcAta = await this.usdcAta(owner);
      const expect: JupExpect = {
        kind: "open", owner, side: req.side, sizeUsd: quote.sizeUsd, collateralUsd: req.collateralUsd, entryPrice: quote.entryPrice,
        stopPrice: req.stopPrice, maxSlippageBps: req.maxSlippageBps, usdcAta, nowSec: Math.floor(this.now() / 1000),
      };
      const res = await this.checkSignSend(signer, r.serializedTxBase64, expect, r.requireKeeperSignature, "increase-position", (d) => {
        if (d.usdc + 1n < -raw6(req.collateralUsd) || d.usdc > -raw6(req.collateralUsd) + 1n) return `the simulation moved ${Number(-d.usdc) / 1e6} USDC, not the planned ${req.collateralUsd.toFixed(6)}`;
        if (d.sol < -MAX_OPEN_SOL_LAMPORTS) return `the simulation spent ${Number(-d.sol) / 1e9} SOL on fees and rent`;
        return null;
      });
      return r.positionPubkey ? { ...res, position: r.positionPubkey } : res;
    } catch (e) {
      return failed(e);
    }
  }

  async setStop(signer: PerpSigner, position: PerpPositionState, stopPrice: number): Promise<PerpTxResult> {
    try {
      const owner = this.readOwner(signer.publicKey);
      const r = await this.api<TpslResponse>("/tpsl", {
        owner,
        positionPubkey: position.address,
        tpsl: [{ desiredMint: USDC, triggerPrice: raw6(stopPrice).toString(), requestType: "sl", entirePosition: true, sizeUsdDelta: raw6(position.sizeUsd).toString() }],
      });
      const expect: JupExpect = { kind: "stop", owner, position: position.address, side: position.side, stopPrice, usdcAta: await this.usdcAta(owner), nowSec: Math.floor(this.now() / 1000) };
      // "create-tpsl" is the execute action for a stop placed on its own: not yet seen live (the open carries its stop).
      return await this.checkSignSend(signer, r.serializedTxBase64, expect, r.requireKeeperSignature, "create-tpsl", (d) =>
        d.usdc !== 0n ? "the simulation moved USDC for a stop order" : d.sol < -10_000_000n ? "the stop spends over 0.01 SOL" : null,
      );
    } catch (e) {
      return failed(e);
    }
  }

  async close(signer: PerpSigner, position: PerpPositionState, maxSlippageBps: number): Promise<PerpTxResult> {
    try {
      const owner = this.readOwner(signer.publicKey);
      const r = await this.api<DecreaseResponse>("/positions-gasless/decrease", {
        positionPubkey: position.address, desiredMint: USDC, entirePosition: true, maxSlippageBps: String(maxSlippageBps), sizeUsdDelta: "0", collateralUsdDelta: "0",
      });
      const expect: JupExpect = { kind: "close", owner, position: position.address, nowSec: Math.floor(this.now() / 1000) };
      const out = r.quote.transferTokenMint === USDC ? BigInt(r.quote.transferAmountToken ?? "0") : 0n;
      return await this.checkSignSend(signer, r.serializedTxBase64, expect, r.requireKeeperSignature, "decrease-position", (d) =>
        d.usdc * 100n < out * 99n ? `the simulation returned ${Number(d.usdc) / 1e6} USDC, under 99% of the quoted ${Number(out) / 1e6}` : null,
      );
    } catch (e) {
      return failed(e);
    }
  }

  async closedSince(owner: string, _market: string, since: number): Promise<PerpClosedPosition[]> {
    const res = await this.api<{ dataList?: ApiTrade[] }>(`/trades?walletAddress=${this.readOwner(owner)}&mint=${SOL}&action=Decrease&start=0&end=20`);
    return (res.dataList ?? [])
      .filter((t) => t.createdTime * 1000 >= since)
      .map((t) => ({
        address: t.positionPubkey,
        side: t.side,
        // Market is a close sent by someone (the agent's own closes included: the caller matches addresses).
        reason: t.orderType === "Liquidation" ? ("liquidated" as const) : t.orderType === "Market" ? ("closed_elsewhere" as const) : ("stop_out" as const),
        exitPrice: Number(t.price) || null,
        pnlUsd: Number.isFinite(Number(t.pnl)) ? Number(t.pnl) : null,
        closedAt: t.createdTime * 1000,
      }))
      .sort((a, b) => a.closedAt - b.closedAt);
  }

  async signatureStatus(signature: string): Promise<PerpSignatureStatus> {
    const { value } = await this.rpc.getSignatureStatuses([signature as Parameters<typeof this.rpc.getSignatureStatuses>[0][number]]).send();
    const s = value[0];
    if (!s) return "unknown";
    if (s.err) return "failed";
    return s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? "confirmed" : "pending";
  }

  /** Decode (lookup tables resolved), check, simulate and check the effects, then sign and send (execution on). */
  private async checkSignSend(
    signer: PerpSigner,
    b64: string,
    expect: JupExpect,
    keeper: boolean,
    action: string,
    effects: (d: { usdc: bigint; sol: bigint }) => string | null,
  ): Promise<PerpTxResult> {
    const bytes = getBase64Encoder().encode(b64);
    const tx = getTransactionDecoder().decode(bytes);
    const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    const message = await decompileTransactionMessageFetchingLookupTables(compiled, this.rpc);
    const instructions: DecodedIx[] = [];
    for (const ix of message.instructions) {
      const accounts: string[] = [];
      for (const a of ix.accounts ?? []) accounts.push(a.address);
      instructions.push({ program: ix.programAddress, accounts, data: new Uint8Array(ix.data ?? new Uint8Array()) });
    }
    const decoded: DecodedTx = {
      feePayer: compiled.staticAccounts[0] ?? "",
      signers: compiled.staticAccounts.slice(0, compiled.header.numSignerAccounts),
      instructions,
    };
    const problems = checkJupiterTx(decoded, expect);
    if (problems.length) return failed(`Refused to sign: ${problems.join("; ")}.`);

    // Sign only with the perp wallet's own key (a dry run that simulates as another address cannot).
    let wire = b64 as Base64EncodedWireTransaction;
    let signature: string | null = null;
    if (!(this.simulating && this.cfg.simulateAs)) {
      const k = await createKeyPairSignerFromPrivateKeyBytes(signer.secretKey);
      if (k.address !== signer.publicKey) throw new Error("perp signer key does not match its address");
      const signed = await partiallySignTransaction([k.keyPair], tx);
      wire = getBase64EncodedWireTransaction(signed);
      signature = getSignatureFromTransaction(signed);
    }

    const owner = address(expect.owner);
    const ata = address(expect.kind === "close" ? await this.usdcAta(expect.owner) : expect.usdcAta);
    const [preUsdc, preSol] = await Promise.all([
      this.rpc.getTokenAccountBalance(ata).send().then((r) => BigInt(r.value.amount)).catch(() => 0n),
      this.rpc.getBalance(owner).send().then((r) => r.value),
    ]);
    const sim = await this.rpc
      .simulateTransaction(wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { addresses: [ata, owner], encoding: "base64" } })
      .send();
    const v = sim.value;
    if (v.err) return failed(`Simulation failed: ${JSON.stringify(v.err, (_k, x) => (typeof x === "bigint" ? String(x) : x)).slice(0, 160)}`);
    const post = (v as { accounts?: readonly ({ lamports: bigint; data: readonly [string, string] } | null)[] | null }).accounts ?? [];
    const postUsdc = post[0]?.data ? tokenAmount(post[0].data[0]) : 0n;
    const postSol = post[1] ? BigInt(post[1].lamports) : preSol;
    const why = effects({ usdc: postUsdc - preUsdc, sol: postSol - preSol });
    if (why) return failed(`Refused to sign: ${why}.`);

    if (this.simulating) {
      return { status: "simulated", signatures: signature ? [signature] : [], settled: false, note: `EXECUTION_ENABLED=0: checked and simulated, not sent (${v.unitsConsumed ?? "?"} CU).` };
    }
    let txid: string;
    if (keeper) {
      txid = (await this.api<{ txid: string }>("/transaction/execute", { action, serializedTxBase64: wire })).txid;
    } else {
      await this.rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
      txid = signature!;
    }
    for (let i = 0; i < 30; i++) {
      const s = await this.signatureStatus(txid).catch(() => "unknown" as const);
      if (s === "failed") return { status: "failed", signatures: [txid], settled: false, note: "Failed on chain." };
      if (s === "confirmed") return { status: "submitted", signatures: [txid], settled: true, note: null };
      await new Promise((r) => setTimeout(r, 1000));
    }
    return { status: "submitted", signatures: [txid], settled: false, note: "Sent; not yet confirmed." };
  }
}

/** A token account's amount from its base64 data (bytes 64..72, u64 little-endian). */
function tokenAmount(b64: string): bigint {
  const d = Buffer.from(b64, "base64");
  return d.length >= 72 ? d.readBigUInt64LE(64) : 0n;
}

function failed(e: unknown): PerpTxResult {
  const note = e instanceof Error ? e.message : String(e);
  return { status: "failed", signatures: [], settled: false, note: note.slice(0, 300) };
}

