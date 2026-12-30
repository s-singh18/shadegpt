// shade_pool perps (solana/pool/programs/shade_pool/src/perps.rs): the accounts, orders and instructions
// the browser and the liquidation keeper need. The math is perps.ts. Account layouts and instructions are checked against
// the program's IDL in test/shadePerps.test.ts.
import { AccountRole, type Address, type Instruction, address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { type BorrowIndexes, MARKETS, type OpenInterest, type PerpParams, type Position, U64_MAX, advanceBorrowIndex, checkPerpParams, checkPerpParamsChange, positionCommitment, swappableReserves, traderLiability } from "./perps";
import { type PerpHolds, type PoolState, Reader, type ShadePoolConfig, type StoredOpening, expectDiscriminator, ledgerCipher, perpBookAddress, queueAccounts, x25519PublicKey } from "./shadePool";
import { type HubPool, type Unsettled, balanceAddress, holderAddress, hubAddress, hubCustodyAddress, optional } from "./shadeHub";
import { SYSTEM_PROGRAM, ixDiscriminator } from "./vault";
import { deserializeLE, serializeLE } from "./arcium/cryptography";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";

/** Positions one owner may hold at once, each in its own account (perps.rs `PERP_SLOTS`). */
export const PERP_SLOTS = 3;
/** Liquidations accept this many times the confidence that trades do (perps.rs `LIQ_CONF_X`). */
export const LIQ_CONF_X = 4;
const SYMBOLS = ["SOL", "BTC", "ETH"];

const meta = (a: string, role: AccountRole) => ({ address: address(a), role });
const R = AccountRole.READONLY;
const W = AccountRole.WRITABLE;
const WS = AccountRole.WRITABLE_SIGNER;
const RS = AccountRole.READONLY_SIGNER;

export async function perpLedgerAddress(programId: string, pool: string, owner: string, slot: number): Promise<Address> {
  const seeds = [utf8ToBytes("perp"), getAddressEncoder().encode(address(pool)), getAddressEncoder().encode(address(owner)), Uint8Array.of(slot)];
  return (await getProgramDerivedAddress({ programAddress: address(programId), seeds }))[0];
}

// ---- accounts -----------------------------------------------------------------------------------

export interface PerpPrice {
  /** Quote base units per whole coin; 0 when never set. */
  price: bigint;
  confBps: number;
  publishTime: bigint;
}

export interface PerpBookState {
  pool: string;
  seeded: boolean;
  /** Slot the pool's first order was queued at, while it is landing: no other order may run beside it. 0 otherwise. */
  seedingSince: bigint;
  keeper: string;
  keeperX25519: Uint8Array;
  params: PerpParams;
  /** Pyth feed ids (hex), one per market. */
  feedIds: string[];
  maxPriceAgeSecs: bigint;
  liqCooldownSlots: bigint;
  startsAt: bigint;
  /** Entry 0 serves only liquidations; market 0 trades at the pool's own price. */
  prices: PerpPrice[];
  indexes: BorrowIndexes;
  accruedAt: bigint;
  utilQuoteBps: number;
  utilBaseBps: number;
  openCapQuote: bigint;
  holdQuote: bigint;
  holdBase: bigint;
  revealed: OpenInterest[];
  /** No new positions, until the LP authority resumes them. Closing and adding collateral still work. */
  paused: boolean;
  /** Announced parameters, and the unix second from which anyone may apply them. Null when none are waiting. */
  next: { params: PerpParams; maxPriceAgeSecs: bigint; liqCooldownSlots: bigint; at: bigint } | null;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const times = <T>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));

function readParams(r: Reader) {
  const [openCloseFeeBps, liqFeeBps, maxUtilizationBps, addBufferBps, borrowBaseBpsPerHour, borrowSlopeBpsPerHour, maxProfitX100, kConfBps] = times(8, () => BigInt(r.u16())) as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];
  const maxPriceAgeSecs = r.u64();
  const liqCooldownSlots = r.u64();
  const minValueQuote = r.u64();
  const feedIds: string[] = [];
  const markets = times(MARKETS, (i) => {
    feedIds.push(hex(r.bytes(32)));
    const maxConfBps = BigInt(r.u16());
    const spreadBps = BigInt(r.u16());
    const maxLeverageX100 = BigInt(r.u16());
    const maintMarginBps = BigInt(r.u16());
    return { symbol: SYMBOLS[i]!, baseBacked: i === 0, maxLeverageX100, maintMarginBps, maxSideValueQuote: r.u64(), spreadBps, maxConfBps };
  });
  const params: PerpParams = { openCloseFeeBps, liqFeeBps, maxUtilizationBps, addBufferBps, borrowBaseBpsPerHour, borrowSlopeBpsPerHour, maxProfitX100, kConfBps, minValueQuote, markets };
  return { params, maxPriceAgeSecs, liqCooldownSlots, feedIds };
}

export function decodePerpBook(data: Uint8Array): PerpBookState {
  expectDiscriminator(data, "PerpBook");
  const r = new Reader(data);
  r.u128(); // book_nonce
  r.cts(6); // book (encrypted)
  const pool = r.key();
  const seeded = r.bool();
  const seedingSince = r.u64();
  const keeper = r.key();
  const keeperX25519 = r.bytes(32);
  r.key(); // next_keeper
  r.bytes(32); // next_keeper_x25519
  r.i64(); // next_keeper_at
  const { params, maxPriceAgeSecs, liqCooldownSlots, feedIds } = readParams(r);
  const startsAt = r.i64();
  const prices = times(MARKETS, () => ({ price: r.u64(), confBps: r.u16(), publishTime: r.i64() }));
  const indexes = { quote: r.u64(), base: r.u64() };
  const accruedAt = r.i64();
  const utilQuoteBps = r.u16();
  const utilBaseBps = r.u16();
  const openCapQuote = r.u64();
  const holdQuote = r.u64();
  const holdBase = r.u64();
  const revealed = times(MARKETS, () => ({ longSize: r.u64(), longEntryValue: r.u64(), longCollateral: r.u64(), shortSize: r.u64(), shortEntryValue: r.u64(), shortCollateral: r.u64() }));
  const paused = r.bool();
  const waiting = readParams(r);
  const at = r.i64();
  const next = at === 0n ? null : { params: waiting.params, maxPriceAgeSecs: waiting.maxPriceAgeSecs, liqCooldownSlots: waiting.liqCooldownSlots, at };
  return { paused, next, pool, seeded, seedingSince, keeper, keeperX25519, params, feedIds, maxPriceAgeSecs, liqCooldownSlots, startsAt, prices, indexes, accruedAt, utilQuoteBps, utilBaseBps, openCapQuote, holdQuote, holdBase, revealed };
}

/** Both borrow indexes at `now` (perps.rs `PerpBook::indexes`). */
export function indexesAt(b: Pick<PerpBookState, "indexes" | "accruedAt" | "utilQuoteBps" | "utilBaseBps" | "params">, now: bigint): BorrowIndexes {
  const at = (index: bigint, util: number) => advanceBorrowIndex(index, now - b.accruedAt, BigInt(util), b.params);
  return { quote: at(b.indexes.quote, b.utilQuoteBps), base: at(b.indexes.base, b.utilBaseBps) };
}

/**
 * The mids `liquidate` would check at now, or null when it would refuse: a price missing, too old, or
 * with too wide a confidence (perps.rs `liquidation_mids`). `marginSecs` leaves time for the transaction to land.
 */
export function liquidationMids(b: PerpBookState, pool: Pick<PoolState, "price" | "confBps" | "pricePublishTime">, now: bigint, marginSecs = 0n): bigint[] | null {
  const mids: bigint[] = [];
  for (const [i, stored] of b.prices.entries()) {
    const own = { price: pool.price, confBps: pool.confBps, publishTime: pool.pricePublishTime };
    const p = i === 0 && stored.publishTime <= own.publishTime ? own : stored;
    if (p.price <= 0n || now - p.publishTime > b.maxPriceAgeSecs - marginSecs) return null;
    if (BigInt(p.confBps) > b.params.markets[i]!.maxConfBps * BigInt(LIQ_CONF_X)) return null;
    mids.push(p.price);
  }
  return mids;
}

type PoolPriceNow = Pick<PoolState, "price" | "confBps" | "pricePublishTime">;
const priceOf = (b: Pick<PerpBookState, "prices">, pool: PoolPriceNow, market: number): PerpPrice =>
  market === 0 ? { price: pool.price, confBps: pool.confBps, publishTime: pool.pricePublishTime } : b.prices[market]!;

/** The mids orders and share values use: the pool's own SOL price, and the book's for the rest. */
export const bookMids = (b: Pick<PerpBookState, "prices">, pool: PoolPriceNow): bigint[] => b.prices.map((_, i) => priceOf(b, pool, i).price);

/**
 * Markets whose price an instruction would refuse now: missing, too old, or too uncertain (perps.rs
 * `fresh`). An order needs all of them; moving liquidity only those with open interest (`openOnly`).
 */
export function unpricedMarkets(b: PerpBookState, pool: PoolPriceNow, now: bigint, openOnly = false): number[] {
  return b.params.markets.flatMap((m, i) => {
    const oi = b.revealed[i]!;
    if (openOnly && oi.longSize === 0n && oi.shortSize === 0n) return [];
    const p = priceOf(b, pool, i);
    return p.price <= 0n || now - p.publishTime > b.maxPriceAgeSecs || BigInt(p.confBps) > m.maxConfBps ? [i] : [];
  });
}

/** What swaps, liquidity moves and share values must leave to traders. Null for a pool without perps. */
export function perpHolds(b: PerpBookState | null, reserves: { base: bigint; quote: bigint }, pool: PoolPriceNow): PerpHolds | null {
  return b && { free: swappableReserves(reserves, b), owed: traderLiability(b.revealed, bookMids(b, pool), b.params) };
}

export interface PerpLedgerState {
  /** The owner's copy of the position, with the last order's outcome. Read it with `readPositionOpening`. */
  opening: StoredOpening;
  commitment: Uint8Array;
  keeperCopy: StoredOpening;
  /** The x25519 key `keeperCopy` is sealed to. */
  keeperKey: Uint8Array;
  pool: string;
  owner: string;
  holder: string;
  slot: number;
  /** An order has landed here, and no payout has been collected since. Says nothing about whether a position is open. */
  used: boolean;
  /** The epoch of the last change. Later than `PoolState.epoch`: the revealed totals don't show it yet. */
  epoch: bigint;
  /** Slot the liquidation in flight was queued at; 0 when none is. */
  liquidatingSince: bigint;
  /** Slot of the last liquidation check, 0 if there never was one. */
  lastCheckSlot: bigint;
  /**
   * What a close or a liquidation paid waits here, not in the balances. Any order is refused until it is
   * collected (`collectIx`), which it can be once the pool's epoch reaches `payoutEpoch`.
   */
  payoutPending: boolean;
  payoutEpoch: bigint;
  exited: boolean;
}

/** Whether a payout waits in this account, and its epoch has settled. */
export const payoutSettled = (l: Pick<PerpLedgerState, "payoutPending" | "payoutEpoch">, epoch: bigint) => l.payoutPending && epoch >= l.payoutEpoch;

/** Where `pool` starts in a PerpLedger account, for a getProgramAccounts filter. */
export const PERP_LEDGER_POOL_OFFSET = 8 + (16 + 2 * 32) + (16 + 8 * 32) + (16 + 2 * 32) + 32 + 32;

export function decodePerpLedger(data: Uint8Array): PerpLedgerState {
  expectDiscriminator(data, "PerpLedger");
  const r = new Reader(data);
  r.u128(); // pos_nonce
  r.cts(2); // pos (MXE-only)
  const opening = { nonce: r.u128(), ciphertexts: r.cts(8) };
  const keeperCopy = { nonce: r.u128(), ciphertexts: r.cts(2) };
  const keeperKey = r.bytes(32);
  const commitment = r.bytes(32);
  const pool = r.key();
  const owner = r.key();
  const holder = r.key();
  const slot = r.u8();
  const used = r.bool();
  const epoch = r.u64();
  const liquidatingSince = r.u64();
  const lastCheckSlot = r.u64();
  r.bool(); // to_slot
  const payoutPending = r.bool();
  const payoutEpoch = r.u64();
  return { opening, commitment, keeperCopy, keeperKey, pool, owner, holder, slot, used, epoch, liquidatingSince, lastCheckSlot, payoutPending, payoutEpoch, exited: r.bool() };
}

/**
 * Arcis `Pack<Position>`. Arcium packs the widest fields first, not in declaration order: size, entry,
 * collateral, market, is_long from the lowest bit of the first field element, the borrow index in the second.
 */
export function unpackPosition([a, b]: bigint[]): Position {
  const u64At = (bit: bigint) => (a! >> bit) & U64_MAX;
  return { market: Number((a! >> 192n) & 0xffn), isLong: ((a! >> 200n) & 1n) === 1n, size: u64At(0n), entryPrice: u64At(64n), collateral: u64At(128n), borrowIndexAtOpen: b! & U64_MAX };
}

/**
 * The position in the keeper's sealed copy. The caller must have checked `keeperKey` is its own: another
 * key decrypts to noise. Null when the result can't be a position. The chain rechecks every liquidation,
 * so a wrong reading costs a transaction and nothing else. `cipher` is `ledgerCipher(keeperSecret, mxe)`:
 * building one is slow, so keep it.
 */
export function openKeeperCopy(l: Pick<PerpLedgerState, "keeperCopy">, cipher: ReturnType<typeof ledgerCipher>): Position | null {
  const raw = cipher.decrypt(l.keeperCopy.ciphertexts.map((c) => Array.from(c)), serializeLE(l.keeperCopy.nonce, 16));
  const pos = unpackPosition(raw);
  if (raw[0]! >> 201n !== 0n || raw[1]! > U64_MAX || pos.market >= MARKETS) return null;
  return pos;
}

/** What a marked slot holds for its owner (perps.rs `payout`), or null when it isn't a payout. */
export function payoutOf(p: Position): { quote: bigint; base: bigint } | null {
  return p.size === 0n && p.isLong ? { quote: p.collateral, base: p.entryPrice } : null;
}

export interface PositionOpening {
  /** `size` is 0 when the slot is empty or holds a payout (`payoutOf`). */
  position: Position;
  /** With the position, what exit mode needs (`exitPerpIx`). */
  salt: bigint;
  /** False: the last order was refused and changed nothing. The program doesn't say why. */
  ok: boolean;
}

/**
 * The owner's position, checked against the public commitment. `cipher` is `ledgerCipher(ownerSecret, mxe)`.
 * Null when it doesn't open: another key, or an account no order has landed in.
 */
export function readPositionOpening(l: Pick<PerpLedgerState, "opening" | "commitment" | "used">, cipher: ReturnType<typeof ledgerCipher>): PositionOpening | null {
  if (!l.used) return null;
  const [market, isLong, size, entryPrice, collateral, borrowIndexAtOpen, salt, ok] = cipher.decrypt(l.opening.ciphertexts.map((c) => Array.from(c)), serializeLE(l.opening.nonce, 16)) as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];
  if (market >= BigInt(MARKETS) || [size, entryPrice, collateral, borrowIndexAtOpen].some((v) => v > U64_MAX) || salt >> 128n !== 0n) return null;
  const position = { market: Number(market), isLong: isLong === 1n, size, entryPrice, collateral, borrowIndexAtOpen };
  const want = positionCommitment(position, salt);
  return want.every((b, i) => b === l.commitment[i]) ? { position, salt, ok: ok === 1n } : null;
}

// ---- orders --------------------------------------------------------------------------------------

export type PerpOrder =
  | { kind: "open"; market: number; isLong: boolean; size: bigint; collateral: bigint }
  /** Closes the whole position. */
  | { kind: "close" }
  | { kind: "add"; collateral: bigint };

export interface EncryptedPerpOrder {
  pubkey: Uint8Array;
  nonce: bigint;
  ciphertexts: Uint8Array[];
}

/** The circuit's `PerpOrder`: kind, market, is_long, size, collateral. Unused fields are 0. */
export function perpOrderFields(o: PerpOrder): bigint[] {
  if (o.kind === "close") return [1n, 0n, 0n, 0n, 0n];
  if (o.kind === "add") return [2n, 0n, 0n, 0n, o.collateral];
  return [0n, BigInt(o.market), o.isLong ? 1n : 0n, o.size, o.collateral];
}

/** Seal a perps order to the MXE under the owner's key: what it does, and in which market, stays hidden. */
export function encryptPerpOrder(x25519Secret: Uint8Array, mxeX25519: Uint8Array, order: PerpOrder, nonce?: Uint8Array): EncryptedPerpOrder {
  const fields = perpOrderFields(order);
  if (fields.some((v) => v < 0n || v > U64_MAX)) throw new Error("amount out of range");
  if (fields[1]! >= BigInt(MARKETS)) throw new Error("no such market");
  const n = nonce ?? globalThis.crypto.getRandomValues(new Uint8Array(16));
  const cts = ledgerCipher(x25519Secret, mxeX25519).encrypt(fields, n);
  return { pubkey: x25519PublicKey(x25519Secret), nonce: deserializeLE(n), ciphertexts: cts.map((c) => Uint8Array.from(c)) };
}

// ---- instructions -------------------------------------------------------------------------------

const u64 = (n: bigint) => serializeLE(n, 8);
const data = (name: string, ...args: Uint8Array[]) => Uint8Array.from([ixDiscriminator(name), ...args].flatMap((x) => Array.from(x)));

/**
 * Goes first in every transaction that queues a perps computation. Queuing one takes close to the 200,000
 * compute units an instruction gets by default, and how close depends on the accounts' addresses, so without
 * this an order, settle or liquidation sent alone sometimes fails.
 */
export function perpComputeLimitIx(): Instruction {
  return { programAddress: address("ComputeBudget111111111111111111111111111111"), data: Uint8Array.from([2, ...serializeLE(600_000n, 4)]) };
}

/** The account for one position. An owner has `PERP_SLOTS` of them, and any can hold any market. */
export async function initPerpLedgerIx(p: { programId: string; owner: string; pool: string; slot: number }): Promise<Instruction> {
  if (!Number.isInteger(p.slot) || p.slot < 0 || p.slot >= PERP_SLOTS) throw new Error("no such slot");
  return {
    programAddress: address(p.programId),
    accounts: [
      meta(p.owner, WS),
      meta(p.pool, R),
      meta(await perpBookAddress(p.programId, p.pool), R),
      meta(await holderAddress(p.programId, p.owner), R),
      meta(await perpLedgerAddress(p.programId, p.pool, p.owner, p.slot), W),
      meta(SYSTEM_PROGRAM, R),
    ],
    data: data("init_perp_ledger", Uint8Array.of(p.slot)),
  };
}

/** `PerpParams` as the program reads it. */
function perpParamsBytes(p: { params: PerpParams; feedIds: string[]; maxPriceAgeSecs: bigint; liqCooldownSlots: bigint }): Uint8Array[] {
  const x = p.params;
  const u16 = (n: bigint) => serializeLE(n, 2);
  if (p.feedIds.length !== MARKETS || p.feedIds.some((f) => !/^[0-9a-f]{64}$/.test(f))) throw new Error("one 32-byte hex feed id per market");
  return [
    ...[x.openCloseFeeBps, x.liqFeeBps, x.maxUtilizationBps, x.addBufferBps, x.borrowBaseBpsPerHour, x.borrowSlopeBpsPerHour, x.maxProfitX100, x.kConfBps].map(u16),
    ...[p.maxPriceAgeSecs, p.liqCooldownSlots, x.minValueQuote].map(u64),
    ...x.markets.flatMap((m, i) => [Uint8Array.from(p.feedIds[i]!.match(/../g)!, (h) => parseInt(h, 16)), ...[m.maxConfBps, m.spreadBps, m.maxLeverageX100, m.maintMarginBps].map(u16), u64(m.maxSideValueQuote)]),
  ];
}

/** The LP authority: turn perps on for an oracle pool on the hub, for good. `keeper` liquidates, and can read every position. */
export async function initPerpsIx(p: { programId: string; lpAuthority: string; pool: string; reserveBase: string; reserveQuote: string; params: PerpParams; feedIds: string[]; maxPriceAgeSecs: bigint; liqCooldownSlots: bigint; keeper: string; keeperX25519: Uint8Array }): Promise<Instruction> {
  const bad = checkPerpParams(p.params);
  if (bad) throw new Error(bad);
  if (p.keeperX25519.length !== 32 || p.keeperX25519.every((b) => b === 0)) throw new Error("the keeper's x25519 key must be 32 bytes, not all zero");
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.lpAuthority, WS), meta(p.pool, W), meta(await perpBookAddress(p.programId, p.pool), W), meta(p.reserveBase, R), meta(p.reserveQuote, R), meta(SYSTEM_PROGRAM, R)],
    data: data("init_perps", ...perpParamsBytes(p), Uint8Array.from(getAddressEncoder().encode(address(p.keeper))), p.keeperX25519),
  };
}

const manageAccounts = async (p: { programId: string; lpAuthority: string; pool: string }) => [meta(p.lpAuthority, RS), meta(p.pool, R), meta(await perpBookAddress(p.programId, p.pool), W)];

/** The LP authority: stop or resume new positions, at once. */
export async function setPerpsPausedIx(p: { programId: string; lpAuthority: string; pool: string; paused: boolean }): Promise<Instruction> {
  return { programAddress: address(p.programId), accounts: await manageAccounts(p), data: data("set_perps_paused", Uint8Array.of(p.paused ? 1 : 0)) };
}

/** The LP authority: announce new parameters. They apply a day later, once anyone sends `applyPerpParamsIx`. */
export async function setPerpParamsIx(p: { programId: string; lpAuthority: string; pool: string; book: Pick<PerpBookState, "params" | "feedIds">; next: { params: PerpParams; maxPriceAgeSecs: bigint; liqCooldownSlots: bigint } }): Promise<Instruction> {
  const bad = checkPerpParamsChange(p.book.params, p.next.params);
  if (bad) throw new Error(bad);
  return { programAddress: address(p.programId), accounts: await manageAccounts(p), data: data("set_perp_params", ...perpParamsBytes({ ...p.next, feedIds: p.book.feedIds })) };
}

/** Put announced parameters in force, once their wait is over. Anyone may. */
export async function applyPerpParamsIx(p: { programId: string; pool: string; reserveBase: string; reserveQuote: string }): Promise<Instruction> {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.pool, R), meta(await perpBookAddress(p.programId, p.pool), W), meta(p.reserveBase, R), meta(p.reserveQuote, R)],
    data: data("apply_perp_params"),
  };
}

/** An owner's two hub balances and, for each still unsettled in another pool, that pool. */
async function balanceMetas(programId: string, owner: string, pool: string, s: HubPool, b: { quote: Unsettled; base: Unsettled }) {
  const other = (x: Unsettled) => optional(programId, x?.unsettledPool === pool ? null : x?.unsettledPool);
  return [meta(await balanceAddress(programId, s.quoteMint, owner), R), meta(await balanceAddress(programId, s.baseMint, owner), R), other(b.quote), other(b.base)];
}

/**
 * Queue a sealed order (`encryptPerpOrder`, under the key the owner's Holder names). The owner only: a
 * delegate is refused. `balances` are the owner's current ones. While either is unsettled in another pool
 * only a close goes through, and what it pays waits in the slot for `collectIx`.
 */
export async function perpIx(p: { cfg: ShadePoolConfig; owner: string; pool: string; poolState: HubPool; balances: { quote: Unsettled; base: Unsettled }; slot: number; offset: bigint; order: EncryptedPerpOrder }): Promise<Instruction> {
  const { order, poolState: s } = p;
  const id = p.cfg.programId;
  if (order.ciphertexts.length !== 5 || order.ciphertexts.some((c) => c.length !== 32)) throw new Error("not a sealed perps order");
  return {
    programAddress: address(p.cfg.programId),
    accounts: [
      ...(await queueAccounts(p.cfg, "perp_v5", p.offset, p.owner)),
      meta(p.pool, W),
      meta(await hubAddress(id), R),
      meta(await holderAddress(id, p.owner), W),
      meta(await perpLedgerAddress(id, p.pool, p.owner, p.slot), W),
      meta(await perpBookAddress(id, p.pool), W),
      ...(await balanceMetas(id, p.owner, p.pool, s, p.balances)),
      meta(s.reserveBase, R),
      meta(s.reserveQuote, R),
    ],
    data: data("perp", u64(p.offset), serializeLE(order.nonce, 16), ...order.ciphertexts),
  };
}

/**
 * Move a settled payout from a position's account into its owner's balances. The owner or the pool's keeper
 * may, once `payoutSettled`. Uses the owner's one request in flight.
 */
export async function collectIx(p: { cfg: ShadePoolConfig; payer: string; owner: string; pool: string; poolState: HubPool; balances: { quote: Unsettled; base: Unsettled }; perpLedger: string; offset: bigint }): Promise<Instruction> {
  const id = p.cfg.programId;
  return {
    programAddress: address(id),
    accounts: [
      ...(await queueAccounts(p.cfg, "collect_v5", p.offset, p.payer)),
      meta(p.pool, R),
      meta(await hubAddress(id), R),
      meta(await holderAddress(id, p.owner), W),
      meta(p.perpLedger, R),
      meta(await perpBookAddress(id, p.pool), R),
      ...(await balanceMetas(id, p.owner, p.pool, p.poolState, p.balances)),
    ],
    data: data("collect", u64(p.offset)),
  };
}

/**
 * Exit mode: make one position public and be paid what closing it is worth at the frozen prices. Both of
 * the owner's balances must be settled here first. Send `exitSettleBalanceIx` in the same transaction:
 * collateral it moves in counts as the liquidity providers' until this instruction claims it.
 */
export async function exitPerpIx(p: { programId: string; owner: string; pool: string; poolState: HubPool; perpLedger: string; ownerBase: string; ownerQuote: string; opening: Pick<PositionOpening, "position" | "salt"> }): Promise<Instruction> {
  const { position: x, salt } = p.opening;
  return {
    programAddress: address(p.programId),
    accounts: [
      meta(p.owner, RS),
      meta(p.pool, R),
      meta(await perpBookAddress(p.programId, p.pool), W),
      meta(p.perpLedger, W),
      meta(await balanceAddress(p.programId, p.poolState.quoteMint, p.owner), R),
      meta(await balanceAddress(p.programId, p.poolState.baseMint, p.owner), R),
      meta(p.poolState.reserveBase, W),
      meta(p.poolState.reserveQuote, W),
      meta(p.ownerBase, W),
      meta(p.ownerQuote, W),
      meta(TOKEN_PROGRAM_ADDRESS, R),
    ],
    data: data("exit_perp", Uint8Array.of(x.market, x.isLong ? 1 : 0), u64(x.size), u64(x.entryPrice), u64(x.collateral), u64(x.borrowIndexAtOpen), serializeLE(salt, 16)),
  };
}

/** The pool or the hub is in exit mode: make a payout public and take it, from the hub if its epoch settled, else from the pool. */
export async function exitPayoutIx(p: { programId: string; owner: string; pool: string; poolState: HubPool; perpLedger: string; ownerBase: string; ownerQuote: string; payout: { quote: bigint; base: bigint }; salt: bigint }): Promise<Instruction> {
  const [id, s] = [p.programId, p.poolState];
  return {
    programAddress: address(id),
    accounts: [
      meta(p.owner, RS),
      meta(await hubAddress(id), R),
      meta(p.pool, R),
      meta(p.perpLedger, W),
      meta(await balanceAddress(id, s.quoteMint, p.owner), R),
      meta(await balanceAddress(id, s.baseMint, p.owner), R),
      meta(await hubCustodyAddress(id, s.baseMint), W),
      meta(await hubCustodyAddress(id, s.quoteMint), W),
      meta(s.reserveBase, W),
      meta(s.reserveQuote, W),
      meta(p.ownerBase, W),
      meta(p.ownerQuote, W),
      meta(TOKEN_PROGRAM_ADDRESS, R),
    ],
    data: data("exit_payout", u64(p.payout.quote), u64(p.payout.base), serializeLE(p.salt, 16)),
  };
}

/** Check one position against the stored prices, and close it if it is under water: what is left waits in its account for `collectIx`. Anyone may; only the keeper has no cooldown. */
export async function liquidateIx(p: { cfg: ShadePoolConfig; payer: string; pool: string; owner: string; perpLedger: string; reserveBase: string; reserveQuote: string; offset: bigint }): Promise<Instruction> {
  return {
    programAddress: address(p.cfg.programId),
    accounts: [
      ...(await queueAccounts(p.cfg, "liquidate_v5", p.offset, p.payer)),
      meta(p.pool, W),
      meta(await hubAddress(p.cfg.programId), R),
      meta(await holderAddress(p.cfg.programId, p.owner), R),
      meta(p.perpLedger, W),
      meta(await perpBookAddress(p.cfg.programId, p.pool), R),
      meta(p.reserveBase, R),
      meta(p.reserveQuote, R),
    ],
    data: data("liquidate", u64(p.offset)),
  };
}

/** `settleEpochIx` for a pool with perps, which refuses the plain one. */
export async function settlePerpEpochIx(p: { cfg: ShadePoolConfig; payer: string; pool: string; offset: bigint }): Promise<Instruction> {
  return {
    programAddress: address(p.cfg.programId),
    accounts: [...(await queueAccounts(p.cfg, "settle_epoch_v3", p.offset, p.payer)), meta(p.pool, W), meta(await perpBookAddress(p.cfg.programId, p.pool), R)],
    data: data("settle_perp_epoch", u64(p.offset)),
  };
}

/** Copy a posted Pyth price into the perps book. Market 0's entry is used only by liquidations. */
export async function refreshPerpPriceIx(p: { programId: string; pool: string; priceUpdate: string; market: number }): Promise<Instruction> {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.pool, R), meta(await perpBookAddress(p.programId, p.pool), W), meta(p.priceUpdate, R)],
    data: data("refresh_perp_price", Uint8Array.of(p.market)),
  };
}
