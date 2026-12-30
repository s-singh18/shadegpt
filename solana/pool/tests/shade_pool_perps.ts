// shade_pool v3: perps on an oracle pool. Localnet only: it stops the cluster's Docker nodes to force
// exit mode, as the other suites do.
//
// Every expected balance, position, limit and share value comes from packages/shared/src/perps.ts, the
// spec the circuits and the program mirror, so each equality is all three agreeing to the base unit.
//
//   ARCIUM_CLUSTER_OFFSET=0 ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 ANCHOR_WALLET=~/.config/solana/id.json \
//     npx ts-mocha -p ./tsconfig.json -t 3000000 tests/shade_pool_perps.ts
import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { ComputeBudgetProgram, PublicKey, Keypair, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount, createAccount, createCloseAccountInstruction } from "@solana/spl-token";
import { ShadePool } from "../target/types/shade_pool";
import { randomBytes } from "crypto";
import { execSync, spawn } from "child_process";
import {
  awaitComputationFinalization, getArciumEnv, getCompDefAccOffset, getArciumAccountBaseSeed, getArciumProgramId, getArciumProgram, RescueCipher, deserializeLE,
  getMXEPublicKey, getMXEAccAddress, getMempoolAccAddress, getCompDefAccAddress, getExecutingPoolAccAddress, getComputationAccAddress, getClusterAccAddress,
  getLookupTableAddress, uploadCircuit, x25519,
} from "@arcium-hq/client";
import { sha3_256 } from "@noble/hashes/sha3";
import * as fs from "fs";
import * as os from "os";
import { expect } from "chai";
import * as P from "../../../packages/shared/src/perps";
import { makePoolLegacy, prepareHub } from "./legacyPool";

const LOCALNET = (process.env.ARCIUM_CLUSTER_OFFSET ?? "0") === "0";
const CIRCUITS = {
  deposit_v2: "initDepositCompDef", swap_v2: "initSwapCompDef", provide_v2: "initProvideCompDef", settle_epoch_v2: "initSettleEpochCompDef", withdraw_v2: "initWithdrawCompDef",
  perp_v3: "initPerpCompDef", liquidate_v3: "initLiquidateCompDef", settle_epoch_v3: "initSettlePerpEpochCompDef",
} as const;
type Circuit = keyof typeof CIRCUITS;
const E9 = 1_000_000_000n;
const U = 1_000_000n;
const [SOL, BTC, ETH] = [0, 1, 2];
const FEE_BPS = 20n;
const CONF_BPS = 5n;
const EPOCH_SLOTS = 5;
/** The pool is created with a shorter one, which init_perps raises to the program's minimum. */
const SHORT_STALL_SLOTS = 10;
const STALL_SLOTS = 20;
const COOLDOWN_SLOTS = 25;
const LIQUIDATING = 1n << 63n;
const NODES = ["artifacts-arx-node-0-1", "artifacts-arx-node-1-1"];

/** The devnet defaults, with borrow fast enough to see within a test, and caps to fit these sizes and to hit. */
let params: P.PerpParams = {
  ...P.DEVNET_PERP_PARAMS,
  borrowSlopeBpsPerHour: 1_000n,
  minValueQuote: 150n * U,
  markets: P.DEVNET_PERP_PARAMS.markets.map((m, i) => ({ ...m, maxSideValueQuote: [6_000n, 4_000n, 5_000n][i]! * U })),
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bn = (n: bigint | number) => new anchor.BN(n.toString());
const big = (n: { toString(): string }) => BigInt(n.toString());
const nonceBytes = (n: anchor.BN) => n.toArrayLike(Buffer, "le", 16);
const programParams = (p: P.PerpParams) => ({
  openCloseFeeBps: Number(p.openCloseFeeBps), liqFeeBps: Number(p.liqFeeBps), maxUtilizationBps: Number(p.maxUtilizationBps), addBufferBps: Number(p.addBufferBps),
  borrowBaseBpsPerHour: Number(p.borrowBaseBpsPerHour), borrowSlopeBpsPerHour: Number(p.borrowSlopeBpsPerHour), maxProfitX100: Number(p.maxProfitX100), kConfBps: Number(p.kConfBps),
  maxPriceAgeSecs: bn(3_600), liqCooldownSlots: bn(COOLDOWN_SLOTS), minValue: bn(p.minValueQuote),
  markets: p.markets.map((m) => ({ feedId: Array(32).fill(0), maxConfBps: Number(m.maxConfBps), spreadBps: Number(m.spreadBps), maxLeverageX100: Number(m.maxLeverageX100), maintMarginBps: Number(m.maintMarginBps), maxSideValue: bn(m.maxSideValueQuote) })),
});
const cts = (x: number[][]) => x.map((c) => Uint8Array.from(c)) as any;

interface User {
  kp: Keypair; sk: Uint8Array; pk: Uint8Array; cipher: RescueCipher; ledger: PublicKey; base: PublicKey; quote: PublicKey;
  bal: { quote: bigint; base: bigint; shares: bigint };
  pos: P.Position[];
}

(LOCALNET ? describe : describe.skip)("shade_pool perps (v3, localnet)", () => {
  {
    const env = anchor.AnchorProvider.env();
    const opts = { commitment: "confirmed", preflightCommitment: "confirmed" } as const;
    anchor.setProvider(new anchor.AnchorProvider(new anchor.web3.Connection(env.connection.rpcEndpoint, "confirmed"), env.wallet, opts));
  }
  const program = anchor.workspace.ShadePool as Program<ShadePool>;
  const methods = program.methods as any;
  const pid = program.programId;
  const provider = anchor.getProvider() as anchor.AnchorProvider;
  const conn = provider.connection;
  const clusterOffset = getArciumEnv().arciumClusterOffset;
  const lp = Keypair.fromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync(`${os.homedir()}/.config/solana/id.json`).toString())));
  const keeper = { kp: Keypair.generate(), sk: x25519.utils.randomSecretKey() };
  const stranger = Keypair.generate();
  let mxe: Uint8Array;
  let baseMint: PublicKey, quoteMint: PublicKey, lpBase: PublicKey, lpQuote: PublicKey;
  let pool: PublicKey, book: PublicKey, custodyBase: PublicKey, custodyQuote: PublicKey, reserveBase: PublicKey, reserveQuote: PublicKey;
  let A: User, B: User, C: User, D: User, E: User;
  let next: { kp: Keypair; sk: Uint8Array };
  const timings: { step: string; seconds: number; cu?: number; queueCu?: number; bytes?: number }[] = [];
  const costs: Promise<void>[] = [];

  // ---- the model ----
  let mids = [100n * U, 100_000n * U, 4_000n * U];
  const side: P.PoolSide = { reserves: { quote: 0n, base: 0n }, limits: { openCapQuote: 0n, holdQuote: 0n, holdBase: 0n }, flow: P.EMPTY_FLOW, book: P.emptyBook(params) };
  let revealed: P.Book = P.emptyBook(params);
  const quotes = () => mids.map((m, i) => P.perpQuote(m, CONF_BPS, params.markets[i]!, params));
  const swapAsk = () => (mids[SOL]! * (10_000n + FEE_BPS) + 9_999n) / 10_000n;
  const swapBid = () => (mids[SOL]! * (10_000n - FEE_BPS)) / 10_000n;
  const reserveValue = () => side.reserves.quote + (side.reserves.base * mids[SOL]!) / E9;
  const nav = () => P.lpNav(reserveValue(), revealed, mids, params);

  const fetchPool = () => program.account.pool.fetch(pool, "confirmed");
  const fetchBook = () => (program.account as any).perpBook.fetch(book, "confirmed");
  const perpAddr = (u: User, slot = 0) => PublicKey.findProgramAddressSync([Buffer.from("perp"), u.ledger.toBuffer(), Buffer.from([slot])], pid)[0];
  const fetchPerp = (u: User, slot = 0) => (program.account as any).perpLedger.fetch(perpAddr(u, slot), "confirmed");
  const amount = async (a: PublicKey) => (await getAccount(conn, a, "confirmed")).amount;

  const arciumAccounts = (circuit: Circuit, o: anchor.BN) => ({
    computationAccount: getComputationAccAddress(clusterOffset, o), clusterAccount: getClusterAccAddress(clusterOffset), mxeAccount: getMXEAccAddress(pid),
    mempoolAccount: getMempoolAccAddress(clusterOffset), executingPool: getExecutingPoolAccAddress(clusterOffset),
    compDefAccount: getCompDefAccAddress(pid, Buffer.from(getCompDefAccOffset(circuit)).readUInt32LE()),
  });
  const newOffset = () => new anchor.BN(randomBytes(8), "hex");
  const send = (b: any, kp: Keypair, skipPreflight = false): Promise<string> => b.signers([kp]).rpc({ skipPreflight, commitment: "confirmed" });

  /** Both borrow indexes as the program saw them in the transaction `sig`. */
  async function indexesAt(sig: string): Promise<P.BorrowIndexes> {
    let slot: number | undefined;
    while (slot === undefined) slot = (await conn.getSignatureStatuses([sig])).value[0]?.slot;
    let t: number | null = null;
    while (t === null) t = await conn.getBlockTime(slot).catch(() => sleep(200).then(() => null));
    const b = await fetchBook();
    const at = (i: any, util: number) => P.advanceBorrowIndex(big(i), BigInt(t!) - big(b.accruedAt), BigInt(util), params);
    return { quote: at(b.indexQuote, b.utilQuoteBps), base: at(b.indexBase, b.utilBaseBps) };
  }

  /** Queue one computation, run `queued` on its signature, and wait for the callback. */
  async function mpc(label: string, build: (o: anchor.BN) => any, kp: Keypair, queued?: (sig: string) => Promise<void>) {
    const t0 = Date.now();
    const o = newOffset();
    // With preflight: a refusal must show its error, not time out waiting for a callback.
    // Queuing can pass the default 200,000 compute units, so the limit is raised, as the app does.
    const sig = await send(build(o).preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 })]), kp);
    await queued?.(sig);
    await awaitComputationFinalization(provider, o, pid, "confirmed", 120_000);
    const seconds = (Date.now() - t0) / 1000;
    const t: (typeof timings)[number] = { step: label, seconds };
    timings.push(t);
    costs.push(callbackCost(o).then((c) => void Object.assign(t, c), () => {}));
    costs.push(conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).then((r) => void Object.assign(t, { queueCu: r?.meta?.computeUnitsConsumed }), () => {}));
    console.log(`  ⏱ ${label}: ${seconds.toFixed(2)} s`);
  }
  /** The callback's cost and size. Both nodes submit it and the slower one fails, so take the one that landed. */
  async function callbackCost(o: anchor.BN): Promise<{ cu: number; bytes: number } | undefined> {
    const sigs = await conn.getSignaturesForAddress(getComputationAccAddress(clusterOffset, o), {}, "confirmed");
    const txs = await Promise.all(sigs.filter((s) => !s.err).map(async (s) => {
      const r = (await (conn as any)._rpcRequest("getTransaction", [s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 1, encoding: "base64" }])).result;
      return r && { cu: r.meta.computeUnitsConsumed as number, bytes: Buffer.from(r.transaction[0], "base64").length };
    }));
    return txs.filter(Boolean).reduce((x, y) => (!x || y.bytes > x.bytes ? y : x), undefined);
  }

  // ---- calls ----
  const ledgerAccounts = (u: User) => ({ payer: u.kp.publicKey, pool, ledger: u.ledger });
  const seal = (u: User, values: bigint[]) => {
    const nonce = randomBytes(16);
    return [Array.from(u.pk), new anchor.BN(deserializeLE(nonce).toString()), u.cipher.encrypt(values, nonce).map((c) => Array.from(c))] as const;
  };
  const depositIx = (u: User, n: bigint) => (o: anchor.BN) =>
    methods.deposit(o, false, bn(n)).accountsPartial({ ...ledgerAccounts(u), source: u.quote, custody: custodyQuote, ...arciumAccounts("deposit_v2", o) });
  const swapIx = (u: User, buyBase: boolean, n: bigint) => (o: anchor.BN) =>
    methods.swap(o, ...seal(u, [buyBase ? 1n : 0n, n])).accountsPartial({ ...ledgerAccounts(u), reserveBase, reserveQuote, ...arciumAccounts("swap_v2", o) });
  const provideIx = (u: User, add: boolean, n: bigint) => (o: anchor.BN) =>
    methods.provide(o, ...seal(u, [add ? 1n : 0n, 0n, n])).accountsPartial({ ...ledgerAccounts(u), reserveBase, reserveQuote, ...arciumAccounts("provide_v2", o) });
  const withdrawIx = (u: User, n: bigint, destination = u.quote) => (o: anchor.BN) =>
    methods.withdraw(o, false, bn(n)).accountsPartial({ ...ledgerAccounts(u), destination, ...arciumAccounts("withdraw_v2", o) });
  const perpIx = (u: User, values: bigint[], slot = 0, payer = u.kp) => (o: anchor.BN) =>
    methods.perp(o, ...seal(u, values)).accountsPartial({ payer: payer.publicKey, pool, ledger: u.ledger, perpLedger: perpAddr(u, slot), perpBook: book, reserveBase, reserveQuote, ...arciumAccounts("perp_v3", o) });
  const liquidateIx = (u: User, by: Keypair, slot = 0) => (o: anchor.BN) =>
    methods.liquidate(o).accountsPartial({ payer: by.publicKey, pool, ledger: u.ledger, perpLedger: perpAddr(u, slot), perpBook: book, reserveBase, reserveQuote, ...arciumAccounts("liquidate_v3", o) });
  const liquidityIx = (add: boolean, isBase: boolean, n: bigint) =>
    (add ? methods.seedLiquidity(isBase, bn(n)) : methods.removeLiquidity(isBase, bn(n))).accountsPartial({ lpAuthority: lp.publicKey, pool, reserveBase, reserveQuote, lpToken: isBase ? lpBase : lpQuote });

  const deposit = (u: User, n: bigint, label = "deposit") => mpc(label, depositIx(u, n), u.kp).then(() => void (u.bal.quote += n));

  /** Open, with the model's verdict: the circuit must agree, in the openings, on refusals too. */
  async function open(label: string, u: User, market: number, isLong: boolean, size: bigint, collateral: bigint, want?: P.OpenRefusal, slot = 0, params_ = params) {
    await mpc(label, perpIx(u, [0n, BigInt(market), isLong ? 1n : 0n, size, collateral], slot), u.kp, async (sig) => {
      const r = P.openPosition(u.pos[slot]!, side, { market, isLong, size, collateral, quotes: quotes(), idx: await indexesAt(sig), custodyQuote: u.bal.quote, isDelegate: false }, params_);
      expect(r.refusal, label).to.equal(want);
      u.bal.quote -= r.debit;
      u.pos[slot] = r.position;
      side.flow = r.flow;
      side.book = r.book;
    });
    await check(u, want === undefined, slot);
  }
  async function close(label: string, u: User, slot = 0): Promise<P.CloseResult> {
    let r!: P.CloseResult;
    await mpc(label, perpIx(u, [1n, 0n, 0n, 0n, 0n], slot), u.kp, async (sig) => {
      r = P.closePosition(u.pos[slot]!, side, quotes(), await indexesAt(sig), params);
      expect(r.ok, label).to.equal(true);
      u.bal.quote += r.payout.quote;
      u.bal.base += r.payout.base;
      u.pos[slot] = P.NO_POSITION;
      side.flow = r.flow;
      side.book = r.book;
    });
    await check(u, true, slot);
    return r;
  }
  /** The keeper (or `by`) checks a position. `settled` runs once the outcome is known, before the wait. */
  async function liquidate(label: string, u: User, want: boolean, by = keeper.kp, slot = 0) {
    await mpc(label, liquidateIx(u, by, slot), by, async (sig) => {
      const r = P.liquidate(u.pos[slot]!, side, mids, await indexesAt(sig), params);
      expect(r.liquidated, label).to.equal(want);
      if (!r.liquidated) return;
      u.bal.quote += r.refund.quote;
      u.bal.base += r.refund.base;
      u.pos[slot] = P.NO_POSITION;
      side.flow = r.flow;
      side.book = r.book;
    });
  }

  async function ledgerOpening(u: User) {
    const l = await program.account.ledger.fetch(u.ledger, "confirmed");
    const [quote, base, shares, salt, ok] = u.cipher.decrypt(cts(l.opening), nonceBytes(l.openingNonce));
    const msg = Buffer.alloc(40);
    [quote, base, shares, salt & ((1n << 64n) - 1n), salt >> 64n].forEach((n, i) => msg.writeBigUInt64LE(n, 8 * i));
    expect(Buffer.from(l.commitment).equals(Buffer.from(sha3_256(msg))), "ledger commitment").to.equal(true);
    return { quote, base, shares, salt, ok: ok === 1n, ledger: l };
  }
  async function positionOpening(u: User, slot = 0) {
    const p = await fetchPerp(u, slot);
    const o: bigint[] = u.cipher.decrypt(cts(p.opening), nonceBytes(p.openingNonce));
    const pos: P.Position = { market: Number(o[0]), isLong: o[1] === 1n, size: o[2]!, entryPrice: o[3]!, collateral: o[4]!, borrowIndexAtOpen: o[5]! };
    expect(Buffer.from(p.commitment).equals(Buffer.from(P.positionCommitment(pos, o[6]!))), "position commitment").to.equal(true);
    return { pos, salt: o[6]!, ok: o[7] === 1n, account: p };
  }
  /** The owner's balance and position equal the model, and both commitments open. */
  async function check(u: User, ok = true, slot = 0) {
    const [l, p] = await Promise.all([ledgerOpening(u), positionOpening(u, slot)]);
    expect([l.quote, l.base, l.shares, l.ok], "balance").to.deep.equal([u.bal.quote, u.bal.base, u.bal.shares, ok]);
    expect(p.pos, "position").to.deep.equal(u.pos[slot]);
    expect(p.ok).to.equal(ok);
  }

  /** Settle and compare everything public with the model. */
  async function settle(label = "settle_perp_epoch") {
    while ((await fetchPool()).swapsPending > 0) await sleep(300);
    const p0 = await fetchPool();
    while ((await conn.getSlot("confirmed")) < Number(p0.epochStartSlot) + EPOCH_SLOTS) await sleep(300);
    await mpc(label, (o) => methods.settlePerpEpoch(o).accountsPartial({ payer: lp.publicKey, pool, perpBook: book, ...arciumAccounts("settle_epoch_v3", o) }), lp);
    const f = side.flow;
    side.reserves = { quote: side.reserves.quote + f.quoteIn - f.quoteOut, base: side.reserves.base + f.baseIn - f.baseOut };
    side.flow = P.EMPTY_FLOW;
    revealed = side.book;
    const [p, b] = await Promise.all([fetchPool(), fetchBook()]);
    expect([await amount(reserveQuote), await amount(reserveBase)], "reserve tokens").to.deep.equal([side.reserves.quote, side.reserves.base]);
    expect(b.revealed.map((m: any) => [m.longSize, m.longValue, m.longCollateral, m.shortSize, m.shortValue, m.shortCollateral].map(big)), "revealed totals").to.deep.equal(
      revealed.map((m) => [m.longSize, m.longEntryValue, m.longCollateral, m.shortSize, m.shortEntryValue, m.shortCollateral]),
    );
    await checkLimits(b);
    expect(big(p.shareValueE9), "share value").to.equal((nav() * E9) / big(p.totalShares));
    return p;
  }
  async function checkLimits(b?: any) {
    b ??= await fetchBook();
    const t = P.bookTotals(revealed, params);
    side.limits = P.epochLimits(side.reserves, t, params);
    expect([b.openCapQuote, b.holdQuote, b.holdBase].map(big), "limits").to.deep.equal([side.limits.openCapQuote, side.limits.holdQuote, side.limits.holdBase]);
    const u = P.poolUtilization(side.reserves, t);
    expect([BigInt(b.utilQuoteBps), BigInt(b.utilBaseBps)], "utilization").to.deep.equal([u.quote, u.base]);
  }

  async function setPrices(sol: bigint, btc: bigint, eth: bigint) {
    mids = [sol * U, btc * U, eth * U];
    await Promise.all([
      send(methods.setPrice(bn(mids[0]!), Number(CONF_BPS)).accountsPartial({ priceAuthority: lp.publicKey, pool }), lp),
      ...[BTC, ETH].map((m) => send(methods.setPerpPrice(m, bn(mids[m]!), Number(CONF_BPS)).accountsPartial({ priceAuthority: lp.publicKey, pool, perpBook: book }), lp)),
    ]);
  }

  async function newUser(quote: bigint): Promise<User> {
    const kp = Keypair.generate();
    const sk = x25519.utils.randomSecretKey();
    const pk = x25519.getPublicKey(sk);
    await fund([kp]);
    const ata = async (mint: PublicKey) => (await getOrCreateAssociatedTokenAccount(conn, lp, mint, kp.publicKey, false, "confirmed")).address;
    const [base, q] = await Promise.all([ata(baseMint), ata(quoteMint)]);
    await mintTo(conn, lp, quoteMint, q, lp, quote, [], { commitment: "confirmed" });
    const [ledger] = PublicKey.findProgramAddressSync([Buffer.from("ledger"), pool.toBuffer(), kp.publicKey.toBuffer()], pid);
    await send(methods.initLedger(Array.from(pk)).accounts({ owner: kp.publicKey, pool }), kp);
    return { kp, sk, pk, cipher: new RescueCipher(x25519.getSharedSecret(sk, mxe)), ledger, base, quote: q, bal: { quote: 0n, base: 0n, shares: 0n }, pos: [P.NO_POSITION, P.NO_POSITION] };
  }
  const fund = (kps: Keypair[]) =>
    sendAndConfirmTransaction(conn, new Transaction().add(...kps.map((k) => SystemProgram.transfer({ fromPubkey: lp.publicKey, toPubkey: k.publicKey, lamports: 500_000_000 }))), [lp], { commitment: "confirmed" });
  const initPerpLedger = (u: User, slot: number) => send(methods.initPerpLedger(slot).accountsPartial({ owner: u.kp.publicKey, pool, perpBook: book, ledger: u.ledger, perpLedger: perpAddr(u, slot) }), u.kp);

  after(async () => {
    await Promise.all(costs);
    try {
      execSync(`docker start ${NODES.join(" ")}`, { stdio: "ignore" });
    } catch {}
    console.log("\n=== perps timings ===");
    console.table(timings.map((t) => ({ step: t.step, seconds: t.seconds.toFixed(2), queueCu: t.queueCu, callbackCu: t.cu, callbackBytes: t.bytes })));
    fs.writeFileSync("perps-measurements.json", JSON.stringify({ measuredAt: new Date().toISOString(), cluster: "localnet", steps: timings }, null, 2) + "\n");
  });

  // ---- tests ----

  it("turns perps on once, for the LP authority, with checked parameters", async () => {
    const arcium = getArciumProgram(provider);
    const lut = getLookupTableAddress(pid, (await arcium.account.mxeAccount.fetch(getMXEAccAddress(pid))).lutOffsetSlot);
    for (const [c, method] of Object.entries(CIRCUITS)) {
      const def = PublicKey.findProgramAddressSync([getArciumAccountBaseSeed("ComputationDefinitionAccount"), pid.toBuffer(), getCompDefAccOffset(c)], getArciumProgramId())[0];
      if (!(await conn.getAccountInfo(def, "confirmed"))) await send(methods[method]().accounts({ compDefAccount: def, payer: lp.publicKey, mxeAccount: getMXEAccAddress(pid), addressLookupTable: lut }), lp);
      await uploadCircuit(provider, c, pid, fs.readFileSync(`build/${c}.arcis`), false, undefined, { commitment: "confirmed" });
    }
    for (let i = 0; i < 60 && !mxe; i++) mxe = (await getMXEPublicKey(provider, pid).catch(() => null)) ?? (await sleep(500), undefined as any);

    [baseMint, quoteMint] = await Promise.all([9, 6].map((d) => createMint(conn, lp, lp.publicKey, null, d, Keypair.generate(), { commitment: "confirmed" })));
    [lpBase, lpQuote] = await Promise.all([baseMint, quoteMint].map(async (m) => (await getOrCreateAssociatedTokenAccount(conn, lp, m, lp.publicKey, false, "confirmed")).address));
    await Promise.all([mintTo(conn, lp, baseMint, lpBase, lp, 1_000n * E9, [], { commitment: "confirmed" }), mintTo(conn, lp, quoteMint, lpQuote, lp, 100_000n * U, [], { commitment: "confirmed" }), fund([keeper.kp, stranger])]);
    [pool] = PublicKey.findProgramAddressSync([Buffer.from("pool_v2"), baseMint.toBuffer(), quoteMint.toBuffer()], pid);
    [book] = PublicKey.findProgramAddressSync([Buffer.from("perp_book"), pool.toBuffer()], pid);
    const pda = (seed: string, m: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from(seed), pool.toBuffer(), m.toBuffer()], pid)[0];
    [custodyBase, custodyQuote, reserveBase, reserveQuote] = [pda("custody", baseMint), pda("custody", quoteMint), pda("reserve", baseMint), pda("reserve", quoteMint)];
    await prepareHub(program, lp, [baseMint, quoteMint]);
    await send(
      methods.initPool({
        feeBps: Number(FEE_BPS), epochSlots: bn(EPOCH_SLOTS), minOrders: 0, stallSlots: bn(SHORT_STALL_SLOTS), lpExitDelaySlots: bn(SHORT_STALL_SLOTS), maxPriceAgeSecs: bn(3_600), priceSource: 0,
        expectedFeedId: Array(32).fill(0), maxConfBps: 100, kConfBps: 0, kSkewBps: 0, targetBaseBps: 5_000, maxSpreadBps: 1_000,
      }).accounts({ payer: lp.publicKey, baseMint, quoteMint }),
      lp,
    );
    await makePoolLegacy(program, lp, pool, baseMint, quoteMint);
    await send(methods.setPrice(bn(mids[0]!), Number(CONF_BPS)).accountsPartial({ priceAuthority: lp.publicKey, pool }), lp);
    await send(liquidityIx(true, true, 200n * E9), lp);
    await send(liquidityIx(true, false, 20_000n * U), lp);
    side.reserves = { quote: 20_000n * U, base: 200n * E9 };

    const args = (over: object = {}) => ({ ...programParams(params), ...over });
    const init = (over: object = {}, by = lp) =>
      send(methods.initPerps(args(over), keeper.kp.publicKey, Array.from(x25519.getPublicKey(keeper.sk))).accountsPartial({ lpAuthority: by.publicKey, pool, perpBook: book, reserveBase, reserveQuote }), by);
    await expectFail(() => init(), "NotSeeded");
    const settleV2 = (o: anchor.BN) => methods.settleEpoch(o).accountsPartial({ payer: lp.publicKey, pool, ...arciumAccounts("settle_epoch_v2", o) });
    await mpc("settle_epoch (seeds the flow)", settleV2, lp);
    await expectFail(() => init({ maxUtilizationBps: 9_900 }), "BadParams");
    await expectFail(() => init({ minValue: bn(148n * U) }), "BadParams"); // the caps would fit 101 of the smallest
    await expectFail(() => init({}, stranger), "NotAuthorized");
    const periods = async () => [(await fetchPool()).stallSlots, (await fetchPool()).lpExitDelaySlots].map(Number);
    expect(await periods()).to.deep.equal([SHORT_STALL_SLOTS, SHORT_STALL_SLOTS]);
    await init();
    expect(await periods(), "raised to the minimum").to.deep.equal([STALL_SLOTS, STALL_SLOTS]);
    await checkLimits();
    await expectFail(() => init(), "already in use");
    // From here the plain settle would skip the book, so it is refused.
    await expectFail(() => send(settleV2(newOffset()), lp), "UsePerpSettle");
    await setPrices(100n, 100_000n, 4_000n);

    [A, B, C, D, E] = (await Promise.all([1, 2, 3, 4, 5].map(() => newUser(20_000n * U)))) as [User, User, User, User, User];
    await Promise.all([...[A, B, C, D].map((u) => initPerpLedger(u, 0)), initPerpLedger(D, 1)]);
    await expectFail(() => initPerpLedger(A, 3), "BadParams");
    await Promise.all([A, B, C, D, E].map((u) => deposit(u, 10_000n * U)));
  });

  it("opens positions in all three markets, and refuses, unchanged, what breaks a limit", async () => {
    // The first order writes the encrypted book, so nothing may run beside it.
    const first = open("open SOL long (first)", A, SOL, true, 20n * E9, 800n * U);
    while (big((await fetchBook()).seedingSince) === 0n) await sleep(100);
    await expectFail(() => send(perpIx(B, [0n, 1n, 0n, E9 / 50n, 800n * U])(newOffset()), B.kp), "Pending");
    await first;
    await Promise.all([open("open BTC short (2 at once)", B, BTC, false, E9 / 50n, 800n * U), open("open ETH long (2 at once)", C, ETH, true, E9, 1_500n * U)]);

    await open("refused: over 3x", D, SOL, true, 30n * E9, 900n * U, "leverage");
    await open("refused: under the minimum size", D, SOL, true, (149n * E9) / 100n, 100n * U, "min-size");
    await open("refused: over the ETH cap", D, ETH, true, E9 / 2n, 1_000n * U, "market-cap");
    await open("refused: over utilization", D, BTC, true, (39n * E9) / 1_000n, 3_500n * U, "utilization");

    // Humans first: the delegate can't trade perps, whatever its caps.
    await send(methods.setDelegate(stranger.publicKey, Array.from(A.pk), bn(1_000_000n * U), bn(1_000_000n * U), 10, true).accountsPartial({ owner: A.kp.publicKey, ledger: A.ledger }), A.kp);
    await expectFail(() => send(perpIx(A, [1n, 0n, 0n, 0n, 0n], 0, stranger)(newOffset()), stranger), "NotAuthorized");
    await send(methods.revokeDelegate().accountsPartial({ owner: A.kp.publicKey, ledger: A.ledger }), A.kp);
  });

  it("adds collateral, and never lets swaps or LPs take what perps may need", async () => {
    await mpc("add collateral", perpIx(C, [2n, 0n, 0n, 0n, 100n * U]), C.kp, async () => {
      const r = P.addCollateral(C.pos[0]!, side, 100n * U, C.bal.quote, params);
      expect(r.ok).to.equal(true);
      [C.pos[0], side.flow, side.book] = [r.position, r.flow, r.book];
      C.bal.quote -= 100n * U;
    });
    await check(C);

    // 85% utilization plus buffer is held: 40 of the 200 SOL is free.
    await mpc("swap refused: 80 SOL out", swapIx(D, true, 8_000n * U), D.kp);
    expect((await ledgerOpening(D)).ok).to.equal(false);
    await mpc("swap: 30 SOL out", swapIx(D, true, 3_000n * U), D.kp);
    const got = (3_000n * U * E9) / swapAsk();
    D.bal.quote -= 3_000n * U;
    D.bal.base += got;
    side.flow = { ...side.flow, quoteIn: side.flow.quoteIn + 3_000n * U, baseOut: side.flow.baseOut + got };
    await check(D, true).catch(async () => expect((await ledgerOpening(D)).base).to.equal(D.bal.base)); // D's position slot last held a refusal

    const shares = big((await fetchPool()).totalShares);
    const minted = (5_000n * U * shares) / nav();
    await mpc("provide 5,000 USDC", provideIx(E, true, 5_000n * U), E.kp);
    E.bal = { ...E.bal, quote: E.bal.quote - 5_000n * U, shares: minted };
    side.flow = { ...side.flow, quoteIn: side.flow.quoteIn + 5_000n * U };
    expect((await ledgerOpening(E)).shares).to.equal(minted);
    await expectFail(() => send(liquidityIx(false, false, 1n * U), lp), "EpochOpen");
    await settle("settle (book revealed)");

    // Between epochs the protocol LP is held to the same line, to the base unit.
    const free = P.swappableReserves(side.reserves, side.limits);
    await expectFail(() => send(liquidityIx(false, false, free.quote + 1n), lp), "LockedByPerps");
    await expectFail(() => send(liquidityIx(false, true, free.base + 1n), lp), "LockedByPerps");
    await send(liquidityIx(false, false, 100n * U), lp);
    side.reserves.quote -= 100n * U;
    await checkLimits();

    const all = E.bal.shares;
    await mpc("withdrawal refused: all of E's shares", provideIx(E, false, all), E.kp);
    const o = await ledgerOpening(E);
    expect([o.ok, o.shares], "more than the free USDC").to.deep.equal([false, all]);
  });

  it("pays a SOL long its profit in SOL, at the LPs' expense", async () => {
    const before = big((await fetchPool()).shareValueE9);
    await setPrices(100n, 100_000n, 4_400n);
    const c = await close("close ETH long, profit in USDC", C);
    expect(c.pnl > 0n && c.borrow > 0n && c.payout.base === 0n).to.equal(true);
    await settle();
    expect(big((await fetchPool()).shareValueE9) < before, "traders won, so shares are worth less").to.equal(true);
    await setPrices(130n, 100_000n, 4_000n);
    const r = await close("close SOL long, profit in SOL", A);
    expect(r.payout.base > 0n && r.payout.quote > 0n && r.payout.quote < 800n * U, "collateral less fees in USDC, gain in SOL").to.equal(true);
  });

  it("leaves a healthy position as it was, and lets a stranger check only now and then", async () => {
    const before = await fetchPerp(B);
    const epoch = big((await program.account.ledger.fetch(B.ledger, "confirmed")).swapEpoch);
    const check1 = liquidate("liquidate: healthy", B, false);
    while (big((await fetchPerp(B)).liquidatingSince) === 0n) await sleep(100);
    expect(big((await program.account.ledger.fetch(B.ledger, "confirmed")).swapEpoch)).to.equal(LIQUIDATING);
    await expectFail(() => send(withdrawIx(B, U)(newOffset()), B.kp), "Unsettled");
    await check1;
    const after = await fetchPerp(B);
    expect([after.posNonce, after.commitment, after.openingNonce].map(String)).to.deep.equal([before.posNonce, before.commitment, before.openingNonce].map(String));
    expect(big((await program.account.ledger.fetch(B.ledger, "confirmed")).swapEpoch), "free to withdraw again").to.equal(epoch);
    await expectFail(() => send(liquidateIx(B, stranger)(newOffset()), stranger), "LiquidationCooldown");
    await settle();
  });

  it("liquidates an owner who keeps requests in flight to dodge it", async () => {
    await initPerpLedger(E, 0);
    await open("open ETH short", C, ETH, false, E9 / 2n, 800n * U);
    for (const u of [D, E]) await open("open BTC short", u, BTC, false, E9 / 100n, 400n * U);
    await settle();
    const before = big((await fetchPool()).shareValueE9);
    await setPrices(130n, 140_000n, 5_500n); // every short is under water

    // Requests in flight don't stop it: both land, and neither loses the other's change.
    const spend = 50n * U;
    const s = mpc("swap (dodging)", swapIx(B, true, spend), B.kp);
    while (big((await program.account.ledger.fetch(B.ledger, "confirmed")).pendingSince) === 0n) await sleep(50);
    await liquidate("liquidate beside the owner's swap", B, true);
    await s;
    const got = (spend * E9) / swapAsk();
    B.bal.quote -= spend;
    B.bal.base += got;
    side.flow = { ...side.flow, quoteIn: side.flow.quoteIn + spend, baseOut: side.flow.baseOut + got };
    const d = mpc("deposit (dodging)", depositIx(C, 100n * U), C.kp);
    while (big((await program.account.ledger.fetch(C.ledger, "confirmed")).pendingSince) === 0n) await sleep(50);
    await liquidate("liquidate beside the owner's deposit", C, true);
    await d;
    C.bal.quote += 100n * U;
    for (const u of [B, C]) await check(u);
    const ledger = async (u: User) => {
      const l = await program.account.ledger.fetch(u.ledger, "confirmed");
      return { withdraw: big(l.pendingWithdraw), since: big(l.pendingSince), swapEpoch: big(l.swapEpoch) };
    };
    const unsettled = big((await fetchPool()).epoch) + 1n;
    expect(await ledger(B)).to.deep.equal({ withdraw: 0n, since: 0n, swapEpoch: unsettled });

    // A withdrawal could pay out a refund still in the reserve, so the keeper cancels it: nothing is paid.
    const had = await amount(D.quote);
    await send(withdrawIx(D, U)(newOffset()), D.kp);
    await liquidate("liquidate beside the owner's withdrawal", D, true);
    for (let i = 0; i < 150 && (await ledger(D)).since !== 0n; i++) await sleep(200);
    expect(await ledger(D)).to.deep.equal({ withdraw: 0n, since: 0n, swapEpoch: unsettled });
    expect(await amount(D.quote), "cancelled").to.equal(had);
    await check(D);

    // Nor does one that can never land, because its destination is closed in the same transaction.
    const gone = await createAccount(conn, E.kp, quoteMint, E.kp.publicKey, Keypair.generate(), { commitment: "confirmed" });
    await send(withdrawIx(E, U, gone)(newOffset()).postInstructions([createCloseAccountInstruction(gone, E.kp.publicKey, E.kp.publicKey)]), E.kp);
    await expectFail(() => send(liquidateIx(E, stranger)(newOffset()), stranger), "Pending");
    await liquidate("liquidate beside a withdrawal that can't land", E, true);
    await check(E);
    expect((await ledger(E)).withdraw).to.equal(0n);
    await settle();
    expect(side.book, "nothing left open").to.deep.equal(P.emptyBook(params));
    expect(big((await fetchPool()).shareValueE9) > before, "traders lost, so shares are worth more").to.equal(true);
  });

  it("hands over to a new keeper after a wait, which can then read open positions", async () => {
    await setPrices(100n, 100_000n, 4_000n);
    await open("open SOL long", A, SOL, true, 20n * E9, 1_000n * U);
    next = { kp: Keypair.generate(), sk: x25519.utils.randomSecretKey() };
    const nextKey = Array.from(x25519.getPublicKey(next.sk));
    await fund([next.kp]);
    const apply = () => send(methods.applyKeeper().accountsPartial({ perpBook: book }), lp);
    await expectFail(apply, "KeeperNotReady");
    await expectFail(() => send(methods.setKeeper(next.kp.publicKey, nextKey).accountsPartial({ lpAuthority: stranger.publicKey, pool, perpBook: book }), stranger), "NotAuthorized");
    await send(methods.setKeeper(next.kp.publicKey, nextKey).accountsPartial({ lpAuthority: lp.publicKey, pool, perpBook: book }), lp);
    await expectFail(apply, "KeeperNotReady");
    await sleep(5_000);
    await apply();
    await liquidate("liquidate: healthy, for the new keeper", A, false, next.kp);
    const p = await fetchPerp(A);
    expect(Buffer.from(p.keeperKey).equals(Buffer.from(nextKey)), "sealed to the new key").to.equal(true);
    // Pack puts the first 26 bytes in one field element: market ‖ is_long ‖ size ‖ entry ‖ collateral.
    const [packed] = new RescueCipher(x25519.getSharedSecret(next.sk, mxe)).decrypt(cts(p.keeperCopy), nonceBytes(p.keeperNonce));
    expect(packed!.toString(16).includes(A.pos[0]!.size.toString(16)), "the size is in the keeper's copy").to.equal(true);
  });

  it("pauses new positions only, and changes parameters after a wait, never what positions rely on", async () => {
    const manage = (by = lp) => ({ lpAuthority: by.publicKey, pool, perpBook: book });
    const pause = (paused: boolean, by = lp) => send(methods.setPerpsPaused(paused).accountsPartial(manage(by)), by);
    await expectFail(() => pause(true, stranger), "NotAuthorized");
    await open("open ETH short", B, ETH, false, E9 / 4n, 500n * U);
    await pause(true);
    await open("refused: paused", C, BTC, true, E9 / 100n, 500n * U, "market-cap", 0, P.pausedParams(params));
    await mpc("add collateral while paused", perpIx(B, [2n, 0n, 0n, 0n, 50n * U]), B.kp, async () => {
      const r = P.addCollateral(B.pos[0]!, side, 50n * U, B.bal.quote, params);
      expect(r.ok).to.equal(true);
      [B.pos[0], side.flow, side.book] = [r.position, r.flow, r.book];
      B.bal.quote -= 50n * U;
    });
    await check(B);
    await close("close while paused", B);
    await pause(false);

    const set = (p: object, by = lp) => send(methods.setPerpParams(p).accountsPartial(manage(by)), by);
    const apply = () => methods.applyPerpParams().accountsPartial({ pool, perpBook: book, reserveBase, reserveQuote }).rpc({ commitment: "confirmed" }); // no authority signs
    const next: P.PerpParams = { ...params, borrowSlopeBpsPerHour: 2_000n, maxUtilizationBps: 7_000n, markets: params.markets.map((m, i) => (i === BTC ? { ...m, maxSideValueQuote: 0n } : m)) };
    expect(P.checkPerpParamsChange(params, next)).to.equal(null);
    await expectFail(apply, "ParamsNotReady");
    await expectFail(() => set(programParams(next), stranger), "NotAuthorized");
    await expectFail(() => set({ ...programParams(next), maxProfitX100: 200 }), "FixedParam");
    await expectFail(() => set({ ...programParams(next), markets: programParams(next).markets.map((m, i) => (i === BTC ? { ...m, feedId: Array(32).fill(1) } : m)) }), "FixedParam");
    await expectFail(() => set({ ...programParams(next), minValue: bn(1) }), "BadParams");
    await set(programParams(next));
    await expectFail(apply, "ParamsNotReady");
    await sleep(5_000);
    // Inside an epoch: the borrow rate changes from here, and the limits at the next settle.
    const before = [side.limits.openCapQuote, side.limits.holdQuote, side.limits.holdBase];
    const old = await fetchBook();
    await apply();
    const b = await fetchBook();
    const at = (i: any, util: number) => P.advanceBorrowIndex(big(i), big(b.accruedAt) - big(old.accruedAt), BigInt(util), params);
    expect([big(b.indexQuote), big(b.indexBase)], "charged at the old rate until now").to.deep.equal([at(old.indexQuote, old.utilQuoteBps), at(old.indexBase, old.utilBaseBps)]);
    expect(big(b.accruedAt) > big(old.accruedAt)).to.equal(true);
    expect([b.openCapQuote, b.holdQuote, b.holdBase].map(big)).to.deep.equal(before);
    params = next;
    await expectFail(apply, "ParamsNotReady");
    await open("refused: a market closed to new positions", C, BTC, true, E9 / 100n, 500n * U, "market-cap");
    await settle("settle (new parameters)");

    // Between epochs the limits follow at once.
    params = { ...next, borrowSlopeBpsPerHour: 1_000n, maxUtilizationBps: 8_000n, markets: next.markets.map((m, i) => (i === BTC ? { ...m, maxSideValueQuote: 4_000n * U } : m)) };
    await set(programParams(params));
    await sleep(5_000);
    await apply();
    await checkLimits();
  });

  it("the agent's keeper finds and closes a crowd by itself, and leaves the healthy one", async () => {
    // Its own process and code (agent/src/adapters/perpKeeper.ts), knowing only the pool and its two keys.
    const crowd = await Promise.all(Array.from({ length: 8 }, () => newUser(1_000n * U)));
    await Promise.all(crowd.map((u) => initPerpLedger(u, 0)));
    await Promise.all(crowd.map((u) => deposit(u, 200n * U)));
    const size = (i: number) => BigInt(i + 3) * (E9 / 2n);
    await Promise.all(crowd.map((u, i) => open("open SOL long (8 at once)", u, SOL, true, size(i), (size(i) * 34n * U) / E9)));
    const out: string[] = [];
    const service = spawn("../../agent/node_modules/.bin/tsx", ["../../agent/scripts/perp-keeper-localnet.ts"], {
      env: {
        ...process.env, RPC_URL: conn.rpcEndpoint, PROGRAM_ID: pid.toBase58(), CLUSTER_OFFSET: String(clusterOffset), BASE_MINT: baseMint.toBase58(), QUOTE_MINT: quoteMint.toBase58(),
        KEEPER_SEED: Buffer.from(next.kp.secretKey.slice(0, 32)).toString("hex"), KEEPER_X25519: Buffer.from(next.sk).toString("hex"),
      },
    });
    service.stdout.on("data", (d) => out.push(String(d)));
    service.stderr.on("data", (d) => out.push(String(d)));
    try {
      for (let i = 0; i < 100 && out.length === 0; i++) await sleep(200);
      expect(out.join(""), "running").to.include("perp keeper: ok, 0 liquidations sent");
      await sleep(4_000);
      expect(out.join(""), "nobody is under water").to.not.match(/[1-9]\d* liquidations sent/);
      const t0 = Date.now();
      await setPrices(68n, 100_000n, 4_000n);
      const closed = async (u: User) => (await positionOpening(u)).pos.size === 0n;
      while (!(await Promise.all(crowd.map(closed))).every(Boolean)) {
        if (Date.now() - t0 > 120_000) throw new Error(`still open after 2 minutes:\n${out.join("")}`);
        await sleep(250);
      }
      const seconds = (Date.now() - t0) / 1000;
      timings.push({ step: "keeper service: 8 liquidations, from the price moving", seconds });
      console.log(`  ⏱ 8 liquidations by the service: ${seconds.toFixed(2)} s from the price moving`);
    } finally {
      service.kill();
    }
    const queuedAt: number[] = [];
    for (const u of crowd) {
      // Newest first: the callback, then the transaction that queued it.
      const [, queued] = (await conn.getSignaturesForAddress(perpAddr(u), {}, "confirmed")).filter((s) => !s.err);
      queuedAt.push(queued!.slot);
      const r = P.liquidate(u.pos[0]!, side, mids, await indexesAt(queued!.signature), params);
      expect(r.liquidated).to.equal(true);
      u.bal.quote += r.refund.quote;
      u.bal.base += r.refund.base;
      u.pos[0] = P.NO_POSITION;
      side.flow = r.flow;
      side.book = r.book;
      await check(u);
    }
    expect(Math.max(...queuedAt.slice(4)) <= Math.min(...queuedAt.slice(0, 4)), "the largest four were queued first").to.equal(true);
    expect((await positionOpening(A)).pos, "A's 2x position is untouched").to.deep.equal(A.pos[0]);
    await setPrices(100n, 100_000n, 4_000n);
    await settle();
  });

  it("exit mode: owners close positions from their openings, before and after LPs redeem", async () => {
    await Promise.all([open("open BTC short", D, BTC, false, E9 / 50n, 900n * U)]);
    await settle();
    await open("open ETH long, never settled", D, ETH, true, E9 / 4n, 500n * U, undefined, 1);
    await open("refused: A's slot is in use, never settled", A, SOL, true, E9, 100n * U, "has-position");
    await setPrices(120n, 110_000n, 4_200n);

    execSync(`docker stop ${NODES.join(" ")}`, { stdio: "ignore" });
    // The only request that stalls is a liquidation: that alone is enough to open the exit.
    await send(liquidateIx(A, stranger)(newOffset()), stranger).catch(async (e) => {
      if (!String(e).includes("LiquidationCooldown")) throw e;
      await waitSlots(COOLDOWN_SLOTS);
      await send(liquidateIx(A, stranger)(newOffset()), stranger);
    });
    const enter = () => methods.enterExitMode().accountsPartial({ caller: stranger.publicKey, pool, ledger: null, perpBook: book, perpLedger: perpAddr(A) }).signers([stranger]).rpc({ commitment: "confirmed" });
    await expectFail(enter, "NotStalled");
    await waitSlots(SHORT_STALL_SLOTS + 1);
    await expectFail(enter, "NotStalled"); // the period the pool was created with no longer counts
    await waitSlots(STALL_SLOTS + 2);
    const idx = await indexesAt(await enter());
    const b = await fetchBook();
    expect([big(b.indexQuote), big(b.indexBase)], "borrow stops at the exit").to.deep.equal([idx.quote, idx.base]);
    await expectFail(() => send(methods.setPerpPrice(BTC, bn(1), 0).accountsPartial({ priceAuthority: lp.publicKey, pool, perpBook: book }), lp), "ExitMode");

    const exitPerp = async (u: User, slot: number, over: Partial<P.Position> = {}) => {
      const { pos, salt } = await positionOpening(u, slot);
      const x = { ...pos, ...over };
      return send(
        methods.exitPerp({ market: x.market, isLong: x.isLong, size: bn(x.size), entryPrice: bn(x.entryPrice), collateral: bn(x.collateral), borrowIndex: bn(x.borrowIndexAtOpen) }, bn(salt))
          .accountsPartial({ owner: u.kp.publicKey, pool, perpBook: book, perpLedger: perpAddr(u, slot), reserveBase, reserveQuote, ownerBase: u.base, ownerQuote: u.quote }),
        u.kp,
      );
    };
    const paid = async (u: User, slot: number) => {
      const before = [await amount(u.quote), await amount(u.base)];
      await exitPerp(u, slot);
      const want = P.exitPayout(u.pos[slot]!, mids, idx, params);
      expect([(await amount(u.quote)) - before[0]!, (await amount(u.base)) - before[1]!], "exit payout").to.deep.equal([want.quote, want.base]);
      return want;
    };
    await expectFail(() => exitPerp(A, 0, { collateral: 1_000_000n * U }), "BadOpening");
    expect((await paid(A, 0)).base > 0n, "a SOL long's gain is paid in SOL").to.equal(true);
    await expectFail(() => exitPerp(A, 0), "AlreadyExited");
    await paid(D, 1);

    const exitAccounts = (u: User) => ({ owner: u.kp.publicKey, pool, ledger: u.ledger, custodyBase, custodyQuote, reserveBase, reserveQuote, ownerBase: u.base, ownerQuote: u.quote });
    for (const u of [A, B, C, D, E]) {
      const o = await ledgerOpening(u);
      await send(methods.exitWithdraw(bn(o.quote), bn(o.base), bn(o.shares), bn(o.salt)).accountsPartial(exitAccounts(u)), u.kp);
    }

    // D's settled BTC short is still unclaimed when shares are redeemed: its money must stay behind.
    await waitSlots(STALL_SLOTS + 1);
    await send(methods.exitRedeem(false).accountsPartial(exitAccounts(E)), E.kp);
    // A's is too, though it was paid: its refused order hid from the program that the settle had shown it.
    const rest = revealed;
    const owed = P.exitOwed(rest, mids, params);
    const p = await fetchPool();
    const [rq, rb] = [await amount(reserveQuote), await amount(reserveBase)];
    expect(rq >= owed.quote && rb >= owed.base, "redemption left the short's money").to.equal(true);
    expect(big(p.exitReserveValue) + P.traderLiability(rest, mids, params) <= rq + (rb * mids[SOL]!) / E9 + 1n, "shares and positions both covered").to.equal(true);
    await expectFail(() => send(liquidityIx(false, false, rq - owed.quote + 1n), lp), "LockedByPerps");
    if (rq > owed.quote) await send(liquidityIx(false, false, rq - owed.quote), lp);
    await paid(D, 0);
    const left = (await fetchBook()).revealed.map((m: any) => [m.longSize, m.shortSize].map(big));
    expect(left, "only A's is still listed").to.deep.equal([[A.pos[0]!.size, 0n], [0n, 0n], [0n, 0n]]);

    // After a second window what was kept for it goes back to the shares: nothing is stranded.
    const heldBase = await amount(reserveBase);
    await expectFail(() => send(liquidityIx(false, true, heldBase), lp), "LockedByPerps");
    const until = Number((await fetchPool()).exitModeSlot) + 2 * STALL_SLOTS;
    while ((await conn.getSlot("confirmed")) <= until) await sleep(300);
    const last = await amount(reserveQuote);
    if (last > 0n) await send(liquidityIx(false, false, last), lp);
    await send(liquidityIx(false, true, heldBase - 1_000n), lp);
    expect([await amount(reserveQuote), await amount(reserveBase)]).to.deep.equal([0n, 1_000n]);
  });

  async function waitSlots(n: number) {
    const start = await conn.getSlot("confirmed");
    while ((await conn.getSlot("confirmed")) < start + n) await sleep(400);
  }
});

async function expectFail(fn: () => Promise<unknown>, code: string) {
  try {
    await fn();
  } catch (e) {
    const logs = (e as { logs?: string[] }).logs ?? [];
    if (!`${e}\n${logs.join("\n")}`.includes(code)) throw new Error(`expected ${code}, got: ${e}\n${logs.join("\n")}`);
    return;
  }
  throw new Error(`expected ${code}, but it succeeded`);
}
