// shade_pool v6: private transfers between hub balances (docs: README.md § Private transfers).
// Localnet only, on a fresh one: it ends by putting the hub into exit mode, which is one-way.
//
//   ARCIUM_CLUSTER_OFFSET=0 ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 ANCHOR_WALLET=~/.config/solana/id.json \
//     npx ts-mocha -p ./tsconfig.json -t 3000000 tests/shade_pool_notes.ts
//
// Every request is built by the app's own client (packages/shared/src/shadeNotes.ts and shadeHub.ts).
import * as anchor from "@anchor-lang/core";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { createMint, getAccount, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import {
  awaitComputationFinalization,
  getArciumAccountBaseSeed,
  getArciumProgram,
  getArciumProgramId,
  getClusterAccAddress,
  getCompDefAccAddress,
  getCompDefAccOffset,
  getComputationAccAddress,
  getExecutingPoolAccAddress,
  getLookupTableAddress,
  getMXEAccAddress,
  getMXEPublicKey,
  getMempoolAccAddress,
  uploadCircuit,
} from "@arcium-hq/client";
import { randomBytes } from "crypto";
import * as fs from "fs";
import * as os from "os";
import { expect } from "chai";
import { mpcNodes } from "./cluster";
import * as H from "../../../packages/shared/src/shadeHub";
import * as N from "../../../packages/shared/src/shadeNotes";
import { encryptOrder, ledgerCipher, x25519PublicKey } from "../../../packages/shared/src/shadePool";

const INIT: Record<string, string> = {
  deposit_v5: "initHubDepositCompDef",
  withdraw_v5: "initHubWithdrawCompDef",
  swap_v5: "initHubSwapCompDef",
  settle_epoch_v2: "initSettleEpochCompDef",
  send_v6: "initSendCompDef",
  claim_v6: "initClaimNoteCompDef",
};
const USDC = 1_000_000n;
const SOL = 1_000_000_000n;
const EPOCH_SLOTS = 5;
const HUB_STALL_SLOTS = 60;
const TX_LIMIT = 1_232;

interface User {
  kp: Keypair;
  me: string;
  sk: Uint8Array;
  ata: PublicKey;
  /** What the test expects the balance to hold. */
  has: bigint;
}
/** A sealed send, kept so that it can be sent again by someone else. */
interface Sent {
  id: bigint;
  order: N.SealedRequest;
}

((process.env.ARCIUM_CLUSTER_OFFSET ?? "0") === "0" ? describe : describe.skip)("shade_pool private transfers (v6, localnet)", () => {
  const env = anchor.AnchorProvider.env();
  const provider = new anchor.AnchorProvider(new anchor.web3.Connection(env.connection.rpcEndpoint, "confirmed"), env.wallet, { commitment: "confirmed", preflightCommitment: "confirmed" });
  anchor.setProvider(provider);
  const program = new anchor.Program(JSON.parse(fs.readFileSync("target/idl/shade_pool.json", "utf8")), provider) as anchor.Program<any>;
  const m = program.methods as any;
  const conn = provider.connection;
  const pid = program.programId.toBase58();
  const lp = Keypair.fromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync(`${os.homedir()}/.config/solana/id.json`, "utf8"))));
  const pda = (...seeds: (string | PublicKey)[]) => PublicKey.findProgramAddressSync(seeds.map((s) => (typeof s === "string" ? Buffer.from(s) : s.toBuffer())), program.programId)[0];
  const bn = (v: bigint | number) => new anchor.BN(v.toString());
  const hub = pda("hub");
  const all: User[] = [];
  const timings: { step: string; seconds: string; txBytes: number; queueCu: number; callbackBytes: number; callbackCu: number }[] = [];
  let mxe: Uint8Array;
  let sol: PublicKey, usdc: PublicKey;
  let mint: string;
  let cfg: { programId: string; clusterOffset: number; baseMint: string; quoteMint: string };
  let pool: PublicKey;
  let a: User, b: User, c: User;
  /** Sent with a memo that lies about the amount, so no app shows it. The sender's loss. */
  let stranded = 0n;

  // ---- running things ----

  const web3 = (ix: any) => new TransactionInstruction({ programId: new PublicKey(ix.programAddress), keys: ix.accounts.map((x: any) => ({ pubkey: new PublicKey(x.address), isSigner: (x.role & 2) !== 0, isWritable: (x.role & 1) !== 0 })), data: Buffer.from(ix.data) });

  /** Signed by `by` alone, as a wallet would. Throws with the logs. */
  async function send(by: Keypair, ixs: any[]): Promise<{ sig: string; raw: Buffer; cu: number }> {
    const tx = new Transaction({ feePayer: by.publicKey, ...(await conn.getLatestBlockhash("confirmed")) }).add(...ixs.map((ix) => (ix.programAddress ? web3(ix) : ix)));
    tx.sign(by);
    const raw = tx.serialize();
    const sig = await conn.sendRawTransaction(raw, { preflightCommitment: "confirmed" });
    const { value } = await conn.confirmTransaction(sig, "confirmed");
    if (value.err) throw new Error(`${JSON.stringify(value.err)} ${JSON.stringify((await landed(sig))?.meta.logMessages)}`);
    return { sig, raw, cu: (await landed(sig))?.meta.computeUnitsConsumed ?? 0 };
  }
  /** web3.js can't read the callbacks' version 1 transactions. */
  async function landed(sig: string): Promise<{ meta: any; bytes: number } | null> {
    const { result } = await (conn as any)._rpcRequest("getTransaction", [sig, { commitment: "confirmed", maxSupportedTransactionVersion: 1, encoding: "base64" }]);
    return result && { meta: result.meta, bytes: Buffer.from(result.transaction[0], "base64").length };
  }
  const newOffset = () => randomBytes(8).readBigUInt64LE();
  const finalized = (offset: bigint) => awaitComputationFinalization(provider, bn(offset), program.programId, "confirmed", 120_000);

  /** Queues, waits, and returns the callback's events. A computation that fails is asked for again, as a client would. */
  async function mpc(step: string, by: Keypair, build: (offset: bigint) => Promise<any[]>, tries = 4): Promise<{ raw: Buffer; events: any[] }> {
    const t0 = Date.now();
    const offset = newOffset();
    const { raw, cu } = await send(by, await build(offset));
    await finalized(offset);
    const sigs = (await conn.getSignaturesForAddress(getComputationAccAddress(cfg.clusterOffset, bn(offset)), {}, "confirmed")).filter((s) => !s.err);
    const txs = (await Promise.all(sigs.map((s) => landed(s.signature)))).filter((t) => t);
    const callback = txs.reduce((x, t) => (t!.bytes > x.bytes ? { bytes: t!.bytes, cu: t!.meta.computeUnitsConsumed } : x), { bytes: 0, cu: 0 });
    timings.push({ step, seconds: ((Date.now() - t0) / 1000).toFixed(1), txBytes: raw.length, queueCu: cu, callbackBytes: callback.bytes, callbackCu: callback.cu });
    const parser = new anchor.EventParser(program.programId, program.coder);
    const events = txs.flatMap((t) => [...parser.parseLogs(t!.meta.logMessages ?? [])]);
    if (!events.some((e) => e.name === "requestFailed" || e.name === "settleFailed")) return { raw, events };
    if (tries === 1) throw new Error(`${step}: the computation kept failing`);
    return mpc(step, by, build, tries - 1);
  }

  // ---- accounts ----

  const data = async (addr: string) => (await conn.getAccountInfo(new PublicKey(addr), "confirmed"))?.data ?? null;
  const balanceOf = async (u: User, k = mint) => {
    const d = await data(await H.balanceAddress(pid, k, u.me));
    return d && H.decodeBalance(d);
  };
  const open = async (u: User) => {
    const s = (await balanceOf(u))!;
    const o = H.decryptBalance(ledgerCipher(u.sk, mxe), s.opening);
    expect(H.balanceOpeningMatches(o, s.commitment), "the opening opens the commitment").to.equal(true);
    return o;
  };
  const check = async (u: User, ok = true) => {
    const o = await open(u);
    expect([o.amount, o.ok]).to.deep.equal([u.has, ok]);
  };
  const tokens = async (k: PublicKey) => (await getAccount(conn, k, "confirmed")).amount;
  const custody = () => pda("hub_custody", usdc);
  const notes = async () => {
    const accs = await conn.getProgramAccounts(program.programId, { commitment: "confirmed", filters: [{ dataSize: N.NOTE_ACCOUNT_BYTES }] });
    return accs.map((x) => N.decodeNote(x.account.data)).filter((n) => n.mint === mint);
  };
  const isSpent = async (u: User, tag: Uint8Array) => {
    const d = await data(await N.spentAddress(pid, mint, u.me, tag));
    return d ? N.decodeSpent(d).used : false;
  };
  /** What `u`'s app would list as waiting for them. */
  async function incoming(u: User) {
    const mine = (await notes()).flatMap((note) => {
      const opening = N.openNote(note, u.me, u.sk);
      return opening && opening.amount > 0n ? [{ note, opening }] : [];
    });
    const spent = await Promise.all(mine.map((x) => isSpent(u, N.noteTag({ id: x.note.id, secret: x.opening.secret }))));
    return mine.filter((_, i) => !spent[i]);
  }
  /** The hub holds what the balances say, plus claimable tokens, plus the notes nobody has claimed. */
  async function books() {
    let sum = stranded;
    for (const u of all) {
      const s = await balanceOf(u);
      if (s?.funded) sum += (await open(u)).amount;
      sum += s?.claimable ?? 0n;
      for (const x of await incoming(u)) sum += x.opening.amount;
    }
    expect(await tokens(custody()), "hub custody").to.equal(sum);
  }

  // ---- requests ----

  async function newUser(o: { sk?: Uint8Array; balance?: boolean } = {}): Promise<User> {
    const kp = Keypair.generate();
    await send(lp, [SystemProgram.transfer({ fromPubkey: lp.publicKey, toPubkey: kp.publicKey, lamports: 500_000_000 })]);
    const ata = (await getOrCreateAssociatedTokenAccount(conn, lp, usdc, kp.publicKey, false, "confirmed")).address;
    await mintTo(conn, lp, usdc, ata, lp, 1_000n * USDC, [], { commitment: "confirmed" });
    const u = { kp, me: kp.publicKey.toBase58(), sk: o.sk ?? Uint8Array.from(randomBytes(32)), ata, has: 0n };
    await send(kp, await H.hubSetupIxs({ programId: pid, owner: u.me, x25519: x25519PublicKey(u.sk), hasHolder: false, missingBalances: o.balance === false ? [] : [mint, sol.toBase58()] }));
    all.push(u);
    return u;
  }
  const depositIxs = async (u: User, amount: bigint, offset: bigint) => [await H.hubDepositIx({ cfg, owner: u.me, mint, balance: await balanceOf(u), source: u.ata.toBase58(), offset, amount })];
  const deposit = async (u: User, amount: bigint) => {
    await mpc("deposit", u.kp, (o) => depositIxs(u, amount, o));
    u.has += amount;
  };
  const withdraw = async (u: User, amount: bigint) => {
    await mpc("withdraw", u.kp, async (offset) => [await H.hubWithdrawIx({ cfg, owner: u.me, mint, balance: await balanceOf(u), destination: u.ata.toBase58(), offset, amount })]);
    u.has -= amount;
  };

  /** `from`'s app sends to `to`. `replay` is someone else's sealed order, sent as one's own. */
  async function sendIxs(from: User, to: User, amount: bigint, offset: bigint, o: { id?: bigint; secret?: bigint; replay?: N.SealedRequest; announce?: bigint } = {}) {
    const [id, secret] = [o.id ?? N.randomNoteId(), o.secret ?? N.randomNoteSecret()];
    const order = o.replay ?? N.encryptSend(from.sk, mxe, { amount, secret, to: to.me, from: from.me });
    const memo = N.sealMemo(x25519PublicKey(to.sk), { amount: o.announce ?? amount, secret });
    return { sent: { id, order } as Sent, ixs: [await N.hubSendIx({ cfg, owner: from.me, mint, balance: await balanceOf(from), offset, id, order, memo })] };
  }
  async function transfer(from: User, to: User, amount: bigint, o: Parameters<typeof sendIxs>[4] = {}) {
    let sent!: Sent;
    const { raw } = await mpc("send", from.kp, async (offset) => {
      const r = await sendIxs(from, to, amount, offset, o);
      sent = r.sent;
      return r.ixs;
    });
    return { ...sent, raw };
  }
  const noteOf = async (id: bigint) => (await notes()).find((n) => n.id === id)!;

  type ClaimOver = { index?: number; tag?: Uint8Array; ids?: bigint[]; order?: N.SealedRequest };
  async function claimIxs(u: User, note: N.NoteState, secret: bigint, offset: bigint, o: ClaimOver = {}) {
    const picked = N.pickGroup(await notes(), note, u.me);
    const group = { ...picked, ids: o.ids ?? picked.ids };
    const order = o.order ?? N.encryptClaim(u.sk, mxe, { index: o.index ?? group.ids.indexOf(note.id), from: u.me });
    const tag = o.tag ?? N.noteTag({ id: note.id, secret });
    return { order, group, ixs: [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), await N.hubClaimNoteIx({ cfg, owner: u.me, mint, balance: await balanceOf(u), offset, tag, order, group })] };
  }
  /** Returns whether the circuit accepted it. */
  async function claim(u: User, note: N.NoteState, secret: bigint, o: ClaimOver = {}) {
    let built!: Awaited<ReturnType<typeof claimIxs>>;
    const { raw, events } = await mpc("claim", u.kp, async (offset) => (built = await claimIxs(u, note, secret, offset, o)).ixs);
    const e = events.find((x) => x.name === "noteClaimed");
    expect(e, "the claim's event").to.not.equal(undefined);
    return { ok: e.data.ok as boolean, raw, ...built };
  }

  // ---- the pool, for unsettled balances ----

  const arcium = (circuit: string, offset: bigint) => ({
    computationAccount: getComputationAccAddress(cfg.clusterOffset, bn(offset)),
    clusterAccount: getClusterAccAddress(cfg.clusterOffset),
    mxeAccount: getMXEAccAddress(program.programId),
    mempoolAccount: getMempoolAccAddress(cfg.clusterOffset),
    executingPool: getExecutingPoolAccAddress(cfg.clusterOffset),
    compDefAccount: getCompDefAccAddress(program.programId, Buffer.from(getCompDefAccOffset(circuit)).readUInt32LE()),
  });
  const settle = () => mpc("settle", lp, async (o) => [await m.settleEpoch(bn(o)).accountsPartial({ payer: lp.publicKey, pool, perpBook: pda("perp_book", pool), ...arcium("settle_epoch_v2", o) }).instruction()]);
  async function settleDue() {
    const s = await (program.account as any).pool.fetch(pool, "confirmed");
    while ((await conn.getSlot("confirmed")) <= Number(s.epochStartSlot) + EPOCH_SLOTS) await sleep(300);
    await settle();
  }
  const swapIxs = async (u: User, offset: bigint, order: any) => [
    await H.hubOrderIx({
      cfg, kind: "swap", payer: u.me, owner: u.me, pool: pool.toBase58(), offset, order,
      poolState: { baseMint: cfg.baseMint, quoteMint: cfg.quoteMint, reserveBase: pda("reserve", pool, sol).toBase58(), reserveQuote: pda("reserve", pool, usdc).toBase58(), priceSource: 0 },
      balances: { quote: await balanceOf(u), base: await balanceOf(u, cfg.baseMint) },
    }),
  ];
  const buySol = async (u: User, amount: bigint) => {
    await mpc("swap", u.kp, (o) => swapIxs(u, o, encryptOrder(u.sk, mxe, true, amount)));
    u.has -= amount;
  };

  async function newPool() {
    pool = pda("pool_v2", sol, usdc);
    const atas = Object.fromEntries(
      await Promise.all([sol, usdc].map(async (k) => {
        const x = (await getOrCreateAssociatedTokenAccount(conn, lp, k, lp.publicKey, false, "confirmed")).address;
        await mintTo(conn, lp, k, x, lp, 10_000n * SOL, [], { commitment: "confirmed" });
        return [k.toBase58(), x];
      })),
    );
    const rpc = (x: any) => x.signers([lp]).rpc({ commitment: "confirmed" });
    await rpc(
      m
        .initPool({ feeBps: 20, epochSlots: bn(EPOCH_SLOTS), minOrders: 0, stallSlots: bn(40), lpExitDelaySlots: bn(40), maxPriceAgeSecs: bn(86_400), priceSource: 0, expectedFeedId: Array(32).fill(0), maxConfBps: 100, kConfBps: 0, kSkewBps: 0, targetBaseBps: 5_000, maxSpreadBps: 200 })
        .accountsPartial({ payer: lp.publicKey, baseMint: sol, quoteMint: usdc, pool }),
    );
    await rpc(m.setPrice(bn(60n * USDC), 0).accountsPartial({ priceAuthority: lp.publicKey, pool }));
    for (const [isBase, n] of [[true, 100n * SOL], [false, 6_000n * USDC]] as const)
      await rpc(m.seedLiquidity(isBase, bn(n)).accountsPartial({ lpAuthority: lp.publicKey, pool, reserveBase: pda("reserve", pool, sol), reserveQuote: pda("reserve", pool, usdc), lpToken: atas[(isBase ? sol : usdc).toBase58()] }));
    await settle();
  }

  after(async () => {
    await mpcNodes.start();
    console.table(timings);
  });

  // ---- tests ----

  it("sets up", async () => {
    const mxeAccount = getMXEAccAddress(program.programId);
    const { lutOffsetSlot } = await getArciumProgram(provider).account.mxeAccount.fetch(mxeAccount);
    await Promise.all(
      Object.entries(INIT).map(async ([circuit, method]) => {
        const compDefAccount = PublicKey.findProgramAddressSync([getArciumAccountBaseSeed("ComputationDefinitionAccount"), program.programId.toBuffer(), getCompDefAccOffset(circuit)], getArciumProgramId())[0];
        if (!(await conn.getAccountInfo(compDefAccount, "confirmed")))
          await m[method]().accountsPartial({ compDefAccount, payer: lp.publicKey, mxeAccount, addressLookupTable: getLookupTableAddress(program.programId, lutOffsetSlot) }).signers([lp]).rpc({ commitment: "confirmed" });
        await uploadCircuit(provider, circuit, program.programId, fs.readFileSync(`build/${circuit}.arcis`), false, undefined, { commitment: "confirmed" });
      }),
    );
    for (let i = 0; i < 80 && !mxe; i++) mxe = (await getMXEPublicKey(provider, program.programId).catch(() => null)) ?? ((await sleep(500)) as any);
    [sol, usdc] = await Promise.all([9, 6].map((d) => createMint(conn, lp, lp.publicKey, null, d, Keypair.generate(), { commitment: "confirmed" })));
    mint = usdc.toBase58();
    cfg = { programId: pid, clusterOffset: 0, baseMint: sol.toBase58(), quoteMint: mint };
    if (!(await conn.getAccountInfo(hub, "confirmed"))) await send(lp, [await H.initHubIx({ programId: pid, payer: lp.publicKey.toBase58() })]);
    for (const k of [sol, usdc]) await send(lp, [await H.initHubCustodyIx({ programId: pid, payer: lp.publicKey.toBase58(), mint: k.toBase58() })]);
    await newPool();
    [a, b, c] = [await newUser(), await newUser(), await newUser()];
    await deposit(a, 500n * USDC);
  });

  it("a send names nobody and shows no amount; only the recipient finds it, claims it, and can withdraw it", async () => {
    const before = await tokens(custody());
    const { id, raw } = await transfer(a, b, 30n * USDC);
    a.has -= 30n * USDC;
    await check(a);
    expect(await tokens(custody()), "no token moves").to.equal(before);

    const stored = (await data(await N.noteAddress(pid, mint, id)))!;
    for (const [where, bytes] of [["the transaction", raw], ["the note", stored]] as const) {
      for (const k of [b.kp.publicKey.toBuffer(), Buffer.from(x25519PublicKey(b.sk)), new PublicKey(await H.holderAddress(pid, b.me)).toBuffer(), new PublicKey(await H.balanceAddress(pid, mint, b.me)).toBuffer()])
        expect(bytes.includes(k), `${where} names the recipient`).to.equal(false);
      expect(bytes.includes(Buffer.from(bn(30n * USDC).toArray("le", 8))), `${where} shows the amount`).to.equal(false);
    }
    expect((await balanceOf(b))!.funded, "the recipient's balance is untouched").to.equal(false);

    expect([(await incoming(a)).length, (await incoming(c)).length]).to.deep.equal([0, 0]);
    const [got] = await incoming(b);
    expect([got!.note.id, got!.opening.amount]).to.deep.equal([id, 30n * USDC]);
    await books();
    const r = await claim(b, got!.note, got!.opening.secret);
    expect(r.ok).to.equal(true);
    expect(r.raw.length).to.be.at.most(TX_LIMIT);
    b.has += 30n * USDC;
    await check(b);
    expect((await incoming(b)).length).to.equal(0);
    await books();
    await withdraw(b, 30n * USDC);
    await check(b);
    await books();
  });

  it("a note is claimed once, by its recipient, with its own tag", async () => {
    const { id } = await transfer(a, b, 7n * USDC);
    a.has -= 7n * USDC;
    const note = await noteOf(id);
    const { secret } = N.openNote(note, b.me, b.sk)!;
    // c learned the secret somehow: still not theirs.
    expect((await claim(c, note, secret)).ok).to.equal(false);
    // The right note with another tag, which would let it be claimed again under each.
    expect((await claim(b, note, secret, { tag: Uint8Array.from(randomBytes(32)) })).ok).to.equal(false);
    // The right tag, pointing at another place in the group, and outside it.
    const ids = N.pickGroup(await notes(), note, b.me).ids;
    expect((await claim(b, note, secret, { ids, index: ids.findIndex((x) => x !== id) })).ok).to.equal(false);
    expect((await claim(b, note, secret, { ids, index: 8 })).ok).to.equal(false);
    await check(b, false);
    await books();
    // None of that used it up.
    expect((await claim(b, note, secret, { ids })).ok).to.equal(true);
    b.has += 7n * USDC;
    await check(b);
    await expectFail(async () => send(b.kp, (await claimIxs(b, note, secret, newOffset())).ixs), "NoteSpent");
    await books();
  });

  it("a send over the balance looks like any other, moves nothing, and announces nothing", async () => {
    const { id } = await transfer(a, b, a.has + 1n);
    await check(a, false);
    const note = await noteOf(id);
    expect(note.landed).to.equal(true);
    expect(N.openNote(note, b.me, b.sk), "the memo doesn't match what was debited").to.equal(null);
    // The same when a sender lies about the amount.
    const lie = await transfer(a, b, 1n * USDC, { announce: 1_000n * USDC });
    a.has -= 1n * USDC;
    stranded += 1n * USDC;
    expect(N.openNote(await noteOf(lie.id), b.me, b.sk)).to.equal(null);
    await check(a);
  });

  it("two notes with the same secret both count", async () => {
    const secret = N.randomNoteSecret();
    const ids = [(await transfer(a, c, 2n * USDC, { secret })).id, (await transfer(a, c, 3n * USDC, { secret })).id];
    a.has -= 5n * USDC;
    for (const id of ids) expect((await claim(c, await noteOf(id), secret)).ok).to.equal(true);
    c.has += 5n * USDC;
    await check(c);
  });

  it("someone else's ciphertexts are worth nothing under one's own wallet, even with their key", async () => {
    // Anyone can register anyone's x25519 key. If a copied order ran, the copier could work out what was in it
    // from what is public: how much they can still withdraw, or whether a claim was accepted.
    const { order } = await transfer(a, b, 11n * USDC);
    a.has -= 11n * USDC;
    const eve = await newUser({ sk: a.sk });
    await deposit(eve, 100n * USDC);
    const copy = await transfer(eve, b, 0n, { replay: order });
    await check(eve, false);
    expect((await noteOf(copy.id)).landed).to.equal(true);

    // b claims; eve sends b's sealed index again over a group of notes that are all hers.
    const [got] = await incoming(b);
    const real = await claim(b, got!.note, got!.opening.secret);
    expect(real.ok).to.equal(true);
    b.has += 11n * USDC;
    const evb = await newUser({ sk: b.sk });
    const bait = await transfer(a, evb, 1n);
    a.has -= 1n;
    const note = await noteOf(bait.id);
    const { secret } = N.openNote(note, evb.me, evb.sk)!;
    expect((await claim(evb, note, secret, { ids: Array(8).fill(note.id), order: real.order })).ok, "the copied index").to.equal(false);
    expect((await claim(evb, note, secret, { ids: Array(8).fill(note.id) })).ok, "her own").to.equal(true);
    evb.has += 1n;
    await check(evb);
  });

  it("the agent can't send or claim; an unlanded note can't be claimed or closed early", async () => {
    // An agent signs with its own wallet, whose Holder is not the owner's.
    const agent = await newUser();
    const swapOwner = (ix: any) => ({ ...ix, accounts: ix.accounts.map((x: any, i: number) => (i === 0 ? { ...x, address: agent.me } : x)) });
    const { ixs } = await sendIxs(a, agent, 1n, newOffset());
    await expectFail(() => send(agent.kp, ixs.map(swapOwner)), "ConstraintSeeds");
    const landedNote = (await notes()).find((n) => n.landed)!;
    const other = await claimIxs(b, landedNote, 1n, newOffset());
    await expectFail(() => send(agent.kp, [other.ixs[0], swapOwner(other.ixs[1])]), "ConstraintSeeds");
    const close = await N.closeUnlandedNoteIx({ programId: pid, owner: landedNote.from, mint, id: landedNote.id });
    await expectFail(() => send(all.find((u) => u.me === landedNote.from)!.kp, [close]), "NoteLanded");
  });

  it("a computation that fails moves nothing, and the note's rent comes back", async () => {
    const before = await balanceOf(a);
    const offset = newOffset();
    // Not field elements, so the nodes can't run it.
    const { ixs, sent } = await sendIxs(a, b, 1n * USDC, offset, { replay: { pubkey: x25519PublicKey(a.sk), nonce: 1n, ciphertexts: Array(5).fill(new Uint8Array(32).fill(255)) } });
    const close = await N.closeUnlandedNoteIx({ programId: pid, owner: a.me, mint, id: sent.id });
    await send(a.kp, ixs);
    await finalized(offset);
    expect(await balanceOf(a)).to.deep.equal(before);
    expect((await noteOf(sent.id)).landed).to.equal(false);
    const group = (await notes()).filter((n) => n.landed)[0]!;
    await expectFail(async () => send(b.kp, (await claimIxs(b, group, 1n, newOffset(), { ids: [...Array(7).fill(group.id), sent.id], index: 0 })).ixs), "WrongAccount");
    await send(a.kp, [close]);
    expect(await noteOf(sent.id)).to.equal(undefined);
  });

  it("sending needs a settled balance, claiming doesn't, and a busy recipient isn't disturbed", async () => {
    // b is mid-request while a pays them.
    const [slow, offset] = [newOffset(), newOffset()];
    const { ixs, sent } = await sendIxs(a, b, 4n * USDC, offset);
    await Promise.all([send(b.kp, await depositIxs(b, 9n * USDC, slow)), send(a.kp, ixs)]);
    await Promise.all([finalized(slow), finalized(offset)]);
    b.has += 9n * USDC;
    a.has -= 4n * USDC;
    await check(a);
    await check(b);

    await buySol(b, 6n * USDC);
    await check(b);
    await expectFail(async () => send(b.kp, (await sendIxs(b, a, 1n, newOffset())).ixs), "Unsettled");
    const got = (await incoming(b)).find((x) => x.note.id === sent.id)!;
    expect((await claim(b, got.note, got.opening.secret)).ok).to.equal(true);
    b.has += 4n * USDC;
    await check(b);
    expect((await open(b)).owedOut, "what the pool is owed is kept").to.equal(6n * USDC);
    await settleDue();
    await books();
    await transfer(b, c, 1n * USDC);
    b.has -= 1n * USDC;
    await check(b);
    await books();
  });

  it("the cluster gone: an unclaimed note pays its recipient once, a claimed one nothing, and the hub ends empty", async () => {
    const [waiting] = await incoming(c);
    const { id } = await transfer(a, c, 5n * USDC);
    a.has -= 5n * USDC;
    const claimed = (await incoming(c)).find((x) => x.note.id === id)!;
    expect((await claim(c, claimed.note, claimed.opening.secret)).ok).to.equal(true);
    c.has += 5n * USDC;

    await mpcNodes.stop();
    // A claim that never gets its answer: its note can still be opened.
    await send(c.kp, (await claimIxs(c, waiting!.note, waiting!.opening.secret, newOffset())).ixs);
    const exitNote = (u: User, x: { note: N.NoteState; opening: N.NoteOpening }) => N.exitNoteIx({ programId: pid, owner: u.me, mint, id: x.note.id, opening: x.opening, destination: u.ata.toBase58() }).then((ix) => send(u.kp, [ix]));
    await expectFail(() => exitNote(c, waiting!), "NotExitMode");
    const start = await conn.getSlot("confirmed");
    while ((await conn.getSlot("confirmed")) < start + HUB_STALL_SLOTS + 2) await sleep(400);
    await send(lp, [await H.exitHubIx({ programId: pid, caller: lp.publicKey.toBase58(), holder: await H.holderAddress(pid, c.me) })]);

    await expectFail(() => exitNote(b, waiting!), "BadOpening");
    await expectFail(() => exitNote(c, { ...waiting!, opening: { ...waiting!.opening, amount: waiting!.opening.amount + 1n } }), "BadOpening");
    await expectFail(() => exitNote(c, claimed), "NoteSpent");
    const before = await tokens(c.ata);
    await exitNote(c, waiting!);
    expect((await tokens(c.ata)) - before).to.equal(waiting!.opening.amount);
    await expectFail(() => exitNote(c, waiting!), "NoteSpent");
    await expectFail(async () => send(a.kp, (await sendIxs(a, b, 1n, newOffset())).ixs), "ExitMode");

    for (const u of all) {
      if (!(await balanceOf(u))!.funded) continue;
      const unsettled = (await balanceOf(u))!.unsettledPool;
      await send(u.kp, [await H.exitWithdrawBalanceIx({ programId: pid, owner: u.me, mint, destination: u.ata.toBase58(), opening: await open(u), ...(unsettled ? { unsettled: { pool: unsettled, reserve: pda("reserve", pool, usdc).toBase58() } } : {}) })]);
    }
    for (const u of all) for (const x of await incoming(u)) await exitNote(u, x);
    expect(await tokens(custody())).to.equal(stranded);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function expectFail(fn: () => Promise<unknown>, code: string) {
  try {
    await fn();
  } catch (e) {
    const text = `${String(e)}\n${((e as { logs?: string[] }).logs ?? []).join("\n")}`;
    if (!text.includes(code)) throw new Error(`expected ${code}, got: ${text}`);
    return;
  }
  throw new Error(`expected ${code}`);
}
