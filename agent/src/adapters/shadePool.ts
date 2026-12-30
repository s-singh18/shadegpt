// shade_pool (solana/pool, Arcium): the agent trades a user's *private* balance as the ledger's
// capped delegate, and optionally keeps the pool's epochs settling. MARKET=shadepool.
//
//   ShadePoolMarket           balances: the agent's copy of the ledger opening, decrypted in the
//                             enclave with solanaLedgerX25519For(account) and checked against the
//                             public commitment (balanceSource "ledger-private"). Prices: the
//                             freshest Pyth update the pool would accept. Quotes: the pool's own
//                             ask/bid math (@shade/shared/shadePool), so a quote is what the circuit
//                             will fill.
//   ConfidentialSwapExecutor  after the guardrails pass (unchanged, they reject and never clamp):
//                             re-price, refuse if the fill got worse than the approved quote,
//                             refuse what the chain or the circuit would refuse (not the delegate,
//                             over the owner's caps, short balance), then send refresh_price + swap
//                             signed by solanaDelegateFor(account). Behind EXECUTION_ENABLED.
//                             On devnet no Pyth account is fresh enough on its own, so it first
//                             posts a fresh Hermes update (`poster`, paid by the delegate), then
//                             re-prices from it.
//   reservePosition           the owner's reserve shares (earning the fee, not tradable) and what
//                             they're worth. Reported apart from `balances()`: the guardrails and
//                             the model size trades off custody, which is all a swap can spend.
//   PoolKeeper                settles a due epoch (and the pool's first one) each tick, then claims
//                             the computation rent back. Settle is permissionless: a convenience,
//                             not a trust point. POOL_KEEPER=1.
//
// Every chain read and write goes through `ShadePoolVenue`: RpcShadePoolVenue on a cluster,
// MockShadePoolVenue (./shadePoolMock.ts) in tests and development (CLAUDE.md rule 5).
//
// What the pool does NOT protect against: it has no on-chain minimum out. The executor checks the
// fill against the approved quote just before sending, but the price can still move in the
// seconds before the transaction lands. Keep the pool's max_price_age_secs short (5–15 s).
import { type Amounts, type Asset, POOL_PRICE_SOURCE, type TradeProposal, accountDiscriminator, fromUnits, priceImpactBps, sha256Hex, toBaseUnits, zeroAmounts } from "@shade/shared";
import {
  HUB_FLAG,
  type EncryptedLpOrder,
  type EncryptedOrder,
  type PoolState,
  perpBookAddress,
  type ShadePoolConfig,
  POOL_PRICE_SOURCE_OFFSET,
  claimComputationRentIx,
  computationAddress,
  decodeMxeX25519,
  decodePool,
  encryptOrder,
  fillPrice,
  isCurvePool,
  mxeAddress,
  poolAddress,
  quoteSwap,
  randomComputationOffset,
  refreshPriceIx,
  lpValue,
  valueOfShares,
  settleEpochIx,
  x25519PublicKey,
} from "@shade/shared/shadePool";
import { type PrivateAccount, accountStamp, openAgentCopy, orderIxs, readPrivateAccounts } from "@shade/shared/privateAccount";
import { type PerpBookState, decodePerpBook, perpComputeLimitIx, perpHolds, settlePerpEpochIx } from "@shade/shared/shadePerps";
import {
  type Instruction,
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import type { PythPoster } from "@shade/shared/pythPost";
import type { ExecutionResult, Executor } from "./execution";
import { BalanceUnreadableError, chunks, MAX_ACCOUNTS_PER_RPC, type Market, type Quote, QUOTE_TTL_MS, type QuoteRequest } from "./market";
import type { PoolPriceSource } from "./priceSource";

const SECONDS_PER_DAY = 86_400;
/** How long the executor waits for a swap's MPC callback before reporting it as queued. */
const FINALIZE_TIMEOUT_MS = 90_000;

// ---- the venue seam -----------------------------------------------------------------------------

export interface PoolView {
  address: string;
  state: PoolState;
  /** The reserve token accounts' balances (public). */
  reserves: { base: bigint; quote: bigint };
  /** The pool's perps book, null on a pool without perps. */
  perps: PerpBookState | null;
}

/** What perps need from the reserve, at the price a quote uses. */
const holdsAt = (view: PoolView, price: bigint) => perpHolds(view.perps, view.reserves, { ...view.state, price });
/** What all the pool's shares are worth at its stored price, net of what perp traders are owed. */
export const lpValueOf = (view: PoolView): bigint => lpValue(view.reserves, view.state.price, view.state.baseScale, holdsAt(view, view.state.price));

export interface ShadePoolVenue {
  readonly cfg: ShadePoolConfig;
  /** The pool and its reserves, or null if the pool doesn't exist. */
  pool(): Promise<PoolView | null>;
  /** The owner's private account in this pool: its ledger, or the hub's balances once the pool is on the hub. */
  ledger(owner: string): Promise<PrivateAccount | null>;
  /** Many owners' accounts, in order, in as few RPC calls as fit. Optional: else one ledger() each. */
  ledgerMany?(owners: string[]): Promise<(PrivateAccount | null)[]>;
  /** The MXE's x25519 key. Throws while keygen hasn't finished. */
  mxeKey(): Promise<Uint8Array>;
  slot(): Promise<bigint>;
  /**
   * Queue an encrypted order on `owner`'s ledger, signed and paid by `signerSecret` (the delegate),
   * after refreshing the pool's price from `priceAccount` in the same transaction when given.
   */
  queueSwap(p: { signerSecret: Uint8Array; owner: string; order: EncryptedOrder; priceAccount: string | null }): Promise<{ signature: string; offset: bigint }>;
  /**
   * Queue a sealed liquidity move (custody ↔ reserve) on `owner`'s ledger, the same way. The agent
   * doesn't call this yet: automated liquidity needs the owner's `can_provide` and its own
   * guardrails first (ROADMAP: agent automated LP).
   */
  queueProvide(p: { signerSecret: Uint8Array; owner: string; order: EncryptedLpOrder; priceAccount: string | null }): Promise<{ signature: string; offset: bigint }>;
  /** Queue settle_epoch (or, if swaps are in flight, close the epoch: no computation then). `pool` defaults to the configured pool. */
  settle(signerSecret: Uint8Array, pool?: string): Promise<{ signature: string; offset: bigint | null }>;
  /** Curve pools the program owns (anyone creates them), for the keeper to settle. Optional. */
  curvePools?(): Promise<PoolView[]>;
  /** Claim a finished computation's rent back to its payer. False if it isn't finished yet. */
  claimRent(signerSecret: Uint8Array, offset: bigint): Promise<boolean>;
}

export class RpcShadePoolVenue implements ShadePoolVenue {
  protected readonly rpc;
  private mxe: Uint8Array | null = null;
  private poolAddr: string | null = null;

  constructor(
    readonly cfg: ShadePoolConfig,
    rpcUrl: string,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    this.rpc = createSolanaRpc(rpcUrl);
  }

  protected async account(a: string): Promise<Uint8Array | null> {
    const { value } = await this.rpc.getAccountInfo(address(a), { encoding: "base64", commitment: "confirmed" }).send();
    return value ? Buffer.from(value.data[0], "base64") : null;
  }

  private async accounts(addrs: string[]): Promise<(Uint8Array | null)[]> {
    const out: (Uint8Array | null)[] = [];
    for (const group of chunks(addrs, MAX_ACCOUNTS_PER_RPC)) {
      const { value } = await this.rpc.getMultipleAccounts(group.map((a) => address(a)), { encoding: "base64", commitment: "confirmed" }).send();
      for (const v of value) out.push(v ? Buffer.from(v.data[0], "base64") : null);
    }
    return out;
  }

  private async address(): Promise<string> {
    this.poolAddr ??= await poolAddress(this.cfg.programId, this.cfg.baseMint, this.cfg.quoteMint);
    return this.poolAddr;
  }

  async pool(): Promise<PoolView | null> {
    const addr = await this.address();
    const data = await this.account(addr);
    if (!data) return null;
    const state = decodePool(data);
    const { value } = await this.rpc.getMultipleAccounts([address(state.reserveBase), address(state.reserveQuote), await perpBookAddress(this.cfg.programId, addr)], { encoding: "base64", commitment: "confirmed" }).send();
    // An SPL token account's amount is the u64 at offset 64.
    const amount = (v: (typeof value)[number]) => (v ? Buffer.from(v.data[0], "base64").readBigUInt64LE(64) : 0n);
    return { address: addr, state, reserves: { base: amount(value[0]!), quote: amount(value[1]!) }, perps: value[2] ? decodePerpBook(Buffer.from(value[2].data[0], "base64")) : null };
  }

  async ledger(owner: string): Promise<PrivateAccount | null> {
    return (await this.ledgerMany([owner]))[0] ?? null;
  }

  async ledgerMany(owners: string[]): Promise<(PrivateAccount | null)[]> {
    const pool = await this.address();
    const data = await this.account(pool);
    if (!data) return owners.map(() => null);
    return readPrivateAccounts(this.cfg.programId, { address: pool, state: decodePool(data) }, owners, (a) => this.accounts(a));
  }

  async mxeKey(): Promise<Uint8Array> {
    if (this.mxe) return this.mxe;
    const data = await this.account(await mxeAddress(this.cfg.programId));
    const key = data ? decodeMxeX25519(data) : null;
    if (!key) throw new Error("the pool's MXE key isn't ready yet");
    this.mxe = key;
    return key;
  }

  async slot(): Promise<bigint> {
    return BigInt(await this.rpc.getSlot({ commitment: "confirmed" }).send());
  }

  /** Sign as `secret` (also the fee payer), send, and wait for confirmation. Throws on failure. */
  protected async send(secret: Uint8Array, ixs: Instruction[]): Promise<string> {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(secret);
    const { value: blockhash } = await this.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
    );
    const tx = await signTransactionMessageWithSigners(message);
    const signature = getSignatureFromTransaction(tx);
    await this.rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }).send();
    for (let i = 0; i < 40; i++) {
      const { value } = await this.rpc.getSignatureStatuses([signature]).send();
      const s = value[0];
      if (s?.err) throw new Error(`transaction ${signature} failed on chain`);
      if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return signature;
      await this.sleep(1000);
    }
    return signature; // sent, not yet confirmed: the caller polls the ledger anyway
  }

  async queueSwap(p: { signerSecret: Uint8Array; owner: string; order: EncryptedOrder; priceAccount: string | null }) {
    return this.queueOrder("swap", p);
  }

  async queueProvide(p: { signerSecret: Uint8Array; owner: string; order: EncryptedLpOrder; priceAccount: string | null }) {
    return this.queueOrder("provide", p);
  }

  private async queueOrder(kind: "swap" | "provide", p: { signerSecret: Uint8Array; owner: string; order: EncryptedOrder | EncryptedLpOrder; priceAccount: string | null }) {
    const [view, account] = await Promise.all([this.pool(), this.ledger(p.owner)]);
    if (!view) throw new Error("the pool doesn't exist");
    if (!account) throw new Error("the owner has no private balance");
    const signer = await createKeyPairSignerFromPrivateKeyBytes(p.signerSecret);
    const offset = randomComputationOffset();
    const { reserveBase, reserveQuote } = view.state;
    const ixs: Instruction[] = [];
    if (p.priceAccount) ixs.push(refreshPriceIx({ programId: this.cfg.programId, pool: view.address, priceUpdate: p.priceAccount, reserveBase, reserveQuote }));
    ixs.push(...(await orderIxs({ cfg: this.cfg, kind, payer: signer.address, pool: view, account, offset, order: p.order })));
    return { signature: await this.send(p.signerSecret, ixs), offset };
  }

  async settle(signerSecret: Uint8Array, at?: string) {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(signerSecret);
    const pool = at ?? (await this.address());
    const offset = randomComputationOffset();
    // A pool with perps reveals its book at every settle, and refuses the plain one.
    const perps = (await this.account(await perpBookAddress(this.cfg.programId, pool))) !== null;
    const signature = await this.send(signerSecret, [...(perps ? [perpComputeLimitIx()] : []), await (perps ? settlePerpEpochIx : settleEpochIx)({ cfg: this.cfg, payer: signer.address, pool, offset })]);
    // A settle that only closed the epoch queued nothing, so there's no computation to claim.
    const queued = (await this.account(await computationAddress(this.cfg.clusterOffset, offset))) !== null;
    return { signature, offset: queued ? offset : null };
  }

  async curvePools(): Promise<PoolView[]> {
    const disc = getBase58Decoder().decode(accountDiscriminator("Pool"));
    // On the hub or not, a curve pool's price source differs by a flag.
    const read = (source: number) =>
      this.rpc
        .getProgramAccounts(address(this.cfg.programId), {
          encoding: "base64",
          commitment: "confirmed",
          filters: [
            { memcmp: { offset: 0n, bytes: disc as never, encoding: "base58" } },
            { memcmp: { offset: BigInt(POOL_PRICE_SOURCE_OFFSET), bytes: getBase58Decoder().decode(Uint8Array.of(source)) as never, encoding: "base58" } },
          ],
        })
        .send();
    const found = (await Promise.all([read(POOL_PRICE_SOURCE.curve), read(POOL_PRICE_SOURCE.curve | HUB_FLAG)])).flat();
    const pools = found.map((a) => ({ address: String(a.pubkey), state: decodePool(Buffer.from(a.account.data[0], "base64")) })).filter((p) => isCurvePool(p.state));
    const out: PoolView[] = [];
    for (const group of chunks(pools, MAX_ACCOUNTS_PER_RPC / 2)) {
      const { value } = await this.rpc
        .getMultipleAccounts(
          group.flatMap((p) => [address(p.state.reserveBase), address(p.state.reserveQuote)]),
          { encoding: "base64", commitment: "confirmed" },
        )
        .send();
      const amount = (v: (typeof value)[number]) => (v ? Buffer.from(v.data[0], "base64").readBigUInt64LE(64) : 0n);
      group.forEach((p, i) => out.push({ ...p, reserves: { base: amount(value[2 * i]!), quote: amount(value[2 * i + 1]!) }, perps: null }));
    }
    return out;
  }

  async claimRent(signerSecret: Uint8Array, offset: bigint): Promise<boolean> {
    const comp = await this.account(await computationAddress(this.cfg.clusterOffset, offset));
    if (!comp) return true; // already claimed, or never created
    const signer = await createKeyPairSignerFromPrivateKeyBytes(signerSecret);
    try {
      await this.send(signerSecret, [await claimComputationRentIx({ payer: signer.address, clusterOffset: this.cfg.clusterOffset, offset })]);
      return true;
    } catch {
      return false; // not finalized yet: try again next time
    }
  }
}

// ---- assets -------------------------------------------------------------------------------------

/** The pool's base trades as SOL and its quote as USDC: their ASSET_INFO decimals must match the mints'. */
const BASE_ASSET: Asset = "SOL";
const QUOTE_ASSET: Asset = "USDC";

function checkPair(fromAsset: Asset, toAsset: Asset): boolean {
  return (fromAsset === QUOTE_ASSET && toAsset === BASE_ASSET) || (fromAsset === BASE_ASSET && toAsset === QUOTE_ASSET);
}

function checkDecimals(s: PoolState) {
  if (s.baseScale !== 1_000_000_000n || s.quoteDecimals !== 6) throw new Error("the pool's mints don't have SOL's and USDC's decimals");
}

/** The opening the agent can read (its own copy), or null if the owner hasn't named this enclave's key. */
export const readAgentBalance = openAgentCopy;

export const AGENT_COPY_PENDING =
  "Can't read your private balance yet: the agent's copy is sealed to it by your next swap after you name the agent. Make one on the Swap page; holding until then.";

/**
 * The owner's private balance holds funds but doesn't name this enclave's key: never named, named
 * another key, or revoked. A revoke leaves the agent's last sealed copy readable, so without this
 * check the agent would keep proposing trades the executor can only refuse after the user approves.
 */
export const NO_AGENT_ACCESS =
  "This agent doesn't have access to your private balance. Grant it access in the account drawer; holding until then.";

const bytesEqual = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Whether the owner's ledger names the holder of this x25519 secret as its delegate right now. */
export const namesAgent = (ledger: PrivateAccount, ledgerSecret: Uint8Array) => !!ledger.delegate && bytesEqual(ledger.delegateX25519, x25519PublicKey(ledgerSecret));

// ---- market -------------------------------------------------------------------------------------

export class ShadePoolMarket implements Market {
  readonly balanceSource = "ledger-private" as const;

  constructor(
    private readonly venue: ShadePoolVenue,
    private readonly price: PoolPriceSource,
    private readonly ledgerKeyFor: (accountId: string) => Uint8Array,
  ) {}

  async balances(accountId: string): Promise<Amounts> {
    return this.balanceOf(accountId, await this.venue.ledger(accountId));
  }

  /** Every owner's ledger in one batched read (when the venue has one); each decrypted here. */
  async balancesMany(accountIds: string[]): Promise<Map<string, Amounts | Error>> {
    const ids = [...new Set(accountIds)];
    const ledgers = this.venue.ledgerMany ? await this.venue.ledgerMany(ids) : await Promise.all(ids.map((id) => this.venue.ledger(id)));
    const out = new Map<string, Amounts | Error>();
    for (const [i, id] of ids.entries()) {
      try {
        out.set(id, await this.balanceOf(id, ledgers[i] ?? null));
      } catch (e) {
        out.set(id, e instanceof Error ? e : new Error(String(e)));
      }
    }
    return out;
  }

  private async balanceOf(accountId: string, ledger: PrivateAccount | null): Promise<Amounts> {
    const out = zeroAmounts();
    if (!ledger || ledger.exited) return out;
    const secret = this.ledgerKeyFor(accountId);
    // Nothing shielded yet: an empty balance, whoever is named.
    if (!ledger.funded) return out;
    // Funded, but this enclave's key isn't the one named (never named, another key, or revoked).
    // Checked before decrypting: a revoked agent can still open the copy it was last sealed.
    if (!namesAgent(ledger, secret)) throw new BalanceUnreadableError(NO_AGENT_ACCESS);
    const bal = readAgentBalance(ledger, secret, await this.venue.mxeKey());
    // Named, but the agent's copy is still sealed to the owner's key: set_delegate only stores the
    // key, and the program re-seals the copy at the ledger's next MPC step. Say so rather than
    // report an empty balance the model would act on.
    if (!bal) throw new BalanceUnreadableError(AGENT_COPY_PENDING);
    out[BASE_ASSET] = fromUnits(bal.base.toString(), 9);
    out[QUOTE_ASSET] = fromUnits(bal.quote.toString(), 6);
    return out;
  }

  /**
   * The owner's reserve position: shares and their value in USDC at the pool's stored price (the
   * mid, as the program values the reserve). Not tradable: it has to move back to custody first.
   * null when the agent can't read the ledger or the pool doesn't exist.
   */
  async reservePosition(accountId: string): Promise<{ shares: bigint; valueUsdc: number; poolShare: number } | null> {
    const [ledger, view] = await Promise.all([this.venue.ledger(accountId), this.venue.pool()]);
    if (!ledger || ledger.exited || !view) return null;
    const bal = readAgentBalance(ledger, this.ledgerKeyFor(accountId), await this.venue.mxeKey());
    if (!bal) return null;
    const s = view.state;
    const value = valueOfShares(bal.shares, s.totalShares, lpValueOf(view));
    return { shares: bal.shares, valueUsdc: fromUnits(value.toString(), 6), poolShare: s.totalShares > 0n ? Number(bal.shares) / Number(s.totalShares) : 0 };
  }

  async prices(): Promise<Amounts> {
    const fresh = await this.price.latest();
    const px = zeroAmounts();
    // The pool prices SOL in USDC from the SOL/USD feed, so USDC is taken as $1 (README: smaller points).
    px[QUOTE_ASSET] = 1;
    px[BASE_ASSET] = Number(fresh.price) / 1e6;
    return px;
  }

  async quote(req: QuoteRequest): Promise<Quote> {
    if (!checkPair(req.fromAsset, req.toAsset)) throw new Error(`shade_pool trades SOL/USDC only (got ${req.fromAsset}→${req.toAsset})`);
    const view = await this.venue.pool();
    if (!view) throw new Error("the shade_pool pool doesn't exist yet");
    if (view.state.exitMode) throw new Error("the pool is in exit mode");
    checkDecimals(view.state);
    const fresh = await this.price.latest();
    // An estimate: an off-chain (Hermes) price counts here even though no swap can refresh from it.
    // The executor re-prices from a freshly posted on-chain update and refuses below the minimum.
    const p = fillPrice(view.state, { ...fresh, account: fresh.account ?? "off-chain" });
    const buyBase = req.fromAsset === QUOTE_ASSET;
    const amountIn = BigInt(toBaseUnits(req.fromAsset, req.amountIn));
    const q = quoteSwap({ ...view.state, price: p.price, confBps: p.confBps }, view.reserves, buyBase, amountIn, holdsAt(view, p.price));
    if (!q) throw new Error("the pool would refuse this order (its output rounds to zero, or the reserve can't pay it)");
    const minOut = (q.amountOut * BigInt(10_000 - req.slippageBps)) / 10_000n;
    const usd = Number(p.price) / 1e6;
    const inUsd = buyBase ? req.amountIn : req.amountIn * usd;
    const outHuman = fromUnits(q.amountOut.toString(), buyBase ? 9 : 6);
    const outUsd = buyBase ? outHuman * usd : outHuman;
    const raw = { pool: view.address, buyBase, amountIn: amountIn.toString(), out: q.amountOut.toString(), ask: q.ask.toString(), bid: q.bid.toString(), at: Date.now() };
    return {
      provider: "shade-pool",
      fromAsset: req.fromAsset,
      toAsset: req.toAsset,
      amountIn: amountIn.toString(),
      amountOut: q.amountOut.toString(),
      minAmountOut: minOut.toString(),
      amountInUsd: inUsd,
      amountOutUsd: outUsd,
      slippageToleranceBps: req.slippageBps,
      priceImpactBps: priceImpactBps(inUsd, outUsd),
      expiresAt: Date.now() + QUOTE_TTL_MS,
      quoteHash: sha256Hex(JSON.stringify(raw)),
      depositAddress: null,
    };
  }
}

// ---- executor -----------------------------------------------------------------------------------

const fail = (note: string, intentHash: string | null = null, reason?: string): ExecutionResult => ({ status: "failed", intentHash, settled: false, note, ...(reason ? { reason } : {}) });

export class ConfidentialSwapExecutor implements Executor {
  constructor(
    private readonly venue: ShadePoolVenue,
    private readonly price: PoolPriceSource,
    private readonly ledgerKeyFor: (accountId: string) => { secretKey: Uint8Array; publicKey: Uint8Array },
    private readonly opts: {
      executionEnabled: boolean;
      /**
       * Posts a fresh Pyth price before each live swap, paid by the delegate key. null where a
       * fresh enough account exists without it (or on the mock).
       */
      poster?: PythPoster | null;
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
      finalizeTimeoutMs?: number;
    },
  ) {}

  async execute({ accountId, agentKey, proposal, quote: checked }: Parameters<Executor["execute"]>[0]): Promise<ExecutionResult> {
    try {
      return await this.run(accountId, agentKey, proposal, checked);
    } catch (e) {
      return fail((e as Error).message.slice(0, 200));
    }
  }

  private async run(accountId: string, agentKey: { secretKey: Uint8Array; publicKey: string }, proposal: TradeProposal, checked: Quote): Promise<ExecutionResult> {
    if (!checkPair(proposal.fromAsset, proposal.toAsset)) return fail(`shade_pool trades SOL/USDC only (got ${proposal.fromAsset}→${proposal.toAsset})`);
    const view = await this.venue.pool();
    if (!view) return fail("The shade_pool pool doesn't exist yet.");
    if (view.state.exitMode) return fail("The pool is in exit mode; swaps are closed.");
    if (view.state.settleSince !== 0n || view.state.closing) return fail("The pool is settling an epoch; try again next tick.");
    checkDecimals(view.state);

    // The chain's own refusals, checked first so a doomed order costs nothing.
    const ledger = await this.venue.ledger(accountId);
    if (!ledger || !ledger.funded) return fail("No private balance yet: shield SOL or USDC on the Swap page first.", null, "no_private_balance");
    if (ledger.exited) return fail("This private balance has exited the pool.");
    if (ledger.pendingSince !== 0n) return fail("A request on this private balance is still in flight.");
    const key = this.ledgerKeyFor(accountId);
    if (ledger.delegate !== agentKey.publicKey || !sameBytes(ledger.delegateX25519, key.publicKey)) {
      return fail(NO_AGENT_ACCESS.replace("; holding until then.", "."), null, "no_agent_access");
    }
    const buyBase = proposal.fromAsset === QUOTE_ASSET;
    const amountIn = BigInt(checked.amountIn);
    const cap = buyBase ? ledger.maxInQuote : ledger.maxInBase;
    if (amountIn > cap) return fail("Over the per-trade cap you set on your private balance.", null, "onchain_cap");
    const day = BigInt(Math.floor((this.opts.now ?? Date.now)() / 1000 / SECONDS_PER_DAY));
    if (ledger.day === day && ledger.tradesToday >= ledger.maxTradesPerDay) return fail("The daily trade limit you set on your private balance is used up.", null, "onchain_daily_limit");
    const mxe = await this.venue.mxeKey();
    const bal = readAgentBalance(ledger, key.secretKey, mxe);
    if (!bal) return fail("Can't read the private balance yet: the agent's copy is sealed to it by your next swap after you name the agent.");
    const waits = ledger.waitsFor[buyBase ? "quote" : "base"] ?? ledger.waitsFor[buyBase ? "base" : "quote"];
    if (waits) return fail("This private balance has an order in another pool whose epoch hasn't settled yet; try again next tick.", null, "unsettled_elsewhere");
    if (amountIn > (buyBase ? bal.quote : bal.base)) return fail("The private balance is short for this trade.", null, "private_balance_short");

    // Post a fresh price first (live only), so the re-price below reads it and refresh_price can
    // copy it. Nothing is retried here: a failed post fails this order, never a later one.
    if (this.opts.executionEnabled && this.opts.poster) {
      try {
        await this.opts.poster.post(agentKey.secretKey);
      } catch (e) {
        return fail(`Couldn't post a fresh Pyth price: ${(e as Error).message.slice(0, 160)}`);
      }
    }

    // Re-price at what the swap will fill at, and refuse if it got worse than the approved quote.
    const fresh = await this.price.latest();
    const p = fillPrice(view.state, fresh);
    const q = quoteSwap({ ...view.state, price: p.price, confBps: p.confBps }, view.reserves, buyBase, amountIn, holdsAt(view, p.price));
    if (!q) return fail("The pool would refuse this order (dust, or its reserve can't pay it).");
    if (q.amountOut < BigInt(checked.minAmountOut)) return fail("Execution quote was worse than the approved quote.");

    const order = encryptOrder(key.secretKey, mxe, buyBase, amountIn);
    if (!this.opts.executionEnabled) {
      return { status: "simulated", intentHash: null, settled: false, note: "EXECUTION_ENABLED=0: order sealed for the pool, not sent." };
    }
    const { signature, offset } = await this.venue.queueSwap({ signerSecret: agentKey.secretKey, owner: accountId, order, priceAccount: p.refreshFrom });

    // Wait for the MPC callback. Past the timeout the swap may still land, so it is reported as
    // submitted without a fill, never as failed: a "failed" would let the model propose it again.
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const deadline = (this.opts.now ?? Date.now)() + (this.opts.finalizeTimeoutMs ?? FINALIZE_TIMEOUT_MS);
    let after = await this.venue.ledger(accountId);
    while (after && after.pendingSince !== 0n && (this.opts.now ?? Date.now)() < deadline) {
      await sleep(1000);
      after = await this.venue.ledger(accountId);
    }
    if (!after || after.pendingSince !== 0n) return { status: "submitted", intentHash: signature, settled: false, note: "Queued; the encrypted result hasn't landed yet." };
    await this.venue.claimRent(agentKey.secretKey, offset).catch(() => false);
    if (accountStamp(after) === accountStamp(ledger)) return fail("The Arcium cluster couldn't compute this order, so nothing moved; try again next tick.", signature);
    const result = readAgentBalance(after, key.secretKey, mxe);
    if (!result?.ok) return fail("The pool's circuit refused the order (balance, cap or reserve); nothing moved.", signature);
    return { status: "submitted", intentHash: signature, settled: true, note: null };
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

// ---- keeper -------------------------------------------------------------------------------------

export type KeeperOutcome = "settled" | "first-epoch" | "closed" | "not-due" | "in-flight" | "no-pool" | "exit-mode" | "held" | "failed";

export interface PoolKeeperOptions {
  /**
   * The most curve pools settled per tick (anyone can create one, and each settle costs the keeper
   * an Arcium fee). 0 settles none. A curve pool's first epoch is left to its creator's app.
   */
  maxCurvePools?: number;
  /**
   * Hold the configured pool's settles while this is true: the perps keeper is still liquidating. A
   * settle with computations in flight closes the epoch, and traders couldn't add collateral.
   */
  hold?: () => boolean;
}

export class PoolKeeper {
  /** Settles whose computation rent hasn't been claimed back yet. */
  private readonly unclaimed: bigint[] = [];
  /** The last tick's outcome per curve pool address. */
  readonly curveOutcomes = new Map<string, KeeperOutcome>();

  constructor(
    private readonly venue: ShadePoolVenue,
    private readonly keeperSecret: Uint8Array,
    private readonly opts: PoolKeeperOptions = {},
  ) {}

  /** Settles the configured pool, then any curve pools that are due. Returns the configured pool's outcome. */
  async tick(): Promise<KeeperOutcome> {
    let outcome: KeeperOutcome;
    try {
      const view = await this.venue.pool();
      outcome = view ? await this.decide(view, true) : "no-pool";
    } catch {
      outcome = "failed";
    }
    await this.tickCurvePools();
    return outcome;
  }

  private async tickCurvePools(): Promise<void> {
    const max = this.opts.maxCurvePools ?? 0;
    if (max <= 0 || !this.venue.curvePools) return;
    let pools: PoolView[];
    try {
      pools = await this.venue.curvePools();
    } catch {
      return;
    }
    let settled = 0;
    for (const view of pools) {
      if (settled >= max) break;
      const outcome = await this.decide(view, false).catch((): KeeperOutcome => "failed");
      this.curveOutcomes.set(view.address, outcome);
      if (outcome === "settled" || outcome === "closed") settled++;
    }
  }

  /** One pool's step. `seed`: also start a pool's first epoch (only the configured pool's). */
  private async decide(view: PoolView, seed: boolean): Promise<KeeperOutcome> {
    const s = view.state;
    if (s.exitMode) return "exit-mode";
    const failed = s.settleSince !== 0n && s.closing;
    if (s.settleSince !== 0n && !failed) return "in-flight";
    await this.claimPending();
    // The last settle's computation failed: nothing moved, and it can be asked for again.
    if (failed) return seed || s.flowSeeded ? this.settle(s.flowSeeded ? "settled" : "first-epoch", seed ? undefined : view.address) : "not-due";
    if (!s.flowSeeded) return seed ? this.settle("first-epoch") : "not-due";
    const due = s.ordersInEpoch >= Math.max(s.minOrders, 1) && (await this.venue.slot()) >= s.epochStartSlot + s.epochSlots;
    if (!due) return "not-due";
    if (seed && this.opts.hold?.()) return "held";
    // With swaps in flight a settle only closes the epoch; once closed, wait for them to land.
    if (s.swapsPending > 0 && s.closing) return "in-flight";
    return this.settle(s.swapsPending > 0 ? "closed" : "settled", seed ? undefined : view.address);
  }

  private async settle(outcome: KeeperOutcome, pool?: string): Promise<KeeperOutcome> {
    const { offset } = await this.venue.settle(this.keeperSecret, pool);
    if (offset !== null) this.unclaimed.push(offset);
    return outcome;
  }

  private async claimPending(): Promise<void> {
    for (const offset of [...this.unclaimed]) {
      if (await this.venue.claimRent(this.keeperSecret, offset).catch(() => false)) this.unclaimed.splice(this.unclaimed.indexOf(offset), 1);
    }
  }
}
