// Private transfers in the browser (packages/shared/src/shadeNotes.ts; solana/pool/README.md § Private
// transfers). Nothing here goes to our server, and the RPC is never asked about one recipient or one note:
// it is asked for every holder, every note and every spent record, and they are matched in this tab.
import { type NoteGroup, type NoteOpening, type NoteState, NOTE_ACCOUNT_BYTES, SPENT_ACCOUNT_BYTES, closeUnlandedNoteIx, decodeNote, decodeSpent, encryptClaim, encryptSend, hubClaimNoteIx, hubSendIx, noteTag, openNote, pickGroup, randomNoteId, randomNoteSecret, sealMemo, spentAddress } from "@shade/shared/shadeNotes";
import { type BalanceState, initBalanceIx } from "@shade/shared/shadeHub";
import { perpComputeLimitIx } from "@shade/shared/shadePerps";
import { SHADE_POOL_NOTE_CIRCUITS, compDefAddress } from "@shade/shared/shadePool";
import { accountDiscriminator } from "@shade/shared";
import { type Instruction, address, getBase58Decoder } from "@solana/kit";
import { SHADE_POOL, ledgerKeyFor } from "./shadePool";
import { rpc } from "./solana";

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function everyAccount(name: string, o: { size?: number; slice?: { offset: number; length: number } } = {}): Promise<{ address: string; data: Uint8Array }[]> {
  const found = await rpc
    .getProgramAccounts(address(SHADE_POOL!.programId), {
      encoding: "base64",
      commitment: "confirmed",
      ...(o.slice ? { dataSlice: o.slice } : {}),
      filters: [{ memcmp: { offset: 0n, bytes: getBase58Decoder().decode(accountDiscriminator(name)) as never, encoding: "base58" } }, ...(o.size ? [{ dataSize: BigInt(o.size) }] : [])],
    })
    .send();
  return found.map((a) => ({ address: String(a.pubkey), data: b64(a.account.data[0]) }));
}

export interface IncomingNote {
  note: NoteState;
  opening: NoteOpening;
}
export interface Notes {
  /** The transfer circuits are registered on this cluster. */
  ready: boolean;
  /** Everybody's, for picking groups. */
  all: NoteState[];
  /** Yours and unclaimed, newest first. Empty while your balance is locked. */
  incoming: IncomingNote[];
  /** Sends of yours whose computation failed: their rent can come back. */
  unlanded: NoteState[];
}

// Opening one costs a few milliseconds and never changes once it has landed.
const opened = new Map<string, NoteOpening | null>();

export async function readNotes(owner: string): Promise<Notes> {
  const cfg = SHADE_POOL!;
  const defs = await rpc.getMultipleAccounts(await Promise.all(SHADE_POOL_NOTE_CIRCUITS.map((c) => compDefAddress(cfg.programId, c))), { encoding: "base64", commitment: "confirmed" }).send();
  if (!defs.value.every((d) => d !== null)) return { ready: false, all: [], incoming: [], unlanded: [] };
  const [notes, spent] = await Promise.all([everyAccount("Note", { size: NOTE_ACCOUNT_BYTES }), everyAccount("Spent", { size: SPENT_ACCOUNT_BYTES })]);
  const all = notes.map((n) => decodeNote(n.data));
  const used = new Set(spent.filter((s) => decodeSpent(s.data).used).map((s) => s.address));
  const key = ledgerKeyFor(owner);
  const incoming: IncomingNote[] = [];
  for (const note of key ? all : []) {
    if (!note.landed) continue;
    const at = `${owner}:${note.mint}:${note.id}`;
    if (!opened.has(at)) opened.set(at, openNote(note, owner, key!));
    const opening = opened.get(at)!;
    if (!opening || opening.amount === 0n) continue;
    if (!used.has(await spentAddress(cfg.programId, note.mint, owner, noteTag({ id: note.id, secret: opening.secret })))) incoming.push({ note, opening });
  }
  incoming.sort((a, b) => (a.note.slot < b.note.slot ? 1 : -1));
  return { ready: true, all, incoming, unlanded: all.filter((n) => !n.landed && n.from === owner) };
}

/** The encryption key a wallet registered with its private account, or null if it has none. */
export async function recipientKey(wallet: string): Promise<Uint8Array | null> {
  // The owner, then the key, right after the discriminator.
  const holders = await everyAccount("Holder", { slice: { offset: 8, length: 64 } });
  return holders.find((h) => getBase58Decoder().decode(h.data.slice(0, 32)) === wallet)?.data.slice(32) ?? null;
}

interface Request {
  owner: string;
  /** The owner's x25519 secret (`ledgerKeyFor`), and the MXE's public key. */
  key: Uint8Array;
  mxe: Uint8Array;
  mint: string;
  balance: BalanceState | null;
  offset: bigint;
}

/** One send. Also returns the rent of an earlier one that failed. */
export async function sendNoteIxs(p: Request & { to: string; toKey: Uint8Array; amount: bigint; unlanded?: NoteState }): Promise<Instruction[]> {
  const opening = { amount: p.amount, secret: randomNoteSecret() };
  const close = p.unlanded ? [await closeUnlandedNoteIx({ programId: SHADE_POOL!.programId, owner: p.owner, mint: p.unlanded.mint, id: p.unlanded.id })] : [];
  const order = encryptSend(p.key, p.mxe, { ...opening, to: p.to, from: p.owner });
  return [...close, await hubSendIx({ cfg: SHADE_POOL!, owner: p.owner, mint: p.mint, balance: p.balance, offset: p.offset, id: randomNoteId(), order, memo: sealMemo(p.toKey, opening) })];
}

// Filed under the tag, which a claim makes public, so what is stored here doesn't say which note it is for.
const groupKey = (owner: string, tag: Uint8Array) => `shade-note-group:${owner}:${Array.from(tag, (b) => b.toString(16).padStart(2, "0")).join("")}`;
const groups = new Map<string, NoteGroup>();

/** The group an earlier try was sent with, or null. */
function savedGroup(n: IncomingNote, owner: string): NoteGroup | null {
  const at = groupKey(owner, noteTag({ id: n.note.id, secret: n.opening.secret }));
  const known = groups.get(at);
  if (known) return known;
  try {
    const s = JSON.parse(localStorage.getItem(at) ?? "null") as { ids: string[]; size: number } | null;
    return s && { ids: s.ids.map(BigInt), size: s.size };
  } catch {
    return null;
  }
}

/**
 * The group to claim with: the same one as any earlier try, since two groups would have only the real note in
 * common. Call `saveGroup` just before sending, not sooner: until then, waiting for more notes still helps.
 */
export const groupFor = (all: NoteState[], n: IncomingNote, owner: string): NoteGroup => savedGroup(n, owner) ?? pickGroup(all, n.note, owner);

export function saveGroup(n: IncomingNote, owner: string, group: NoteGroup): void {
  const at = groupKey(owner, noteTag({ id: n.note.id, secret: n.opening.secret }));
  groups.set(at, group);
  try {
    localStorage.setItem(at, JSON.stringify({ ids: group.ids.map(String), size: group.size }));
  } catch {
    // no storage: it lasts as long as this tab
  }
}

/** Fills most of a transaction, so it goes without rent claims beside it. */
export async function claimNoteIxs(p: Request & IncomingNote & { group: NoteGroup }): Promise<Instruction[]> {
  const cfg = SHADE_POOL!;
  const order = encryptClaim(p.key, p.mxe, { index: p.group.ids.indexOf(p.note.id), from: p.owner });
  return [
    perpComputeLimitIx(),
    ...(p.balance ? [] : [await initBalanceIx({ programId: cfg.programId, owner: p.owner, mint: p.mint })]),
    await hubClaimNoteIx({ cfg, owner: p.owner, mint: p.mint, balance: p.balance, offset: p.offset, tag: noteTag({ id: p.note.id, secret: p.opening.secret }), order, group: p.group }),
  ];
}
