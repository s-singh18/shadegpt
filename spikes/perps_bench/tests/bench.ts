// The perps M0 gate, measured on an Arcium localnet: how long each perp circuit takes from send to
// callback, what the transactions weigh, and whether the MPC results equal packages/shared/src/perps.ts.
// Run: see ../README.md. Writes perps-measurements.json.
import * as anchor from "@anchor-lang/core";
import { Keypair, PublicKey, SystemProgram, Transaction, Connection, sendAndConfirmTransaction } from "@solana/web3.js";
import {
  awaitComputationFinalization, getArciumAccountBaseSeed, getArciumProgram, getArciumProgramId, getClusterAccAddress, getCompDefAccAddress,
  getCompDefAccOffset, getComputationAccAddress, getExecutingPoolAccAddress, getLookupTableAddress, getMXEAccAddress, getMXEPublicKey,
  getMempoolAccAddress, RescueCipher, deserializeLE, uploadCircuit, x25519,
} from "@arcium-hq/client";
import { sha3_256 } from "@noble/hashes/sha3";
import { randomBytes } from "crypto";
import * as fs from "fs";
import * as os from "os";
import assert from "assert";
import * as P from "../../../packages/shared/src/perps";

const RPC = "http://127.0.0.1:8899";
const CLUSTER = 0;
const CIRCUITS = { deposit_v2: "initDepositCompDef", perp_v3: "initPerpCompDef", liquidate_v3: "initLiquidateCompDef", settle_epoch_v3: "initSettleEpochCompDef" } as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bn = (n: bigint) => new anchor.BN(n.toString());
const U = 1_000_000n; // USDC
const E9 = 1_000_000_000n;

const wallet = Keypair.fromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync(`${os.homedir()}/.config/solana/id.json`, "utf8"))));
const conn = new Connection(RPC, "confirmed");
const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(wallet), { commitment: "confirmed", preflightCommitment: "confirmed" });
anchor.setProvider(provider);
const program = new anchor.Program(JSON.parse(fs.readFileSync("target/idl/perps_bench.json", "utf8")), provider) as any;
const pid: PublicKey = program.programId;
const arcium = getArciumProgram(provider);

interface Step { step: string; circuit: string; seconds: number; queueSeconds: number; slots: number; queueCu: number; queueBytes: number; callbackCu: number; callbackBytes: number }
const steps: Step[] = [];
const notes: Record<string, unknown> = {};

async function txInfo(sig: string) {
  for (let i = 0; i < 20; i++) {
    const r = (await (conn as any)._rpcRequest("getTransaction", [sig, { commitment: "confirmed", maxSupportedTransactionVersion: 1, encoding: "base64" }])).result;
    if (r) return { slot: r.slot as number, cu: r.meta.computeUnitsConsumed as number, err: r.meta.err, bytes: Buffer.from(r.transaction[0], "base64").length };
    await sleep(200);
  }
  throw new Error(`no transaction ${sig}`);
}
/** Both nodes submit each callback and Arcium refuses the second, so take the one that landed. */
async function callbackOf(o: anchor.BN, queueSig: string) {
  for (let i = 0; i < 30; i++) {
    const sigs = await conn.getSignaturesForAddress(getComputationAccAddress(CLUSTER, o), {}, "confirmed");
    const landed = sigs.filter((s) => s.signature !== queueSig && !s.err);
    const info = await Promise.all(landed.map((s) => txInfo(s.signature)));
    if (info.length) return info.reduce((a, b) => (b.bytes > a.bytes ? b : a));
    await sleep(300);
  }
  throw new Error("no successful callback transaction");
}
const arciumAccounts = (circuit: string, offset: anchor.BN) => ({
  computationAccount: getComputationAccAddress(CLUSTER, offset), clusterAccount: getClusterAccAddress(CLUSTER), mxeAccount: getMXEAccAddress(pid),
  mempoolAccount: getMempoolAccAddress(CLUSTER), executingPool: getExecutingPoolAccAddress(CLUSTER),
  compDefAccount: getCompDefAccAddress(pid, Buffer.from(getCompDefAccOffset(circuit)).readUInt32LE()),
});

async function step(label: string, circuit: string, payer: Keypair, build: (o: anchor.BN) => any) {
  const o = new anchor.BN(randomBytes(8), "hex");
  const t0 = Date.now();
  const q = await build(o).signers([payer]).rpc({ skipPreflight: true, commitment: "confirmed" });
  const t1 = Date.now();
  await awaitComputationFinalization(provider, o, pid, "confirmed", 120_000);
  const t2 = Date.now();
  const [qi, ci] = await Promise.all([txInfo(q), callbackOf(o, q)]);
  assert(!qi.err, `${label}: queue failed ${JSON.stringify(qi.err)}`);
  assert(!ci.err, `${label}: callback failed ${JSON.stringify(ci.err)}`);
  const s = { step: label, circuit, seconds: (t2 - t0) / 1000, queueSeconds: (t1 - t0) / 1000, slots: ci.slot - qi.slot, queueCu: qi.cu, queueBytes: qi.bytes, callbackCu: ci.cu, callbackBytes: ci.bytes };
  steps.push(s);
  console.log(`  ${label}: ${s.seconds.toFixed(2)} s (queue ${s.queueSeconds.toFixed(2)}), ${s.slots} slots, queue ${s.queueBytes} B ${s.queueCu} CU, callback ${s.callbackBytes} B ${s.callbackCu} CU`);
  return s;
}

// ---- the model: perps.ts plus the few public values the program would hold ------------------------
const params = P.DEVNET_PERP_PARAMS;
let reserves: P.Reserves = { quote: 100_000n * U, base: 1_000n * E9 };
let mids = [150n * U, 100_000n * U, 4_000n * U];
const SPREAD = 5n;
const quotes = (): P.MarketQuote[] => mids.map((m) => ({ ask: m + (m * SPREAD) / 10_000n, bid: m - (m * SPREAD) / 10_000n }));
let idx: P.BorrowIndexes = { quote: E9, base: E9 };
const side: P.PoolSide = { reserves, limits: P.epochLimits(reserves, P.bookTotals(P.emptyBook(params), params), params), flow: P.EMPTY_FLOW, book: P.emptyBook(params) };

interface Trader { kp: Keypair; sk: Uint8Array; pk: Uint8Array; cipher: RescueCipher; pool: PublicKey; book: PublicKey; ledger: PublicKey; perp: PublicKey; bal: { quote: bigint; base: bigint }; pos: P.Position }
let pool: PublicKey, book: PublicKey;

const setPublic = () => {
  const q = quotes(), l = side.limits, m = params.markets;
  return program.methods.setPublic({
    ask: q.map((x) => bn(x.ask)), bid: q.map((x) => bn(x.bid)), mid: mids.map(bn), maxLeverageX100: m.map((x) => bn(x.maxLeverageX100)),
    maintMarginBps: m.map((x) => bn(x.maintMarginBps)), maxSideValue: m.map((x) => bn(x.maxSideValueQuote)),
    indexQuote: bn(idx.quote), indexBase: bn(idx.base), reserveQuote: bn(side.reserves.quote), reserveBase: bn(side.reserves.base),
    openCapQuote: bn(l.openCapQuote), holdQuote: bn(l.holdQuote), holdBase: bn(l.holdBase),
    feeBps: bn(params.openCloseFeeBps), liqFeeBps: bn(params.liqFeeBps), maxProfitX100: bn(params.maxProfitX100),
  }).accounts({ book }).rpc({ commitment: "confirmed" });
};
const nonceBytes = (n: anchor.BN) => n.toArrayLike(Buffer, "le", 16);

function sendPerp(t: Trader, kind: number, market: number, isLong: boolean, size: bigint, coll: bigint) {
  const nonce = randomBytes(16);
  const cts = t.cipher.encrypt([BigInt(kind), BigInt(market), isLong ? 1n : 0n, size, coll], nonce);
  return (o: anchor.BN) => program.methods.perp(o, Array.from(t.pk), new anchor.BN(deserializeLE(nonce).toString()), cts.map((c) => Array.from(c)))
    .accountsPartial({ payer: t.kp.publicKey, pool: t.pool, book: t.book, ledger: t.ledger, perpLedger: t.perp, reserveBase: Keypair.generate().publicKey, reserveQuote: Keypair.generate().publicKey, ...arciumAccounts("perp_v3", o) });
}
const sendLiq = (t: Trader, by: Keypair, cuPrice = 0) => (o: anchor.BN) => program.methods.liquidate(o, new anchor.BN(cuPrice))
  .accountsPartial({ payer: by.publicKey, pool: t.pool, book: t.book, ledger: t.ledger, perpLedger: t.perp, reserveBase: Keypair.generate().publicKey, reserveQuote: Keypair.generate().publicKey, ...arciumAccounts("liquidate_v3", o) });

// Each of these updates the model the way the spec says, and returns the queueing call.
function open(t: Trader, market: number, isLong: boolean, size: bigint, coll: bigint) {
  const r = P.openPosition(t.pos, side, { market, isLong, size, collateral: coll, quotes: quotes(), idx, custodyQuote: t.bal.quote, isDelegate: false }, params);
  if (r.ok) { t.bal.quote -= r.debit; t.pos = r.position; side.flow = r.flow; side.book = r.book; }
  return { ok: r.ok, refusal: r.refusal, send: sendPerp(t, 0, market, isLong, size, coll) };
}
function close(t: Trader) {
  const r = P.closePosition(t.pos, side, quotes(), idx, params);
  if (r.ok) { t.bal.quote += r.payout.quote; t.bal.base += r.payout.base; t.pos = P.NO_POSITION; side.flow = r.flow; side.book = r.book; }
  return { ...r, send: sendPerp(t, 1, 0, false, 0n, 0n) };
}
function liq(t: Trader, by: Keypair, cuPrice = 0) {
  const r = P.liquidate(t.pos, side, mids, idx, params);
  if (r.liquidated) { t.bal.quote += r.refund.quote; t.bal.base += r.refund.base; t.pos = P.NO_POSITION; side.flow = r.flow; side.book = r.book; }
  return { ...r, send: sendLiq(t, by, cuPrice) };
}

/** The owner's and keeper's decrypted views, and both commitments, equal the model. */
async function check(t: Trader, keeper: { sk: Uint8Array }, mxe: Uint8Array, ok = true) {
  const l = await program.account.ledger.fetch(t.ledger, "confirmed"), p = await program.account.perpLedger.fetch(t.perp, "confirmed");
  const u8 = (x: number[][]) => x.map((c) => Uint8Array.from(c)) as any;
  const [q, b, , salt, okBit] = t.cipher.decrypt(u8(l.opening), nonceBytes(l.openingNonce));
  assert.deepStrictEqual([q, b, okBit === 1n], [t.bal.quote, t.bal.base, ok], "ledger opening");
  const o = t.cipher.decrypt(u8(p.opening), nonceBytes(p.openingNonce));
  const e = t.pos;
  assert.deepStrictEqual(o.slice(0, 6), [BigInt(e.market), e.isLong ? 1n : 0n, e.size, e.entryPrice, e.collateral, e.borrowIndexAtOpen], "position opening");
  assert.strictEqual(o[7] === 1n, ok, "position ok bit");
  const le = (n: bigint, len: number) => { const x = Buffer.alloc(len); for (let i = 0; i < len; i++) x[i] = Number((n >> BigInt(8 * i)) & 255n); return x; };
  assert(Buffer.from(l.commitment).equals(Buffer.from(sha3_256(Buffer.concat([le(q, 8), le(b, 8), le(0n, 8), le(salt, 16)])))), "ledger commitment");
  assert(Buffer.from(p.commitment).equals(Buffer.from(sha3_256(Buffer.concat([le(o[0], 1), le(o[1], 1), ...[2, 3, 4, 5].map((i) => le(o[i], 8)), le(o[6], 16)])))), "position commitment");
  // The keeper's packed copy: only that it decrypts to the same bits (26 bytes to a field element is the packer's business).
  const k = new RescueCipher(x25519.getSharedSecret(keeper.sk, mxe)).decrypt(u8(p.keeperCopy), nonceBytes(p.keeperNonce));
  return k;
}

async function settle(label: string) {
  const s = await step(label, "settle_epoch_v3", wallet, (o) => program.methods.settleEpoch(o).accountsPartial({ payer: wallet.publicKey, pool, book, ...arciumAccounts("settle_epoch_v3", o) }));
  const [pl, bk] = await Promise.all([program.account.pool.fetch(pool, "confirmed"), program.account.book.fetch(book, "confirmed")]);
  const f = side.flow, abs = (n: bigint) => (n < 0n ? -n : n);
  assert.deepStrictEqual(pl.net.map(String), [f.quoteIn >= f.quoteOut ? 1n : 0n, abs(f.quoteIn - f.quoteOut), f.baseIn >= f.baseOut ? 1n : 0n, abs(f.baseIn - f.baseOut)].map(String), "net flow");
  const want = side.book.flatMap((m) => [m.longSize, m.longEntryValue, m.longCollateral, m.shortSize, m.shortEntryValue, m.shortCollateral]);
  assert.deepStrictEqual(bk.revealed.map(String), want.map(String), "revealed totals");
  side.reserves = { quote: side.reserves.quote + f.quoteIn - f.quoteOut, base: side.reserves.base + f.baseIn - f.baseOut };
  side.flow = P.EMPTY_FLOW;
  side.limits = P.epochLimits(side.reserves, P.bookTotals(side.book, params), params);
  return s;
}

/** A fresh pool (left in `pool` and `book`) with `n` funded signers. */
async function setup(mxe: Uint8Array, keeper: { sk: Uint8Array }, keeperKp: Keypair, n: number): Promise<Trader[]> {
  const id = BigInt(Date.now());
  const idb = Buffer.alloc(8); idb.writeBigUInt64LE(id);
  const find = (...s: Buffer[]) => PublicKey.findProgramAddressSync(s, pid)[0];
  pool = find(Buffer.from("pool"), idb); book = find(Buffer.from("book"), pool.toBuffer());
  await program.methods.initPool(bn(id)).accountsPartial({ payer: wallet.publicKey, pool, book }).rpc({ commitment: "confirmed" });
  await setPublic();
  const T: Trader[] = await Promise.all(Array.from({ length: n }).map(async () => {
    const kp = Keypair.generate(), sk = x25519.utils.randomSecretKey(), pk = x25519.getPublicKey(sk);
    const ledger = find(Buffer.from("ledger"), pool.toBuffer(), kp.publicKey.toBuffer());
    return { kp, sk, pk, cipher: new RescueCipher(x25519.getSharedSecret(sk, mxe)), pool, book, ledger, perp: find(Buffer.from("perp"), ledger.toBuffer()), bal: { quote: 0n, base: 0n }, pos: P.NO_POSITION };
  }));
  await sendAndConfirmTransaction(conn, new Transaction().add(...[...T.map((t) => t.kp), keeperKp].map((k) => SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: k.publicKey, lamports: 2e9 }))), [wallet], { commitment: "confirmed" });
  await Promise.all(T.map((t) => program.methods.initTrader(Array.from(t.pk), Array.from(x25519.getPublicKey(keeper.sk))).accountsPartial({ payer: t.kp.publicKey, pool, ledger: t.ledger, perpLedger: t.perp }).signers([t.kp]).rpc({ commitment: "confirmed" })));
  return T;
}
const dep = (t: Trader) => step("deposit", "deposit_v2", t.kp, (o) => program.methods.deposit(o, false, bn(10_000n * U)).accountsPartial({ payer: t.kp.publicKey, pool: t.pool, ledger: t.ledger, ...arciumAccounts("deposit_v2", o) })).then(() => { t.bal.quote += 10_000n * U; });

/** BENCH=queue: is the queue per pool or per cluster, and does a priority fee jump it? Every order is
 *  a close with no position: refused, but the same circuit, so the same time. */
async function queueing(mxe: Uint8Array, keeper: { sk: Uint8Array }, keeperKp: Keypair) {
  const one = await setup(mxe, keeper, keeperKp, 5);
  await settle("settle pool 1");
  const two = await setup(mxe, keeper, keeperKp, 1);
  await settle("settle pool 2");
  await Promise.all([...one, ...two].map(dep));
  const order = (label: string) => (t: Trader) => step(label, "perp_v3", t.kp, sendPerp(t, 1, 0, false, 0n, 0n));
  await order("first order, pool 1")(one[0]!); await order("first order, pool 2")(two[0]!);
  let t0 = Date.now();
  await Promise.all([order("two pools at once")(one[1]!), order("two pools at once")(two[0]!)]);
  notes.twoPoolsAtOnceSeconds = (Date.now() - t0) / 1000;
  for (const cuPrice of [0, 1, 1_000]) {
    const rest = Promise.all(one.slice(1).map(order(`busy (liquidation priority ${cuPrice})`)));
    await sleep(700);
    const had = await conn.getBalance(keeperKp.publicKey, "confirmed");
    const s = await step(`liquidate behind 4 orders, priority ${cuPrice}`, "liquidate_v3", keeperKp, sendLiq(one[0]!, keeperKp, cuPrice));
    notes[`behind4OrdersPriority${cuPrice}`] = { seconds: s.seconds, keeperLamports: had - (await conn.getBalance(keeperKp.publicKey, "confirmed")) };
    await rest;
  }
  console.log(JSON.stringify(notes, null, 1));
  const f = JSON.parse(fs.readFileSync("perps-measurements.json", "utf8"));
  fs.writeFileSync("perps-measurements.json", JSON.stringify({ ...f, queue: { notes, steps } }, null, 2) + "\n");
}

async function main() {
  const mxeAcc = await arcium.account.mxeAccount.fetch(getMXEAccAddress(pid));
  const lut = getLookupTableAddress(pid, mxeAcc.lutOffsetSlot);
  for (const [c, method] of Object.entries(CIRCUITS)) {
    const pda = PublicKey.findProgramAddressSync([getArciumAccountBaseSeed("ComputationDefinitionAccount"), pid.toBuffer(), getCompDefAccOffset(c)], getArciumProgramId())[0];
    if (!(await conn.getAccountInfo(pda))) await program.methods[method]().accounts({ compDefAccount: pda, payer: wallet.publicKey, mxeAccount: getMXEAccAddress(pid), addressLookupTable: lut }).rpc({ commitment: "confirmed" });
    await uploadCircuit(provider, c, pid, fs.readFileSync(`build/${c}.arcis`), false, undefined, { commitment: "confirmed" });
  }
  console.log("circuits ready");
  let mxe: Uint8Array | null = null;
  for (let i = 0; i < 60 && !mxe; i++) { mxe = await getMXEPublicKey(provider, pid).catch(() => null); if (!mxe) await sleep(500); }
  assert(mxe, "no MXE key");
  const keeper = { sk: x25519.utils.randomSecretKey() };
  const keeperKp = Keypair.generate();
  if (process.env.BENCH === "queue") return queueing(mxe, keeper, keeperKp);
  const T = await setup(mxe, keeper, keeperKp, 4);
  const [A, B, C, D] = T as [Trader, Trader, Trader, Trader];
  const ok = async (t: Trader, good = true) => void (await check(t, keeper, mxe!, good));

  await settle("settle (first, seeds the flow)");
  await Promise.all(T.map(dep));

  // One at a time: the first order seeds the encrypted book, so nothing may run beside it.
  const a1 = open(A, 0, true, 60n * E9, 3_100n * U); assert(a1.ok, a1.refusal);
  await step("open SOL long (first perp)", "perp_v3", A.kp, a1.send); await ok(A);

  // Two orders in flight together: neither may lose the other's change to the book.
  const b1 = open(B, 1, false, E9 / 10n, 3_500n * U), c1 = open(C, 2, true, 2n * E9, 2_800n * U); assert(b1.ok && c1.ok);
  let t0 = Date.now();
  await Promise.all([step("open BTC short (2 at once)", "perp_v3", B.kp, b1.send), step("open ETH long (2 at once)", "perp_v3", C.kp, c1.send)]);
  notes.twoOpensAtOnceSeconds = (Date.now() - t0) / 1000;
  await ok(B); await ok(C);

  const d1 = open(D, 0, true, 60n * E9, 2_900n * U); assert.strictEqual(d1.refusal, "leverage");
  await step("refused: over 3x", "perp_v3", D.kp, d1.send);
  // A first refused order still writes an (empty) position.
  await ok(D, false);

  const add = P.addCollateral(C.pos, side, 100n * U, C.bal.quote, params); assert(add.ok);
  C.pos = add.position; C.bal.quote -= 100n * U; side.flow = add.flow; side.book = add.book;
  await step("add collateral", "perp_v3", C.kp, sendPerp(C, 2, 0, false, 0n, 100n * U)); await ok(C);
  await settle("settle (book revealed)");

  // Borrow accrues and SOL falls, but not far enough: the position must be left exactly as it was.
  idx = { quote: E9 + 200_000n, base: E9 + 300_000n };
  mids = [140n * U, 99_000n * U, 4_100n * U]; await setPublic();
  const before = await program.account.perpLedger.fetch(A.perp, "confirmed");
  const h = liq(A, keeperKp); assert(!h.liquidated);
  await step("liquidate: healthy, left alone", "liquidate_v3", keeperKp, h.send);
  const after = await program.account.perpLedger.fetch(A.perp, "confirmed");
  assert.deepStrictEqual([after.healthyChecks - before.healthyChecks, after.liquidations, String(after.nonce)], [1, 0, String(before.nonce)]); await ok(A);

  // A busy moment: three orders queued, then the keeper finds A underwater. How long does it wait?
  mids = [100n * U, 95_000n * U, 4_200n * U]; await setPublic();
  // The order the cluster runs them in only matters to the limits, which are far away here.
  const bc = close(B), cc = close(C), dn = open(D, 1, true, E9 / 10n, 4_000n * U); assert(bc.ok && cc.ok && dn.ok);
  const la = liq(A, keeperKp); assert(la.liquidated);
  const others = Promise.all([step("close BTC short, profit (busy)", "perp_v3", B.kp, bc.send), step("close ETH long, profit (busy)", "perp_v3", C.kp, cc.send), step("open BTC long (busy)", "perp_v3", D.kp, dn.send)]);
  await sleep(600);
  const s = await step("liquidate behind 3 orders", "liquidate_v3", keeperKp, la.send);
  notes.liquidationBehind3OrdersSeconds = s.seconds;
  await others;
  for (const t of T) await ok(t);
  await settle("settle after liquidation");

  // SOL long at a profit is paid in SOL; then repeat liquidations alone for a sample.
  await setPublic();
  const a2 = open(A, 0, true, 50n * E9, 2_000n * U); assert(a2.ok, a2.refusal);
  await step("open SOL long", "perp_v3", A.kp, a2.send); await ok(A);
  mids = [120n * U, 95_000n * U, 4_200n * U]; await setPublic();
  const ac = close(A); assert(ac.ok && ac.payout.base > 0n);
  await step("close SOL long, profit in SOL", "perp_v3", A.kp, ac.send); await ok(A);
  for (const [t, m, long, size, coll, crash] of [[A, 0, false, 40n * E9, 1_700n * U, [165n, 95_000n, 4_200n]], [B, 2, false, E9, 1_450n * U, [165n, 95_000n, 5_600n]], [C, 1, true, E9 / 20n, 1_600n * U, [165n, 65_000n, 5_600n]]] as const) {
    const o = open(t, m, long, size, coll); assert(o.ok, o.refusal);
    await step("open (sample)", "perp_v3", t.kp, o.send);
    mids = crash.map((x) => x * U); await setPublic();
    const l = liq(t, keeperKp); assert(l.liquidated);
    await step("liquidate alone", "liquidate_v3", keeperKp, l.send); await ok(t);
  }
  await settle("settle (last)");

  const by = (c: string) => { const x = steps.filter((s) => s.circuit === c && !/busy|behind|at once|first/.test(s.step)).map((s) => s.seconds).sort((a, b) => a - b); return { n: x.length, min: x[0], median: x[x.length >> 1], max: x[x.length - 1] }; };
  const summary = Object.fromEntries(Object.keys(CIRCUITS).slice(1).map((c) => [c, by(c)]));
  console.log(JSON.stringify({ notes, summary }, null, 1));
  fs.writeFileSync("perps-measurements.json", JSON.stringify({ measuredAt: new Date().toISOString(), notes, summary, steps }, null, 2) + "\n");
  console.log("every result matched perps.ts");
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
