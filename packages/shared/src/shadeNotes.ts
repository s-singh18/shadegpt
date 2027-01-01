// Client for private transfers between hub balances (solana/pool/README.md § Private transfers): sealing a
// send, finding the notes meant for you, and claiming one from a group without showing which.
//
// The chain hides the amount and the recipient only if the client does too:
//  - read every note and every holder, never just the ones you are after: the RPC sees what you ask for;
//  - claim with the same group again after a failure: two groups with one note in common give it away.
import { sha3_256 } from "@noble/hashes/sha3.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { x25519 } from "@noble/curves/ed25519.js";
import type { Instruction } from "@solana/kit";
import { address } from "@solana/kit";
import { deserializeLE } from "./arcium/cryptography";
import { type Unsettled, balanceAddress, holderAddress, optional } from "./shadeHub";
import { R, Reader, RescueCipher, type ShadePoolConfig, W, WS, bytes32, concat, expectDiscriminator, hubAddress, hubCustodyAddress, ledgerCipher, meta, pda, pubkey, queueAccounts, u128, u64 } from "./shadePool";
import { SYSTEM_PROGRAM, ixDiscriminator } from "./vault";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";

/** How many notes a claim names. */
export const NOTE_GROUP = 8;

export const noteAddress = (programId: string, mint: string, id: bigint) => pda(programId, [utf8ToBytes("note"), pubkey(mint), u64(id)]);
export const spentAddress = (programId: string, mint: string, owner: string, tag: Uint8Array) => pda(programId, [utf8ToBytes("spent"), pubkey(mint), pubkey(owner), bytes32(tag, "tag")]);

// ---- accounts -----------------------------------------------------------------------------------

/** Account sizes, discriminator included, for their rent. Neither is ever closed once used. */
export const NOTE_ACCOUNT_BYTES = 8 + (16 + 3 * 32) + 32 + 2 * 32 + 32 + 32 + 8 + 8 + 1 + 1;
export const SPENT_ACCOUNT_BYTES = 8 + 1 + 1;

export interface NoteState {
  commitment: Uint8Array;
  /** A one-time public key, and the amount and secret sealed from it to the recipient. */
  memo: [Uint8Array, Uint8Array];
  mint: string;
  from: string;
  id: bigint;
  slot: bigint;
  /** false while its send is being computed, or if that failed. */
  landed: boolean;
}

export function decodeNote(data: Uint8Array): NoteState {
  expectDiscriminator(data, "Note");
  const r = new Reader(data);
  r.u128(); // nonce
  r.cts(3); // sealed (MXE-only)
  return { commitment: r.bytes(32), memo: [r.bytes(32), r.bytes(32)], mint: r.key(), from: r.key(), id: r.u64(), slot: r.u64(), landed: r.bool() };
}
export function decodeSpent(data: Uint8Array): { used: boolean } {
  expectDiscriminator(data, "Spent");
  return { used: new Reader(data).bool() };
}

// ---- hashes, as the circuits compute them --------------------------------------------------------

export interface NoteOpening {
  amount: bigint;
  secret: bigint;
}
export const noteCommitment = (n: NoteOpening & { to: string; id: bigint }) => sha3_256(concat(u64(n.amount), pubkey(n.to), u128(n.secret), u64(n.id)));
/** Shown by a claim, and accepted once. */
export const noteTag = (n: { id: bigint; secret: bigint }) => sha3_256(concat(u64(n.id), u128(n.secret)));

/** A wallet as the circuits take it. */
const halves = (wallet: string): [bigint, bigint] => {
  const b = Uint8Array.from(pubkey(wallet));
  return [deserializeLE(b.slice(0, 16)), deserializeLE(b.slice(16))];
};
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const random = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n));
const U64 = (1n << 64n) - 1n;
const U128 = (1n << 128n) - 1n;
export const randomNoteSecret = () => deserializeLE(random(16));
export const randomNoteId = () => deserializeLE(random(8));

// ---- sealing ------------------------------------------------------------------------------------

export interface SealedRequest {
  pubkey: Uint8Array;
  nonce: bigint;
  ciphertexts: Uint8Array[];
}
function seal(secret: Uint8Array, mxe: Uint8Array, values: bigint[]): SealedRequest {
  const n = random(16);
  return { pubkey: x25519.getPublicKey(secret), nonce: deserializeLE(n), ciphertexts: ledgerCipher(secret, mxe).encrypt(values, n).map((c) => Uint8Array.from(c)) };
}

/** `from` is the wallet that will sign: the circuit refuses the order from any other. */
export function encryptSend(ledgerSecret: Uint8Array, mxe: Uint8Array, p: NoteOpening & { to: string; from: string }): SealedRequest {
  if (p.amount < 0n || p.amount > U64) throw new Error("amount out of range");
  return seal(ledgerSecret, mxe, [p.amount, ...halves(p.to), p.secret, halves(p.from)[0]]);
}
export const encryptClaim = (ledgerSecret: Uint8Array, mxe: Uint8Array, p: { index: number; from: string }): SealedRequest => seal(ledgerSecret, mxe, [BigInt(p.index), halves(p.from)[0]]);

// The key is used for this one message, so its nonce can be fixed.
const MEMO_NONCE = new Uint8Array(16);

/** What tells the recipient that a note is theirs. `recipient` is the x25519 key in their Holder. */
export function sealMemo(recipient: Uint8Array, n: NoteOpening): [Uint8Array, Uint8Array] {
  const once = x25519.utils.randomSecretKey();
  const [ct] = new RescueCipher(x25519.getSharedSecret(once, recipient)).encrypt([n.secret | (n.amount << 128n)], MEMO_NONCE);
  return [x25519.getPublicKey(once), Uint8Array.from(ct!)];
}

/**
 * The note's opening when it is for `owner`; null for anyone else's. Checked against the commitment, which
 * the cluster computed from what was really debited: a sender can't announce more than they sent.
 */
export function openNote(note: NoteState, owner: string, ledgerSecret: Uint8Array): NoteOpening | null {
  if (!note.landed) return null;
  try {
    const cipher = new RescueCipher(x25519.getSharedSecret(ledgerSecret, note.memo[0]));
    const [v] = cipher.decrypt([Array.from(note.memo[1])], MEMO_NONCE) as [bigint];
    const n = { secret: v & U128, amount: v >> 128n };
    return n.amount <= U64 && same(noteCommitment({ ...n, to: owner, id: note.id }), note.commitment) ? n : null;
  } catch {
    return null; // a malformed key or ciphertext: anyone can write one
  }
}

// ---- the group ----------------------------------------------------------------------------------

export interface NoteGroup {
  /** The ids to pass, in order. */
  ids: bigint[];
  /** Different notes among them: what the claim really hides behind. */
  size: number;
}

/**
 * The group to claim `mine` with. Decoys favour recent notes, as real claims do, and never the claimant's
 * own sends, which an observer would rule out. The order says nothing: ids are random, and sorted. With
 * fewer than eight notes the whole group repeats.
 */
export function pickGroup(notes: NoteState[], mine: NoteState, owner: string, rand: () => number = () => new Uint32Array(random(4).buffer)[0]! / 2 ** 32): NoteGroup {
  const pool = notes.filter((n) => n.landed && n.mint === mine.mint && n.from !== owner && n.id !== mine.id).sort((a, b) => (a.slot < b.slot ? 1 : a.slot > b.slot ? -1 : 0));
  const picked = [mine.id];
  while (picked.length < NOTE_GROUP && pool.length) picked.push(pool.splice(Math.floor(pool.length * rand() ** 2), 1)[0]!.id);
  picked.sort((a, b) => (a < b ? -1 : 1));
  return { ids: Array.from({ length: NOTE_GROUP }, (_, i) => picked[i % picked.length]!), size: picked.length };
}

// ---- instructions -------------------------------------------------------------------------------

const sealed = (r: SealedRequest, n: number) => {
  if (r.ciphertexts.length !== n) throw new Error(`expected ${n} ciphertexts`);
  return [bytes32(r.pubkey, "order key"), u128(r.nonce), ...r.ciphertexts.map((c) => bytes32(c, "ciphertext"))];
};

/** Names no recipient. Refused while the balance is unsettled. */
export async function hubSendIx(p: { cfg: ShadePoolConfig; owner: string; mint: string; balance: Unsettled; offset: bigint; id: bigint; order: SealedRequest; memo: [Uint8Array, Uint8Array] }): Promise<Instruction> {
  const id = p.cfg.programId;
  return {
    programAddress: address(id),
    accounts: [
      ...(await queueAccounts(p.cfg, "send_v6", p.offset, p.owner)),
      meta(await hubAddress(id), R),
      meta(await holderAddress(id, p.owner), W),
      meta(await balanceAddress(id, p.mint, p.owner), R),
      meta(await noteAddress(id, p.mint, p.id), W),
      optional(id, p.balance?.unsettledPool),
    ],
    data: concat(ixDiscriminator("hub_send"), u64(p.offset), u64(p.id), ...sealed(p.order, 5), ...p.memo.map((m) => bytes32(m, "memo"))),
  };
}

/** Needs the claimant's balance account of the mint. Fills most of a transaction: send it alone. */
export async function hubClaimNoteIx(p: { cfg: ShadePoolConfig; owner: string; mint: string; balance: Unsettled; offset: bigint; tag: Uint8Array; order: SealedRequest; group: NoteGroup }): Promise<Instruction> {
  const id = p.cfg.programId;
  if (p.group.ids.length !== NOTE_GROUP) throw new Error(`a claim names ${NOTE_GROUP} notes`);
  return {
    programAddress: address(id),
    accounts: [
      ...(await queueAccounts(p.cfg, "claim_v6", p.offset, p.owner)),
      meta(await hubAddress(id), R),
      meta(await holderAddress(id, p.owner), W),
      meta(await balanceAddress(id, p.mint, p.owner), R),
      meta(await spentAddress(id, p.mint, p.owner, p.tag), W),
      optional(id, p.balance?.unsettledPool),
      ...(await Promise.all(p.group.ids.map(async (n) => meta(await noteAddress(id, p.mint, n), R)))),
    ],
    data: concat(ixDiscriminator("hub_claim_note"), u64(p.offset), bytes32(p.tag, "tag"), ...sealed(p.order, 2)),
  };
}

/** A send whose computation failed left an empty note: its rent back to the sender. */
export async function closeUnlandedNoteIx(p: { programId: string; owner: string; mint: string; id: bigint }): Promise<Instruction> {
  return {
    programAddress: address(p.programId),
    accounts: [meta(p.owner, WS), meta(await hubAddress(p.programId), R), meta(await holderAddress(p.programId, p.owner), R), meta(await noteAddress(p.programId, p.mint, p.id), W)],
    data: ixDiscriminator("close_unlanded_note"),
  };
}

/** Hub exit mode: pays an unclaimed note out to its recipient, in public. */
export async function exitNoteIx(p: { programId: string; owner: string; mint: string; id: bigint; opening: NoteOpening; destination: string }): Promise<Instruction> {
  const tag = noteTag({ id: p.id, secret: p.opening.secret });
  return {
    programAddress: address(p.programId),
    accounts: [
      meta(p.owner, WS),
      meta(await hubAddress(p.programId), R),
      meta(await noteAddress(p.programId, p.mint, p.id), R),
      meta(await spentAddress(p.programId, p.mint, p.owner, tag), W),
      meta(await hubCustodyAddress(p.programId, p.mint), W),
      meta(p.destination, W),
      meta(TOKEN_PROGRAM_ADDRESS, R),
      meta(SYSTEM_PROGRAM, R),
    ],
    data: concat(ixDiscriminator("exit_note"), tag, u64(p.opening.amount), u128(p.opening.secret)),
  };
}
