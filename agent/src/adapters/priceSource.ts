// Price source for the shade_pool keeper: the agent's half of the program's price seam
// (`price_source` and `refresh_price` in solana/pool/programs/shade_pool/src/lib.rs). Two
// implementations (CLAUDE.md rule 5):
//
//   PythPullPriceSource  reads candidate Pyth `PriceUpdateV2` accounts over RPC and picks the
//                        freshest one `refresh_price` would accept: owned by the Pyth receiver,
//                        fully verified, on the pinned feed, and fresh by `publish_time`. The keeper
//                        passes `account` to `refresh_price`. The checks mirror the program's
//                        (@shade/shared pythPull.ts), so a refusal costs an RPC read, not a
//                        transaction fee.
//   MockPriceSource      a settable price with no account behind it. For development and tests,
//                        and for the localnet `set_price` stub path.
//
// Not wired into the tick loop yet: M4's ConfidentialSwapExecutor and keeper are its consumers.
import { type OraclePrice, PYTH_RECEIVER_ID, PriceUpdateError, decodePriceUpdateV2, priceIsFresh } from "@shade/shared";
import { address, createSolanaRpc } from "@solana/kit";

export interface PoolPrice extends OraclePrice {
  /** The `PriceUpdateV2` account to pass to `refresh_price`. null for the mock: nothing on chain. */
  account: string | null;
}

export interface PoolPriceSource {
  readonly kind: "pyth-pull" | "mock";
  /** The freshest acceptable price. Throws `PriceSourceError` if there is none, never a guess. */
  latest(): Promise<PoolPrice>;
}

export class PriceSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PriceSourceError";
  }
}

/** Raw account data and owner for each address, null where the account doesn't exist. */
export type ReadOwnedAccounts = (addresses: string[]) => Promise<({ owner: string; data: Uint8Array } | null)[]>;

export function rpcOwnedAccountReader(rpcUrl: string): ReadOwnedAccounts {
  const rpc = createSolanaRpc(rpcUrl);
  return async (addresses) => {
    const { value } = await rpc.getMultipleAccounts(addresses.map((a) => address(a)), { encoding: "base64", commitment: "confirmed" }).send();
    return value.map((v) => (v ? { owner: String(v.owner), data: Buffer.from(v.data[0], "base64") } : null));
  };
}

export interface PythPullOptions {
  /** The pool's pinned feed id (hex), e.g. PYTH_FEEDS.SOL. */
  feedId: string;
  quoteDecimals: number;
  /**
   * Candidate update accounts. Third-party keepers rewrite some `PriceUpdateV2` accounts in place
   * every few seconds (solana/pool/README.md, oracle landscape), so a short list of known ones is
   * enough. Scanning the receiver's 700k+ accounts per tick is not.
   */
  accounts: string[];
  /** Match the pool's `max_price_age_secs`. */
  maxAgeSecs: number;
  /**
   * Seconds of headroom under `maxAgeSecs`: an update just inside the limit now may be just
   * outside it by the time the transaction lands. Default 5.
   */
  marginSecs?: number;
  read: ReadOwnedAccounts;
  /** Unix seconds. Defaults to the wall clock. */
  now?: () => number;
}

export class PythPullPriceSource implements PoolPriceSource {
  readonly kind = "pyth-pull" as const;

  constructor(private readonly opts: PythPullOptions) {
    if (opts.accounts.length === 0) throw new PriceSourceError("no Pyth update accounts configured");
  }

  async latest(): Promise<PoolPrice> {
    const { feedId, quoteDecimals, accounts, maxAgeSecs, read } = this.opts;
    const now = (this.opts.now ?? (() => Math.floor(Date.now() / 1000)))();
    const limit = Math.max(0, maxAgeSecs - (this.opts.marginSecs ?? 5));
    const infos = await read(accounts);

    let best: PoolPrice | null = null;
    const refused: Record<string, number> = {};
    const refuse = (why: string) => {
      refused[why] = (refused[why] ?? 0) + 1;
    };
    infos.forEach((info, i) => {
      if (!info) return refuse("missing");
      if (info.owner !== PYTH_RECEIVER_ID) return refuse("BadFeed");
      let o: OraclePrice;
      try {
        o = decodePriceUpdateV2(info.data, feedId, quoteDecimals);
      } catch (e) {
        if (e instanceof PriceUpdateError) return refuse(e.code);
        throw e;
      }
      if (!priceIsFresh(now, o.publishTime, limit)) return refuse("StalePrice");
      if (!best || o.publishTime > best.publishTime) best = { ...o, account: accounts[i]! };
    });
    if (best) return best;
    // Counts only, no account data: the reasons are enough to act on.
    const why = Object.entries(refused)
      .map(([k, n]) => `${k}×${n}`)
      .join(", ");
    throw new PriceSourceError(`no fresh Pyth update among ${accounts.length} account(s): ${why}`);
  }
}

/** A settable price, published "now" unless told otherwise. */
export class MockPriceSource implements PoolPriceSource {
  readonly kind = "mock" as const;
  private current: OraclePrice;

  constructor(
    price: bigint,
    confBps = 0,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    if (price <= 0n) throw new PriceSourceError("a mock price must be positive");
    this.current = { price, confBps, postedSlot: 0n, publishTime: now() };
  }

  /** Move the price. `publishTime` lets a test hand out a stale one. */
  set(price: bigint, confBps = this.current.confBps, publishTime = this.now()): void {
    if (price <= 0n) throw new PriceSourceError("a mock price must be positive");
    this.current = { price, confBps, postedSlot: 0n, publishTime };
  }

  async latest(): Promise<PoolPrice> {
    return { ...this.current, account: null };
  }
}
