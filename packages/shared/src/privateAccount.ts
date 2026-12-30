// One owner's private money as one pool sees it, wherever it is kept: in that pool's own ledger, or on the
// hub (shadeHub.ts) once the pool has moved there. The pool's state says which, so the app and the agent
// follow a pool to the hub by themselves, and never call an instruction its program doesn't have yet.
//
// Balances left in the ledger of a pool that has since moved are read with `readOldLedger`: they can only be
// withdrawn.
import type { Instruction, TransactionSigner } from "@solana/kit";
import {
  type BalanceState,
  type HolderState,
  type LpPositionState,
  balanceAddress,
  balanceOpeningMatches,
  balanceSettled,
  decodeBalance,
  decodeHolder,
  decodeLpPosition,
  decryptAgentView,
  decryptBalance,
  decryptShares,
  holderAddress,
  hubDepositFromWalletIxs,
  hubOrderIx,
  hubSetupIxs,
  hubShieldFromVaultIxs,
  hubWithdrawToWalletIxs,
  initLpPositionIx,
  lpPositionAddress,
  revokeHolderDelegateIx,
  setHolderDelegateIxs,
  sharesOpeningMatches,
} from "./shadeHub";
import {
  type EncryptedAmmLpOrder,
  type EncryptedAmmOrder,
  type EncryptedLpOrder,
  type EncryptedOrder,
  type LedgerDelegateCaps,
  type LedgerState,
  type Opening,
  type PoolState,
  type ShadePoolConfig,
  decodeLedger,
  decodePool,
  decryptOpening,
  depositFromWalletIxs,
  initLedgerIx,
  isCurvePool,
  ledgerAddress,
  ledgerCipher,
  openingMatches,
  provideAmmIx,
  provideIx,
  revokeLedgerDelegateIx,
  setLedgerDelegateIxs,
  shieldFromVaultIxs,
  swapAmmIx,
  swapIx,
  withdrawSettled,
  withdrawToWalletIxs,
} from "./shadePool";

export type Side = "base" | "quote";
const SIDES: Side[] = ["base", "quote"];

export interface HubAccounts {
  holder: HolderState;
  /** null until the owner first uses the mint. */
  base: BalanceState | null;
  quote: BalanceState | null;
  position: LpPositionState | null;
}

export interface PrivateAccount {
  owner: string;
  x25519: Uint8Array;
  /** Who may trade in this pool for the owner; null when nobody may. */
  delegate: string | null;
  delegateX25519: Uint8Array;
  maxInQuote: bigint;
  maxInBase: bigint;
  maxTradesPerDay: number;
  delegateCanProvide: boolean;
  day: bigint;
  tradesToday: number;
  /** The epoch of this pool that the owner's last order here lands in. */
  swapEpoch: bigint;
  funded: boolean;
  /** Slot of the request in flight, 0 when none. */
  pendingSince: bigint;
  exited: boolean;
  /** The last order touching this asset has settled, so it can be withdrawn. */
  settled: Record<Side, boolean>;
  /** Another pool whose epoch must settle before this asset can trade here. */
  waitsFor: Record<Side, string | null>;
  /** Tokens withdrawn or refunded but not delivered: `claimToWalletIxs` pays them. */
  claimable: Record<Side, bigint>;
  /** What an AI-credit proof opens: the ledger, or on the hub the position in this pool. */
  commitment: Uint8Array | null;
  ledger: LedgerState | null;
  hub: HubAccounts | null;
}

export type PoolRef = { address: string; state: Pick<PoolState, "onHub" | "epoch" | "baseMint" | "quoteMint" | "reserveBase" | "reserveQuote" | "priceSource"> & Partial<Pick<PoolState, "custodyBase" | "custodyQuote">> };
/** Reads accounts in order; null for one that doesn't exist. */
export type FetchAccounts = (addresses: string[]) => Promise<(Uint8Array | null)[]>;

export function ledgerAccount(l: LedgerState, pool: PoolRef): PrivateAccount {
  const settled = withdrawSettled(l, pool.state);
  return { ...l, settled: { base: settled, quote: settled }, waitsFor: { base: null, quote: null }, claimable: { base: 0n, quote: 0n }, ledger: l, hub: null };
}

/** `epochs`: the current epoch of every other pool the balances are unsettled in. */
export function hubAccount(h: HubAccounts, pool: PoolRef, epochs: ReadonlyMap<string, bigint>): PrivateAccount {
  const { holder } = h;
  const { limits } = holder;
  const cap = (mint: string) => limits.caps.find((c) => c.mint === mint)?.maxIn ?? 0n;
  const per = <T>(f: (b: BalanceState | null) => T): Record<Side, T> => ({ base: f(h.base), quote: f(h.quote) });
  const settled = per((b) => !b || balanceSettled(b, b.unsettledPool === pool.address ? pool.state.epoch : b.unsettledPool === null ? null : (epochs.get(b.unsettledPool) ?? null)));
  const waits = (s: Side) => (!settled[s] && h[s]!.unsettledPool !== pool.address ? h[s]!.unsettledPool : null);
  return {
    owner: holder.owner,
    x25519: holder.x25519,
    delegate: limits.pools.includes(pool.address) ? holder.delegate : null,
    delegateX25519: holder.delegateX25519,
    maxInQuote: cap(pool.state.quoteMint),
    maxInBase: cap(pool.state.baseMint),
    maxTradesPerDay: limits.maxTradesPerDay,
    delegateCanProvide: limits.canProvide,
    day: holder.day,
    tradesToday: holder.tradesToday,
    swapEpoch: SIDES.reduce((e, s) => (h[s]?.unsettledPool === pool.address && h[s]!.unsettledEpoch > e ? h[s]!.unsettledEpoch : e), 0n),
    funded: !!(h.base?.funded || h.quote?.funded || h.position?.funded),
    pendingSince: holder.pendingSince,
    exited: !!(h.base?.exited || h.quote?.exited),
    settled,
    waitsFor: { base: waits("base"), quote: waits("quote") },
    claimable: per((b) => b?.claimable ?? 0n),
    commitment: h.position?.funded ? h.position.commitment : null,
    ledger: null,
    hub: h,
  };
}

/** Many owners' accounts in one pool, in order, in at most two reads. */
export async function readPrivateAccounts(programId: string, pool: PoolRef, owners: string[], fetch: FetchAccounts): Promise<(PrivateAccount | null)[]> {
  const s = pool.state;
  if (!s.onHub) {
    const data = await fetch(await Promise.all(owners.map((o) => ledgerAddress(programId, pool.address, o))));
    return data.map((d) => (d ? ledgerAccount(decodeLedger(d), pool) : null));
  }
  const addresses = await Promise.all(owners.flatMap((o) => [holderAddress(programId, o), balanceAddress(programId, s.baseMint, o), balanceAddress(programId, s.quoteMint, o), lpPositionAddress(programId, pool.address, o)]));
  const data = await fetch(addresses);
  const found = owners.map((_, i): HubAccounts | null => {
    const [holder, base, quote, position] = data.slice(4 * i, 4 * i + 4);
    return holder ? { holder: decodeHolder(holder), base: base ? decodeBalance(base) : null, quote: quote ? decodeBalance(quote) : null, position: position ? decodeLpPosition(position) : null } : null;
  });
  const others = [...new Set(found.flatMap((h) => [h?.base?.unsettledPool, h?.quote?.unsettledPool]).filter((p): p is string => !!p && p !== pool.address))];
  const pools = others.length ? await fetch(others) : [];
  const epochs = new Map(others.flatMap((p, i) => (pools[i] ? [[p, decodePool(pools[i]!).epoch] as const] : [])));
  return found.map((h) => h && hubAccount(h, pool, epochs));
}

export async function readPrivateAccount(programId: string, pool: PoolRef, owner: string, fetch: FetchAccounts): Promise<PrivateAccount | null> {
  return (await readPrivateAccounts(programId, pool, [owner], fetch))[0]!;
}

/** What is left in the pool's own ledger after the pool moved to the hub: withdraw only. null when nothing can be. */
export async function readOldLedger(programId: string, pool: PoolRef, owner: string, fetch: FetchAccounts): Promise<LedgerState | null> {
  if (!pool.state.onHub) return null;
  const [data] = await fetch([await ledgerAddress(programId, pool.address, owner)]);
  const l = data ? decodeLedger(data) : null;
  return l && l.funded && !l.exited ? l : null;
}

/**
 * Changes with every request that ran, refused ones included. A request that is no longer pending while this
 * is still the same never ran: the cluster failed to compute it, and nothing moved.
 */
export function accountStamp(a: PrivateAccount | null): string {
  const parts = a?.ledger ? [a.ledger] : a?.hub ? [a.hub.base, a.hub.quote, a.hub.position] : [];
  return parts.map((x) => (x?.funded ? x.commitment.join() : "")).join("/");
}

// ---- opening it -----------------------------------------------------------------------------------

const EMPTY = { quote: 0n, base: 0n, shares: 0n, salt: 0n, ok: true };

/**
 * The owner's amounts, checked against the public commitments (`verified`). `ok` is false when the last
 * order was refused. `salt` belongs to `commitment` (`sharesProof`).
 */
export function openAccount(a: PrivateAccount, secret: Uint8Array, mxe: Uint8Array): (Opening & { verified: boolean }) | null {
  if (!a.funded) return { ...EMPTY, verified: true };
  try {
    const cipher = ledgerCipher(secret, mxe);
    if (a.ledger) {
      const o = decryptOpening(cipher, a.ledger.opening);
      return { ...o, verified: openingMatches(o, a.ledger.commitment) };
    }
    const { base, quote, position } = a.hub!;
    const [b, q] = [base, quote].map((x) => (x?.funded ? { o: decryptBalance(cipher, x.opening), c: x.commitment } : null));
    const p = position?.funded ? { o: decryptShares(cipher, position.opening), c: position.commitment } : null;
    const verified = [b, q].every((x) => !x || balanceOpeningMatches(x.o, x.c)) && (!p || sharesOpeningMatches(p.o, p.c));
    // An order writes both balances, a deposit or withdrawal only one: refused means neither says ok.
    const flags = [b, q].flatMap((x) => (x ? [x.o.ok] : []));
    return { base: b?.o.amount ?? 0n, quote: q?.o.amount ?? 0n, shares: p?.o.shares ?? 0n, salt: p?.o.salt ?? 0n, ok: !flags.length || flags.includes(true), verified };
  } catch {
    return null;
  }
}

/** Whether the last request that touched this asset went through: how a withdrawal says it was refused. */
export function lastRequestOk(a: PrivateAccount, side: Side, secret: Uint8Array, mxe: Uint8Array): boolean {
  if (a.ledger) return openAccount(a, secret, mxe)?.ok ?? false;
  const b = a.hub![side];
  return !b?.funded || decryptBalance(ledgerCipher(secret, mxe), b.opening).ok;
}

/** What to send as proof of the owner's shares: a ledger's whole opening, but on the hub only the position's. */
export const sharesProof = (a: PrivateAccount, o: Opening): Opening => (a.hub ? { ...EMPTY, shares: o.shares, salt: o.salt } : o);
/** Checks such a proof against the account read from chain. */
export function sharesProofMatches(a: Pick<PrivateAccount, "commitment"> & { hub?: unknown }, o: Opening): boolean {
  if (!a.commitment) return false;
  return a.hub ? sharesOpeningMatches(o, a.commitment) : openingMatches(o, a.commitment);
}

/** The delegate's copy, or null while any part of it is still sealed to another key. */
export function openAgentCopy(a: PrivateAccount, secret: Uint8Array, mxe: Uint8Array): Opening | null {
  if (!a.funded) return EMPTY;
  try {
    const cipher = ledgerCipher(secret, mxe);
    if (a.ledger) {
      const o = decryptOpening(cipher, a.ledger.agentOpening);
      return openingMatches(o, a.ledger.commitment) ? o : null;
    }
    const { base, quote, position } = a.hub!;
    const [b, q, p] = [base, quote, position].map((x) => (x?.funded ? decryptAgentView(cipher, x.agentView) : undefined));
    if (b === null || q === null || p === null) return null;
    const flags = [b, q].flatMap((x) => (x ? [x.ok] : []));
    return { base: b?.amount ?? 0n, quote: q?.amount ?? 0n, shares: p?.amount ?? 0n, salt: 0n, ok: !flags.length || flags.includes(true) };
  } catch {
    return null;
  }
}

/**
 * A delegate is named, but some of its copy still opens with the owner's key. Naming one only stores its
 * key; each part is sealed to it by the next request that touches that part.
 */
export function agentCopyPending(a: PrivateAccount, secret: Uint8Array, mxe: Uint8Array): boolean {
  if (!a.funded || !a.delegate) return false;
  if (a.ledger) return openAgentCopy(a, secret, mxe) !== null;
  try {
    const cipher = ledgerCipher(secret, mxe);
    return [a.hub!.base, a.hub!.quote].some((b) => b?.funded && decryptAgentView(cipher, b.agentView) !== null);
  } catch {
    return false;
  }
}

// ---- moving it ------------------------------------------------------------------------------------

interface Move {
  cfg: ShadePoolConfig;
  owner: TransactionSigner;
  pool: PoolRef;
  account: PrivateAccount | null;
  side: Side;
  offset: bigint;
  amount: bigint;
}
const mintOf = (pool: PoolRef, side: Side) => (side === "base" ? pool.state.baseMint : pool.state.quoteMint);

/**
 * Shield one asset from the owner's wallet, or from their public vault, opening the accounts it needs on the
 * way. `x25519` is the owner's public key.
 */
export async function shieldIxs(p: Move & { x25519: Uint8Array; vaultProgramId?: string }): Promise<Instruction[]> {
  const { cfg, owner, pool, account, side } = p;
  const programId = cfg.programId;
  const vaultProgramId = p.vaultProgramId;
  if (pool.state.onHub) {
    const mint = mintOf(pool, side);
    const balance = account?.hub?.[side] ?? null;
    const setup = await hubSetupIxs({ programId, owner: owner.address, x25519: p.x25519, hasHolder: !!account, missingBalances: balance ? [] : [mint] });
    const move = { cfg, owner, mint, balance, offset: p.offset, amount: p.amount };
    return [...setup, ...(vaultProgramId ? await hubShieldFromVaultIxs({ ...move, vaultProgramId }) : await hubDepositFromWalletIxs(move))];
  }
  const custody = side === "base" ? pool.state.custodyBase! : pool.state.custodyQuote!;
  const move = { cfg, owner, pool: pool.address, custody, offset: p.offset, isBase: side === "base", amount: p.amount };
  const setup = account ? [] : [initLedgerIx({ programId, owner: owner.address, pool: pool.address, ledger: await ledgerAddress(programId, pool.address, owner.address), x25519: p.x25519 })];
  return [...setup, ...(vaultProgramId ? await shieldFromVaultIxs({ ...move, vaultProgramId }) : await depositFromWalletIxs(move))];
}

/** Unshield to the owner's wallet. The tokens arrive when the result lands. */
export async function unshieldIxs(p: Move): Promise<Instruction[]> {
  const { cfg, owner, offset, amount } = p;
  if (p.pool.state.onHub) return hubWithdrawToWalletIxs({ cfg, owner, mint: mintOf(p.pool, p.side), balance: p.account?.hub?.[p.side] ?? null, offset, amount });
  return withdrawToWalletIxs({ cfg, owner, pool: p.pool.address, offset, isBase: p.side === "base", amount });
}

type Order = { swap: EncryptedOrder; provide: EncryptedLpOrder; swapAmm: EncryptedAmmOrder; provideAmm: EncryptedAmmLpOrder };

/**
 * A sealed order in this pool, signed by the owner or the delegate. On the hub an order needs both balance
 * accounts, and liquidity the position account: only the owner can open them, so for a delegate this throws.
 */
export async function orderIxs(p: { cfg: ShadePoolConfig; kind: "swap" | "provide"; payer: string; pool: PoolRef; account: PrivateAccount; offset: bigint; order: Order[keyof Order] }): Promise<Instruction[]> {
  const { cfg, payer, pool, account, offset } = p;
  const programId = cfg.programId;
  const s = pool.state;
  const owner = account.owner;
  if (account.hub) {
    const h = account.hub;
    const missing = SIDES.filter((side) => !h[side]).map((side) => mintOf(pool, side));
    const setup = await hubSetupIxs({ programId, owner, x25519: account.x25519, hasHolder: true, missingBalances: missing });
    if (p.kind === "provide" && !h.position) setup.push(await initLpPositionIx({ programId, owner, pool: pool.address }));
    if (setup.length && payer !== owner) throw new Error("the owner hasn't opened the accounts this order needs");
    return [...setup, await hubOrderIx({ cfg, kind: p.kind, payer, owner, pool: pool.address, poolState: s, balances: h, offset, order: p.order })];
  }
  const base = { cfg, payer, pool: pool.address, ledger: await ledgerAddress(programId, pool.address, owner), reserveBase: s.reserveBase, reserveQuote: s.reserveQuote, offset };
  if (isCurvePool(s)) return [p.kind === "swap" ? await swapAmmIx({ ...base, order: p.order as Order["swapAmm"] }) : await provideAmmIx({ ...base, order: p.order as Order["provideAmm"] })];
  return [p.kind === "swap" ? await swapIx({ ...base, order: p.order as Order["swap"] }) : await provideIx({ ...base, order: p.order as Order["provide"] })];
}

/**
 * Let `delegate` trade in this pool, within these caps, and send it SOL for fees. On the hub this replaces
 * every earlier limit, and opens the balance accounts its orders need, which only the owner can.
 */
export async function nameDelegateIxs(p: { programId: string; owner: TransactionSigner; pool: PoolRef; account: PrivateAccount; delegate: string; delegateX25519: Uint8Array; feeTopUpLamports?: bigint } & LedgerDelegateCaps): Promise<Instruction[]> {
  if (p.pool.state.onHub) {
    const caps = [
      { mint: p.pool.state.quoteMint, maxIn: p.maxInQuote },
      { mint: p.pool.state.baseMint, maxIn: p.maxInBase },
    ];
    const missing = SIDES.filter((side) => !p.account.hub?.[side]).map((side) => mintOf(p.pool, side));
    const setup = await hubSetupIxs({ programId: p.programId, owner: p.owner.address, x25519: p.account.x25519, hasHolder: true, missingBalances: missing });
    const name = await setHolderDelegateIxs({ programId: p.programId, owner: p.owner, delegate: p.delegate, delegateX25519: p.delegateX25519, caps, pools: [p.pool.address], maxTradesPerDay: p.maxTradesPerDay, canProvide: p.canProvide ?? false, feeTopUpLamports: p.feeTopUpLamports });
    return [...setup, ...name];
  }
  const { pool, account: _, ...rest } = p;
  return setLedgerDelegateIxs({ ...rest, ledger: await ledgerAddress(p.programId, pool.address, p.owner.address) });
}

export async function revokeDelegateIx(p: { programId: string; owner: string; pool: PoolRef }): Promise<Instruction> {
  if (p.pool.state.onHub) return revokeHolderDelegateIx(p);
  return revokeLedgerDelegateIx({ programId: p.programId, owner: p.owner, ledger: await ledgerAddress(p.programId, p.pool.address, p.owner) });
}
