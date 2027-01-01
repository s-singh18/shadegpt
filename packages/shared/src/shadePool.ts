// Client for the shade_pool program (solana/pool, Arcium): addresses, instruction encoders, the
// Pool and Ledger decoders, the pool's quote math and the ledger cipher. The browser (Swap and Pool
// pages), the agent (ConfidentialSwapExecutor, keeper) and the tests build from this one file, so
// they can never disagree about a layout or a rounding.
//
// Hand-written rather than generated, like vault.ts. test/shadePool.test.ts checks every
// discriminator and account list against a checked-in copy of the devnet IDL, the Arcium PDAs
// against @arcium-hq/client, and the cipher against vectors from the real package.
//
// Imported as "@shade/shared/shadePool", not from the package index: several names (withdrawIx,
// depositIx…) would collide with vault.ts.
//
// Units: `price`, `ask` and `bid` are quote base units per whole base token (the program's unit).
// Amounts are base units of their mint.
import { sha256 } from "@noble/hashes/sha2.js";
import { sha3_256 } from "@noble/hashes/sha3.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { x25519 } from "@noble/curves/ed25519.js";
import {
  AccountRole,
  type Address,
  type Instruction,
  type TransactionSigner,
  address,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
} from "@solana/kit";
import {
  TOKEN_PROGRAM_ADDRESS,
  getCloseAccountInstruction,
  getCreateAssociatedTokenIdempotentInstruction,
  getSyncNativeInstruction,
} from "@solana-program/token";
import { getTransferSolInstruction } from "@solana-program/system";
import { RescueCipher } from "./arcium/rescueCipher";
import { deserializeLE, serializeLE } from "./arcium/cryptography";
import { POOL_PRICE_SOURCE } from "./pythPull";
import { AMM_CONFIG_SEED, AMM_POOL_SEED, type AmmParams, MIN_STALL_SLOTS } from "./amm";
import { SYSTEM_PROGRAM, WSOL_MINT, accountDiscriminator, ataAddress, ixDiscriminator, vaultAddress, withdrawIx as vaultWithdrawIx } from "./vault";

export { RescueCipher };

// ---- constants ----------------------------------------------------------------------------------

/** Deployed 2026-12-24. The localnet build uses 9jq8…fLcan. */
export const DEVNET_SHADE_POOL_PROGRAM_ID = "FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo";
export const LOCALNET_SHADE_POOL_PROGRAM_ID = "9jq8yjLzeEJVsPUJZ3PQNoA9Ncz16F5JCu8w7K5fLcan";
/** Arcium's devnet cluster (solana/pool/Arcium.toml). Localnet is 0. */
export const ARCIUM_DEVNET_CLUSTER_OFFSET = 456;
export const ARCIUM_PROGRAM_ID = "Arcj82pX7HxYKLR92qvgZUAd7vGS1k4hQvAFcPATFdEQ";
/** Fixed Arcium accounts every queue instruction names (the IDL pins them). */
export const ARCIUM_FEE_POOL = "G2sRWJvi3xoyh5k2gY49eG9L8YhAEWQPtNb1zb1GXTtC";
export const ARCIUM_CLOCK = "7EbMUTLo5DjdzbN7s8BXeZwXzEwNQb1hScfRvWg8a6ot";
/** Pyth SOL/USD feed id (hex), the feed the devnet pool pins. */
export const PYTH_SOL_USD_FEED_ID = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
/**
 * Devnet `PriceUpdateV2` accounts on SOL/USD; `refresh_price` accepts any of them. First, the
 * shard-0 push account of Pyth's push oracle (measured 2026-12-24: about 30 s old, older than a
 * 15 s pool accepts, so a fresh update has to be posted first). Second, a third-party account that
 * was rewritten every ~2 s on 2026-12-23 and had gone stale (minutes old) by 2026-12-24.
 */
export const DEVNET_PYTH_SOL_USD_ACCOUNTS = ["7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE", "HB9yUZ6mchjhWLU7EYxYNPH2Yox4uiJuSYN2KxtZ5i9T"];
/**
 * The shard-0 SOL/USD push account: `PythSolanaReceiver.getPriceFeedAccountAddress(0, feed)`, the
 * same address on every cluster. Posting a Hermes update (`@shade/shared/pythPost`) rewrites it, so
 * it is the account a swap refreshes from once a fresh price has been posted.
 */
export const PYTH_SOL_USD_PUSH_ACCOUNT = "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";
/** The feeds a pool's perps price from, by market: SOL, BTC, ETH. The program pins the last two (perps.rs `PINNED_FEEDS`). */
export const PERP_FEED_IDS: readonly string[] = [
  PYTH_SOL_USD_FEED_ID,
  "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
];
/** Pyth's push oracle program, which owns the address (not the data) of each feed's push account. */
export const PYTH_PUSH_PROGRAM = "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT";
/** A feed's shard-0 push account: where a posted price is written, and refreshed from. */
export async function pythPushAccount(feedId: string): Promise<Address> {
  const id = Uint8Array.from(feedId.match(/../g)!, (h) => parseInt(h, 16));
  return (await getProgramDerivedAddress({ programAddress: address(PYTH_PUSH_PROGRAM), seeds: [new Uint8Array(2), id] }))[0];
}

/**
 * The pool's circuits. v2 (2026-12-25) added reserve shares to every balance, so each circuit was
 * renamed: Arcium pins a comp def by its circuit's hash, and new names give fresh comp-def PDAs.
 */
export const SHADE_POOL_CIRCUITS = ["deposit_v2", "swap_v2", "provide_v2", "settle_epoch_v2", "withdraw_v2"] as const;
/** Curve pools' circuits (release shade-pool-circuits-v4). Kept apart: a cluster without them still runs oracle pools. */
export const SHADE_POOL_AMM_CIRCUITS = ["swap_amm_v4", "provide_amm_v4"] as const;
/** The perps circuits, on oracle pools only (shadePerps.ts). */
export const SHADE_POOL_PERP_CIRCUITS = ["perp_v5", "liquidate_v5", "collect_v5", "settle_epoch_v3"] as const;
/** The hub's circuits (shadeHub.ts): one balance per mint for every pool. */
export const SHADE_POOL_HUB_CIRCUITS = ["deposit_v5", "withdraw_v5", "swap_v5", "swap_amm_v5", "provide_v5", "provide_amm_v5"] as const;
/** Private transfers (shadeNotes.ts). */
export const SHADE_POOL_NOTE_CIRCUITS = ["send_v6", "claim_v6"] as const;
export type ShadePoolCircuit = (typeof SHADE_POOL_CIRCUITS)[number] | (typeof SHADE_POOL_AMM_CIRCUITS)[number] | (typeof SHADE_POOL_PERP_CIRCUITS)[number] | (typeof SHADE_POOL_HUB_CIRCUITS)[number] | (typeof SHADE_POOL_NOTE_CIRCUITS)[number];

/** Share values are quote base units per share × SHARE_SCALE (`Pool::share_value_e9`). */
export const SHARE_SCALE = 1_000_000_000n;
/** The pool's hourly share-value history: NAV_POINTS points, at most one per NAV_INTERVAL_SECS. */
export const NAV_POINTS = 32;
export const NAV_INTERVAL_SECS = 3600n;

const BPS = 10_000n;
const U64_MAX = (1n << 64n) - 1n;

/** The shade_pool program a cluster uses unless the deployment names another. */
export function defaultShadePoolProgramId(cluster: string): string | null {
  if (cluster === "devnet") return DEVNET_SHADE_POOL_PROGRAM_ID;
  if (cluster === "localnet") return LOCALNET_SHADE_POOL_PROGRAM_ID;
  return null;
}

/** Everything that identifies one deployment of the pool: program, Arcium cluster, pair. */
export interface ShadePoolConfig {
  programId: string;
  clusterOffset: number;
  baseMint: string;
  quoteMint: string;
}

// ---- encoding -----------------------------------------------------------------------------------

function uint(n: bigint, bytes: number): Uint8Array {
  if (n < 0n || n >= 1n << BigInt(bytes * 8)) throw new Error(`u${bytes * 8} out of range`);
  return serializeLE(n, bytes);
}
const u8 = (n: number) => uint(BigInt(n), 1);
export const u16 = (n: number) => uint(BigInt(n), 2);
const u32 = (n: number) => uint(BigInt(n), 4);
export const u64 = (n: bigint) => uint(n, 8);
const i64 = (n: bigint) => uint(BigInt.asUintN(64, n), 8);
export const u128 = (n: bigint) => uint(n, 16);
export const bool = (b: boolean) => u8(b ? 1 : 0);

export function bytes32(b: Uint8Array, what: string): Uint8Array {
  if (b.length !== 32) throw new Error(`${what} must be 32 bytes`);
  return b;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export const pubkey = (a: string) => getAddressEncoder().encode(address(a)) as Uint8Array;
export const meta = (a: string, role: AccountRole) => ({ address: address(a), role });
export const R = AccountRole.READONLY;
export const W = AccountRole.WRITABLE;
export const WS = AccountRole.WRITABLE_SIGNER;
export const RS = AccountRole.READONLY_SIGNER;

// ---- addresses ----------------------------------------------------------------------------------

export async function pda(programId: string, seeds: Uint8Array[]): Promise<Address> {
  const [a] = await getProgramDerivedAddress({ programAddress: address(programId), seeds });
  return a;
}

export const poolAddress = (programId: string, baseMint: string, quoteMint: string) =>
  pda(programId, [utf8ToBytes("pool_v2"), pubkey(baseMint), pubkey(quoteMint)]);

/** The pool's perps book. An empty account unless `init_perps` ran; every instruction that touches the reserve names it. */
export const perpBookAddress = (programId: string, pool: string) => pda(programId, [utf8ToBytes("perp_book"), pubkey(pool)]);

export const ledgerAddress = (programId: string, pool: string, owner: string) => pda(programId, [utf8ToBytes("ledger"), pubkey(pool), pubkey(owner)]);

/** The pool's four token accounts, PDAs of the pool and each mint. */
export async function poolVaultAddresses(programId: string, pool: string, baseMint: string, quoteMint: string) {
  const v = (seed: string, mint: string) => pda(programId, [utf8ToBytes(seed), pubkey(pool), pubkey(mint)]);
  const [custodyBase, custodyQuote, reserveBase, reserveQuote] = await Promise.all([v("custody", baseMint), v("custody", quoteMint), v("reserve", baseMint), v("reserve", quoteMint)]);
  return { custodyBase, custodyQuote, reserveBase, reserveQuote };
}

/** Arcium's comp-def offset for a circuit: the first 4 bytes of sha256(name), little-endian. */
export function compDefOffset(circuit: string): number {
  const h = sha256(utf8ToBytes(circuit));
  return new DataView(h.buffer, h.byteOffset, 4).getUint32(0, true);
}

/** The Arcium accounts a queue instruction names (seeds as in @arcium-hq/client's pda.ts). */
export async function arciumAccounts(programId: string, clusterOffset: number, circuit: ShadePoolCircuit, computationOffset: bigint) {
  const arc = (seeds: Uint8Array[]) => pda(ARCIUM_PROGRAM_ID, seeds);
  const s = utf8ToBytes;
  const [signPda, mxe, mempool, executingPool, computation, compDef, cluster] = await Promise.all([
    pda(programId, [s("ArciumSignerAccount")]),
    arc([s("MXEAccount"), pubkey(programId)]),
    arc([s("Mempool"), u32(clusterOffset)]),
    arc([s("Execpool"), u32(clusterOffset)]),
    arc([s("ComputationAccount"), u32(clusterOffset), u64(computationOffset)]),
    arc([s("ComputationDefinitionAccount"), pubkey(programId), u32(compDefOffset(circuit))]),
    arc([s("Cluster"), u32(clusterOffset)]),
  ]);
  return { signPda, mxe, mempool, executingPool, computation, compDef, cluster };
}

/** A hub custody account: every owner's shielded tokens of one mint. Hub pools name it as their custody. */
export const hubCustodyAddress = (programId: string, mint: string) => pda(programId, [utf8ToBytes("hub_custody"), pubkey(mint)]);
export const hubAddress = (programId: string) => pda(programId, [utf8ToBytes("hub")]);

/** `init_pool` and `init_amm_pool`'s custody accounts: the hub's, which must exist already, or the pool's own. */
async function custodyMetas(programId: string, hub: boolean | undefined, own: { custodyBase: string; custodyQuote: string }, baseMint: string, quoteMint: string) {
  if (!hub) return [meta(own.custodyBase, W), meta(own.custodyQuote, W)];
  return (await Promise.all([baseMint, quoteMint].map((m) => hubCustodyAddress(programId, m)))).map((a) => meta(a, R));
}

export const mxeAddress = (programId: string) => pda(ARCIUM_PROGRAM_ID, [utf8ToBytes("MXEAccount"), pubkey(programId)]);
export const computationAddress = (clusterOffset: number, computationOffset: bigint) =>
  pda(ARCIUM_PROGRAM_ID, [utf8ToBytes("ComputationAccount"), u32(clusterOffset), u64(computationOffset)]);
export const compDefAddress = (programId: string, circuit: ShadePoolCircuit) =>
  pda(ARCIUM_PROGRAM_ID, [utf8ToBytes("ComputationDefinitionAccount"), pubkey(programId), u32(compDefOffset(circuit))]);

/** A fresh random computation offset (u64). Each queued computation needs its own. */
export function randomComputationOffset(): bigint {
  return deserializeLE(globalThis.crypto.getRandomValues(new Uint8Array(8)));
}

// ---- instructions -------------------------------------------------------------------------------

/** The accounts every queue instruction starts with. */
export async function queueAccounts(cfg: ShadePoolConfig, circuit: ShadePoolCircuit, offset: bigint, payer: string) {
  const a = await arciumAccounts(cfg.programId, cfg.clusterOffset, circuit, offset);
  return [
    meta(payer, WS),
    meta(a.signPda, W),
    meta(a.mxe, R),
    meta(a.mempool, W),
    meta(a.executingPool, W),
    meta(a.computation, W),
    meta(a.compDef, R),
    meta(a.cluster, W),
    meta(ARCIUM_FEE_POOL, W),
    meta(ARCIUM_CLOCK, W),
    meta(SYSTEM_PROGRAM, R),
    meta(ARCIUM_PROGRAM_ID, R),
  ];
}

export interface PoolParams {
  feeBps: number;
  epochSlots: bigint;
  minOrders: number;
  stallSlots: bigint;
  lpExitDelaySlots: bigint;
  maxPriceAgeSecs: bigint;
  priceSource: number;
  /** 32 bytes, hex. */
  expectedFeedId: string;
  maxConfBps: number;
  kConfBps: number;
  kSkewBps: number;
  targetBaseBps: number;
  maxSpreadBps: number;
}

/** The parameters the app creates its devnet pool with (docs: solana/pool/README.md § Devnet app). */
export const DEVNET_APP_POOL_PARAMS: PoolParams = {
  feeBps: 20,
  epochSlots: 150n, // ~1 minute at ~400 ms slots
  minOrders: 0,
  stallSlots: MIN_STALL_SLOTS,
  lpExitDelaySlots: MIN_STALL_SLOTS,
  maxPriceAgeSecs: 15n, // README pre-devnet audit: 5–15 s, never 60
  priceSource: POOL_PRICE_SOURCE.pythPull,
  expectedFeedId: PYTH_SOL_USD_FEED_ID,
  maxConfBps: 100,
  kConfBps: 5_000, // half the oracle's confidence is charged as spread
  kSkewBps: 200, // the mid moves at most 1 bp per 50 bps of reserve imbalance
  targetBaseBps: 5_000,
  maxSpreadBps: 200,
};

/** The program's `PoolParams::check`, so a bad pool is refused before a wallet is asked to sign. */
export function checkPoolParams(p: PoolParams): string | null {
  if (p.feeBps >= 10_000) return "fee must be under 100%";
  if (p.epochSlots <= 0n || p.maxPriceAgeSecs <= 0n) return "epoch and price age must be positive";
  if (p.stallSlots < MIN_STALL_SLOTS) return `the stall period must be at least ${MIN_STALL_SLOTS} slots, about a day`;
  if (p.priceSource !== POOL_PRICE_SOURCE.pythPull) return "only Pyth pull pricing is allowed outside localnet";
  if (!/^[0-9a-f]{64}$/i.test(p.expectedFeedId) || /^0+$/.test(p.expectedFeedId)) return "a feed id is required";
  if (p.maxConfBps >= 10_000 || p.maxSpreadBps >= 10_000) return "confidence and spread ceilings must be under 100%";
  if (p.targetBaseBps > 10_000) return "target base share must be at most 100%";
  if (worstSpreadBps(p) > p.maxSpreadBps) return `the widest possible spread (${worstSpreadBps(p)} bps) exceeds max_spread_bps (${p.maxSpreadBps})`;
  if (p.lpExitDelaySlots < p.stallSlots) return "the LP exit delay must be at least the stall period";
  return null;
}

/** fee + the confidence term at its ceiling + the largest possible |skew| (`worst_spread_bps`). */
export function worstSpreadBps(p: Pick<PoolParams, "feeBps" | "kConfBps" | "maxConfBps" | "kSkewBps" | "targetBaseBps">): number {
  const target = p.targetBaseBps;
  const maxGap = Math.max(target, 10_000 - target);
  return p.feeBps + Math.floor((p.kConfBps * p.maxConfBps) / 10_000) + Math.floor((p.kSkewBps * maxGap) / 10_000);
}

/** `hub`: the deployed program has the hub, and creates every pool on it. */
export async function initPoolIx(p: { programId: string; payer: string; baseMint: string; quoteMint: string; params: PoolParams; hub?: boolean }): Promise<Instruction> {
  const pool = await poolAddress(p.programId, p.baseMint, p.quoteMint);
  const v = await poolVaultAddresses(p.programId, pool, p.baseMint, p.quoteMint);
  const q = p.params;
  const feed = Uint8Array.from(q.expectedFeedId.match(/../g)!.map((h) => parseInt(h, 16)));
  return {
    programAddress: address(p.programId),
    accounts: [
      meta(p.payer, WS),
      meta(p.baseMint, R),
      meta(p.quoteMint, R),
      meta(pool, W),
      ...(await custodyMetas(p.programId, p.hub, v, p.baseMint, p.quoteMint)),
      meta(v.reserveBase, W),
      meta(v.reserveQuote, W),
      meta(TOKEN_PROGRAM_ADDRESS, R),
      meta(SYSTEM_PROGRAM, R),
    ],
    data: concat(
      ixDiscriminator("init_pool"),
      u16(q.feeBps),
      u64(q.epochSlots),
      u32(q.minOrders),
      u64(q.stallSlots),
      u64(q.lpExitDelaySlots),
      u64(q.maxPriceAgeSecs),
      u8(q.priceSource),
      bytes32(feed, "feed id"),
      u16(q.maxConfBps),
      u16(q.kConfBps),
      u16(q.kSkewBps),
      u16(q.targetBaseBps),
      u16(q.maxSpreadBps),
    ),
  };
}

/**
 * `seed_liquidity` (add) or `remove_liquidity`: the protocol LP moves tokens into or out of the
 * reserve, minting or burning its public shares at the reserve's value per share. Both reserves are
 * named because the program values the whole reserve to price the shares.
 */
export async function liquidityIx(p: { programId: string; lpAuthority: string; pool: string; reserveBase: string; reserveQuote: string; lpToken: string; add: boolean; isBase: boolean; amount: bigint }): Promise<Instruction> {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.lpAuthority, RS), meta(p.pool, W), meta(p.reserveBase, W), meta(p.reserveQuote, W), meta(p.lpToken, W), meta(TOKEN_PROGRAM_ADDRESS, R), meta(await perpBookAddress(p.programId, p.pool), W)],
    data: concat(ixDiscriminator(p.add ? "seed_liquidity" : "remove_liquidity"), bool(p.isBase), u64(p.amount)),
  };
}

export function refreshPriceIx(p: { programId: string; pool: string; priceUpdate: string; reserveBase: string; reserveQuote: string }): Instruction {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.pool, W), meta(p.priceUpdate, R), meta(p.reserveBase, R), meta(p.reserveQuote, R)],
    data: ixDiscriminator("refresh_price"),
  };
}

export function initLedgerIx(p: { programId: string; owner: string; pool: string; ledger: string; x25519: Uint8Array }): Instruction {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.owner, WS), meta(p.pool, R), meta(p.ledger, W), meta(SYSTEM_PROGRAM, R)],
    data: concat(ixDiscriminator("init_ledger"), bytes32(p.x25519, "x25519 key")),
  };
}

export interface LedgerDelegateCaps {
  maxInQuote: bigint;
  maxInBase: bigint;
  maxTradesPerDay: number;
  /**
   * Whether the delegate may also move custody into the reserve and back (`provide`). Off unless
   * the owner turns it on: the agent doesn't provide liquidity yet, and when it does its own
   * guardrails (packages/shared/src/guardrails.ts) gate it before signing.
   */
  canProvide?: boolean;
}

export function setLedgerDelegateIx(p: { programId: string; owner: string; ledger: string; delegate: string; delegateX25519: Uint8Array } & LedgerDelegateCaps): Instruction {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.owner, RS), meta(p.ledger, W)],
    data: concat(
      ixDiscriminator("set_delegate"),
      pubkey(p.delegate),
      bytes32(p.delegateX25519, "delegate x25519 key"),
      u64(p.maxInQuote),
      u64(p.maxInBase),
      u16(p.maxTradesPerDay),
      bool(p.canProvide ?? false),
    ),
  };
}

/**
 * SOL the owner sends the agent's delegate key when naming it. The delegate pays each swap's
 * transaction fee, Arcium's per-step fee (~11,000 lamports) and the computation account's rent,
 * which comes back when the agent claims it after the result lands. Enough for a few dozen swaps.
 */
export const LEDGER_DELEGATE_FEE_TOPUP_LAMPORTS = 30_000_000n;

/** Name the enclave's delegate on the owner's ledger and send it SOL for fees, in one transaction. */
export function setLedgerDelegateIxs(p: { programId: string; owner: TransactionSigner; ledger: string; delegate: string; delegateX25519: Uint8Array; feeTopUpLamports?: bigint } & LedgerDelegateCaps): Instruction[] {
  const ixs: Instruction[] = [
    setLedgerDelegateIx({
      programId: p.programId,
      owner: p.owner.address,
      ledger: p.ledger,
      delegate: p.delegate,
      delegateX25519: p.delegateX25519,
      maxInQuote: p.maxInQuote,
      maxInBase: p.maxInBase,
      maxTradesPerDay: p.maxTradesPerDay,
      canProvide: p.canProvide,
    }),
  ];
  const topUp = p.feeTopUpLamports ?? LEDGER_DELEGATE_FEE_TOPUP_LAMPORTS;
  if (topUp > 0n) ixs.push(getTransferSolInstruction({ source: p.owner, destination: address(p.delegate), amount: topUp }));
  return ixs;
}

export function revokeLedgerDelegateIx(p: { programId: string; owner: string; ledger: string }): Instruction {
  return { programAddress: address(p.programId), accounts: [meta(p.owner, RS), meta(p.ledger, W)], data: ixDiscriminator("revoke_delegate") };
}

export async function depositIx(p: { cfg: ShadePoolConfig; payer: string; pool: string; ledger: string; source: string; custody: string; offset: bigint; isBase: boolean; amount: bigint }): Promise<Instruction> {
  return {
    programAddress: address(p.cfg.programId),
    accounts: [
      ...(await queueAccounts(p.cfg, "deposit_v2", p.offset, p.payer)),
      meta(p.pool, W),
      meta(p.ledger, W),
      meta(p.source, W),
      meta(p.custody, W),
      meta(TOKEN_PROGRAM_ADDRESS, R),
    ],
    data: concat(ixDiscriminator("deposit"), u64(p.offset), bool(p.isBase), u64(p.amount)),
  };
}

/** An encrypted order: `order` is what `encryptOrder` returns. `payer` is the owner or the delegate. */
export async function swapIx(p: { cfg: ShadePoolConfig; payer: string; pool: string; ledger: string; reserveBase: string; reserveQuote: string; offset: bigint; order: EncryptedOrder }): Promise<Instruction> {
  return {
    programAddress: address(p.cfg.programId),
    accounts: [
      ...(await queueAccounts(p.cfg, "swap_v2", p.offset, p.payer)),
      meta(p.pool, W),
      meta(p.ledger, W),
      meta(p.reserveBase, R),
      meta(p.reserveQuote, R),
      meta(await perpBookAddress(p.cfg.programId, p.pool), R),
    ],
    data: concat(
      ixDiscriminator("swap"),
      u64(p.offset),
      bytes32(p.order.pubkey, "order key"),
      u128(p.order.nonce),
      bytes32(p.order.ciphertexts[0], "order ciphertext"),
      bytes32(p.order.ciphertexts[1], "order ciphertext"),
    ),
  };
}

/**
 * A sealed liquidity order: custody → reserve (`add`, `amount` of the asset) or reserve → custody
 * (`!add`, `amount` shares, paid as the asset). `order` is what `encryptLpOrder` returns. `payer`
 * is the owner, or a delegate the owner allowed to provide.
 */
export async function provideIx(p: { cfg: ShadePoolConfig; payer: string; pool: string; ledger: string; reserveBase: string; reserveQuote: string; offset: bigint; order: EncryptedLpOrder }): Promise<Instruction> {
  return {
    programAddress: address(p.cfg.programId),
    accounts: [
      ...(await queueAccounts(p.cfg, "provide_v2", p.offset, p.payer)),
      meta(p.pool, W),
      meta(p.ledger, W),
      meta(p.reserveBase, R),
      meta(p.reserveQuote, R),
      meta(await perpBookAddress(p.cfg.programId, p.pool), R),
    ],
    data: concat(
      ixDiscriminator("provide"),
      u64(p.offset),
      bytes32(p.order.pubkey, "order key"),
      u128(p.order.nonce),
      ...p.order.ciphertexts.map((c) => bytes32(c, "order ciphertext")),
    ),
  };
}

/** `destination` must be a token account of the pool's mint that the owner (`payer`) holds. */
export async function withdrawIx(p: { cfg: ShadePoolConfig; payer: string; pool: string; ledger: string; destination: string; offset: bigint; isBase: boolean; amount: bigint }): Promise<Instruction> {
  return {
    programAddress: address(p.cfg.programId),
    accounts: [...(await queueAccounts(p.cfg, "withdraw_v2", p.offset, p.payer)), meta(p.pool, R), meta(p.ledger, W), meta(p.destination, R)],
    data: concat(ixDiscriminator("withdraw"), u64(p.offset), bool(p.isBase), u64(p.amount)),
  };
}

export async function settleEpochIx(p: { cfg: ShadePoolConfig; payer: string; pool: string; offset: bigint }): Promise<Instruction> {
  return {
    programAddress: address(p.cfg.programId),
    accounts: [...(await queueAccounts(p.cfg, "settle_epoch_v2", p.offset, p.payer)), meta(p.pool, W), meta(await perpBookAddress(p.cfg.programId, p.pool), R)],
    data: concat(ixDiscriminator("settle_epoch"), u64(p.offset)),
  };
}

/** Permissionless: creates the hub's custody account for a mint, once. */
export async function initHubCustodyIx(p: { programId: string; payer: string; mint: string }): Promise<Instruction> {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.payer, WS), meta(await hubAddress(p.programId), R), meta(p.mint, R), meta(await hubCustodyAddress(p.programId, p.mint), W), meta(TOKEN_PROGRAM_ADDRESS, R), meta(SYSTEM_PROGRAM, R)],
    data: ixDiscriminator("init_hub_custody"),
  };
}

// ---- curve (AMM) pools ---------------------------------------------------------------------------
// A curve pool is the same `Pool` account under other seeds, priced from its reserves (amm.ts) and
// not from an oracle. Deposit, withdraw, settle, ledgers and exit mode use the builders above.

export const AMM_SLOT_SEED = "amm_slot";

const feeSeed = (feeBps: bigint) => u16(Number(feeBps));

/** One pool per pair, fee and index. Index 0 is the first; a later one replaces a dead pool. */
export const ammPoolAddress = (programId: string, baseMint: string, quoteMint: string, feeBps: bigint, index: bigint) =>
  pda(programId, [utf8ToBytes(AMM_POOL_SEED), pubkey(baseMint), pubkey(quoteMint), feeSeed(feeBps), u64(index)]);
/** Which pool is live for a pair and fee. */
export const ammSlotAddress = (programId: string, baseMint: string, quoteMint: string, feeBps: bigint) =>
  pda(programId, [utf8ToBytes(AMM_SLOT_SEED), pubkey(baseMint), pubkey(quoteMint), feeSeed(feeBps)]);
export const ammConfigAddress = (programId: string, pool: string) => pda(programId, [utf8ToBytes(AMM_CONFIG_SEED), pubkey(pool)]);

/** Whether a decoded Pool is a curve pool, and its index (kept in the unused feed-id bytes). */
export const isCurvePool = (p: Pick<PoolState, "priceSource">) => p.priceSource === POOL_PRICE_SOURCE.curve;
const feedIdU64 = (p: Pick<PoolState, "expectedFeedId">, at: number) =>
  deserializeLE(Uint8Array.from(p.expectedFeedId.slice(at * 2, at * 2 + 16).match(/../g)!.map((h) => parseInt(h, 16))));
export function curvePoolIndex(p: Pick<PoolState, "expectedFeedId">): bigint {
  return feedIdU64(p, 0);
}
/** A curve pool's price range (the next 16 feed-id bytes); both 0 is full range, as every older pool reads. */
export function curvePoolRange(p: Pick<PoolState, "expectedFeedId">): { priceMin: bigint; priceMax: bigint } {
  return { priceMin: feedIdU64(p, 8), priceMax: feedIdU64(p, 16) };
}

/**
 * `init_amm_pool`: the creator's wallet pays `baseAmount` and `quoteAmount` into the reserve, which
 * sets the opening price. Pass `prevPool` (the slot's live pool) when `index` > 0. The token
 * accounts `creatorBase`/`creatorQuote` must exist and hold the amounts.
 */
export async function initAmmPoolIx(p: {
  programId: string;
  creator: string;
  baseMint: string;
  quoteMint: string;
  creatorBase: string;
  creatorQuote: string;
  params: AmmParams;
  index: bigint;
  prevPool?: string;
  baseAmount: bigint;
  quoteAmount: bigint;
  /** The deployed program has the hub, and creates every pool on it. */
  hub?: boolean;
}): Promise<{ ix: Instruction; pool: Address }> {
  const pool = await ammPoolAddress(p.programId, p.baseMint, p.quoteMint, p.params.feeBps, p.index);
  const [slot, config, v] = await Promise.all([
    ammSlotAddress(p.programId, p.baseMint, p.quoteMint, p.params.feeBps),
    ammConfigAddress(p.programId, pool),
    poolVaultAddresses(p.programId, pool, p.baseMint, p.quoteMint),
  ]);
  const q = p.params;
  return {
    pool,
    ix: {
      programAddress: address(p.programId),
      accounts: [
        meta(p.creator, WS),
        meta(p.baseMint, R),
        meta(p.quoteMint, R),
        meta(slot, W),
        // Anchor reads an absent optional account as the program id.
        meta(p.prevPool ?? p.programId, R),
        meta(pool, W),
        meta(config, W),
        ...(await custodyMetas(p.programId, p.hub, v, p.baseMint, p.quoteMint)),
        meta(v.reserveBase, W),
        meta(v.reserveQuote, W),
        meta(p.creatorBase, W),
        meta(p.creatorQuote, W),
        meta(TOKEN_PROGRAM_ADDRESS, R),
        meta(SYSTEM_PROGRAM, R),
      ],
      data: concat(
        ixDiscriminator("init_amm_pool"),
        u16(Number(q.feeBps)),
        u64(q.epochSlots),
        u64(q.stallSlots),
        u64(q.lpExitDelaySlots),
        u16(Number(q.maxFlowBps)),
        i64(q.creatorLockSecs),
        u64(q.priceMin),
        u64(q.priceMax),
        u64(p.index),
        u64(p.baseAmount),
        u64(p.quoteAmount),
      ),
    },
  };
}

/** A sealed curve-pool order: `order` is what `encryptAmmOrder` returns. `payer` is the owner or the delegate. */
export async function swapAmmIx(p: { cfg: ShadePoolConfig; payer: string; pool: string; ledger: string; reserveBase: string; reserveQuote: string; offset: bigint; order: EncryptedAmmOrder }): Promise<Instruction> {
  return {
    programAddress: address(p.cfg.programId),
    accounts: [
      ...(await queueAccounts(p.cfg, "swap_amm_v4", p.offset, p.payer)),
      meta(p.pool, W),
      meta(p.ledger, W),
      meta(p.reserveBase, R),
      meta(p.reserveQuote, R),
      meta(await ammConfigAddress(p.cfg.programId, p.pool), R),
    ],
    data: concat(
      ixDiscriminator("swap_amm"),
      u64(p.offset),
      bytes32(p.order.pubkey, "order key"),
      u128(p.order.nonce),
      ...p.order.ciphertexts.map((c) => bytes32(c, "order ciphertext")),
    ),
  };
}

/** A sealed two-sided liquidity order for a curve pool: `order` is what `encryptAmmLpOrder` returns. */
export async function provideAmmIx(p: { cfg: ShadePoolConfig; payer: string; pool: string; ledger: string; reserveBase: string; reserveQuote: string; offset: bigint; order: EncryptedAmmLpOrder }): Promise<Instruction> {
  return {
    programAddress: address(p.cfg.programId),
    accounts: [
      ...(await queueAccounts(p.cfg, "provide_amm_v4", p.offset, p.payer)),
      meta(p.pool, W),
      meta(p.ledger, W),
      meta(p.reserveBase, R),
      meta(p.reserveQuote, R),
    ],
    data: concat(
      ixDiscriminator("provide_amm"),
      u64(p.offset),
      bytes32(p.order.pubkey, "order key"),
      u128(p.order.nonce),
      ...p.order.ciphertexts.map((c) => bytes32(c, "order ciphertext")),
    ),
  };
}

/** The creator takes `shares` of its liquidity back, pro rata in both assets, once `lock_until` has passed. */
export async function removeCreatorLiquidityIx(p: { programId: string; creator: string; pool: string; reserveBase: string; reserveQuote: string; creatorBase: string; creatorQuote: string; shares: bigint }): Promise<Instruction> {
  return {
    programAddress: address(p.programId),
    accounts: [
      meta(p.creator, RS),
      meta(p.pool, W),
      meta(await ammConfigAddress(p.programId, p.pool), R),
      meta(p.reserveBase, W),
      meta(p.reserveQuote, W),
      meta(p.creatorBase, W),
      meta(p.creatorQuote, W),
      meta(TOKEN_PROGRAM_ADDRESS, R),
    ],
    data: concat(ixDiscriminator("remove_amm_creator_liquidity"), u64(p.shares)),
  };
}

/** Byte offset of `Pool.price_source`, for a getProgramAccounts filter that finds curve pools. */
export const POOL_PRICE_SOURCE_OFFSET = 544;

/**
 * Create a curve pool from the creator's wallet: token accounts made if missing, SOL wrapped for a
 * wSOL side and the leftover unwrapped after. One transaction; the pool then needs its first settle.
 */
export async function createAmmPoolFromWalletIxs(p: {
  programId: string;
  creator: TransactionSigner;
  baseMint: string;
  quoteMint: string;
  params: AmmParams;
  index: bigint;
  prevPool?: string;
  baseAmount: bigint;
  quoteAmount: bigint;
  /** On the hub; `newCustody` lists the mints whose hub custody account doesn't exist yet. */
  hub?: { newCustody: string[] };
}): Promise<{ ixs: Instruction[]; pool: Address }> {
  const owner = p.creator.address;
  const [creatorBase, creatorQuote] = await Promise.all([ataAddress(owner, p.baseMint), ataAddress(owner, p.quoteMint)]);
  const { ix, pool } = await initAmmPoolIx({ ...p, hub: !!p.hub, creator: owner, creatorBase, creatorQuote });
  const pre: Instruction[] = await Promise.all((p.hub?.newCustody ?? []).map((mint) => initHubCustodyIx({ programId: p.programId, payer: owner, mint })));
  const post: Instruction[] = [];
  for (const [mint, ata, amount] of [
    [p.baseMint, creatorBase, p.baseAmount],
    [p.quoteMint, creatorQuote, p.quoteAmount],
  ] as const) {
    if (mint !== WSOL_MINT) continue;
    pre.push(
      getCreateAssociatedTokenIdempotentInstruction({ payer: p.creator, ata: address(ata), owner: address(owner), mint: address(mint) }),
      getTransferSolInstruction({ source: p.creator, destination: address(ata), amount }),
      getSyncNativeInstruction({ account: address(ata) }),
    );
    post.push(getCloseAccountInstruction({ account: address(ata), destination: address(owner), owner: p.creator }));
  }
  return { ixs: [...pre, ix, ...post], pool };
}

/** The creator's removal, paid to its wallet: token accounts made if missing, wSOL unwrapped. */
export async function removeCreatorLiquidityToWalletIxs(p: { programId: string; creator: TransactionSigner; pool: Pick<PoolState, "baseMint" | "quoteMint" | "reserveBase" | "reserveQuote">; poolAddress: string; shares: bigint }): Promise<Instruction[]> {
  const owner = p.creator.address;
  const [creatorBase, creatorQuote] = await Promise.all([ataAddress(owner, p.pool.baseMint), ataAddress(owner, p.pool.quoteMint)]);
  const make = [
    [p.pool.baseMint, creatorBase],
    [p.pool.quoteMint, creatorQuote],
  ].map(([mint, ata]) => getCreateAssociatedTokenIdempotentInstruction({ payer: p.creator, ata: address(ata!), owner: address(owner), mint: address(mint!) }));
  const rm = await removeCreatorLiquidityIx({ programId: p.programId, creator: owner, pool: p.poolAddress, reserveBase: p.pool.reserveBase, reserveQuote: p.pool.reserveQuote, creatorBase, creatorQuote, shares: p.shares });
  const unwrap = [
    [p.pool.baseMint, creatorBase],
    [p.pool.quoteMint, creatorQuote],
  ]
    .filter(([mint]) => mint === WSOL_MINT)
    .map(([, ata]) => getCloseAccountInstruction({ account: address(ata!), destination: address(owner), owner: p.creator }));
  return [...make, rm, ...unwrap];
}

export interface AmmConfigState {
  pool: string;
  creator: string;
  index: bigint;
  maxFlowBps: bigint;
  /** Unix seconds; the creator's shares can't leave before it, in exit mode as well. */
  lockUntil: bigint;
}

export function decodeAmmConfig(data: Uint8Array): AmmConfigState {
  expectDiscriminator(data, "AmmConfig");
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const key = (o: number) => getAddressDecoder().decode(data.subarray(o, o + 32));
  return { pool: key(8), creator: key(40), index: v.getBigUint64(72, true), maxFlowBps: BigInt(v.getUint16(80, true)), lockUntil: v.getBigInt64(82, true) };
}

export interface AmmSlotState {
  baseMint: string;
  quoteMint: string;
  feeBps: bigint;
  currentIndex: bigint;
  /** The default address (all ones in base58: 1111…) until the slot's first pool. */
  currentPool: string;
}

export function decodeAmmSlot(data: Uint8Array): AmmSlotState {
  expectDiscriminator(data, "AmmSlot");
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const key = (o: number) => getAddressDecoder().decode(data.subarray(o, o + 32));
  return { baseMint: key(8), quoteMint: key(40), feeBps: BigInt(v.getUint16(72, true)), currentIndex: v.getBigUint64(74, true), currentPool: key(82) };
}

/** The accounts `exit_withdraw` and `exit_redeem` name; the owner's token accounts must exist. */
async function exitAccounts(p: { cfg: ShadePoolConfig; owner: string; pool: string }) {
  const v = await poolVaultAddresses(p.cfg.programId, p.pool, p.cfg.baseMint, p.cfg.quoteMint);
  const ledger = await ledgerAddress(p.cfg.programId, p.pool, p.owner);
  const [ownerBase, ownerQuote] = await Promise.all([ataAddress(p.owner, p.cfg.baseMint), ataAddress(p.owner, p.cfg.quoteMint)]);
  return [
    meta(p.owner, RS),
    meta(p.pool, W),
    meta(ledger, W),
    meta(v.custodyBase, W),
    meta(v.custodyQuote, W),
    meta(v.reserveBase, W),
    meta(v.reserveQuote, W),
    meta(ownerBase, W),
    meta(ownerQuote, W),
    meta(TOKEN_PROGRAM_ADDRESS, R),
    meta(await perpBookAddress(p.cfg.programId, p.pool), R),
  ];
}

/**
 * Escape hatch, exit mode only: open the ledger's commitment with the owner's own opening and take
 * the custody balance out (custody first, then the reserve). Shares are recorded for `exitRedeemIx`.
 */
export async function exitWithdrawIx(p: { cfg: ShadePoolConfig; owner: string; pool: string; opening: Pick<Opening, "quote" | "base" | "shares" | "salt"> }): Promise<Instruction> {
  return {
    programAddress: address(p.cfg.programId),
    accounts: await exitAccounts(p),
    data: concat(ixDiscriminator("exit_withdraw"), u64(p.opening.quote), u64(p.opening.base), u64(p.opening.shares), u128(p.opening.salt)),
  };
}

/** Escape hatch, after the LP exit delay: redeem recorded shares from the reserve, at the exit NAV. */
export async function exitRedeemIx(p: { cfg: ShadePoolConfig; owner: string; pool: string; preferBase: boolean }): Promise<Instruction> {
  return {
    programAddress: address(p.cfg.programId),
    accounts: await exitAccounts(p),
    data: concat(ixDiscriminator("exit_redeem"), bool(p.preferBase)),
  };
}

/** Arcium's `claim_computation_rent`: a finished computation account's rent back to its payer. */
export const CLAIM_COMPUTATION_RENT_DISCRIMINATOR = Uint8Array.from([215, 218, 1, 166, 81, 218, 16, 151]);
export async function claimComputationRentIx(p: { payer: string; clusterOffset: number; offset: bigint }): Promise<Instruction> {
  return {
    programAddress: address(ARCIUM_PROGRAM_ID),
    accounts: [meta(p.payer, WS), meta(await computationAddress(p.clusterOffset, p.offset), W), meta(SYSTEM_PROGRAM, R)],
    data: concat(CLAIM_COMPUTATION_RENT_DISCRIMINATOR, u64(p.offset), u32(p.clusterOffset)),
  };
}

// ---- composed owner flows (the browser signs these) ----------------------------------------------

/**
 * Deposit from the owner's wallet. SOL is wrapped into a temporary wSOL account first and the
 * emptied account is closed after `deposit` has moved its tokens into custody, all in one
 * transaction, so the owner never holds wSOL.
 */
export async function depositFromWalletIxs(p: { cfg: ShadePoolConfig; owner: TransactionSigner; pool: string; custody: string; offset: bigint; isBase: boolean; amount: bigint }): Promise<Instruction[]> {
  const owner = p.owner.address;
  const mint = p.isBase ? p.cfg.baseMint : p.cfg.quoteMint;
  const source = await ataAddress(owner, mint);
  const ledger = await ledgerAddress(p.cfg.programId, p.pool, owner);
  const dep = await depositIx({ cfg: p.cfg, payer: owner, pool: p.pool, ledger, source, custody: p.custody, offset: p.offset, isBase: p.isBase, amount: p.amount });
  if (mint !== WSOL_MINT) return [dep];
  return [
    getCreateAssociatedTokenIdempotentInstruction({ payer: p.owner, ata: source, owner: address(owner), mint: address(mint) }),
    getTransferSolInstruction({ source: p.owner, destination: source, amount: p.amount }),
    getSyncNativeInstruction({ account: source }),
    dep,
    getCloseAccountInstruction({ account: source, destination: address(owner), owner: p.owner }),
  ];
}

/**
 * Ask to withdraw to the owner's token account (created if missing). The tokens arrive when the
 * callback lands, so wSOL is unwrapped afterwards by `unwrapSolIxs`, not here.
 */
export async function withdrawToWalletIxs(p: { cfg: ShadePoolConfig; owner: TransactionSigner; pool: string; offset: bigint; isBase: boolean; amount: bigint }): Promise<Instruction[]> {
  const owner = p.owner.address;
  const mint = p.isBase ? p.cfg.baseMint : p.cfg.quoteMint;
  const destination = await ataAddress(owner, mint);
  const ledger = await ledgerAddress(p.cfg.programId, p.pool, owner);
  return [
    getCreateAssociatedTokenIdempotentInstruction({ payer: p.owner, ata: destination, owner: address(owner), mint: address(mint) }),
    await withdrawIx({ cfg: p.cfg, payer: owner, pool: p.pool, ledger, destination, offset: p.offset, isBase: p.isBase, amount: p.amount }),
  ];
}

/**
 * "Move to private": take one asset out of the owner's public shade_vault and shield it into the
 * pool's custody, in one owner-signed transaction (vault `withdraw` to the owner's token account,
 * then pool `deposit` from it). No vault instruction is needed: the tokens pass through the owner's
 * own account for an instant, so the vault's rule that withdrawals go to the owner still holds. One
 * asset per transaction, because a ledger takes one request at a time until its callback lands.
 */
export async function shieldFromVaultIxs(p: { cfg: ShadePoolConfig; vaultProgramId: string; owner: TransactionSigner; pool: string; custody: string; offset: bigint; isBase: boolean; amount: bigint }): Promise<Instruction[]> {
  const owner = p.owner.address;
  const mint = p.isBase ? p.cfg.baseMint : p.cfg.quoteMint;
  const ownerToken = await ataAddress(owner, mint);
  const vault = await vaultAddress(p.vaultProgramId, owner);
  const ledger = await ledgerAddress(p.cfg.programId, p.pool, owner);
  const ixs: Instruction[] = [
    getCreateAssociatedTokenIdempotentInstruction({ payer: p.owner, ata: ownerToken, owner: address(owner), mint: address(mint) }),
    vaultWithdrawIx({ programId: p.vaultProgramId, owner, vault, mint, vaultToken: await ataAddress(vault, mint), ownerToken, amount: p.amount }),
    await depositIx({ cfg: p.cfg, payer: owner, pool: p.pool, ledger, source: ownerToken, custody: p.custody, offset: p.offset, isBase: p.isBase, amount: p.amount }),
  ];
  // wSOL: close the owner's account again so they're left holding SOL, never wSOL.
  if (mint === WSOL_MINT) ixs.push(getCloseAccountInstruction({ account: ownerToken, destination: address(owner), owner: p.owner }));
  return ixs;
}

/** Close the owner's wSOL account, turning its whole balance back into SOL. */
export async function unwrapSolIxs(owner: TransactionSigner): Promise<Instruction[]> {
  return [getCloseAccountInstruction({ account: await ataAddress(owner.address, WSOL_MINT), destination: owner.address, owner })];
}

/**
 * Protocol LP: seed or remove liquidity from the LP's wallet, wrapping or unwrapping SOL around it.
 * Pricing shares needs a fresh price whenever base is involved (`is_base`, or base in the reserve),
 * so `before` carries the price refresh (`refreshPriceIx`, after a posted update) when one is due.
 */
export async function liquidityFromWalletIxs(p: {
  cfg: ShadePoolConfig;
  lp: TransactionSigner;
  pool: string;
  reserveBase: string;
  reserveQuote: string;
  add: boolean;
  isBase: boolean;
  amount: bigint;
  before?: Instruction[];
}): Promise<Instruction[]> {
  const lp = p.lp.address;
  const mint = p.isBase ? p.cfg.baseMint : p.cfg.quoteMint;
  const lpToken = await ataAddress(lp, mint);
  const ix = await liquidityIx({ programId: p.cfg.programId, lpAuthority: lp, pool: p.pool, reserveBase: p.reserveBase, reserveQuote: p.reserveQuote, lpToken, add: p.add, isBase: p.isBase, amount: p.amount });
  const ensure = getCreateAssociatedTokenIdempotentInstruction({ payer: p.lp, ata: lpToken, owner: address(lp), mint: address(mint) });
  const before = p.before ?? [];
  if (mint !== WSOL_MINT) return p.add ? [...before, ix] : [...before, ensure, ix];
  const close = getCloseAccountInstruction({ account: lpToken, destination: address(lp), owner: p.lp });
  if (p.add) return [...before, ensure, getTransferSolInstruction({ source: p.lp, destination: lpToken, amount: p.amount }), getSyncNativeInstruction({ account: lpToken }), ix, close];
  return [...before, ensure, ix, close];
}

// ---- accounts -----------------------------------------------------------------------------------

export class Reader {
  o = 8;
  private readonly view: DataView;
  constructor(private readonly data: Uint8Array) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }
  bytes(n: number) {
    const b = this.data.slice(this.o, this.o + n);
    if (b.length !== n) throw new Error("account data too short");
    this.o += n;
    return b;
  }
  key() {
    return getAddressDecoder().decode(this.bytes(32)) as string;
  }
  u8() {
    return this.bytes(1)[0]!;
  }
  bool() {
    return this.u8() === 1;
  }
  u16() {
    const v = this.view.getUint16(this.o, true);
    this.o += 2;
    return v;
  }
  u32() {
    const v = this.view.getUint32(this.o, true);
    this.o += 4;
    return v;
  }
  u64() {
    const v = this.view.getBigUint64(this.o, true);
    this.o += 8;
    return v;
  }
  i64() {
    const v = this.view.getBigInt64(this.o, true);
    this.o += 8;
    return v;
  }
  u128() {
    return deserializeLE(this.bytes(16));
  }
  cts(n: number) {
    return Array.from({ length: n }, () => this.bytes(32));
  }
}

export function expectDiscriminator(data: Uint8Array, name: string) {
  const disc = accountDiscriminator(name);
  if (data.length < 8 || disc.some((b, i) => data[i] !== b)) throw new Error(`not a shade_pool ${name} account`);
}

export interface PoolState {
  flowSeeded: boolean;
  baseMint: string;
  quoteMint: string;
  baseScale: bigint;
  custodyBase: string;
  custodyQuote: string;
  reserveBase: string;
  reserveQuote: string;
  lpAuthority: string;
  feeBps: number;
  epochSlots: bigint;
  minOrders: number;
  stallSlots: bigint;
  lpExitDelaySlots: bigint;
  maxPriceAgeSecs: bigint;
  price: bigint;
  pricePublishTime: bigint;
  quoteScale: bigint;
  quoteDecimals: number;
  priceSource: number;
  /** It trades hub balances (shadeHub.ts). Otherwise, per-pool ledgers. */
  onHub: boolean;
  expectedFeedId: string;
  maxConfBps: number;
  kConfBps: number;
  kSkewBps: number;
  targetBaseBps: number;
  maxSpreadBps: number;
  confBps: number;
  epoch: bigint;
  epochStartSlot: bigint;
  ordersInEpoch: number;
  swapsPending: number;
  settleSince: bigint;
  closing: boolean;
  lastCallbackSlot: bigint;
  exitMode: boolean;
  exitModeSlot: bigint;
  /** Every reserve share outstanding as of the last settle: the protocol's plus users'. */
  totalShares: bigint;
  /** `lpAuthority`'s shares (public). Users' are encrypted; only their sum is known. */
  protocolShares: bigint;
  /** Reserve value per share at the mid, quote base units × SHARE_SCALE, as of the last settle. */
  shareValueE9: bigint;
  /** The hourly share-value history, oldest first, empty points dropped. */
  nav: NavPoint[];
  exitPrice: bigint;
  exitNavSet: boolean;
  exitReserveValue: bigint;
  exitTotalShares: bigint;
}

export interface NavPoint {
  ts: bigint;
  shareValueE9: bigint;
}

/** Set in the stored `price_source` of a pool on the hub. */
export const HUB_FLAG = 0x80;

export function decodePool(data: Uint8Array): PoolState {
  expectDiscriminator(data, "Pool");
  const r = new Reader(data);
  r.u128(); // flow_nonce
  r.cts(6); // flow (encrypted)
  const flowSeeded = r.bool();
  const baseMint = r.key();
  const quoteMint = r.key();
  const baseScale = r.u64();
  const custodyBase = r.key();
  const custodyQuote = r.key();
  const reserveBase = r.key();
  const reserveQuote = r.key();
  const lpAuthority = r.key();
  r.key(); // price_authority: unused outside localnet
  const feeBps = r.u16();
  const epochSlots = r.u64();
  const minOrders = r.u32();
  const stallSlots = r.u64();
  const lpExitDelaySlots = r.u64();
  const maxPriceAgeSecs = r.u64();
  const price = r.u64();
  const pricePublishTime = r.i64();
  const quoteScale = r.u64();
  const quoteDecimals = r.u8();
  const source = r.u8();
  const priceSource = source & ~HUB_FLAG;
  const onHub = (source & HUB_FLAG) !== 0;
  const expectedFeedId = Array.from(r.bytes(32), (b) => b.toString(16).padStart(2, "0")).join("");
  const maxConfBps = r.u16();
  const kConfBps = r.u16();
  const kSkewBps = r.u16();
  const targetBaseBps = r.u16();
  const maxSpreadBps = r.u16();
  const confBps = r.u16();
  const epoch = r.u64();
  const epochStartSlot = r.u64();
  const ordersInEpoch = r.u32();
  const swapsPending = r.u32();
  const settleSince = r.u64();
  const closing = r.bool();
  const lastCallbackSlot = r.u64();
  const exitMode = r.bool();
  const exitModeSlot = r.u64();
  const totalShares = r.u64();
  const protocolShares = r.u64();
  const shareValueE9 = r.u64();
  const ring = Array.from({ length: NAV_POINTS }, () => ({ ts: r.i64(), shareValueE9: r.u64() }));
  const navNext = r.u8();
  // Oldest first: the ring's next write slot holds the oldest point once it has wrapped.
  const nav = [...ring.slice(navNext), ...ring.slice(0, navNext)].filter((pt) => pt.ts !== 0n);
  return {
    flowSeeded,
    baseMint,
    quoteMint,
    baseScale,
    custodyBase,
    custodyQuote,
    reserveBase,
    reserveQuote,
    lpAuthority,
    feeBps,
    epochSlots,
    minOrders,
    stallSlots,
    lpExitDelaySlots,
    maxPriceAgeSecs,
    price,
    pricePublishTime,
    quoteScale,
    quoteDecimals,
    priceSource,
    onHub,
    expectedFeedId,
    maxConfBps,
    kConfBps,
    kSkewBps,
    targetBaseBps,
    maxSpreadBps,
    confBps,
    epoch,
    epochStartSlot,
    ordersInEpoch,
    swapsPending,
    settleSince,
    closing,
    lastCallbackSlot,
    exitMode,
    exitModeSlot,
    totalShares,
    protocolShares,
    shareValueE9,
    nav,
    exitPrice: r.u64(),
    exitNavSet: r.bool(),
    exitReserveValue: r.u64(),
    exitTotalShares: r.u64(),
  };
}

/** One encrypted opening as stored: (quote, base, shares, salt, ok) under `nonce`. */
export interface StoredOpening {
  nonce: bigint;
  ciphertexts: Uint8Array[];
}

export interface LedgerState {
  opening: StoredOpening;
  agentOpening: StoredOpening;
  commitment: Uint8Array;
  pool: string;
  owner: string;
  x25519: Uint8Array;
  /** null when no delegate is set. */
  delegate: string | null;
  delegateX25519: Uint8Array;
  maxInQuote: bigint;
  maxInBase: bigint;
  maxTradesPerDay: number;
  /** The delegate may also move custody into the reserve and back. */
  delegateCanProvide: boolean;
  day: bigint;
  tradesToday: number;
  /** The epoch the owner's last swap landed in; withdrawals wait until `pool.epoch` reaches it. */
  swapEpoch: bigint;
  funded: boolean;
  /** Slot of the request in flight, 0 when none. */
  pendingSince: bigint;
  exited: boolean;
  /** Shares an exited owner still has to redeem (`exitRedeemIx`). */
  exitShares: bigint;
}

/** Ledger account size, discriminator included (Anchor InitSpace), for its rent. */
export const LEDGER_ACCOUNT_BYTES = 8 + 16 + 3 * 32 + 16 + 5 * 32 + 16 + 5 * 32 + 32 + 32 + 32 + 32 + 32 + 32 + 8 + 8 + 2 + 1 + 8 + 2 + 8 + 1 + 8 + 8 + 8 + 8 + 1 + 32 + 1 + 8 + 1;

export function decodeLedger(data: Uint8Array): LedgerState {
  expectDiscriminator(data, "Ledger");
  const r = new Reader(data);
  r.u128(); // bal_nonce
  r.cts(3); // bal (MXE-only)
  const opening = { nonce: r.u128(), ciphertexts: r.cts(5) };
  const agentOpening = { nonce: r.u128(), ciphertexts: r.cts(5) };
  const commitment = r.bytes(32);
  const pool = r.key();
  const owner = r.key();
  const x = r.bytes(32);
  const delegate = r.key();
  const delegateX25519 = r.bytes(32);
  const maxInQuote = r.u64();
  const maxInBase = r.u64();
  const maxTradesPerDay = r.u16();
  const delegateCanProvide = r.bool();
  const day = r.i64();
  const tradesToday = r.u16();
  const swapEpoch = r.u64();
  const funded = r.bool();
  const pendingSince = r.u64();
  r.u64(); // pending_quote
  r.u64(); // pending_base
  r.u64(); // pending_withdraw
  r.bool(); // pending_withdraw_base
  r.key(); // pending_withdraw_to
  const exited = r.bool();
  const exitShares = r.u64();
  return {
    opening,
    agentOpening,
    commitment,
    pool,
    owner,
    x25519: x,
    delegate: delegate === SYSTEM_PROGRAM ? null : delegate,
    delegateX25519,
    maxInQuote,
    maxInBase,
    maxTradesPerDay,
    delegateCanProvide,
    day,
    tradesToday,
    swapEpoch,
    funded,
    pendingSince,
    exited,
    exitShares,
  };
}

/** Whether the ledger may withdraw now (the program's `Unsettled` check). */
export const withdrawSettled = (ledger: Pick<LedgerState, "swapEpoch">, pool: Pick<PoolState, "epoch">) => ledger.swapEpoch <= pool.epoch;

/**
 * The MXE's x25519 key from its `MXEAccount` data, or null while keygen hasn't finished. Layout:
 * discriminator, padding u8, cluster u32, keygen_offset u64, key_recovery_init_offset u64,
 * mxe_program_id, authority Option<Pubkey>, then `utility_pubkeys: SetUnset<UtilityPubkeys>` whose
 * first field is the x25519 key. `Unset` counts only once every node has reported.
 */
export function decodeMxeX25519(data: Uint8Array): Uint8Array | null {
  let o = 8 + 1 + 4 + 8 + 8 + 32;
  o += data[o] === 1 ? 33 : 1;
  const tag = data[o++];
  const key = data.slice(o, o + 32);
  if (key.length !== 32) throw new Error("MXE account too short");
  if (tag === 0) return key;
  if (tag !== 1) throw new Error("unknown MXE utility key state");
  o += 32 + 32 + 32 + 64;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const n = view.getUint32(o, true);
  for (let i = 0; i < n; i++) if (data[o + 4 + i] !== 1) return null;
  return key;
}

// ---- quote math (mirrors Pool::ask_bid and the swap circuit) --------------------------------------

export class PoolQuoteError extends Error {
  constructor(
    readonly code: "SpreadTooWide" | "BadPrice" | "StalePrice" | "NoPrice",
    message: string,
  ) {
    super(message);
    this.name = "PoolQuoteError";
  }
}

type QuoteInputs = Pick<PoolState, "price" | "baseScale" | "feeBps" | "kConfBps" | "confBps" | "kSkewBps" | "targetBaseBps" | "maxSpreadBps">;

/** Signed skew in bps: positive when the reserve holds less base than target (`skew_bps`). */
export function skewBps(p: QuoteInputs, reserveBase: bigint, reserveQuote: bigint, price = p.price): bigint {
  if (p.kSkewBps === 0) return 0n;
  const baseValue = (reserveBase * price) / p.baseScale;
  const total = baseValue + reserveQuote;
  if (total === 0n) return 0n;
  const baseFracBps = (baseValue * BPS) / total;
  const gap = BigInt(p.targetBaseBps) - baseFracBps;
  // Rust's i64 division truncates toward zero, as BigInt's does.
  return (gap * BigInt(p.kSkewBps)) / BPS;
}

/** ask rounds up, bid rounds down, both in the pool's favour. Throws where the program refuses. */
export function askBid(p: QuoteInputs, reserveBase: bigint, reserveQuote: bigint): { ask: bigint; bid: bigint; spreadBps: number } {
  if (p.price <= 0n) throw new PoolQuoteError("NoPrice", "the pool has no price yet");
  const conf = (BigInt(p.kConfBps) * BigInt(p.confBps)) / BPS;
  const widen = BigInt(p.feeBps) + conf;
  const skew = skewBps(p, reserveBase, reserveQuote);
  const spread = widen + (skew < 0n ? -skew : skew);
  if (spread > BigInt(p.maxSpreadBps)) throw new PoolQuoteError("SpreadTooWide", "the pool refuses to quote: spread over its ceiling");
  const askNum = BPS + widen + skew;
  const bidNum = BPS - widen + skew;
  if (bidNum <= 0n || askNum <= bidNum) throw new PoolQuoteError("BadPrice", "the pool's quote is invalid");
  const ask = (p.price * askNum + BPS - 1n) / BPS;
  const bid = (p.price * bidNum) / BPS;
  if (bid <= 0n || ask > U64_MAX) throw new PoolQuoteError("BadPrice", "the pool's quote is invalid");
  return { ask, bid, spreadBps: Number(spread) };
}

/** Base out for `quoteIn` at `ask` (the circuit's buy, rounded down). */
export const buyOut = (quoteIn: bigint, ask: bigint, baseScale: bigint) => (quoteIn * baseScale) / ask;
/** Quote out for `baseIn` at `bid` (the circuit's sell, rounded down). */
export const sellOut = (baseIn: bigint, bid: bigint, baseScale: bigint) => (baseIn * bid) / baseScale;

/**
 * The price a swap sent now fills at, and the Pyth account to refresh from first (null: no refresh).
 * The pool refuses a refresh that moves backwards in time (`PriceRegressed`), so a refresh is only
 * worth sending with an update newer than the one the pool holds.
 */
export function fillPrice(
  state: Pick<PoolState, "price" | "confBps" | "pricePublishTime">,
  fresh: { price: bigint; confBps: number; publishTime: number; account: string | null } | null,
): { price: bigint; confBps: number; publishTime: bigint; refreshFrom: string | null } {
  if (fresh?.account && BigInt(fresh.publishTime) > state.pricePublishTime) {
    return { price: fresh.price, confBps: fresh.confBps, publishTime: BigInt(fresh.publishTime), refreshFrom: fresh.account };
  }
  return { price: state.price, confBps: state.confBps, publishTime: state.pricePublishTime, refreshFrom: null };
}

export interface PoolQuote {
  buyBase: boolean;
  amountIn: bigint;
  amountOut: bigint;
  /** The price this side fills at: ask for a buy, bid for a sell. */
  fillPrice: bigint;
  ask: bigint;
  bid: bigint;
  spreadBps: number;
}

/**
 * What perps need from a pool's reserve (perps.rs `PerpView`; `perpHolds` in shadePerps.ts builds it).
 * Prices are still set from the whole reserve: this only limits what may be paid out, and lowers what
 * the shares are worth.
 */
export interface PerpHolds {
  /** The part of each side swaps and withdrawals may use. */
  free: { base: bigint; quote: bigint };
  /** Owed to traders, in quote base units. */
  owed: bigint;
}

/**
 * What an order fills at, given the pool's stored price and public reserves. A refused order
 * (balance short, over the delegate's cap, a dust output, or one the reserve can't pay) is
 * reported as `null` rather than a quote; `reserveOut` is checked here too so the browser refuses
 * before spending an MPC step. On a pool with perps, pass `perps`: only the free part can pay.
 */
export function quoteSwap(p: QuoteInputs, reserves: { base: bigint; quote: bigint }, buyBase: boolean, amountIn: bigint, perps: PerpHolds | null = null): PoolQuote | null {
  const { ask, bid, spreadBps } = askBid(p, reserves.base, reserves.quote);
  const amountOut = buyBase ? buyOut(amountIn, ask, p.baseScale) : sellOut(amountIn, bid, p.baseScale);
  if (amountIn > 0n && amountOut === 0n) return null;
  const free = perps?.free ?? reserves;
  if (amountOut > (buyBase ? free.base : free.quote)) return null;
  return { buyBase, amountIn, amountOut, fillPrice: buyBase ? ask : bid, ask, bid, spreadBps };
}

// ---- the ledger cipher -------------------------------------------------------------------------

/** A Rescue cipher keyed by x25519(secret, mxe), the key the circuits seal openings to. */
export function ledgerCipher(x25519Secret: Uint8Array, mxeX25519: Uint8Array): RescueCipher {
  return new RescueCipher(x25519.getSharedSecret(x25519Secret, mxeX25519));
}

export const x25519PublicKey = (secret: Uint8Array) => x25519.getPublicKey(secret);

/** What a wallet signs to unlock its ledger key. Fixed forever: change it and every balance is lost. */
export const LEDGER_KEY_MESSAGE = "ShadeGPT private balance key v1\n\nSign to unlock your private balance on shade_pool. This signature never leaves your browser and costs nothing.";

/**
 * The owner's ledger x25519 secret from their wallet's signature over `LEDGER_KEY_MESSAGE`.
 * Ed25519 signatures are deterministic, so the same wallet recovers the same key on any device.
 */
export function ledgerX25519FromSignature(signature: Uint8Array): Uint8Array {
  if (signature.length !== 64) throw new Error("expected a 64-byte ed25519 signature");
  return sha256(concat(utf8ToBytes("shadegpt:ledger-x25519:v1"), signature));
}

function nonceBytes(n: bigint): Uint8Array {
  return serializeLE(n, 16);
}

export interface Opening {
  /** Custody: shielded and tradable. */
  quote: bigint;
  base: bigint;
  /** Reserve shares: earning the fee, not tradable until moved back to custody. */
  shares: bigint;
  salt: bigint;
  /** false when the last request was refused (short balance, over a cap, dust, reserve short). */
  ok: boolean;
}

/** Decrypt a stored opening, offline. Check it with `openingMatches` before trusting it. */
export function decryptOpening(cipher: RescueCipher, stored: StoredOpening): Opening {
  const [quote, base, shares, salt, ok] = cipher.decrypt(stored.ciphertexts.map((c) => Array.from(c)), nonceBytes(stored.nonce));
  return { quote: quote!, base: base!, shares: shares!, salt: salt!, ok: ok === 1n };
}

/** SHA3-256(quote ‖ base ‖ shares ‖ salt), all little-endian: the on-chain commitment. */
export function ledgerCommitment(quote: bigint, base: bigint, shares: bigint, salt: bigint): Uint8Array {
  return sha3_256(concat(u64(quote), u64(base), u64(shares), u128(salt)));
}

/** An opening is trustworthy only if it opens the ledger's public commitment. */
export function openingMatches(o: Opening, commitment: Uint8Array): boolean {
  const c = ledgerCommitment(o.quote & U64_MAX, o.base & U64_MAX, o.shares & U64_MAX, o.salt & ((1n << 128n) - 1n));
  return c.length === commitment.length && c.every((b, i) => b === commitment[i]);
}

export interface EncryptedOrder {
  pubkey: Uint8Array;
  nonce: bigint;
  ciphertexts: [Uint8Array, Uint8Array];
}

/** Seal (buyBase, amount) to the MXE under the signer's key: the owner's or the delegate's. */
export function encryptOrder(x25519Secret: Uint8Array, mxeX25519: Uint8Array, buyBase: boolean, amount: bigint, nonce?: Uint8Array): EncryptedOrder {
  if (amount < 0n || amount > U64_MAX) throw new Error("amount out of range");
  const n = nonce ?? globalThis.crypto.getRandomValues(new Uint8Array(16));
  const cts = ledgerCipher(x25519Secret, mxeX25519).encrypt([buyBase ? 1n : 0n, amount], n);
  return { pubkey: x25519.getPublicKey(x25519Secret), nonce: deserializeLE(n), ciphertexts: [Uint8Array.from(cts[0]!), Uint8Array.from(cts[1]!)] };
}

export interface EncryptedLpOrder {
  pubkey: Uint8Array;
  nonce: bigint;
  ciphertexts: [Uint8Array, Uint8Array, Uint8Array];
}

/**
 * Seal a liquidity order (add, isBase, amount) to the MXE under the signer's key. Adding moves
 * `amount` of the asset from custody into the reserve; removing burns `amount` shares and pays
 * their value into custody as the asset. Nobody but the signer learns which, or how much.
 */
export function encryptLpOrder(x25519Secret: Uint8Array, mxeX25519: Uint8Array, order: { add: boolean; isBase: boolean; amount: bigint }, nonce?: Uint8Array): EncryptedLpOrder {
  if (order.amount < 0n || order.amount > U64_MAX) throw new Error("amount out of range");
  const n = nonce ?? globalThis.crypto.getRandomValues(new Uint8Array(16));
  const cts = ledgerCipher(x25519Secret, mxeX25519).encrypt([order.add ? 1n : 0n, order.isBase ? 1n : 0n, order.amount], n);
  return {
    pubkey: x25519.getPublicKey(x25519Secret),
    nonce: deserializeLE(n),
    ciphertexts: [Uint8Array.from(cts[0]!), Uint8Array.from(cts[1]!), Uint8Array.from(cts[2]!)],
  };
}

export interface EncryptedAmmOrder {
  pubkey: Uint8Array;
  nonce: bigint;
  ciphertexts: [Uint8Array, Uint8Array, Uint8Array];
}

/** Seal a curve-pool order (buyBase, amount, minOut) to the MXE. A fill under `minOut` is refused. */
export function encryptAmmOrder(x25519Secret: Uint8Array, mxeX25519: Uint8Array, order: { buyBase: boolean; amount: bigint; minOut: bigint }, nonce?: Uint8Array): EncryptedAmmOrder {
  for (const x of [order.amount, order.minOut]) if (x < 0n || x > U64_MAX) throw new Error("amount out of range");
  const n = nonce ?? globalThis.crypto.getRandomValues(new Uint8Array(16));
  const cts = ledgerCipher(x25519Secret, mxeX25519).encrypt([order.buyBase ? 1n : 0n, order.amount, order.minOut], n);
  return { pubkey: x25519.getPublicKey(x25519Secret), nonce: deserializeLE(n), ciphertexts: [Uint8Array.from(cts[0]!), Uint8Array.from(cts[1]!), Uint8Array.from(cts[2]!)] };
}

export interface EncryptedAmmLpOrder {
  pubkey: Uint8Array;
  nonce: bigint;
  ciphertexts: [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
}

/**
 * Seal a two-sided liquidity order to the MXE. Adding offers up to `quote` and `base` from custody
 * and takes only what the mint needs at the reserve ratio (amm.ts `lpAdd`); removing burns `shares`
 * and pays both assets pro rata (`lpRemove`). Unused fields should be 0.
 */
export function encryptAmmLpOrder(
  x25519Secret: Uint8Array,
  mxeX25519: Uint8Array,
  order: { add: boolean; quote: bigint; base: bigint; shares: bigint },
  nonce?: Uint8Array,
): EncryptedAmmLpOrder {
  for (const x of [order.quote, order.base, order.shares]) if (x < 0n || x > U64_MAX) throw new Error("amount out of range");
  const n = nonce ?? globalThis.crypto.getRandomValues(new Uint8Array(16));
  const cts = ledgerCipher(x25519Secret, mxeX25519).encrypt([order.add ? 1n : 0n, order.quote, order.base, order.shares], n);
  return { pubkey: x25519.getPublicKey(x25519Secret), nonce: deserializeLE(n), ciphertexts: [0, 1, 2, 3].map((i) => Uint8Array.from(cts[i]!)) as EncryptedAmmLpOrder["ciphertexts"] };
}

// ---- reserve shares (mirrors the program's pure helpers and the provide_v2 circuit) --------------

/** The reserve's value in quote base units: quote plus base at `price`, rounded down. */
export const reserveValue = (reserveBase: bigint, reserveQuote: bigint, price: bigint, baseScale: bigint) => (reserveBase * price) / baseScale + reserveQuote;

/** What all the shares are worth: the reserve's value, less what perp traders are owed. Floored at 0. */
export function lpValue(reserves: { base: bigint; quote: bigint }, price: bigint, baseScale: bigint, perps: PerpHolds | null = null): bigint {
  const rv = reserveValue(reserves.base, reserves.quote, price, baseScale);
  const owed = perps?.owed ?? 0n;
  return rv > owed ? rv - owed : 0n;
}

/** Shares minted for `value` (rounded down); 1:1 into a reserve with no shares or no value. */
export function sharesForValue(value: bigint, totalShares: bigint, reserveValue: bigint): bigint {
  if (totalShares === 0n || reserveValue === 0n) return value;
  return (value * totalShares) / reserveValue;
}

/** Shares to burn to take `value` out (rounded up). Throws where the program refuses. */
export function sharesToBurn(value: bigint, totalShares: bigint, reserveValue: bigint): bigint {
  if (totalShares === 0n || reserveValue === 0n) throw new Error("the reserve has no shares to burn");
  return (value * totalShares + reserveValue - 1n) / reserveValue;
}

/** What `shares` are worth in quote base units, rounded down. */
export const valueOfShares = (shares: bigint, totalShares: bigint, reserveValue: bigint) => (totalShares === 0n ? 0n : (shares * reserveValue) / totalShares);

export interface ProvideQuote {
  add: boolean;
  isBase: boolean;
  amount: bigint;
  /** Adding: shares minted. Removing: the asset paid into custody. */
  out: bigint;
  /** The order's value in quote base units at the price it fills at (bid in, ask out for base). */
  value: bigint;
}

/**
 * What a liquidity order would do now, as the `provide_v2` circuit computes it from the program's
 * public inputs: the reserve's value at the mid, the shares outstanding at the last settle, and the
 * pool's bid (base in) or ask (base out), so the reserve is never a free mid-price swap. `null`
 * where the circuit would refuse: dust (nothing minted or paid), an empty reserve, or one that
 * can't pay. The balance and delegate checks are left to the caller, who knows the balance.
 */
export function quoteProvide(
  p: QuoteInputs & Pick<PoolState, "totalShares">,
  reserves: { base: bigint; quote: bigint },
  order: { add: boolean; isBase: boolean; amount: bigint },
  perps: PerpHolds | null = null,
): ProvideQuote | null {
  const { ask, bid } = askBid(p, reserves.base, reserves.quote);
  const rv = lpValue(reserves, p.price, p.baseScale, perps);
  const ts = p.totalShares;
  if (rv === 0n || ts === 0n) return null;
  const { add, isBase, amount } = order;
  if (add) {
    const value = isBase ? (amount * bid) / p.baseScale : amount;
    const out = (value * ts) / rv;
    if (amount > 0n && out === 0n) return null;
    return { add, isBase, amount, out, value };
  }
  const value = (amount * rv) / ts;
  const out = isBase ? (value * p.baseScale) / ask : value;
  if (amount > 0n && out === 0n) return null;
  const free = perps?.free ?? reserves;
  if (out > (isBase ? free.base : free.quote)) return null;
  return { add, isBase, amount, out, value };
}

/**
 * Annualised growth in share value over the NAV history, from the newest point back to the oldest
 * one at least `windowSecs` older (or the oldest there is). `null` with fewer than two points, a
 * window under an hour, or no growth data. Simple, not compounded: (v1/v0 − 1) · year / Δt.
 */
export function navApr(nav: NavPoint[], windowSecs = 7n * 86_400n): number | null {
  if (nav.length < 2) return null;
  const last = nav[nav.length - 1]!;
  let from = nav[0]!;
  for (const pt of nav) {
    if (last.ts - pt.ts >= windowSecs) from = pt;
    else break;
  }
  const dt = Number(last.ts - from.ts);
  if (dt < 3600 || from.shareValueE9 === 0n) return null;
  const growth = Number(last.shareValueE9 - from.shareValueE9) / Number(from.shareValueE9);
  return (growth * 365 * 86_400) / dt;
}
