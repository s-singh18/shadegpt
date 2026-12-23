// Client for the shade_vault program (solana/programs/shade_vault): addresses, instruction
// encoders and the Vault account decoder. The browser (create, deposit, withdraw, set or revoke
// the delegate) and the agent (begin_swap / end_swap around a Jupiter route) build from the same
// code, so the two can never disagree about the layout.
//
// Hand-written rather than generated: six instructions and one account. Each encoder matches the
// IDL the program build emits; test/vault.test.ts checks every discriminator and field list against
// a checked-in copy of that IDL, so a program change that moves a byte fails the tests here.
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { AccountRole, type Address, type Instruction, address, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import {
  TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  getCloseAccountInstruction,
  getCreateAssociatedTokenIdempotentInstruction,
  getSyncNativeInstruction,
  getTransferCheckedInstruction,
} from "@solana-program/token";
import { getTransferSolInstruction } from "@solana-program/system";
import type { TransactionSigner } from "@solana/kit";

/** The program id of the localnet build (solana/keys). Devnet and mainnet ids come from config. */
export const LOCALNET_VAULT_PROGRAM_ID = "CwM26Q7SXMuDoDzzoU8nW5qUuxZakr4VQTnbhHtBuo72";
/** Deployed 2026-12-23 (SBPF v3; upgrade authority is the deployer's CLI key). Not on mainnet yet. */
export const DEVNET_VAULT_PROGRAM_ID = "6quxXmGYgUsDYEPPa9rAARPyFXb8bDgRL2ifiFaWuNDQ";

/** The vault program a cluster uses unless the deployment names another. */
export function defaultVaultProgramId(cluster: string): string | null {
  if (cluster === "localnet") return LOCALNET_VAULT_PROGRAM_ID;
  if (cluster === "devnet") return DEVNET_VAULT_PROGRAM_ID;
  return null;
}
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const INSTRUCTIONS_SYSVAR = "Sysvar1nstructions1111111111111111111111111";
/** Must match MAX_ASSETS in the program. */
export const VAULT_MAX_ASSETS = 4;
/**
 * SOL the owner sends the delegate when naming it: the delegate is the fee payer of every swap it
 * sends, and the vault's own SOL is wrapped and can't pay fees. About 2,000 swaps at base fee.
 */
export const DELEGATE_FEE_TOPUP_LAMPORTS = 10_000_000n;

// ---- addresses --------------------------------------------------------------------------------

export async function vaultAddress(programId: string, owner: string): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(programId),
    seeds: [utf8ToBytes("vault"), getAddressEncoder().encode(address(owner))],
  });
  return pda;
}

/** The classic-SPL associated token account of `owner` for `mint` (owner may be a PDA). */
export async function ataAddress(owner: string, mint: string): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return ata;
}

// ---- encoding ---------------------------------------------------------------------------------

/** Anchor's 8-byte instruction discriminator: sha256("global:<name>")[..8]. */
export function ixDiscriminator(name: string): Uint8Array {
  return sha256(utf8ToBytes(`global:${name}`)).slice(0, 8);
}

/** Anchor's 8-byte account discriminator: sha256("account:<Name>")[..8]. */
export function accountDiscriminator(name: string): Uint8Array {
  return sha256(utf8ToBytes(`account:${name}`)).slice(0, 8);
}

function u64(n: bigint): Uint8Array {
  if (n < 0n || n >= 1n << 64n) throw new Error("u64 out of range");
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}

function u16(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error("u16 out of range");
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n, true);
  return b;
}

function u32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const pubkey = (a: string) => getAddressEncoder().encode(address(a)) as Uint8Array;

const meta = (a: string, role: AccountRole) => ({ address: address(a), role });

// ---- instructions -----------------------------------------------------------------------------

export interface AssetCap {
  mint: string;
  /** Most the delegate may swap out of this mint in one trade, in base units. */
  maxIn: bigint;
}

export function initVaultIx(p: { programId: string; owner: string; vault: string }): Instruction {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.owner, AccountRole.WRITABLE_SIGNER), meta(p.vault, AccountRole.WRITABLE), meta(SYSTEM_PROGRAM, AccountRole.READONLY)],
    data: ixDiscriminator("init_vault"),
  };
}

export function withdrawIx(p: { programId: string; owner: string; vault: string; mint: string; vaultToken: string; ownerToken: string; amount: bigint }): Instruction {
  return {
    programAddress: address(p.programId),
    accounts: [
      meta(p.owner, AccountRole.READONLY_SIGNER),
      meta(p.vault, AccountRole.READONLY),
      meta(p.mint, AccountRole.READONLY),
      meta(p.vaultToken, AccountRole.WRITABLE),
      meta(p.ownerToken, AccountRole.WRITABLE),
      meta(TOKEN_PROGRAM_ADDRESS, AccountRole.READONLY),
    ],
    data: concat(ixDiscriminator("withdraw"), u64(p.amount)),
  };
}

export function setDelegateIx(p: { programId: string; owner: string; vault: string; delegate: string; caps: AssetCap[]; maxTradesPerDay: number }): Instruction {
  if (!p.caps.length || p.caps.length > VAULT_MAX_ASSETS) throw new Error(`caps must name 1 to ${VAULT_MAX_ASSETS} mints`);
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.owner, AccountRole.READONLY_SIGNER), meta(p.vault, AccountRole.WRITABLE)],
    data: concat(
      ixDiscriminator("set_delegate"),
      pubkey(p.delegate),
      u32(p.caps.length),
      ...p.caps.flatMap((c) => [pubkey(c.mint), u64(c.maxIn)]),
      u16(p.maxTradesPerDay),
    ),
  };
}

export function revokeDelegateIx(p: { programId: string; owner: string; vault: string }): Instruction {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.owner, AccountRole.READONLY_SIGNER), meta(p.vault, AccountRole.WRITABLE)],
    data: ixDiscriminator("revoke_delegate"),
  };
}

export interface SwapAccounts {
  programId: string;
  delegate: string;
  vault: string;
  inMint: string;
  outMint: string;
  vaultIn: string;
  vaultOut: string;
  delegateIn: string;
}

export function beginSwapIx(p: SwapAccounts & { amountIn: bigint; minOut: bigint }): Instruction {
  return {
    programAddress: address(p.programId),
    accounts: [
      meta(p.delegate, AccountRole.READONLY_SIGNER),
      meta(p.vault, AccountRole.WRITABLE),
      meta(p.inMint, AccountRole.READONLY),
      meta(p.outMint, AccountRole.READONLY),
      meta(p.vaultIn, AccountRole.WRITABLE),
      meta(p.vaultOut, AccountRole.READONLY),
      meta(p.delegateIn, AccountRole.WRITABLE),
      meta(INSTRUCTIONS_SYSVAR, AccountRole.READONLY),
      meta(TOKEN_PROGRAM_ADDRESS, AccountRole.READONLY),
    ],
    data: concat(ixDiscriminator("begin_swap"), u64(p.amountIn), u64(p.minOut)),
  };
}

/** The vault must be account index 1: begin_swap's sandwich check reads it from there. */
export function endSwapIx(p: SwapAccounts): Instruction {
  return {
    programAddress: address(p.programId),
    accounts: [
      meta(p.delegate, AccountRole.READONLY_SIGNER),
      meta(p.vault, AccountRole.WRITABLE),
      meta(p.vaultIn, AccountRole.WRITABLE),
      meta(p.vaultOut, AccountRole.READONLY),
      meta(p.delegateIn, AccountRole.WRITABLE),
      meta(TOKEN_PROGRAM_ADDRESS, AccountRole.READONLY),
    ],
    data: ixDiscriminator("end_swap"),
  };
}

// ---- composed owner flows (the browser signs these) --------------------------------------------

/** Create the vault and its token accounts for `mints`, in one transaction. */
export async function createVaultIxs(p: { programId: string; owner: TransactionSigner; mints: string[] }): Promise<Instruction[]> {
  const owner = p.owner.address;
  const vault = await vaultAddress(p.programId, owner);
  const atas = await Promise.all(
    p.mints.map(async (m) =>
      getCreateAssociatedTokenIdempotentInstruction({ payer: p.owner, ata: await ataAddress(vault, m), owner: vault, mint: address(m) }),
    ),
  );
  return [initVaultIx({ programId: p.programId, owner, vault }), ...atas];
}

/**
 * Move tokens from the owner's wallet into the vault. SOL is wrapped straight into the vault's
 * wSOL account (a lamport transfer plus sync_native), so the owner never holds wSOL themselves.
 */
export async function depositIxs(p: { programId: string; owner: TransactionSigner; mint: string; decimals: number; amount: bigint }): Promise<Instruction[]> {
  const vault = await vaultAddress(p.programId, p.owner.address);
  const vaultToken = await ataAddress(vault, p.mint);
  const ensure = getCreateAssociatedTokenIdempotentInstruction({ payer: p.owner, ata: vaultToken, owner: vault, mint: address(p.mint) });
  if (p.mint === WSOL_MINT) {
    return [ensure, getTransferSolInstruction({ source: p.owner, destination: vaultToken, amount: p.amount }), getSyncNativeInstruction({ account: vaultToken })];
  }
  const ownerToken = await ataAddress(p.owner.address, p.mint);
  return [
    ensure,
    getTransferCheckedInstruction({ source: ownerToken, mint: address(p.mint), destination: vaultToken, authority: p.owner, amount: p.amount, decimals: p.decimals }),
  ];
}

/** Take tokens back to the owner's wallet. wSOL is unwrapped to SOL by closing the owner's wSOL account. */
export async function withdrawIxs(p: { programId: string; owner: TransactionSigner; mint: string; amount: bigint }): Promise<Instruction[]> {
  const owner = p.owner.address;
  const vault = await vaultAddress(p.programId, owner);
  const ownerToken = await ataAddress(owner, p.mint);
  const ixs: Instruction[] = [
    getCreateAssociatedTokenIdempotentInstruction({ payer: p.owner, ata: ownerToken, owner, mint: address(p.mint) }),
    withdrawIx({ programId: p.programId, owner, vault, mint: p.mint, vaultToken: await ataAddress(vault, p.mint), ownerToken, amount: p.amount }),
  ];
  if (p.mint === WSOL_MINT) ixs.push(getCloseAccountInstruction({ account: ownerToken, destination: owner, owner: p.owner }));
  return ixs;
}

/** Name the enclave's delegate with its caps, and send it SOL for fees, in one transaction. */
export async function setDelegateIxs(p: { programId: string; owner: TransactionSigner; delegate: string; caps: AssetCap[]; maxTradesPerDay: number; feeTopUpLamports?: bigint }): Promise<Instruction[]> {
  const vault = await vaultAddress(p.programId, p.owner.address);
  const ixs: Instruction[] = [setDelegateIx({ programId: p.programId, owner: p.owner.address, vault, delegate: p.delegate, caps: p.caps, maxTradesPerDay: p.maxTradesPerDay })];
  const topUp = p.feeTopUpLamports ?? DELEGATE_FEE_TOPUP_LAMPORTS;
  if (topUp > 0n) ixs.push(getTransferSolInstruction({ source: p.owner, destination: address(p.delegate), amount: topUp }));
  return ixs;
}

// ---- Vault account ----------------------------------------------------------------------------

export interface OpenSwap {
  inMint: string;
  outMint: string;
  amountIn: bigint;
  minOut: bigint;
  outBefore: bigint;
  delegateInBefore: bigint;
}

export interface VaultState {
  owner: string;
  delegate: string | null;
  /** Only the slots in use (non-default mint). */
  caps: AssetCap[];
  maxTradesPerDay: number;
  day: bigint;
  tradesToday: number;
  swap: OpenSwap | null;
  mode: number;
  bump: number;
}

const DEFAULT_PUBKEY = SYSTEM_PROGRAM;

/** Decodes a Vault account's data (Anchor borsh: Options take 1 byte when None, so offsets move). */
export function decodeVault(data: Uint8Array): VaultState {
  const disc = accountDiscriminator("Vault");
  if (data.length < 8 || disc.some((b, i) => data[i] !== b)) throw new Error("not a shade_vault Vault account");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const dec = getAddressDecoder();
  let o = 8;
  const key = () => {
    const k = dec.decode(data.subarray(o, o + 32));
    o += 32;
    return k as string;
  };
  const r64 = () => {
    const v = view.getBigUint64(o, true);
    o += 8;
    return v;
  };
  const r16 = () => {
    const v = view.getUint16(o, true);
    o += 2;
    return v;
  };
  const r8 = () => data[o++]!;
  const owner = key();
  const delegate = r8() === 1 ? key() : null;
  const caps: AssetCap[] = [];
  for (let i = 0; i < VAULT_MAX_ASSETS; i++) {
    const mint = key();
    const maxIn = r64();
    if (mint !== DEFAULT_PUBKEY) caps.push({ mint, maxIn });
  }
  const maxTradesPerDay = r16();
  const day = view.getBigInt64(o, true);
  o += 8;
  const tradesToday = r16();
  const swap: OpenSwap | null = r8() === 1 ? { inMint: key(), outMint: key(), amountIn: r64(), minOut: r64(), outBefore: r64(), delegateInBefore: r64() } : null;
  const mode = r8();
  const bump = r8();
  return { owner, delegate, caps, maxTradesPerDay, day, tradesToday, swap, mode, bump };
}
