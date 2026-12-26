// Fresh Pyth prices for /swap. The app pool takes a price at most 15 s old, and no devnet Pyth account
// is that fresh on its own. So just before a swap is sent, the browser asks this server to post the
// latest Hermes update into the shard-0 push account (@shade/shared/pythPost), and its swap's
// refresh_price copies it from there.
//
// The server only fetches (the Hermes key stays here) and pays the fee. The price is signed by Pyth
// and checked on chain, so the server is not a trust point for it. It gets no order data (rule 3):
// a request means only "post now". Logs carry counts only, never the key or an account.
//
// Guards, so the fee payer can't be drained:
//   - skip when the push account is already under FRESH_SECS old;
//   - concurrent requests share one post in flight;
//   - at most MAX_POSTS_PER_MIN posts in total, and MAX_REQUESTS_PER_ACCOUNT_PER_MIN requests per
//     signed-in account, per minute.
import { PYTH_RECEIVER_ID, decodePriceUpdateV2 } from "@shade/shared";
import { PYTH_SOL_USD_FEED_ID, PYTH_SOL_USD_PUSH_ACCOUNT } from "@shade/shared/shadePool";
import { MockPythPoster, PythPostError, type PythPoster, SdkPythPoster } from "@shade/shared/pythPost";
import { address, createSolanaRpc } from "@solana/kit";
import { getConfig } from "./config";
import { HttpError } from "./http";

export const FRESH_SECS = 5;
export const MAX_POSTS_PER_MIN = 20;
export const MAX_REQUESTS_PER_ACCOUNT_PER_MIN = 6;
const MINUTE_MS = 60_000;

export interface PricePostResult {
  account: string;
  /** The push account's publish time after this request (unix seconds). */
  publishTime: number;
  /** False when the account was fresh enough already, or another request's post was shared. */
  posted: boolean;
}

export interface PricePostDeps {
  poster: PythPoster;
  payerSecret: Uint8Array;
  /** The push account's current publish time, or null if it can't be read or decoded. */
  readPublishTime: () => Promise<number | null>;
  /** Milliseconds. */
  now?: () => number;
}

export class PricePostService {
  private inflight: Promise<PricePostResult> | null = null;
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

  async request(accountId: string): Promise<PricePostResult> {
    const mine = this.requests.get(accountId) ?? [];
    if (this.recent(mine) >= MAX_REQUESTS_PER_ACCOUNT_PER_MIN) throw new HttpError(429, "rate_limited", "Too many price requests; wait a few seconds.");
    mine.push(this.now());
    this.requests.set(accountId, mine);
    this.prune();

    // Checked without awaiting first, so no two requests can both see "nothing in flight" and post.
    if (this.inflight) return this.join(this.inflight);
    const current = await this.deps.readPublishTime();
    if (current !== null && this.now() / 1000 - current < FRESH_SECS) return { account: PYTH_SOL_USD_PUSH_ACCOUNT, publishTime: current, posted: false };
    if (this.inflight) return this.join(this.inflight); // another request started a post while we read
    if (this.recent(this.posts) >= MAX_POSTS_PER_MIN) throw new HttpError(429, "rate_limited", "Prices are being posted too often; try again in a minute.");

    this.posts.push(this.now());
    this.inflight = this.post();
    try {
      return await this.inflight;
    } finally {
      this.inflight = null;
    }
  }

  /** Wait for the post in flight and report its result as not ours. */
  private async join(p: Promise<PricePostResult>): Promise<PricePostResult> {
    return { ...(await p), posted: false };
  }

  private async post(): Promise<PricePostResult> {
    try {
      const r = await this.deps.poster.post(this.deps.payerSecret);
      console.info(`[pyth] posted a price (${this.posts.length} in the last minute)`);
      return { account: r.account, publishTime: r.publishTime, posted: true };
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

/** The push account's publish time, with the same checks refresh_price makes (owner, feed, verified). */
export function rpcPublishTimeReader(rpcUrl: string): () => Promise<number | null> {
  const rpc = createSolanaRpc(rpcUrl);
  return async () => {
    try {
      const { value } = await rpc.getAccountInfo(address(PYTH_SOL_USD_PUSH_ACCOUNT), { encoding: "base64", commitment: "confirmed" }).send();
      if (!value || String(value.owner) !== PYTH_RECEIVER_ID) return null;
      return decodePriceUpdateV2(Buffer.from(value.data[0], "base64"), PYTH_SOL_USD_FEED_ID, 6).publishTime;
    } catch {
      return null; // unreadable: post anyway, the caps still apply
    }
  };
}

const g = globalThis as unknown as { __shadePricePost?: PricePostService | null };

/** The service for this deployment, or null when posting is off (the route answers 503). */
export function getPricePost(): PricePostService | null {
  if (g.__shadePricePost !== undefined) return g.__shadePricePost;
  const { pyth } = getConfig();
  if (pyth.mode === "live" && pyth.posterSecret) {
    g.__shadePricePost = new PricePostService({
      poster: new SdkPythPoster({ rpcUrl: pyth.rpcUrl, hermesUrl: pyth.hermesUrl, apiKey: pyth.apiKey }),
      payerSecret: pyth.posterSecret,
      readPublishTime: rpcPublishTimeReader(pyth.rpcUrl),
    });
  } else if (pyth.mode === "mock") {
    let last: number | null = null;
    g.__shadePricePost = new PricePostService({
      poster: new MockPythPoster(undefined, (t) => (last = t)),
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
