// Post a fresh Pyth price on chain: fetch the signed SOL/USD update from Hermes and write it into the
// shard-0 push account (PYTH_SOL_USD_PUSH_ACCOUNT), so the shade_pool's `refresh_price` can copy a
// price young enough for a swap. Same steps as `pushPythPrice()` in solana/pool/tests/shade_pool.ts:
// two transactions (write + verify the Wormhole VAA, then update the push feed). The VAA account is
// closed afterwards, so a post costs only fees (about 0.00003 SOL).
//
// SERVER AND ENCLAVE ONLY. Never import this from browser code: it loads the Pyth receiver SDK,
// which brings @solana/web3.js 1.x, Anchor 0.29 and jito-ts. The browser imports shadePool.ts.
//
// The price is signed by Pyth's publishers and checked by Wormhole on chain, so whoever posts is not
// a trust point for the price: only a fee payer.
//
// Never put the Hermes key in an error message or a log line.
import { createRequire } from "node:module";
import { PYTH_SOL_USD_FEED_ID, PYTH_SOL_USD_PUSH_ACCOUNT } from "./shadePool";

export interface PythPostResult {
  /** The account the update was written to (the push account); the first feed's when there are several. */
  account: string;
  /** Every feed's account, in the poster's feed order. */
  accounts: string[];
  /** The posted update's publish time (unix seconds), as Hermes reported it: the oldest when there are several. */
  publishTime: number;
  /** The transactions' signatures (empty for the mock). */
  signatures: string[];
}

/** Posts a fresh price, paid by `payerSecret`: a 32-byte ed25519 seed (the enclave's derived keys) or a 64-byte Solana secret key. */
export interface PythPoster {
  readonly kind: "sdk" | "mock";
  post(payerSecret: Uint8Array): Promise<PythPostResult>;
}

export class PythPostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PythPostError";
  }
}

export interface HermesUpdate {
  /** Base64 accumulator update data, as the receiver SDK takes it. */
  data: string[];
  publishTime: number;
}

/**
 * The latest signed update for `feedId` (one, or several in one update) from Hermes. Pyth's hosted Hermes needs `apiKey` as a
 * Bearer token since the Pyth Core upgrade (2026-08-26).
 */
export async function fetchHermesUpdate(
  hermesUrl: string,
  apiKey: string | null,
  feedId: string | string[] = PYTH_SOL_USD_FEED_ID,
  fetchFn: typeof fetch = fetch,
): Promise<HermesUpdate> {
  const ids = [feedId].flat().map((f) => f.replace(/^0x/, ""));
  const url = `${hermesUrl.replace(/\/$/, "")}/v2/updates/price/latest?${ids.map((id) => `ids[]=0x${id}`).join("&")}&encoding=base64&parsed=true`;
  let res: Response;
  try {
    res = await fetchFn(url, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new PythPostError(`Hermes unreachable (${(e as Error).name})`);
  }
  if (res.status === 401 || res.status === 403) throw new PythPostError(`Hermes refused the request (${res.status}): check PYTH_API_KEY`);
  if (!res.ok) throw new PythPostError(`Hermes answered ${res.status}`);
  const body = (await res.json()) as { binary?: { data?: unknown }; parsed?: { id?: string; price?: { publish_time?: number } }[] };
  const data = body.binary?.data;
  if (!Array.isArray(data) || data.length === 0 || !data.every((d) => typeof d === "string")) throw new PythPostError("Hermes returned no update data");
  const times = ids.map((id) => body.parsed?.find((p) => p.id?.replace(/^0x/, "") === id)?.price?.publish_time);
  if (!times.every((t) => typeof t === "number")) throw new PythPostError("Hermes returned no publish time for the feed");
  return { data: data as string[], publishTime: Math.min(...times) };
}

// The receiver SDK loads through its CommonJS build: its ESM build imports jito-ts by extensionless
// paths, which Node's ESM loader refuses (same as the devnet suite).
type Receiver = typeof import("@pythnetwork/pyth-solana-receiver");
type Web3 = typeof import("@solana/web3.js");
type Anchor = typeof import("@coral-xyz/anchor");
let sdk: { receiver: Receiver; web3: Web3; anchor: Anchor } | null = null;
function loadSdk() {
  if (!sdk) {
    const req = createRequire(import.meta.url);
    sdk = {
      receiver: req("@pythnetwork/pyth-solana-receiver") as Receiver,
      web3: req("@solana/web3.js") as Web3,
      anchor: req("@coral-xyz/anchor") as Anchor,
    };
  }
  return sdk;
}

export interface SdkPythPosterOptions {
  rpcUrl: string;
  hermesUrl: string;
  apiKey: string | null;
  /** Default SOL/USD. Several are posted from one Hermes update. */
  feedId?: string | string[];
  /** Priority fee in micro-lamports per CU. Default 1, as the suite. */
  computeUnitPriceMicroLamports?: number;
}

/**
 * A web3.js Keypair from either key form in this repo: the enclave derives 32-byte ed25519 seeds
 * (keys.ts), while CLI keypair files and PYTH_POSTER_SECRET hold 64-byte secret keys.
 */
export function payerKeypair(web3: Pick<Web3, "Keypair">, secret: Uint8Array): InstanceType<Web3["Keypair"]> {
  if (secret.length === 32) return web3.Keypair.fromSeed(secret);
  if (secret.length === 64) return web3.Keypair.fromSecretKey(secret);
  throw new PythPostError(`the payer key must be 32 or 64 bytes (got ${secret.length})`);
}

/** The real poster: Hermes, then the receiver SDK's two transactions. */
export class SdkPythPoster implements PythPoster {
  readonly kind = "sdk" as const;

  constructor(private readonly opts: SdkPythPosterOptions) {}

  async post(payerSecret: Uint8Array): Promise<PythPostResult> {
    const feedIds = [this.opts.feedId ?? PYTH_SOL_USD_FEED_ID].flat().map((f) => f.replace(/^0x/, ""));
    const update = await fetchHermesUpdate(this.opts.hermesUrl, this.opts.apiKey, feedIds);
    const { receiver, web3, anchor } = loadSdk();
    const connection = new web3.Connection(this.opts.rpcUrl, "confirmed");
    const wallet = new anchor.Wallet(payerKeypair(web3, payerSecret));
    const pyth = new receiver.PythSolanaReceiver({ connection, wallet });
    const accounts = feedIds.map((f) => pyth.getPriceFeedAccountAddress(0, Buffer.from(f, "hex")).toBase58());
    // The pool refreshes from this address; if the SDK ever derives another, posting there is useless.
    if (feedIds.some((f, i) => f === PYTH_SOL_USD_FEED_ID && accounts[i] !== PYTH_SOL_USD_PUSH_ACCOUNT)) throw new PythPostError("the receiver SDK derived an unexpected push account");
    const builder = pyth.newTransactionBuilder({ closeUpdateAccounts: true });
    await builder.addUpdatePriceFeed(update.data, 0);
    const txs = await builder.buildVersionedTransactions({ computeUnitPriceMicroLamports: this.opts.computeUnitPriceMicroLamports ?? 1 });
    let signatures: string[];
    try {
      signatures = await pyth.provider.sendAll(txs, { commitment: "confirmed" });
    } catch (e) {
      // web3.js errors can carry logs, never keys; keep it short anyway.
      throw new PythPostError(`posting the price failed: ${(e as Error).message.slice(0, 160)}`);
    }
    return { account: accounts[0]!, accounts, publishTime: update.publishTime, signatures };
  }
}

/** For tests and development (CLAUDE.md rule 5): records each payer, writes nothing. */
export class MockPythPoster implements PythPoster {
  readonly kind = "mock" as const;
  readonly calls: Uint8Array[] = [];
  /** Set to make the next posts fail. */
  failWith: string | null = null;

  constructor(
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
    private readonly onPost?: (publishTime: number) => void,
  ) {}

  async post(payerSecret: Uint8Array): Promise<PythPostResult> {
    this.calls.push(payerSecret);
    if (this.failWith) throw new PythPostError(this.failWith);
    const publishTime = this.now();
    this.onPost?.(publishTime);
    return { account: PYTH_SOL_USD_PUSH_ACCOUNT, accounts: [PYTH_SOL_USD_PUSH_ACCOUNT], publishTime, signatures: [] };
  }
}
