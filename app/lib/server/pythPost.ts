// Fresh Pyth prices for /swap and /perps. The app pool takes a price at most 15 s old, and no devnet Pyth
// account is that fresh on its own. So just before a transaction is sent, the browser asks this server to
// post the latest Hermes update into the shard-0 push accounts (@shade/shared/pythPost). A swap needs SOL's
// price, which its own refresh_price copies from there. A perps order needs SOL's, BTC's and ETH's, because
// which market it trades is hidden, and has no room to copy three: this server does (perpPrices.ts).
//
// The server only fetches (the Hermes key stays here) and pays the fee. The price is signed by Pyth
// and checked on chain, so the server is not a trust point for it. It gets no order data (rule 3):
// a request means only "post these now", and that a perps order is coming is public on chain anyway. Logs carry counts only, never the key or an account.
//
// Guards, so the fee payer can't be drained:
//   - skip when the push accounts (for perps, the pool's own prices) are already under FRESH_SECS old;
//   - concurrent requests share one post in flight;
//   - at most MAX_POSTS_PER_MIN posts in total, and MAX_REQUESTS_PER_ACCOUNT_PER_MIN requests per
//     signed-in account, per minute.
import { PYTH_RECEIVER_ID, decodePriceUpdateV2 } from "@shade/shared";
import { PERP_FEED_IDS, PYTH_SOL_USD_FEED_ID, pythPushAccount } from "@shade/shared/shadePool";
import { MockPythPoster, PythPostError, type PythPoster, SdkPythPoster } from "@shade/shared/pythPost";
import { createSolanaRpc } from "@solana/kit";
import { getConfig } from "./config";
import { SHADE_POOL } from "../shadePoolConfig";
import { HttpError } from "./http";
import { type PoolPrices, rpcPoolPrices } from "./perpPrices";

export const FRESH_SECS = 5;
export const MAX_POSTS_PER_MIN = 20;
/** A perps order asks twice: to size the order, and again once it is signed. */
export const MAX_REQUESTS_PER_ACCOUNT_PER_MIN = 12;
const MINUTE_MS = 60_000;

/** Which prices to post: SOL's, or every perps market's. */
export type PriceSet = "sol" | "perps";
export const PRICE_SETS: Record<PriceSet, readonly string[]> = { sol: [PYTH_SOL_USD_FEED_ID], perps: PERP_FEED_IDS };

export interface PricePostResult {
  /** The push accounts' publish time after this request (unix seconds): the oldest when there are several. */
  publishTime: number;
  /** False when the prices were fresh enough already, or another request's post was shared. */
  posted: boolean;
}

export interface PricePostDeps {
  posters: Record<PriceSet, PythPoster>;
  payerSecret: Uint8Array;
  /** The oldest current publish time among these feeds' push accounts, or null if one can't be read or decoded. */
  readPublishTime: (feedIds: readonly string[]) => Promise<number | null>;
  /** The pool a perps post also copies the prices into. Null: post only. */
  pool?: PoolPrices | null;
  /** Milliseconds. */
  now?: () => number;
}

export class PricePostService {
  private readonly inflight = new Map<PriceSet, Promise<PricePostResult>>();
  private readonly posts: number[] = [];
  private readonly requests = new Map<string, number[]>();

  constructor(private readonly deps: PricePostDeps) {}

  private now() {
    return (this.deps.now ?? Date.now)();
  }

  /** Drop timestamps older than a minute; return how many are left. */
  private recent(list: number[]): number {
    const cutoff = this.now() - MINUTE_MS;
    while (list.length && list[0]! <= cutoff) list.shift();
    return list.length;
  }

  /** A post in flight that covers `set`. The perps prices include SOL's. */
  private covering(set: PriceSet): Promise<PricePostResult> | undefined {
    return this.inflight.get(set) ?? this.inflight.get("perps");
  }

  async request(accountId: string, set: PriceSet = "sol"): Promise<PricePostResult> {
    const mine = this.requests.get(accountId) ?? [];
    if (this.recent(mine) >= MAX_REQUESTS_PER_ACCOUNT_PER_MIN) throw new HttpError(429, "rate_limited", "Too many price requests; wait a few seconds.");
    mine.push(this.now());
    this.requests.set(accountId, mine);
    this.prune();

    // Checked without awaiting first, so no two requests can both see "nothing in flight" and post.
    const first = this.covering(set);
    if (first) return this.join(first);
    // What a perps order is checked against is the pool's own copy, so that is what has to be fresh.
    const pool = set === "perps" ? (this.deps.pool ?? null) : null;
    const current = pool ? await pool.publishTime() : await this.deps.readPublishTime(PRICE_SETS[set]);
    if (this.isFresh(current)) return { publishTime: current, posted: false };
    const since = this.covering(set);
    if (since) return this.join(since); // another request started a post while we read
    if (this.recent(this.posts) >= MAX_POSTS_PER_MIN) throw new HttpError(429, "rate_limited", "Prices are being posted too often; try again in a minute.");

    this.posts.push(this.now());
    const post = this.post(set, pool);
    this.inflight.set(set, post);
    try {
      return await post;
    } finally {
      this.inflight.delete(set);
    }
  }

  /** Wait for the post in flight and report its result as not ours. */
  private async join(p: Promise<PricePostResult>): Promise<PricePostResult> {
    return { ...(await p), posted: false };
  }

  private isFresh(t: number | null): t is number {
    return t !== null && this.now() / 1000 - t < FRESH_SECS;
  }

  private async post(set: PriceSet, pool: PoolPrices | null): Promise<PricePostResult> {
    try {
      // Someone else may have posted these already, for another pool or a moment ago.
      const there = pool && (await this.deps.readPublishTime(PRICE_SETS[set]));
      const r = this.isFresh(there) ? { publishTime: there } : await this.deps.posters[set].post(this.deps.payerSecret);
      await pool?.refresh(this.deps.payerSecret);
      console.info(`[pyth] posted a price (${this.posts.length} in the last minute)`);
      return { publishTime: r.publishTime, posted: true };
    } catch (e) {
      console.warn(`[pyth] post failed (${(e as Error).name})`);
      if (e instanceof PythPostError) throw new HttpError(502, "unavailable", e.message);
      throw new HttpError(502, "unavailable", "Couldn't post a fresh price.");
    }
  }

  /** Forget accounts with no request in the last minute, so the map can't grow without bound. */
  private prune() {
    if (this.requests.size < 1000) return;
    for (const [k, v] of this.requests) if (this.recent(v) === 0) this.requests.delete(k);
  }
}

/** The push accounts' oldest publish time, with the same checks refresh_price makes (owner, feed, verified). */
export function rpcPublishTimeReader(rpcUrl: string): PricePostDeps["readPublishTime"] {
  const rpc = createSolanaRpc(rpcUrl);
  return async (feedIds) => {
    try {
      const { value } = await rpc.getMultipleAccounts(await Promise.all(feedIds.map(pythPushAccount)), { encoding: "base64", commitment: "confirmed" }).send();
      const times = value.map((v, i) => (v && String(v.owner) === PYTH_RECEIVER_ID ? decodePriceUpdateV2(Buffer.from(v.data[0], "base64"), feedIds[i]!, 6).publishTime : null));
      return times.includes(null) ? null : Math.min(...(times as number[]));
    } catch {
      return null; // unreadable: post anyway, the caps still apply
    }
  };
}

const g = globalThis as unknown as { __shadePricePost?: PricePostService | null };

/** The service for this deployment, or null when posting is off (the route answers 503). */
export function getPricePost(): PricePostService | null {
  // `instanceof` fails for one built before this module was reloaded: in dev it would go on running the old code.
  if (g.__shadePricePost === null || g.__shadePricePost instanceof PricePostService) return g.__shadePricePost;
  const { pyth } = getConfig();
  const live = (set: PriceSet) => new SdkPythPoster({ rpcUrl: pyth.rpcUrl, hermesUrl: pyth.hermesUrl, apiKey: pyth.apiKey, feedId: [...PRICE_SETS[set]] });
  if (pyth.mode === "live" && pyth.posterSecret) {
    g.__shadePricePost = new PricePostService({
      posters: { sol: live("sol"), perps: live("perps") },
      payerSecret: pyth.posterSecret,
      readPublishTime: rpcPublishTimeReader(pyth.rpcUrl),
      pool: SHADE_POOL && rpcPoolPrices(SHADE_POOL, pyth.rpcUrl),
    });
  } else if (pyth.mode === "mock") {
    let last: number | null = null;
    const mock = new MockPythPoster(undefined, (t) => (last = t));
    g.__shadePricePost = new PricePostService({
      posters: { sol: mock, perps: mock },
      payerSecret: new Uint8Array(64),
      readPublishTime: async () => last,
    });
  } else {
    g.__shadePricePost = null;
  }
  return g.__shadePricePost;
}

/** Tests only. */
export function setPricePostForTests(s: PricePostService | null | undefined): void {
  g.__shadePricePost = s;
}
