// Client for shade_pool's hub (docs: solana/pool/README.md § The hub): one shielded balance per mint,
// which trades in every pool on the hub. Addresses, instruction builders, account decoders and the
// balance openings. Pools, prices, quotes and sealed orders stay in shadePool.ts, and the per-pool
// ledgers' builders there remain so that old balances can be withdrawn.
//
// test/shadeHub.test.ts checks every builder and decoder against the program's IDL, and the packed
// openings against vectors from @arcium-hq/client.
import { sha3_256 } from "@noble/hashes/sha3.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { type Instruction, type TransactionSigner, address } from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS, getCloseAccountInstruction, getCreateAssociatedTokenIdempotentInstruction, getSyncNativeInstruction } from "@solana-program/token";
import { getTransferSolInstruction } from "@solana-program/system";
import { MIN_LOCKED_SHARES } from "./amm";
import { serializeLE } from "./arcium/cryptography";
import {
  type EncryptedAmmLpOrder,
  type EncryptedAmmOrder,
  type EncryptedLpOrder,
  type EncryptedOrder,
  LEDGER_DELEGATE_FEE_TOPUP_LAMPORTS,
  type PoolState,
  R,
  RS,
  Reader,
  type RescueCipher,
  type ShadePoolCircuit,
  type ShadePoolConfig,
  type StoredOpening,
  W,
  WS,
  ammConfigAddress,
  bool,
  bytes32,
  concat,
  expectDiscriminator,
  hubAddress,
  hubCustodyAddress,
  isCurvePool,
  meta,
  pda,
  perpBookAddress,
  pubkey,
  queueAccounts,
  u128,
  u16,
  u64,
} from "./shadePool";
import { SYSTEM_PROGRAM, WSOL_MINT, ataAddress, ixDiscriminator, vaultAddress, withdrawIx as vaultWithdrawIx } from "./vault";

export { hubAddress, hubCustodyAddress, initHubCustodyIx } from "./shadePool";

/** Mints a delegate may have a cap for, and pools it may trade in. */
export const HUB_DELEGATE_SLOTS = 4;

export const holderAddress = (programId: string, owner: string) => pda(programId, [utf8ToBytes("holder"), pubkey(owner)]);
export const balanceAddress = (programId: string, mint: string, owner: string) => pda(programId, [utf8ToBytes("balance"), pubkey(mint), pubkey(owner)]);
export const lpPositionAddress = (programId: string, pool: string, owner: string) => pda(programId, [utf8ToBytes("lp"), pubkey(pool), pubkey(owner)]);

// ---- accounts -----------------------------------------------------------------------------------

export interface HubState {
  lastCallbackSlot: bigint;
  /** The first and last failed settle since anything succeeded; 0 when there is none. */
  failingSince: bigint;
  lastFailureSlot: bigint;
  exitMode: boolean;
  exitModeSlot: bigint;
}
/** Account sizes, discriminator included (Anchor InitSpace), for their rent. */
export const HOLDER_ACCOUNT_BYTES = 8 + 4 * 32 + 4 * 40 + 4 * 32 + 2 + 1 + 8 + 2 + 8 + 32 + 32 + 1;
export const BALANCE_ACCOUNT_BYTES = 8 + (16 + 32) + (16 + 64) + (16 + 32) + 4 * 32 + 8 + 8 + 8 + 32 + 8 + 3;
export const LP_POSITION_ACCOUNT_BYTES = 8 + 3 * (16 + 32) + 3 * 32 + 3;

export function decodeHub(data: Uint8Array): HubState {
  expectDiscriminator(data, "Hub");
  const r = new Reader(data);
  return { lastCallbackSlot: r.u64(), failingSince: r.u64(), lastFailureSlot: r.u64(), exitMode: r.bool(), exitModeSlot: r.u64() };
}

export interface HubDelegateLimits {
  /** The most of each mint one order may spend. A mint that isn't listed can't be spent. */
  caps: { mint: string; maxIn: bigint }[];
  /** The only pools the delegate may trade in. */
  pools: string[];
  maxTradesPerDay: number;
  canProvide: boolean;
}

export interface HolderState {
  owner: string;
  x25519: Uint8Array;
  /** null when no delegate is set. */
  delegate: string | null;
  delegateX25519: Uint8Array;
  limits: HubDelegateLimits;
  day: bigint;
  tradesToday: number;
  /** Slot of the one request in flight, 0 when none, and the pool it is for (null for a deposit or withdrawal). */
  pendingSince: bigint;
  pendingPool: string | null;
}

const orNull = (key: string) => (key === SYSTEM_PROGRAM ? null : key);

export function decodeHolder(data: Uint8Array): HolderState {
  expectDiscriminator(data, "Holder");
  const r = new Reader(data);
  const owner = r.key();
  const x25519 = r.bytes(32);
  const delegate = orNull(r.key());
  const delegateX25519 = r.bytes(32);
  const caps = Array.from({ length: HUB_DELEGATE_SLOTS }, () => ({ mint: r.key(), maxIn: r.u64() })).filter((c) => c.mint !== SYSTEM_PROGRAM);
  const pools = Array.from({ length: HUB_DELEGATE_SLOTS }, () => r.key()).filter((p) => p !== SYSTEM_PROGRAM);
  return {
    owner,
    x25519,
    delegate,
    delegateX25519,
    limits: { caps, pools, maxTradesPerDay: r.u16(), canProvide: r.bool() },
    day: r.i64(),
    tradesToday: r.u16(),
    pendingSince: r.u64(),
    pendingPool: orNull(r.key()),
  };
}

export interface BalanceState {
  opening: StoredOpening;
  agentView: StoredOpening;
  commitment: Uint8Array;
  mint: string;
  owner: string;
  /** The pool of the last order that touched it, and the epoch whose settle makes it free again. */
  unsettledPool: string | null;
  unsettledEpoch: bigint;
  /** A deposit whose credit hasn't landed. */
  pendingDeposit: bigint;
  pendingWithdraw: bigint;
  /** Withdrawn or refunded, but not delivered: `claimIx` pays it out. */
  claimable: bigint;
  funded: boolean;
  exited: boolean;
}

export function decodeBalance(data: Uint8Array): BalanceState {
  expectDiscriminator(data, "Balance");
  const r = new Reader(data);
  r.u128(); // bal_nonce
  r.cts(1); // bal (MXE-only)
  const opening = { nonce: r.u128(), ciphertexts: r.cts(2) };
  const agentView = { nonce: r.u128(), ciphertexts: r.cts(1) };
  const commitment = r.bytes(32);
  const [mint, owner, unsettledPool] = [r.key(), r.key(), orNull(r.key())];
  const [unsettledEpoch, pendingDeposit, pendingWithdraw] = [r.u64(), r.u64(), r.u64()];
  r.key(); // pending_withdraw_to
  return { opening, agentView, commitment, mint, owner, unsettledPool, unsettledEpoch, pendingDeposit, pendingWithdraw, claimable: r.u64(), funded: r.bool(), exited: r.bool() };
}

export interface LpPositionState {
  opening: StoredOpening;
  agentView: StoredOpening;
  commitment: Uint8Array;
  pool: string;
  owner: string;
  funded: boolean;
  exited: boolean;
}

export function decodeLpPosition(data: Uint8Array): LpPositionState {
  expectDiscriminator(data, "LpPosition");
  const r = new Reader(data);
  r.u128(); // shares_nonce
  r.cts(1); // shares (MXE-only)
  const opening = { nonce: r.u128(), ciphertexts: r.cts(1) };
  const agentView = { nonce: r.u128(), ciphertexts: r.cts(1) };
  return { opening, agentView, commitment: r.bytes(32), pool: r.key(), owner: r.key(), funded: r.bool(), exited: r.bool() };
}

/**
 * Whether a balance is free: its last order's epoch has settled. Until then it can't be withdrawn or
 * traded in another pool, only in the same one. `epoch` is the unsettled pool's.
 */
export const balanceSettled = (b: Pick<BalanceState, "unsettledPool" | "unsettledEpoch">, epoch: bigint | null) => b.unsettledPool === null || (epoch !== null && epoch >= b.unsettledEpoch);

// ---- openings -----------------------------------------------------------------------------------
// Openings are packed (arcis `Pack`): fields share a ciphertext, the widest first, 214 bits at most.

const U64 = (1n << 64n) - 1n;
const U128 = (1n << 128n) - 1n;
const open = (cipher: RescueCipher, s: StoredOpening) => cipher.decrypt(s.ciphertexts.map((c) => Array.from(c)), serializeLE(s.nonce, 16));

export interface BalanceOpening {
  amount: bigint;
  /** Of `amount`, still in the unsettled pool's reserve. Meaningless once its epoch has settled. */
  owedIn: bigint;
  /** Spent, but still in the hub until that settle. */
  owedOut: bigint;
  salt: bigint;
  /** false when the last request was refused. */
  ok: boolean;
}

/** Decrypt the owner's opening, offline. Trust it only if `balanceOpeningMatches`. */
export function decryptBalance(cipher: RescueCipher, stored: StoredOpening): BalanceOpening {
  const [a, b] = open(cipher, stored) as [bigint, bigint];
  return { salt: a & U128, amount: (a >> 128n) & U64, ok: ((a >> 192n) & 1n) === 1n, owedIn: b & U64, owedOut: (b >> 64n) & U64 };
}
export interface SharesOpening {
  shares: bigint;
  salt: bigint;
  ok: boolean;
}
export function decryptShares(cipher: RescueCipher, stored: StoredOpening): SharesOpening {
  const [a] = open(cipher, stored) as [bigint];
  return { salt: a & U128, shares: (a >> 128n) & U64, ok: ((a >> 192n) & 1n) === 1n };
}
/**
 * The delegate's view of a balance (or of a position's shares). It has no salt, so it can't be checked
 * against the commitment. null when it is sealed to another key: what that decrypts to is a random field
 * element, never as small as an amount and a flag.
 */
export function decryptAgentView(cipher: RescueCipher, stored: StoredOpening): { amount: bigint; ok: boolean } | null {
  const [a] = open(cipher, stored) as [bigint];
  if (a >> 65n !== 0n) return null;
  return { amount: a & U64, ok: ((a >> 64n) & 1n) === 1n };
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
export const balanceCommitment = (o: Pick<BalanceOpening, "amount" | "owedIn" | "owedOut" | "salt">) => sha3_256(concat(u64(o.amount), u64(o.owedIn), u64(o.owedOut), u128(o.salt)));
export const sharesCommitment = (o: Pick<SharesOpening, "shares" | "salt">) => sha3_256(concat(u64(o.shares), u128(o.salt)));
export const balanceOpeningMatches = (o: BalanceOpening, commitment: Uint8Array) => same(balanceCommitment(o), commitment);
export const sharesOpeningMatches = (o: SharesOpening, commitment: Uint8Array) => same(sharesCommitment(o), commitment);

// ---- instructions -------------------------------------------------------------------------------

export type Unsettled = Pick<BalanceState, "unsettledPool"> | null;
/** Anchor reads an absent optional account as the program id. */
export const optional = (programId: string, key: string | null | undefined, role = R) => (key ? meta(key, role) : meta(programId, R));

export async function initHubIx(p: { programId: string; payer: string }): Promise<Instruction> {
  return { programAddress: address(p.programId), accounts: [meta(p.payer, WS), meta(await hubAddress(p.programId), W), meta(SYSTEM_PROGRAM, R)], data: ixDiscriminator("init_hub") };
}

export async function initHolderIx(p: { programId: string; owner: string; x25519: Uint8Array }): Promise<Instruction> {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.owner, WS), meta(await holderAddress(p.programId, p.owner), W), meta(SYSTEM_PROGRAM, R)],
    data: concat(ixDiscriminator("init_holder"), bytes32(p.x25519, "x25519 key")),
  };
}

export async function initBalanceIx(p: { programId: string; owner: string; mint: string }): Promise<Instruction> {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.owner, WS), meta(p.mint, R), meta(await balanceAddress(p.programId, p.mint, p.owner), W), meta(SYSTEM_PROGRAM, R)],
    data: ixDiscriminator("init_balance"),
  };
}

export async function initLpPositionIx(p: { programId: string; owner: string; pool: string }): Promise<Instruction> {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.owner, WS), meta(p.pool, R), meta(await lpPositionAddress(p.programId, p.pool, p.owner), W), meta(SYSTEM_PROGRAM, R)],
    data: ixDiscriminator("init_lp_position"),
  };
}

export interface HubDelegate extends HubDelegateLimits {
  delegate: string;
  delegateX25519: Uint8Array;
}

export async function setHolderDelegateIx(p: { programId: string; owner: string } & HubDelegate): Promise<Instruction> {
  if (p.caps.length > HUB_DELEGATE_SLOTS || p.pools.length > HUB_DELEGATE_SLOTS) throw new Error(`at most ${HUB_DELEGATE_SLOTS} mints and ${HUB_DELEGATE_SLOTS} pools`);
  const slots = Array.from({ length: HUB_DELEGATE_SLOTS }, (_, i) => i);
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.owner, RS), meta(await holderAddress(p.programId, p.owner), W)],
    data: concat(
      ixDiscriminator("set_holder_delegate"),
      pubkey(p.delegate),
      bytes32(p.delegateX25519, "delegate x25519 key"),
      ...slots.flatMap((i) => [pubkey(p.caps[i]?.mint ?? SYSTEM_PROGRAM), u64(p.caps[i]?.maxIn ?? 0n)]),
      ...slots.map((i) => pubkey(p.pools[i] ?? SYSTEM_PROGRAM)),
      u16(p.maxTradesPerDay),
      bool(p.canProvide),
    ),
  };
}

export async function revokeHolderDelegateIx(p: { programId: string; owner: string }): Promise<Instruction> {
  return { programAddress: address(p.programId), accounts: [meta(p.owner, RS), meta(await holderAddress(p.programId, p.owner), W)], data: ixDiscriminator("revoke_holder_delegate") };
}

/** `balance` is the owner's current balance of the mint: its unsettled pool lets the owed amounts reset. */
export async function hubDepositIx(p: { cfg: ShadePoolConfig; owner: string; mint: string; balance: Unsettled; source: string; offset: bigint; amount: bigint }): Promise<Instruction> {
  const id = p.cfg.programId;
  return {
    programAddress: address(id),
    accounts: [
      ...(await queueAccounts(p.cfg, "deposit_v5", p.offset, p.owner)),
      meta(await hubAddress(id), R),
      meta(await holderAddress(id, p.owner), W),
      meta(await balanceAddress(id, p.mint, p.owner), W),
      meta(p.source, W),
      meta(await hubCustodyAddress(id, p.mint), W),
      optional(id, p.balance?.unsettledPool),
      meta(TOKEN_PROGRAM_ADDRESS, R),
    ],
    data: concat(ixDiscriminator("hub_deposit"), u64(p.offset), u64(p.amount)),
  };
}

/** `destination` must be a token account the owner holds. Refused while the balance is unsettled. */
export async function hubWithdrawIx(p: { cfg: ShadePoolConfig; owner: string; mint: string; balance: Unsettled; destination: string; offset: bigint; amount: bigint }): Promise<Instruction> {
  const id = p.cfg.programId;
  return {
    programAddress: address(id),
    accounts: [
      ...(await queueAccounts(p.cfg, "withdraw_v5", p.offset, p.owner)),
      meta(await hubAddress(id), R),
      meta(await holderAddress(id, p.owner), W),
      meta(await balanceAddress(id, p.mint, p.owner), W),
      meta(await hubCustodyAddress(id, p.mint), R),
      meta(p.destination, R),
      optional(id, p.balance?.unsettledPool),
    ],
    data: concat(ixDiscriminator("hub_withdraw"), u64(p.offset), u64(p.amount)),
  };
}

/** Pays out what a withdrawal or a failed deposit left claimable. */
export async function claimIx(p: { programId: string; owner: string; mint: string; destination: string }): Promise<Instruction> {
  return {
    programAddress: address(p.programId),
    accounts: [
      meta(p.owner, RS),
      meta(await hubAddress(p.programId), R),
      meta(await balanceAddress(p.programId, p.mint, p.owner), W),
      meta(await hubCustodyAddress(p.programId, p.mint), W),
      meta(p.destination, W),
      meta(TOKEN_PROGRAM_ADDRESS, R),
    ],
    data: ixDiscriminator("claim"),
  };
}

export type HubPool = Pick<PoolState, "baseMint" | "quoteMint" | "reserveBase" | "reserveQuote" | "priceSource">;

/**
 * A sealed swap or liquidity order in any hub pool. `order` comes from shadePool.ts: `encryptOrder` or
 * `encryptLpOrder` for an oracle pool, `encryptAmmOrder` or `encryptAmmLpOrder` for a curve pool. `payer`
 * is the owner or the delegate; `balances` the owner's current ones. A liquidity order needs the owner's
 * position account to exist.
 */
export async function hubOrderIx(p: {
  cfg: ShadePoolConfig;
  kind: "swap" | "provide";
  payer: string;
  owner: string;
  pool: string;
  poolState: HubPool;
  balances: { quote: Unsettled; base: Unsettled };
  offset: bigint;
  order: EncryptedOrder | EncryptedLpOrder | EncryptedAmmOrder | EncryptedAmmLpOrder;
}): Promise<Instruction> {
  const id = p.cfg.programId;
  const s = p.poolState;
  const curve = isCurvePool(s);
  const swap = p.kind === "swap";
  const [circuit, ix, cts]: [ShadePoolCircuit, string, number] = curve ? (swap ? ["swap_amm_v5", "hub_swap_amm", 3] : ["provide_amm_v5", "hub_provide_amm", 4]) : swap ? ["swap_v5", "hub_swap", 2] : ["provide_v5", "hub_provide", 3];
  if (p.order.ciphertexts.length !== cts) throw new Error(`${ix} takes ${cts} ciphertexts: the order is for the other kind of pool`);
  const other = (b: Unsettled) => optional(id, b?.unsettledPool === p.pool ? null : b?.unsettledPool);
  return {
    programAddress: address(id),
    accounts: [
      ...(await queueAccounts(p.cfg, circuit, p.offset, p.payer)),
      meta(p.pool, W),
      meta(await hubAddress(id), R),
      meta(await holderAddress(id, p.owner), W),
      meta(await balanceAddress(id, s.quoteMint, p.owner), R),
      meta(await balanceAddress(id, s.baseMint, p.owner), R),
      ...(swap ? [] : [meta(await lpPositionAddress(id, p.pool, p.owner), R)]),
      other(p.balances.quote),
      other(p.balances.base),
      meta(s.reserveBase, R),
      meta(s.reserveQuote, R),
      ...(curve ? (swap ? [meta(await ammConfigAddress(id, p.pool), R)] : []) : [meta(await perpBookAddress(id, p.pool), R)]),
    ],
    data: concat(ixDiscriminator(ix), u64(p.offset), bytes32(p.order.pubkey, "order key"), u128(p.order.nonce), ...p.order.ciphertexts.map((c) => bytes32(c, "order ciphertext"))),
  };
}

/** What a pool on the hub runs, besides perps. */
export const hubPoolCircuits = (pool: Pick<PoolState, "priceSource">): ShadePoolCircuit[] => [
  "settle_epoch_v2",
  "deposit_v5",
  "withdraw_v5",
  ...(isCurvePool(pool) ? (["swap_amm_v5", "provide_amm_v5"] as const) : (["swap_v5", "provide_v5"] as const)),
];

/** The shares users hold. A curve pool's locked shares belong to nobody. */
export function usersShares(s: Pick<PoolState, "priceSource" | "totalShares" | "protocolShares">): bigint {
  const n = s.totalShares - s.protocolShares - (isCurvePool(s) ? MIN_LOCKED_SHARES : 0n);
  return n > 0n ? n : 0n;
}

/**
 * Why this pool can't move to the hub now; null when it can. The program checks the same (`check_migration`),
 * except the circuits: it would move the pool without them, and nobody could trade there until they exist.
 */
export function hubMoveBlock(
  s: Pick<PoolState, "onHub" | "exitMode" | "flowSeeded" | "ordersInEpoch" | "swapsPending" | "settleSince" | "closing" | "priceSource" | "totalShares" | "protocolShares">,
  at: { hubReady: boolean; circuitsReady: boolean; hasPerps: boolean },
): string | null {
  if (s.onHub) return "The pool is already on the hub.";
  if (!at.hubReady) return "The hub isn't set up on this cluster yet.";
  if (!at.circuitsReady) return "The hub's circuits aren't registered on this cluster yet. Nobody could trade in the pool until they are.";
  if (s.exitMode) return "The pool is in exit mode, so it can't move.";
  if (at.hasPerps) return "The pool has perps from before the hub, so it can't move.";
  if (!s.flowSeeded) return "Start the pool's first epoch first.";
  if (s.ordersInEpoch !== 0 || s.swapsPending !== 0 || s.settleSince !== 0n || s.closing) return "Wait for the epoch to settle. A pool can only move between epochs.";
  if (usersShares(s) > 0n) return `Users still hold ${usersShares(s)} shares in the pool. They have to take their liquidity out first.`;
  return null;
}

/** The pool's LP authority moves an idle pool that holds no user's shares onto the hub. One-way. */
export async function migratePoolToHubIx(p: { programId: string; lpAuthority: string; pool: string; baseMint: string; quoteMint: string }): Promise<Instruction> {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.lpAuthority, RS), meta(p.pool, W), meta(await hubCustodyAddress(p.programId, p.baseMint), R), meta(await hubCustodyAddress(p.programId, p.quoteMint), R), meta(await perpBookAddress(p.programId, p.pool), R)],
    data: ixDiscriminator("migrate_pool_to_hub"),
  };
}

// ---- exit mode ----------------------------------------------------------------------------------

/** Anyone: a hub pool into exit mode, when `holder`'s order there, a liquidation of `perpLedger`, or (with neither) its settle stalled. */
export async function exitPoolIx(p: { programId: string; caller: string; pool: string; holder?: string; ledger?: string; perpLedger?: string }): Promise<Instruction> {
  const id = p.programId;
  return {
    programAddress: address(id),
    accounts: [meta(p.caller, RS), meta(await hubAddress(id), R), meta(p.pool, W), optional(id, p.holder), optional(id, p.ledger), optional(id, p.perpLedger), meta(await perpBookAddress(id, p.pool), W)],
    data: ixDiscriminator("exit_pool"),
  };
}

/** Anyone: the whole hub into exit mode, when `holder`'s request got no answer for a day, or settles failed for one. */
export async function exitHubIx(p: { programId: string; caller: string; holder?: string }): Promise<Instruction> {
  return { programAddress: address(p.programId), accounts: [meta(p.caller, RS), meta(await hubAddress(p.programId), W), optional(p.programId, p.holder)], data: ixDiscriminator("exit_hub") };
}

/** Anyone: releases an owner whose order was on a pool now in exit mode. */
export async function clearExitedRequestIx(p: { programId: string; pool: string; owner: string }): Promise<Instruction> {
  return { programAddress: address(p.programId), accounts: [meta(p.pool, R), meta(await holderAddress(p.programId, p.owner), W)], data: ixDiscriminator("clear_exited_request") };
}

const openingArgs = (o: Omit<BalanceOpening, "ok">) => [u64(o.amount), u64(o.owedIn), u64(o.owedOut), u128(o.salt)];

/** The unsettled pool is in exit mode, the hub isn't: moves what the epoch owed, and frees the balance. */
export async function exitSettleBalanceIx(p: { programId: string; owner: string; mint: string; pool: string; reserve: string; opening: Omit<BalanceOpening, "ok"> }): Promise<Instruction> {
  const id = p.programId;
  return {
    programAddress: address(id),
    accounts: [
      meta(p.owner, RS),
      meta(await hubAddress(id), R),
      meta(p.pool, R),
      meta(await balanceAddress(id, p.mint, p.owner), W),
      meta(await hubCustodyAddress(id, p.mint), W),
      meta(p.reserve, W),
      meta(TOKEN_PROGRAM_ADDRESS, R),
    ],
    data: concat(ixDiscriminator("exit_settle_balance"), ...openingArgs(p.opening)),
  };
}

/** The hub is in exit mode: opens a balance and pays it out. `unsettled` is its unsettled pool and that pool's reserve of the mint. */
export async function exitWithdrawBalanceIx(p: {
  programId: string;
  owner: string;
  mint: string;
  destination: string;
  unsettled?: { pool: string; reserve: string };
  opening: Omit<BalanceOpening, "ok">;
  /** Take what the reserve has now rather than wait for others to exit. */
  acceptShortfall?: boolean;
}): Promise<Instruction> {
  const id = p.programId;
  return {
    programAddress: address(id),
    accounts: [
      meta(p.owner, RS),
      meta(await hubAddress(id), R),
      meta(await balanceAddress(id, p.mint, p.owner), W),
      meta(await hubCustodyAddress(id, p.mint), W),
      meta(p.destination, W),
      optional(id, p.unsettled?.pool),
      optional(id, p.unsettled?.reserve, W),
      meta(TOKEN_PROGRAM_ADDRESS, R),
    ],
    data: concat(ixDiscriminator("exit_withdraw_balance"), ...openingArgs(p.opening), bool(p.acceptShortfall ?? false)),
  };
}

/** A pool in exit mode, after its LP delay: opens a position and pays its shares from the reserve. */
export async function exitRedeemPositionIx(p: { programId: string; owner: string; pool: string; poolState: HubPool; ownerBase: string; ownerQuote: string; opening: Omit<SharesOpening, "ok">; preferBase: boolean }): Promise<Instruction> {
  const id = p.programId;
  const s = p.poolState;
  return {
    programAddress: address(id),
    accounts: [
      meta(p.owner, RS),
      meta(p.pool, W),
      meta(await lpPositionAddress(id, p.pool, p.owner), W),
      meta(await balanceAddress(id, s.quoteMint, p.owner), R),
      meta(await balanceAddress(id, s.baseMint, p.owner), R),
      meta(s.reserveBase, W),
      meta(s.reserveQuote, W),
      meta(p.ownerBase, W),
      meta(p.ownerQuote, W),
      meta(TOKEN_PROGRAM_ADDRESS, R),
      meta(await perpBookAddress(id, p.pool), R),
    ],
    data: concat(ixDiscriminator("exit_redeem_position"), u64(p.opening.shares), u128(p.opening.salt), bool(p.preferBase)),
  };
}

// ---- composed owner flows (the browser signs these) ----------------------------------------------

/** The accounts an owner still needs before depositing or trading `mints`. */
export async function hubSetupIxs(p: { programId: string; owner: string; x25519: Uint8Array; hasHolder: boolean; missingBalances: string[] }): Promise<Instruction[]> {
  return [...(p.hasHolder ? [] : [await initHolderIx(p)]), ...(await Promise.all(p.missingBalances.map((mint) => initBalanceIx({ programId: p.programId, owner: p.owner, mint }))))];
}

interface OwnerMove {
  cfg: ShadePoolConfig;
  owner: TransactionSigner;
  mint: string;
  balance: Unsettled;
  offset: bigint;
  amount: bigint;
}
const makeAta = (owner: TransactionSigner, ata: string, mint: string) => getCreateAssociatedTokenIdempotentInstruction({ payer: owner, ata: address(ata), owner: owner.address, mint: address(mint) });
const closeAta = (owner: TransactionSigner, ata: string) => getCloseAccountInstruction({ account: address(ata), destination: owner.address, owner });

/** Deposit from the owner's wallet. SOL is wrapped and unwrapped in the same transaction, so no wSOL is left behind. */
export async function hubDepositFromWalletIxs(p: OwnerMove): Promise<Instruction[]> {
  const source = await ataAddress(p.owner.address, p.mint);
  const dep = await hubDepositIx({ ...p, owner: p.owner.address, source });
  if (p.mint !== WSOL_MINT) return [dep];
  return [makeAta(p.owner, source, p.mint), getTransferSolInstruction({ source: p.owner, destination: address(source), amount: p.amount }), getSyncNativeInstruction({ account: address(source) }), dep, closeAta(p.owner, source)];
}

/** Withdraw to the owner's token account, created if missing. Tokens arrive when the callback lands; wSOL is unwrapped after that (`unwrapSolIxs`). */
export async function hubWithdrawToWalletIxs(p: OwnerMove): Promise<Instruction[]> {
  const destination = await ataAddress(p.owner.address, p.mint);
  return [makeAta(p.owner, destination, p.mint), await hubWithdrawIx({ ...p, owner: p.owner.address, destination })];
}

/** "Move to private": the owner's public shade_vault → their token account → the hub, in one transaction. */
export async function hubShieldFromVaultIxs(p: OwnerMove & { vaultProgramId: string }): Promise<Instruction[]> {
  const owner = p.owner.address;
  const ownerToken = await ataAddress(owner, p.mint);
  const vault = await vaultAddress(p.vaultProgramId, owner);
  return [
    makeAta(p.owner, ownerToken, p.mint),
    vaultWithdrawIx({ programId: p.vaultProgramId, owner, vault, mint: p.mint, vaultToken: await ataAddress(vault, p.mint), ownerToken, amount: p.amount }),
    await hubDepositIx({ ...p, owner, source: ownerToken }),
    ...(p.mint === WSOL_MINT ? [closeAta(p.owner, ownerToken)] : []),
  ];
}

/** Pay a claimable amount to the owner's wallet, as SOL when it is wSOL. */
export async function claimToWalletIxs(p: { programId: string; owner: TransactionSigner; mint: string }): Promise<Instruction[]> {
  const destination = await ataAddress(p.owner.address, p.mint);
  return [makeAta(p.owner, destination, p.mint), await claimIx({ ...p, owner: p.owner.address, destination }), ...(p.mint === WSOL_MINT ? [closeAta(p.owner, destination)] : [])];
}

/** Name the enclave's delegate and send it SOL for fees, in one transaction. */
export async function setHolderDelegateIxs(p: { programId: string; owner: TransactionSigner; feeTopUpLamports?: bigint } & HubDelegate): Promise<Instruction[]> {
  const topUp = p.feeTopUpLamports ?? LEDGER_DELEGATE_FEE_TOPUP_LAMPORTS;
  const set = await setHolderDelegateIx({ ...p, owner: p.owner.address });
  return topUp > 0n ? [set, getTransferSolInstruction({ source: p.owner, destination: address(p.delegate), amount: topUp })] : [set];
}
