// shade_pool perps (solana/pool/programs/shade_pool/src/perps.rs): the accounts and instructions the
// liquidation keeper needs. The math is perps.ts. Account layouts and instructions are checked against
// the program's IDL in test/shadePerps.test.ts.
import { AccountRole, type Address, type Instruction, address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { type BorrowIndexes, MARKETS, type OpenInterest, type PerpParams, type Position, U64_MAX, advanceBorrowIndex } from "./perps";
import { type PoolState, Reader, type ShadePoolConfig, type StoredOpening, expectDiscriminator, type ledgerCipher, perpBookAddress, queueAccounts } from "./shadePool";
import { ixDiscriminator } from "./vault";
import { serializeLE } from "./arcium/cryptography";

/** Positions one owner may hold at once, each in its own account (perps.rs `PERP_SLOTS`). */
export const PERP_SLOTS = 3;
/** Liquidations accept this many times the confidence that trades do (perps.rs `LIQ_CONF_X`). */
export const LIQ_CONF_X = 4;
const SYMBOLS = ["SOL", "BTC", "ETH"];

const meta = (a: string, role: AccountRole) => ({ address: address(a), role });
const R = AccountRole.READONLY;
const W = AccountRole.WRITABLE;

export async function perpLedgerAddress(programId: string, ledger: string, slot: number): Promise<Address> {
  const seeds = [utf8ToBytes("perp"), getAddressEncoder().encode(address(ledger)), Uint8Array.of(slot)];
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
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const times = <T>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));

export function decodePerpBook(data: Uint8Array): PerpBookState {
  expectDiscriminator(data, "PerpBook");
  const r = new Reader(data);
  r.u128(); // book_nonce
  r.cts(6); // book (encrypted)
  const pool = r.key();
  const seeded = r.bool();
  r.u64(); // seeding_since
  const keeper = r.key();
  const keeperX25519 = r.bytes(32);
  r.key(); // next_keeper
  r.bytes(32); // next_keeper_x25519
  r.i64(); // next_keeper_at
  const [openCloseFeeBps, liqFeeBps, maxUtilizationBps, addBufferBps, borrowBaseBpsPerHour, borrowSlopeBpsPerHour, maxProfitX100, kConfBps] = times(8, () => BigInt(r.u16())) as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];
  const maxPriceAgeSecs = r.u64();
  const liqCooldownSlots = r.u64();
  const feedIds: string[] = [];
  const markets = times(MARKETS, (i) => {
    feedIds.push(hex(r.bytes(32)));
    const maxConfBps = BigInt(r.u16());
    const spreadBps = BigInt(r.u16());
    const maxLeverageX100 = BigInt(r.u16());
    const maintMarginBps = BigInt(r.u16());
    return { symbol: SYMBOLS[i]!, baseBacked: i === 0, maxLeverageX100, maintMarginBps, maxSideValueQuote: r.u64(), spreadBps, maxConfBps };
  });
  const params: PerpParams = { openCloseFeeBps, liqFeeBps, maxUtilizationBps, addBufferBps, borrowBaseBpsPerHour, borrowSlopeBpsPerHour, maxProfitX100, kConfBps, markets };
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
  return { pool, seeded, keeper, keeperX25519, params, feedIds, maxPriceAgeSecs, liqCooldownSlots, startsAt, prices, indexes, accruedAt, utilQuoteBps, utilBaseBps, openCapQuote, holdQuote, holdBase, revealed };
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

export interface PerpLedgerState {
  keeperCopy: StoredOpening;
  /** The x25519 key `keeperCopy` is sealed to. */
  keeperKey: Uint8Array;
  pool: string;
  owner: string;
  ledger: string;
  slot: number;
  /** An order has landed here. Says nothing about whether a position is open. */
  used: boolean;
  /** Slot the liquidation in flight was queued at; 0 when none is. */
  liquidatingSince: bigint;
  exited: boolean;
}

/** Where `pool` starts in a PerpLedger account, for a getProgramAccounts filter. */
export const PERP_LEDGER_POOL_OFFSET = 8 + (16 + 2 * 32) + (16 + 8 * 32) + (16 + 2 * 32) + 32 + 32;

export function decodePerpLedger(data: Uint8Array): PerpLedgerState {
  expectDiscriminator(data, "PerpLedger");
  const r = new Reader(data);
  r.u128(); // pos_nonce
  r.cts(2); // pos (MXE-only)
  r.u128(); // opening_nonce
  r.cts(8); // opening (the owner's)
  const keeperCopy = { nonce: r.u128(), ciphertexts: r.cts(2) };
  const keeperKey = r.bytes(32);
  r.bytes(32); // commitment
  const pool = r.key();
  const owner = r.key();
  const ledger = r.key();
  const slot = r.u8();
  const used = r.bool();
  r.u64(); // epoch
  const liquidatingSince = r.u64();
  r.u64(); // prior_swap_epoch
  r.u64(); // last_check_slot
  return { keeperCopy, keeperKey, pool, owner, ledger, slot, used, liquidatingSince, exited: r.bool() };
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

// ---- instructions -------------------------------------------------------------------------------

const u64 = (n: bigint) => serializeLE(n, 8);
const data = (name: string, ...args: Uint8Array[]) => Uint8Array.from([ixDiscriminator(name), ...args].flatMap((x) => Array.from(x)));

/** Check one position against the stored prices, and close it if it is under water. Anyone may; only the keeper has no cooldown. */
export async function liquidateIx(p: { cfg: ShadePoolConfig; payer: string; pool: string; ledger: string; perpLedger: string; reserveBase: string; reserveQuote: string; offset: bigint }): Promise<Instruction> {
  return {
    programAddress: address(p.cfg.programId),
    accounts: [
      ...(await queueAccounts(p.cfg, "liquidate_v3", p.offset, p.payer)),
      meta(p.pool, W),
      meta(p.ledger, W),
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
