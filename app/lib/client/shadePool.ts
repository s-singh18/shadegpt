// The browser's side of shade_pool (solana/pool, Arcium): which pool, reading it and your private
// balance from the chain, unlocking your ledger key, and running the MPC steps your wallet signs.
//
// Your private balance is decrypted here, in the browser, with a key derived from one wallet
// signature. That key never leaves this browser: it is never sent to our server, and it is kept
// encrypted in IndexedDB (keystore.ts) until you disconnect or your session ends, so a reload
// doesn't ask again (the same signature gives the same key, so the balance is still yours).
import {
  DEVNET_PYTH_SOL_USD_ACCOUNTS,
  LEDGER_ACCOUNT_BYTES,
  LEDGER_KEY_MESSAGE,
  PYTH_SOL_USD_FEED_ID,
  PYTH_SOL_USD_PUSH_ACCOUNT,
  pythPushAccount,
  type LedgerState,
  type PoolState,
  SHADE_POOL_CIRCUITS,
  SHADE_POOL_PERP_CIRCUITS,
  claimComputationRentIx,
  compDefAddress,
  computationAddress,
  decodeMxeX25519,
  decodePool,
  fillPrice,
  ledgerX25519FromSignature,
  mxeAddress,
  type PerpHolds,
  perpBookAddress,
  poolAddress,
  poolVaultAddresses,
  randomComputationOffset,
  refreshPriceIx,
  x25519PublicKey,
} from "@shade/shared/shadePool";
import { BALANCE_ACCOUNT_BYTES, HOLDER_ACCOUNT_BYTES, hubCustodyAddress, hubPoolCircuits } from "@shade/shared/shadeHub";
import { type PoolRef, type PrivateAccount, readOldLedger as oldLedgerOf, readPrivateAccount } from "@shade/shared/privateAccount";
import { PERP_SLOTS, type PerpBookState, type PerpLedgerState, decodePerpBook, decodePerpLedger, perpHolds, perpLedgerAddress, unpricedMarkets } from "@shade/shared/shadePerps";
import { type OraclePrice, POOL_PRICE_SOURCE, PYTH_RECEIVER_ID, decodePriceUpdateV2, fromB64 } from "@shade/shared";
import { type Address, type Instruction, address } from "@solana/kit";
import { isCancellation } from "./action";
import { deleteLedgerSecrets, loadLedgerSecret, saveLedgerSecret } from "./keystore";
import { SHADE_POOL } from "../shadePoolConfig";
import type { PriceSet } from "./pyth";
import { type OnSent, UnconfirmedError, rpc, sendInstructions, signThenSend } from "./solana";
import type { Wallet } from "./wallet";

export { SHADE_POOL };

/** Pyth `PriceUpdateV2` accounts `refresh_price` may read. */
export const PYTH_ACCOUNTS = (process.env.NEXT_PUBLIC_SHADE_POOL_PYTH_ACCOUNTS || DEVNET_PYTH_SOL_USD_ACCOUNTS.join(",")).split(",").filter(Boolean);

export const BASE_DECIMALS = 9;
export const QUOTE_DECIMALS = 6;

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function accounts(addrs: string[]): Promise<(Uint8Array | null)[]> {
  const { value } = await rpc.getMultipleAccounts(addrs.map((a) => address(a)), { encoding: "base64", commitment: "confirmed" }).send();
  return value.map((v) => (v ? b64(v.data[0]) : null));
}

const tokenAmount = (data: Uint8Array | null) => (data ? new DataView(data.buffer, data.byteOffset).getBigUint64(64, true) : 0n);

// ---- reads --------------------------------------------------------------------------------------

export interface PoolSnapshot {
  address: string;
  /** null until someone creates the pool. */
  state: PoolState | null;
  /** The pool's own inventory, public: what swaps fill against. */
  reserves: { base: bigint; quote: bigint };
  /** Users' deposits, public in total. On the hub, every pool's together. */
  custody: { base: bigint; quote: bigint };
  /** The MXE's x25519 key, null while keygen hasn't finished. */
  mxeKey: Uint8Array | null;
  /**
   * The pool's perps: prices, limits and each market's revealed totals. null on a pool without perps. BTC's
   * and ETH's prices are the newest posted, which our server copies in before a transaction uses them.
   */
  perps: PerpBookState | null;
  /** Every circuit this pool uses is registered (the test suite's first run creates them). */
  compDefsReady: boolean;
  /** The perps circuits are registered, which perps can't start without. */
  perpDefsReady: boolean;
  slot: bigint;
  /** The freshest Pyth update on the pool's feed, and its account (what a swap refreshes from). */
  pyth: (OraclePrice & { account: string }) | null;
}

/** What an oracle pool on the hub runs. */
const HUB_POOL_CIRCUITS = hubPoolCircuits({ priceSource: POOL_PRICE_SOURCE.pythPull });

export async function readPool(): Promise<PoolSnapshot> {
  const cfg = SHADE_POOL!;
  const addr = await poolAddress(cfg.programId, cfg.baseMint, cfg.quoteMint);
  const v = await poolVaultAddresses(cfg.programId, addr, cfg.baseMint, cfg.quoteMint);
  const compDefs = await Promise.all(SHADE_POOL_CIRCUITS.map((c) => compDefAddress(cfg.programId, c)));
  const perpDefs = await Promise.all(SHADE_POOL_PERP_CIRCUITS.map((c) => compDefAddress(cfg.programId, c)));
  const hubDefs = await Promise.all(HUB_POOL_CIRCUITS.map((c) => compDefAddress(cfg.programId, c)));
  const hubCustody = await Promise.all([cfg.baseMint, cfg.quoteMint].map((m) => hubCustodyAddress(cfg.programId, m)));
  // One request, so the reserves and the perps limits are from the same slot.
  const [pool, rb, rq, cb, cq, mxe, book, ...defs] = await accounts([
    addr, v.reserveBase, v.reserveQuote, v.custodyBase, v.custodyQuote, await mxeAddress(cfg.programId), await perpBookAddress(cfg.programId, addr), ...compDefs, ...perpDefs, ...hubDefs, ...hubCustody,
  ]);
  const slot = await rpc.getSlot({ commitment: "confirmed" }).send();
  const state = pool ? decodePool(pool) : null;
  const rest = [...defs];
  const [own, perp, hub] = [compDefs, perpDefs, hubDefs].map((d) => rest.splice(0, d.length)) as [typeof defs, typeof defs, typeof defs];
  const [hb, hq] = rest;
  return {
    address: addr,
    state,
    reserves: { base: tokenAmount(rb!), quote: tokenAmount(rq!) },
    custody: state?.onHub ? { base: tokenAmount(hb!), quote: tokenAmount(hq!) } : { base: tokenAmount(cb!), quote: tokenAmount(cq!) },
    mxeKey: mxe ? decodeMxeX25519(mxe) : null,
    perps: book ? await withPosted(decodePerpBook(book), state) : null,
    compDefsReady: [...(state?.onHub ? hub : own), ...(book ? perp : [])].every((d) => d !== null),
    perpDefsReady: perp.every((d) => d !== null),
    slot: BigInt(slot),
    pyth: await readPyth(state?.expectedFeedId ?? PYTH_SOL_USD_FEED_ID),
  };
}

/** `book` with any newer price waiting in BTC's and ETH's push accounts. */
async function withPosted(book: PerpBookState, state: PoolState | null): Promise<PerpBookState> {
  if (state?.priceSource !== POOL_PRICE_SOURCE.pythPull) return book;
  const { value } = await rpc.getMultipleAccounts(await Promise.all(book.feedIds.map(pythPushAccount)), { encoding: "base64", commitment: "confirmed" }).send();
  const prices = book.prices.map((stored, i) => {
    const v = value[i];
    if (i === 0 || !v || String(v.owner) !== PYTH_RECEIVER_ID) return stored; // SOL's is PoolSnapshot.pyth
    try {
      const o = decodePriceUpdateV2(b64(v.data[0]), book.feedIds[i]!, QUOTE_DECIMALS);
      return BigInt(o.publishTime) > stored.publishTime ? { price: o.price, confBps: o.confBps, publishTime: BigInt(o.publishTime) } : stored;
    } catch {
      return stored;
    }
  });
  return { ...book, prices };
}

/** The freshest update among PYTH_ACCOUNTS that decodes on `feedId`, the same checks refresh_price makes. */
async function readPyth(feedId: string): Promise<(OraclePrice & { account: string }) | null> {
  const { value } = await rpc.getMultipleAccounts(PYTH_ACCOUNTS.map((a) => address(a)), { encoding: "base64", commitment: "confirmed" }).send();
  let best: (OraclePrice & { account: string }) | null = null;
  value.forEach((v, i) => {
    if (!v || String(v.owner) !== PYTH_RECEIVER_ID) return;
    try {
      const o = decodePriceUpdateV2(b64(v.data[0]), feedId, QUOTE_DECIMALS);
      if (!best || o.publishTime > best.publishTime) best = { ...o, account: PYTH_ACCOUNTS[i]! };
    } catch {
      // not a usable update on this feed
    }
  });
  return best;
}

/**
 * Where the push account is in use (devnet), the server posts a fresh Pyth price into it
 * (`postFreshPrice`) just before a transaction that needs one, and that transaction refreshes from it.
 * Not on localnet, whose pools take their price from `set_price` and refuse a refresh.
 */
export const postsPrice = (pool: PoolSnapshot): boolean => pool.state?.priceSource === POOL_PRICE_SOURCE.pythPull && PYTH_ACCOUNTS.includes(PYTH_SOL_USD_PUSH_ACCOUNT);

/** What perps need from the reserve, with SOL at `price` (default: the pool's stored one). null without perps. */
export const holdsOf = (pool: PoolSnapshot, price?: bigint): PerpHolds | null => (pool.state ? perpHolds(pool.perps, pool.reserves, price === undefined ? pool.state : { ...pool.state, price }) : null);

/**
 * The `refresh_price` to put first in a transaction that prices against the reserve (a swap, a
 * liquidity move, the protocol LP's seed). refresh_price accepts an update as new as the pool's,
 * so including it is safe even when nothing newer was posted. Empty when there is nothing to read.
 * Empty too for "perps", where our server has just copied every market's price in (server/perpPrices.ts).
 */
export async function priceRefreshIxs(pool: PoolSnapshot, prices: PriceSet = "sol"): Promise<Instruction[]> {
  const s = pool.state;
  if (!s || s.priceSource !== POOL_PRICE_SOURCE.pythPull || (prices === "perps" && postsPrice(pool))) return [];
  const from = postsPrice(pool) ? PYTH_SOL_USD_PUSH_ACCOUNT : fillPrice(s, pool.pyth).refreshFrom;
  const programId = SHADE_POOL!.programId;
  return from ? [refreshPriceIx({ programId, pool: pool.address, priceUpdate: from, reserveBase: s.reserveBase, reserveQuote: s.reserveQuote })] : [];
}

/** The prices moving liquidity needs: every market's once BTC or ETH has open trades, which shares are then valued on. */
export const liquidityPrices = (pool: PoolSnapshot): PriceSet => (pool.perps?.revealed.some((oi, i) => i > 0 && (oi.longSize > 0n || oi.shortSize > 0n)) ? "perps" : "sol");

/**
 * Why the pool would refuse to move liquidity now because of perps, or null: shares are priced on what
 * traders are owed, so every market with open positions needs a recent price (perps.rs `valued`).
 */
export function liquidityBlock(pool: PoolSnapshot, nowSecs: number): string | null {
  const { state: s, perps } = pool;
  // Where we post prices, the server brings them up to date just before (`liquidityPrices`).
  if (!s || !perps || postsPrice(pool)) return null;
  const p = fillPrice(s, pool.pyth);
  const stale = unpricedMarkets(perps, { price: p.price, confBps: p.confBps, pricePublishTime: p.publishTime }, BigInt(Math.floor(nowSecs)), true).map((i) => perps.params.markets[i]!.symbol);
  return stale.length ? `Waiting for a recent ${stale.join(" and ")} price: open trades there decide what a share is worth.` : null;
}

async function poolRef(pool: string): Promise<PoolRef | null> {
  const [data] = await accounts([pool]);
  return data ? { address: pool, state: decodePool(data) } : null;
}
const oraclePool = () => poolAddress(SHADE_POOL!.programId, SHADE_POOL!.baseMint, SHADE_POOL!.quoteMint);

/** The owner's private account in a pool, still encrypted: its ledger there, or the hub once the pool is on it. */
export async function readAccountIn(pool: string, owner: string): Promise<PrivateAccount | null> {
  const ref = await poolRef(pool);
  return ref && readPrivateAccount(SHADE_POOL!.programId, ref, owner, accounts);
}
/** The same in the oracle pool. */
export const readLedger = async (owner: string) => readAccountIn(await oraclePool(), owner);

/** What the owner still has in this pool's own ledger from before the pool moved to the hub, or null. */
export async function readOldLedger(pool: string, owner: string): Promise<LedgerState | null> {
  const ref = await poolRef(pool);
  return ref && oldLedgerOf(SHADE_POOL!.programId, ref, owner, accounts);
}

export interface PerpSlot {
  slot: number;
  address: string;
  /** null until the owner first uses the slot. */
  state: PerpLedgerState | null;
}

/** The owner's position accounts, still encrypted. */
export async function readPerpSlots(owner: string): Promise<PerpSlot[]> {
  const cfg = SHADE_POOL!;
  const pool = await oraclePool();
  const addrs = await Promise.all(Array.from({ length: PERP_SLOTS }, (_, slot) => perpLedgerAddress(cfg.programId, pool, owner, slot)));
  return (await accounts(addrs)).map((data, slot) => ({ slot, address: addrs[slot]!, state: data ? decodePerpLedger(data) : null }));
}

const rents = new Map<boolean, Promise<number>>();
/** SOL of rent a first shield pays to open the balance. Asked of the chain, once per tab, because the network's rate changes. */
export function ledgerRentSol(onHub: boolean): Promise<number> {
  const known = rents.get(onHub);
  if (known) return known;
  const sizes = onHub ? [HOLDER_ACCOUNT_BYTES, BALANCE_ACCOUNT_BYTES] : [LEDGER_ACCOUNT_BYTES];
  const rent = Promise.all(sizes.map((n) => rpc.getMinimumBalanceForRentExemption(BigInt(n)).send())).then((l) => l.reduce((sum, x) => sum + Number(x), 0) / 1e9);
  rents.set(onHub, rent);
  rent.catch(() => rents.delete(onHub)); // ask again next time
  return rent;
}

export { agentCopyPending, openAccount as openLedger } from "@shade/shared/privateAccount";

// ---- the ledger key ---------------------------------------------------------------

const keys = new Map<string, Uint8Array>();
const listeners = new Set<() => void>();

export function subscribeLedgerKey(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}
export const ledgerKeyFor = (accountId: string | null): Uint8Array | null => (accountId ? (keys.get(accountId) ?? null) : null);

/**
 * Ask the wallet for its one signature over LEDGER_KEY_MESSAGE and derive the ledger key from it.
 * The recipient and the all-zero nonce are fixed so the same wallet always gets the same key; they
 * also make this text useless as a sign-in or an approval, which need a fresh random nonce.
 */
export async function unlockLedgerKey(wallet: Wallet): Promise<Uint8Array> {
  const signed = await wallet.signMessage({ message: LEDGER_KEY_MESSAGE, recipient: "shadegpt-ledger-key", nonce: new Uint8Array(32) });
  const secret = ledgerX25519FromSignature(fromB64(signed.signature));
  holdLedgerKey(wallet.accountId, secret);
  // Without storage the unlock still works; it just doesn't outlive this tab.
  await saveLedgerSecret(wallet.accountId, secret).catch(() => {});
  return secret;
}

function holdLedgerKey(accountId: string, secret: Uint8Array) {
  keys.set(accountId, secret);
  for (const l of listeners) l();
}

/** Open the stored key without a wallet prompt. False when there is none, or it can't be read. */
export async function restoreLedgerKey(accountId: string): Promise<boolean> {
  if (keys.has(accountId)) return true;
  const secret = await loadLedgerSecret(accountId).catch(() => null);
  if (!secret) return false;
  holdLedgerKey(accountId, secret);
  return true;
}

/** Lock every account: drop the keys from memory and storage. */
export async function forgetLedgerKeys(): Promise<void> {
  keys.clear();
  for (const l of listeners) l();
  await deleteLedgerSecrets().catch(() => {});
}

export const ledgerPublicKey = (secret: Uint8Array) => x25519PublicKey(secret);

// ---- MPC steps ------------------------------------------------------------------------------------

/**
 * Computations whose rent hasn't come back yet, per payer. Each later step claims them in its own
 * transaction, so getting the rent back never costs an extra wallet prompt. Kept in localStorage:
 * offsets only, which are public on chain anyway.
 */
const RENT_KEY = (payer: string) => `shade-pool-unclaimed:${payer}`;
function unclaimed(payer: string): bigint[] {
  try {
    return (JSON.parse(localStorage.getItem(RENT_KEY(payer)) ?? "[]") as string[]).map(BigInt);
  } catch {
    return [];
  }
}
function setUnclaimed(payer: string, offsets: bigint[]) {
  localStorage.setItem(RENT_KEY(payer), JSON.stringify(offsets.map(String)));
}

export function unclaimedCount(payer: string | null): number {
  return payer ? unclaimed(payer).length : 0;
}

/** Claim instructions for finished computations (at most `max` per transaction, to keep it small). */
async function claimIxs(payer: string, max = 4): Promise<{ ixs: Instruction[]; offsets: bigint[] }> {
  const cfg = SHADE_POOL!;
  const pending = unclaimed(payer).slice(0, max);
  if (!pending.length) return { ixs: [], offsets: [] };
  const comps = await accounts(await Promise.all(pending.map((o) => computationAddress(cfg.clusterOffset, o))));
  const ixs: Instruction[] = [];
  const offsets: bigint[] = [];
  const gone: bigint[] = [];
  for (const [i, o] of pending.entries()) {
    if (!comps[i]) gone.push(o); // already claimed elsewhere
    else {
      ixs.push(await claimComputationRentIx({ payer, clusterOffset: cfg.clusterOffset, offset: o }));
      offsets.push(o);
    }
  }
  if (gone.length) setUnclaimed(payer, unclaimed(payer).filter((o) => !gone.includes(o)));
  return { ixs, offsets };
}

export interface StepOptions {
  timeoutMs?: number;
  /** Rent claims that fit beside this step (default 4). Fewer when it also refreshes three prices. */
  maxClaims?: number;
  /**
   * Runs after the wallet approves and before the transaction is sent (the swap posts a fresh Pyth
   * price here, so a slow approval can't age it). With a wallet that can only sign-and-send, it runs
   * before the wallet prompt instead.
   */
  beforeSend?: () => Promise<unknown>;
  /** Runs once the result has landed. Throws if the request was dropped rather than done. */
  verify?: () => Promise<void>;
  /**
   * Called once if the result hasn't landed by `timeoutMs`; the wait then goes on, up to `LATE_LIMIT_MS`
   * more. Without it, the step fails at `timeoutMs`.
   */
  onLate?: () => void;
  /**
   * Asked when the transaction failed: has someone else already done this step (`settleTaken`)? Then the
   * failure doesn't matter, and the step waits for `done` as if it were ours, without a second signature.
   */
  taken?: () => Promise<boolean>;
}

/** Has another wallet settled, or started settling, since `before`? Anyone may, and the keeper usually does. */
export const settleTaken = (before: Pick<PoolState, "epoch" | "flowSeeded" | "closing">, read: () => Promise<PoolState | null | undefined>) => async () => {
  const now = await read();
  return !!now && (now.settleSince !== 0n || now.epoch !== before.epoch || now.flowSeeded !== before.flowSeeded || (now.closing && !before.closing));
};

/** How long a step with `onLate` keeps looking after that. */
export const LATE_LIMIT_MS = 15 * 60_000;

/**
 * Run one MPC step: sign and send `build(offset)` (plus any pending rent claims), then wait for the
 * encrypted result to land (`done` turns true). Resolves with the signature, or "" when someone else's
 * transaction did the step (`taken`).
 */
export async function runStep(wallet: Wallet, build: (offset: bigint) => Promise<Instruction[]>, done: () => Promise<boolean>, opts: StepOptions = {}): Promise<string> {
  const payer = wallet.accountId;
  const offset = randomComputationOffset();
  const claims = await claimIxs(payer, opts.maxClaims);
  const { beforeSend } = opts;
  let sentBefore = false;
  // Remember this step's deposit the moment it is out: if anything after that goes wrong, it can still be reclaimed.
  const onSent: OnSent = () => setUnclaimed(payer, [...unclaimed(payer).filter((o) => o !== offset), offset]);
  const send = async (ixs: Instruction[]) => {
    if (beforeSend && wallet.signTransaction) return signThenSend(wallet, ixs, beforeSend, onSent);
    if (beforeSend && !sentBefore) {
      sentBefore = true;
      await beforeSend();
    }
    return sendInstructions(wallet, ixs, onSent);
  };
  // Only for a transaction that failed: not one the user refused, nor one that may still land.
  const taken = async (e: unknown) => {
    if (!opts.taken || e instanceof UnconfirmedError || isCancellation((e as Error)?.message ?? "")) return false;
    if (await opts.taken().catch(() => false)) return true;
    // The RPC may be a moment behind the transaction that beat ours.
    await new Promise((r) => setTimeout(r, 1500));
    return opts.taken().catch(() => false);
  };
  let signature: string;
  try {
    signature = await send([...claims.ixs, ...(await build(offset))]);
  } catch (e) {
    // It may have landed: sending the step again could move the funds twice.
    if (e instanceof UnconfirmedError) throw e;
    // It definitely didn't happen, so there is no deposit either.
    setUnclaimed(payer, unclaimed(payer).filter((o) => o !== offset));
    // A claim for a computation that hasn't finalized yet fails the whole transaction: retry the
    // step alone, and leave the claims for next time.
    if (await taken(e)) signature = "";
    else if (!claims.ixs.length) throw e;
    else {
      try {
        signature = await send(await build(offset));
      } catch (e2) {
        if (e2 instanceof UnconfirmedError) throw e2;
        setUnclaimed(payer, unclaimed(payer).filter((o) => o !== offset));
        if (!(await taken(e2))) throw e2;
        signature = "";
      }
    }
    claims.offsets.length = 0;
  }
  if (claims.offsets.length) setUnclaimed(payer, unclaimed(payer).filter((o) => !claims.offsets.includes(o)));
  let deadline = Date.now() + (opts.timeoutMs ?? 120_000);
  let late = false;
  // The step is on chain by now, so a read that fails only means "look again".
  while (!(await done().catch(() => false))) {
    if (Date.now() > deadline) {
      if (late) throw new Error("Sent, but the encrypted result still hasn't landed. Refresh later to check.");
      if (!opts.onLate) throw new Error("Sent, but the encrypted result hasn't landed after 2 minutes. It usually does; refresh in a minute.");
      late = true;
      deadline = Date.now() + LATE_LIMIT_MS;
      opts.onLate();
    }
    await new Promise((r) => setTimeout(r, late ? 5_000 : 1500));
  }
  await opts.verify?.();
  return signature;
}

/** A plain transaction for the pending rent claims alone (the "Reclaim rent" button). */
export async function claimRent(wallet: Wallet): Promise<string | null> {
  const { ixs, offsets } = await claimIxs(wallet.accountId);
  if (!ixs.length) return null;
  const sig = await sendInstructions(wallet, ixs);
  setUnclaimed(wallet.accountId, unclaimed(wallet.accountId).filter((o) => !offsets.includes(o)));
  return sig;
}

/** Wait until the account has no request in flight. */
export const ledgerIdle = (owner: string) => async () => (await readLedger(owner))?.pendingSince === 0n;

/** Shown when the cluster failed to compute a request (`accountStamp`). */
export const NOT_COMPUTED = "The Arcium cluster couldn't compute this request, so nothing moved. Try again. If you were shielding, your tokens are waiting for you to claim them back.";

export type { Address };
