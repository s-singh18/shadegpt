// Private transfers (shadeNotes.ts) against the program's IDL and accounts encoded by Anchor. The circuits'
// side is solana/pool/tests/shade_pool_notes.ts, which runs this client on a localnet.
import {
  type Instruction,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getTransactionEncoder,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import * as n from "../src/shadeNotes";
import { DEVNET_SHADE_POOL_PROGRAM_ID, pubkey, x25519PublicKey } from "../src/shadePool";
import { WSOL_MINT } from "../src/vault";
import arcium from "./fixtures/arcium-vectors.json";
import vectors from "./fixtures/hub-vectors.json";
import idl from "./fixtures/shade_pool.idl.json";

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((x) => parseInt(x, 16)));
const [ME, THEM, MINT] = ["7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE", "HB9yUZ6mchjhWLU7EYxYNPH2Yox4uiJuSYN2KxtZ5i9T", "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"];
const id = DEVNET_SHADE_POOL_PROGRAM_ID;
const cfg = { programId: id, clusterOffset: 456, baseMint: WSOL_MINT, quoteMint: MINT };
const [mySecret, theirSecret, mxe] = [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2), hex(arcium.x25519.mxePk)];
const opening = { amount: 1_234_567n, secret: (1n << 128n) - 5n };

/** A landed note from `from` to `to`, as the cluster would have written it. */
const note = (o: Partial<n.NoteState> & { to?: string; key?: Uint8Array; real?: bigint } = {}): n.NoteState => {
  const noteId = o.id ?? 7n;
  return {
    commitment: n.noteCommitment({ amount: o.real ?? opening.amount, secret: opening.secret, to: o.to ?? ME, id: noteId }),
    memo: n.sealMemo(x25519PublicKey(o.key ?? mySecret), opening),
    mint: MINT,
    from: THEM,
    id: noteId,
    slot: 1n,
    landed: true,
    ...(o.from ? { from: o.from } : {}),
    ...(o.slot !== undefined ? { slot: o.slot } : {}),
    ...(o.mint ? { mint: o.mint } : {}),
    ...(o.landed === undefined ? {} : { landed: o.landed }),
  };
};

type Ix = { name: string; discriminator: number[]; accounts: { name: string; writable?: boolean; signer?: boolean; optional?: boolean; address?: string }[]; args: { type: unknown }[] };
const SIZES: Record<string, number> = { u64: 8, u128: 16, u8: 1 };
const sizeOf = (t: any): number => (typeof t === "string" ? SIZES[t]! : sizeOf(t.array[0]) * t.array[1]);
function matches(name: string, ix: Instruction, extra = 0) {
  const want = (idl.instructions as unknown as Ix[]).find((i) => i.name === name)!;
  expect(Array.from(ix.data!.slice(0, 8)), name).toEqual(want.discriminator);
  expect(ix.data!.length, `${name} arguments`).toBe(8 + want.args.reduce((s, a) => s + sizeOf(a.type), 0));
  expect(ix.accounts!.length, name).toBe(want.accounts.length + extra);
  want.accounts.forEach((a, i) => {
    const got = ix.accounts![i]!;
    expect({ name: a.name, writable: (got.role & 1) === 1, signer: (got.role & 2) === 2 }).toEqual({ name: a.name, writable: !!a.writable && !(a.optional && got.address === id), signer: !!a.signer });
    if (a.address) expect(got.address).toBe(a.address);
  });
}

describe("private transfers", () => {
  it("instructions match the IDL", async () => {
    const base = { cfg, owner: ME, mint: MINT, balance: null, offset: 1n };
    matches("hub_send", await n.hubSendIx({ ...base, id: 7n, order: n.encryptSend(mySecret, mxe, { ...opening, to: THEM, from: ME }), memo: n.sealMemo(x25519PublicKey(theirSecret), opening) }));
    const group = n.pickGroup([], note(), ME);
    matches("hub_claim_note", await n.hubClaimNoteIx({ ...base, tag: n.noteTag({ id: 7n, secret: 1n }), order: n.encryptClaim(mySecret, mxe, { index: 0, from: ME }), group }), n.NOTE_GROUP);
    matches("close_unlanded_note", await n.closeUnlandedNoteIx({ programId: id, owner: ME, mint: MINT, id: 7n }));
    matches("exit_note", await n.exitNoteIx({ programId: id, owner: ME, mint: MINT, id: 7n, opening, destination: THEM }));
    await expect(n.hubClaimNoteIx({ ...base, tag: new Uint8Array(32), order: n.encryptClaim(mySecret, mxe, { index: 0, from: ME }), group: { ids: [1n], size: 1 } })).rejects.toThrow(/names 8 notes/);
  });

  it("a claim of eight different notes on an unsettled balance fits a transaction", async () => {
    const owner = await generateKeyPairSigner();
    const notes = Array.from({ length: 8 }, (_, i) => note({ id: BigInt(i + 1) }));
    const group = n.pickGroup(notes, notes[3]!, owner.address);
    expect(group.size).toBe(8);
    const ix = await n.hubClaimNoteIx({ cfg, owner: owner.address, mint: MINT, balance: { unsettledPool: THEM! }, offset: 1n, tag: new Uint8Array(32), order: n.encryptClaim(mySecret, mxe, { index: 0, from: owner.address }), group });
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(owner, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash("11111111111111111111111111111112"), lastValidBlockHeight: 1n }, m),
      (m) => setTransactionMessageComputeUnitLimit(400_000, m),
      (m) => appendTransactionMessageInstructions([ix], m),
    );
    expect(getTransactionEncoder().encode(compileTransaction(message)).length).toBeLessThanOrEqual(1232);
  });

  it("a send's instruction never contains the recipient", async () => {
    const ix = await n.hubSendIx({ cfg, owner: ME!, mint: MINT!, balance: null, offset: 1n, id: 7n, order: n.encryptSend(mySecret, mxe, { ...opening, to: THEM!, from: ME! }), memo: n.sealMemo(x25519PublicKey(theirSecret), opening) });
    const text = Buffer.from(ix.data!).toString("hex");
    for (const secret of [pubkey(THEM!), x25519PublicKey(theirSecret)]) expect(text).not.toContain(Buffer.from(secret).toString("hex"));
    expect(ix.accounts!.map((a) => a.address)).not.toContain(THEM);
  });

  it("decodes the accounts Anchor writes, at the sizes rent is worked out from", () => {
    const [a, s] = [hex(vectors.accounts.Note), hex(vectors.accounts.Spent)];
    expect([a.length, s.length]).toEqual([n.NOTE_ACCOUNT_BYTES, n.SPENT_ACCOUNT_BYTES]);
    const d = n.decodeNote(a);
    expect([d.commitment[0], d.memo[0][0], d.memo[1][0], d.id, d.slot, d.landed]).toEqual([4, 5, 6, 9n, 10n, true]);
    expect([pubkey(d.mint)[0], pubkey(d.from)[0]]).toEqual([91, 104]);
    expect(n.decodeSpent(s).used).toBe(true);
  });

  it("only the recipient opens a note, and only at the amount the cluster committed to", () => {
    expect(n.openNote(note(), ME!, mySecret)).toEqual(opening);
    expect(n.openNote(note(), ME!, theirSecret), "another key").toBeNull();
    expect(n.openNote(note(), THEM!, mySecret), "another wallet with the same key").toBeNull();
    expect(n.openNote(note({ real: 0n }), ME!, mySecret), "announced, but never debited").toBeNull();
    expect(n.openNote(note({ landed: false }), ME!, mySecret)).toBeNull();
    const junk = { ...note(), memo: [new Uint8Array(32), new Uint8Array(32).fill(255)] as [Uint8Array, Uint8Array] };
    expect(n.openNote(junk, ME!, mySecret), "a malformed memo doesn't throw").toBeNull();
  });

  it("the tag depends on the note, so one secret in two notes gives two", () => {
    expect(n.noteTag({ id: 1n, secret: 5n })).not.toEqual(n.noteTag({ id: 2n, secret: 5n }));
  });
});

describe("the group a claim hides in", () => {
  const mine = note({ id: 50n, slot: 5n });
  const others = Array.from({ length: 40 }, (_, i) => note({ id: BigInt(100 + i), slot: BigInt(i) }));

  it("has eight different notes, sorted, with the claimant's among them", () => {
    const g = n.pickGroup([mine, ...others], mine, ME!);
    expect([g.size, new Set(g.ids).size, g.ids.includes(50n)]).toEqual([8, 8, true]);
    expect(g.ids).toEqual([...g.ids].sort((a, b) => (a < b ? -1 : 1)));
  });

  it("leaves out what an observer could rule out: own sends, other mints, notes that never landed", () => {
    const bad = [note({ id: 1n, from: ME }), note({ id: 2n, mint: WSOL_MINT }), note({ id: 3n, landed: false })];
    const g = n.pickGroup([mine, ...bad, others[0]!, others[1]!], mine, ME!);
    expect([g.size, [...new Set(g.ids)]]).toEqual([3, [50n, 100n, 101n]]);
    expect(g.ids).toEqual([50n, 100n, 101n, 50n, 100n, 101n, 50n, 100n]);
  });

  it("alone, says so", () => {
    expect(n.pickGroup([mine], mine, ME!)).toEqual({ ids: Array(8).fill(50n), size: 1 });
  });

  it("favours recent notes", () => {
    let recent = 0;
    for (let i = 0; i < 200; i++) recent += n.pickGroup([mine, ...others], mine, ME!).ids.filter((x) => x >= 120n).length;
    expect(recent / (200 * 7)).toBeGreaterThan(0.55);
  });
});
