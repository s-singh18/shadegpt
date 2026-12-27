// USD prices for the LP path, from Pyth: what an LP pool's tokens are worth, and the cross-check
// that refuses an open when the pool's price strays from the oracle's (lp_oracle_divergence).
// Two implementations (CLAUDE.md rule 5):
//
//   PythUsdOracle  reads Pyth's sponsored shard-0 `PriceUpdateV2` push accounts over RPC first
//                  (PYTH_USD_FEEDS: no key needed, and they cover SOL and JLP), and asks Hermes for
//                  any symbol the accounts could not give fresh. Hermes on Pyth's own hosts needs
//                  PYTH_API_KEY, and a key may not be entitled to every feed: it is the fallback.
//   MockUsdOracle  a price function, for tests and LP_VENUE=mock (it follows the mock pool).
//
// A price older than maxAgeSecs, or on the wrong feed, or partially verified, is left out: a
// missing symbol means "no fresh price", never a guess. No user data leaves: the requests name
// only public feed ids and accounts.
import { PYTH_RECEIVER_ID, PYTH_USD_FEEDS, PriceUpdateError, decodePriceUpdateV2, priceIsFresh } from "@shade/shared";
import { hermesNeedsKey } from "../config";
import { fetchJson } from "./http";
import type { ReadOwnedAccounts } from "./priceSource";

export interface UsdQuote {
  /** USD per whole token. */
  price: number;
  /** When Pyth's publishers produced it, unix seconds. */
  publishTime: number;
  source: "pyth-account" | "hermes" | "mock";
}

export interface UsdOracle {
  readonly kind: "pyth" | "mock";
  /** Fresh USD prices for the symbols it can price. A symbol left out has none (unknown feed, stale, or unreachable). */
  usd(symbols: string[]): Promise<Record<string, UsdQuote>>;
}

/** The symbols' prices as plain numbers, the shape usdFor and oracleDeviationPct take. */
export function usdPrices(q: Record<string, UsdQuote>): Record<string, number> {
  return Object.fromEntries(Object.entries(q).map(([k, v]) => [k, v.price]));
}

type Http = <T>(url: string, init?: Parameters<typeof fetchJson>[1]) => Promise<T>;

export interface PythUsdOracleOptions {
  read: ReadOwnedAccounts;
  hermesUrl: string;
  /** Bearer token for Pyth's own Hermes hosts; null skips Hermes on those hosts. */
  apiKey: string | null;
  /** Older than this is stale. Default 60 s. */
  maxAgeSecs?: number;
  /** Reads are shared for this long, so every strategy in a tick sees one price. Default 10 s. */
  cacheMs?: number;
  http?: Http;
  /** Unix ms. */
  now?: () => number;
}

/** USD has 8 decimals here: plenty for a cross-check, and well inside u64 for any token price. */
const USD_DECIMALS = 8;

export class PythUsdOracle implements UsdOracle {
  readonly kind = "pyth" as const;
  private cache = new Map<string, { at: number; quote: UsdQuote | null }>();

  constructor(private readonly opts: PythUsdOracleOptions) {}

  private get now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private fresh(publishTime: number): boolean {
    return priceIsFresh(Math.floor(this.now / 1000), publishTime, this.opts.maxAgeSecs ?? 60);
  }

  async usd(symbols: string[]): Promise<Record<string, UsdQuote>> {
    const out: Record<string, UsdQuote> = {};
    const want = [...new Set(symbols)].filter((s) => PYTH_USD_FEEDS[s]);
    const todo: string[] = [];
    for (const s of want) {
      const hit = this.cache.get(s);
      if (hit && this.now - hit.at < (this.opts.cacheMs ?? 10_000)) {
        if (hit.quote) out[s] = hit.quote;
      } else todo.push(s);
    }
    if (!todo.length) return out;

    const got = await this.fromAccounts(todo).catch(() => ({}) as Record<string, UsdQuote>);
    for (const s of todo.filter((x) => !got[x])) {
      const h = await this.fromHermes(s).catch(() => null);
      if (h) got[s] = h;
    }
    for (const s of todo) {
      this.cache.set(s, { at: this.now, quote: got[s] ?? null });
      if (got[s]) out[s] = got[s];
    }
    return out;
  }

  private async fromAccounts(symbols: string[]): Promise<Record<string, UsdQuote>> {
    const infos = await this.opts.read(symbols.map((s) => PYTH_USD_FEEDS[s]!.pushAccount));
    const out: Record<string, UsdQuote> = {};
    infos.forEach((info, i) => {
      const s = symbols[i]!;
      if (!info || info.owner !== PYTH_RECEIVER_ID) return;
      try {
        const o = decodePriceUpdateV2(info.data, PYTH_USD_FEEDS[s]!.feedId, USD_DECIMALS);
        if (this.fresh(o.publishTime)) out[s] = { price: Number(o.price) / 10 ** USD_DECIMALS, publishTime: o.publishTime, source: "pyth-account" };
      } catch (e) {
        if (!(e instanceof PriceUpdateError)) throw e;
      }
    });
    return out;
  }

  /** One feed per request: Hermes refuses the whole request when the key lacks any one feed. */
  private async fromHermes(symbol: string): Promise<UsdQuote | null> {
    const { hermesUrl, apiKey } = this.opts;
    if (!apiKey && hermesNeedsKey(hermesUrl)) return null;
    const id = PYTH_USD_FEEDS[symbol]!.feedId;
    const url = `${hermesUrl.replace(/\/$/, "")}/v2/updates/price/latest?${new URLSearchParams({ "ids[]": id, parsed: "true", encoding: "base64" })}`;
    const http = this.opts.http ?? fetchJson;
    const j = await http<{ parsed?: { id: string; price: { price: string; expo: number; publish_time: number } }[] }>(url, {
      headers: { Accept: "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      timeoutMs: 8000,
    });
    const p = j.parsed?.find((x) => x.id.replace(/^0x/, "") === id);
    if (!p) return null;
    const price = Number(p.price.price) * 10 ** p.price.expo;
    if (!(price > 0) || !this.fresh(p.price.publish_time)) return null;
    return { price, publishTime: p.price.publish_time, source: "hermes" };
  }
}

/** A price function (sync or async): symbols it returns no positive number for have no price. */
export class MockUsdOracle implements UsdOracle {
  readonly kind = "mock" as const;
  constructor(
    private readonly prices: () => Record<string, number | undefined> | Promise<Record<string, number | undefined>>,
    private readonly now: () => number = Date.now,
  ) {}

  async usd(symbols: string[]): Promise<Record<string, UsdQuote>> {
    const p = await this.prices();
    const out: Record<string, UsdQuote> = {};
    for (const s of symbols) {
      const v = p[s];
      if (v !== undefined && v > 0) out[s] = { price: v, publishTime: Math.floor(this.now() / 1000), source: "mock" };
    }
    return out;
  }
}
