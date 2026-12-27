// What Agent chat may know about the user's own agents. Runs only inside the enclave.
//
// The trading loop already fetches every strategy each tick (sealed blobs, the same ones the app
// holds). WorkSnapshot keeps the latest list so chat can read it without a second fetch, which
// would also move the app's delta cursor under the loop.
//
// Who gets the context: the server could seal a chat request naming any account, since the enclave
// key is public. So the context is only added when the request's reply key equals the receipt key
// inside one of that account's own sealed strategies (put there by the user's browser). A request
// the server forged carries a key the server can open, matches nothing, and gets no context; one
// that copies the user's real key gets a reply only the user's browser can open.
//
// Balances and prices: read from the loop's own market adapter, only after the strategies matched
// (so a forged request can't make the enclave read anyone's balance), with a short cache and a
// timeout. A failed read leaves them out and says so; the strategies still go in.
//
// The context goes to the model only over NEAR AI's end-to-end encrypted path (chat.ts). It is
// never logged; callers log counts only.
import { ASSETS, type Amounts, type StrategyPayload, type WorkResponse, type WorkStrategy, aad, open, openSym, portfolioValueUsd } from "@shade/shared";
import type { Market } from "./adapters/market";
import { StrategyPayload as StrategyPayloadSchema } from "@shade/shared";
import type { AppClient } from "./appClient";
import type { EnclaveKeys } from "./enclave/keys";
import { StrategyState } from "./state";

/** Strategies described per reply, newest first. */
export const CHAT_CONTEXT_MAX_STRATEGIES = 8;
/** Characters per strategy description. */
export const CHAT_CONTEXT_MAX_CHARS_EACH = 2500;
/** Characters for the whole context block. */
export const CHAT_CONTEXT_MAX_CHARS = 12_000;
/** How long a chat's balance or price read may take before it is left out. */
export const CHAT_MARKET_TIMEOUT_MS = 5_000;
/** Reads younger than this are reused, so a quick back-and-forth doesn't hit the RPC each turn. */
export const CHAT_MARKET_CACHE_MS = 15_000;

/** The strategies of the loop's last work fetch, by account. */
export class WorkSnapshot {
  private byAccount = new Map<string, WorkStrategy[]>();

  /** Wraps the loop's app client so every work fetch also updates the snapshot. */
  wrap(app: AppClient): AppClient {
    return {
      getWork: async () => {
        const w = await app.getWork();
        this.update(w);
        return w;
      },
      postResults: (b) => app.postResults(b),
    };
  }

  update(w: Pick<WorkResponse, "strategies">): void {
    const next = new Map<string, WorkStrategy[]>();
    for (const s of w.strategies) {
      const list = next.get(s.accountId);
      if (list) list.push(s);
      else next.set(s.accountId, [s]);
    }
    this.byAccount = next;
  }

  strategiesFor(accountId: string): WorkStrategy[] {
    return this.byAccount.get(accountId) ?? [];
  }
}

export interface ChatContext {
  /** Text for the system prompt. Never logged. */
  text: string;
  /** How many strategies it describes. Safe to log and to show the user. */
  strategies: number;
}

export type ChatContextSource = (accountId: string, replyPubKey: string) => Promise<ChatContext | null>;

/** The account's balances and current prices, or why they're missing. */
export type MarketReading = { balances: Amounts; prices: Amounts; source: Market["balanceSource"]; at: number } | { error: string };

interface OpenedStrategy {
  payload: StrategyPayload;
  status: WorkStrategy["status"];
  state: StrategyState | null;
}

/**
 * Opens the account's strategies whose receipt key is the request's reply key and describes them.
 * Null when none match (or the account has none), so the reply says it can't see them.
 */
export function buildChatContext(
  keys: EnclaveKeys,
  strategies: readonly WorkStrategy[],
  accountId: string,
  replyPubKey: string,
  market: MarketReading | null = null,
): ChatContext | null {
  const mine: OpenedStrategy[] = [];
  for (const ws of strategies) {
    if (ws.accountId !== accountId) continue;
    let payload: StrategyPayload;
    try {
      payload = open(keys.encSecret, ws.envelope, aad.strategy(ws.id, ws.accountId), StrategyPayloadSchema);
    } catch {
      continue; // sealed to an old enclave key: the loop can't read it either
    }
    if (payload.strategyId !== ws.id || payload.accountId !== ws.accountId) continue;
    if (payload.receiptPubKey !== replyPubKey) continue;
    let state: StrategyState | null = null;
    if (ws.stateEnvelope) {
      try {
        state = openSym(keys.stateKey, ws.stateEnvelope, aad.state(ws.id), StrategyState);
      } catch {
        state = null; // context is advisory: describe the strategy without its state
      }
    }
    mine.push({ payload, status: ws.status, state });
  }
  if (!mine.length) return null;
  mine.sort((a, b) => b.payload.createdAt - a.payload.createdAt);
  const shown = mine.slice(0, CHAT_CONTEXT_MAX_STRATEGIES);
  const parts: string[] = [];
  let used = 0;
  for (const s of shown) {
    const d = describe(s);
    if (used + d.length > CHAT_CONTEXT_MAX_CHARS) break;
    parts.push(d);
    used += d.length;
  }
  const more = mine.length - parts.length;
  const text = [
    `The user's own agents, read inside the enclave just now (${parts.length} shown${more > 0 ? `, ${more} more not shown` : ""}).`,
    "Positions and trades are the agent's own record and can lag the chain by a tick.",
    marketLine(market),
    ...parts,
  ].join("\n");
  return { text, strategies: parts.length };
}

/** One strategy as compact JSON. Times become ISO strings so the model can read them. */
function describe({ payload: p, status, state: s }: OpenedStrategy): string {
  const kind = p.lp ? "lp" : p.perp ? "perp" : "swap";
  const obj: Record<string, unknown> = {
    name: p.name,
    kind,
    status: s?.pausedReason ? `paused by the agent (${s.pausedReason})` : status,
    thesis: p.thesis,
    levers: p.levers,
    ...(p.lp ? { lp: p.lp } : {}),
    ...(p.perp ? { perp: p.perp } : {}),
    ...(p.model ? { model: p.model } : {}),
    createdAt: p.createdAt,
  };
  if (s) {
    obj.record = {
      lastEvalAt: s.lastEvalAt,
      lastTradeAt: s.lastTradeAt,
      lifetimeTrades: s.lifetimeTrades,
      tradesToday: s.tradesDay ? { day: s.tradesDay, count: s.tradesToday } : undefined,
      positions: s.positions,
      recentTrades: s.trades.slice(-5),
      recentOutcomes: s.outcomes.slice(-3),
      agentNotes: s.notes.slice(-3),
      holdsInARow: s.consecutiveHolds,
      ...(s.lp ? { lp: s.lp } : {}),
      ...(s.perp ? { perp: s.perp } : {}),
    };
  } else {
    obj.record = "no evaluations yet";
  }
  const json = JSON.stringify(obj, isoTimes);
  return json.length > CHAT_CONTEXT_MAX_CHARS_EACH ? `${json.slice(0, CHAT_CONTEXT_MAX_CHARS_EACH - 1)}…` : json;
}

function isoTimes(key: string, value: unknown): unknown {
  if (typeof value === "number" && value > 1e12 && value < 1e14 && (key === "at" || /At$/.test(key))) {
    return new Date(value).toISOString().slice(0, 16).replace("T", " ") + "Z";
  }
  return value;
}

const SOURCE_NOTE: Record<Market["balanceSource"], string> = {
  mock: "SAMPLE balances from the mock market in development, not real funds; say so if you mention them",
  "ledger-private": "read from the private Shade pool ledger inside the enclave",
  confidential: "read from NEAR Intents confidential balances",
  "intents-public": "read from the account's public NEAR Intents balance",
  "testnet-public": "read from the account's public testnet balance (test tokens)",
  "vault-public": "read from the account's public on-chain vault",
};

/** One line about the account's balances and prices, shared by all its agents. */
export function marketLine(m: MarketReading | null): string {
  if (!m) return "Balances and live prices are not included.";
  if ("error" in m) return `Balances and live prices could not be read just now (${m.error}); don't guess them.`;
  const fmt = (n: number) => (Math.abs(n) >= 100 ? n.toFixed(2) : Number(n.toPrecision(6)).toString());
  const held = ASSETS.filter((a) => m.balances[a] > 0).map((a) => `${a} ${fmt(m.balances[a])}`);
  const px = ASSETS.filter((a) => a !== "USDC" && m.prices[a] > 0).map((a) => `${a} $${fmt(m.prices[a])}`);
  const at = new Date(m.at).toISOString().slice(0, 16).replace("T", " ") + "Z";
  return [
    `Account balances (shared by all the agents below; ${SOURCE_NOTE[m.source]}), at ${at}: ${held.length ? held.join(", ") : "nothing held"};`,
    `worth about $${portfolioValueUsd(m.balances, m.prices).toFixed(2)} at current prices.`,
    `Current prices: ${px.join(", ") || "unavailable"}.`,
    "LP and perp positions are not in these balances; see each agent's record.",
  ].join(" ");
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timed out")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error("read failed"));
      },
    );
  });
}

/**
 * Reads balances and prices for chat with a short cache. Errors become a fixed reason: adapter
 * messages can carry RPC URLs, and this text goes to the model.
 */
export function marketReader(market: Market, now: () => number = Date.now, timeoutMs = CHAT_MARKET_TIMEOUT_MS) {
  let prices: { at: number; v: Amounts } | null = null;
  const balances = new Map<string, { at: number; v: Amounts }>();
  return async (accountId: string): Promise<MarketReading> => {
    const t = now();
    try {
      const [b, p] = await Promise.all([
        (async () => {
          const hit = balances.get(accountId);
          if (hit && t - hit.at < CHAT_MARKET_CACHE_MS) return hit.v;
          const v = await withTimeout(market.balances(accountId), timeoutMs);
          if (balances.size > 1000) balances.clear();
          balances.set(accountId, { at: t, v });
          return v;
        })(),
        (async () => {
          if (prices && t - prices.at < CHAT_MARKET_CACHE_MS) return prices.v;
          const v = await withTimeout(market.prices(), timeoutMs);
          prices = { at: t, v };
          return v;
        })(),
      ]);
      return { balances: b, prices: p, source: market.balanceSource, at: t };
    } catch (e) {
      const err = e as Error;
      if (err.message === "timed out") return { error: "the read timed out" };
      if (err.name === "BalanceUnreadableError") return { error: "the private balance isn't readable by the agent yet" };
      return { error: "the read failed" };
    }
  };
}

/** The source chat.ts calls per request: the snapshot, the enclave keys and, if given, the market. */
export function snapshotContextSource(keys: EnclaveKeys, snapshot: WorkSnapshot, market: Market | null = null): ChatContextSource {
  const read = market ? marketReader(market) : null;
  return async (accountId, replyPubKey) => {
    const strategies = snapshot.strategiesFor(accountId);
    // Match first: no balance read for a request whose key isn't in the account's strategies.
    if (!buildChatContext(keys, strategies, accountId, replyPubKey)) return null;
    return buildChatContext(keys, strategies, accountId, replyPubKey, read ? await read(accountId) : null);
  };
}

