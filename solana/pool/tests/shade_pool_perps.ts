// shade_pool perps: positions on an oracle pool, margined from the owner's hub balances. Localnet only: it
// stops the cluster's Docker nodes to force both exit modes, as the other suites do.
//
// Every expected balance, position, limit and share value comes from packages/shared/src/perps.ts, the
// spec the circuits and the program mirror, so each equality is all three agreeing to the base unit. Every
// settle also checks the hub's invariant: it holds exactly the balances and the payouts waiting to be collected.
//
//   ARCIUM_CLUSTER_OFFSET=0 ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 ANCHOR_WALLET=~/.config/solana/id.json \
//     npx ts-mocha -p ./tsconfig.json -t 3000000 tests/shade_pool_perps.ts
import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { ComputeBudgetProgram, PublicKey, Keypair, SystemProgram, Transaction, sendAndConfirmTransaction, TransactionInstruction } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount } from "@solana/spl-token";
import { ShadePool } from "../target/types/shade_pool";
import { randomBytes } from "crypto";
import { execSync, spawn } from "child_process";
import {
  awaitComputationFinalization, createPacker, getArciumEnv, getCompDefAccOffset, getArciumAccountBaseSeed, getArciumProgramId, getArciumProgram, RescueCipher, deserializeLE,
  getMXEPublicKey, getMXEAccAddress, getMempoolAccAddress, getCompDefAccAddress, getExecutingPoolAccAddress, getComputationAccAddress, getClusterAccAddress,
  getLookupTableAddress, uploadCircuit, x25519,
} from "@arcium-hq/client";
import { sha3_256 } from "@noble/hashes/sha3";
import * as fs from "fs";
import * as os from "os";
import { expect } from "chai";
import * as P from "../../../packages/shared/src/perps";
import { quoteSwap } from "../../../packages/shared/src/amm";
import { prepareHub } from "./legacyPool";

const LOCALNET = (process.env.ARCIUM_CLUSTER_OFFSET ?? "0") === "0";
const CIRCUITS = {
  deposit_v5: "initHubDepositCompDef", withdraw_v5: "initHubWithdrawCompDef", swap_v5: "initHubSwapCompDef", provide_v5: "initHubProvideCompDef", swap_amm_v5: "initHubSwapAmmCompDef", settle_epoch_v2: "initSettleEpochCompDef",
  perp_v5: "initPerpCompDef", liquidate_v5: "initLiquidateCompDef", collect_v5: "initCollectCompDef", settle_epoch_v3: "initSettlePerpEpochCompDef",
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
const HUB_STALL_SLOTS = 60;
const CURVE_FLOW_BPS = 1_000n;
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

type Side = "quote" | "base";
const SIDES: Side[] = ["quote", "base"];
const uint = (width: number) => ({ Integer: { signed: false, width } }) as const;
const balOpening = createPacker<any, any>([{ name: "amount", type: uint(64) }, { name: "owed_in", type: uint(64) }, { name: "owed_out", type: uint(64) }, { name: "salt", type: uint(128) }, { name: "ok", type: "Bool" }] as any, "BalOpening");
const sharesOpening = createPacker<any, any>([{ name: "shares", type: uint(64) }, { name: "salt", type: uint(128) }, { name: "ok", type: "Bool" }] as any, "SharesOpening");
const le16 = (n: bigint) => {
  const x = Buffer.alloc(16);
  x.writeBigUInt64LE(n & ((1n << 64n) - 1n), 0);
  x.writeBigUInt64LE(n >> 64n, 8);
  return x;
};
const sha3 = (u64s: bigint[], salt: bigint) => {
  const msg = Buffer.alloc(8 * u64s.length);
  u64s.forEach((v, i) => msg.writeBigUInt64LE(v, 8 * i));
  return Buffer.from(sha3_256(Buffer.concat([msg, le16(salt)])));
};
/** What a slot holds after a close or a liquidation that couldn't pay the balances. */
const payout = (quote: bigint, base: bigint): P.Position => ({ ...P.NO_POSITION, isLong: true, collateral: quote, entryPrice: base });

interface User {
  kp: Keypair; sk: Uint8Array; pk: Uint8Array; cipher: RescueCipher; holder: PublicKey; acc: Record<Side, PublicKey>; ata: Record<Side, PublicKey>;
  /** The model: each balance, whether its last request went through, and each slot the same way. */
  bal: Record<Side, bigint>; ok: Record<Side, boolean>; pos: P.Position[]; posOk: boolean[];
}
interface Curve { pool: PublicKey; config: PublicKey; reserveBase: PublicKey; reserveQuote: PublicKey }

(LOCALNET ? describe : describe.skip)("shade_pool perps (v5, localnet)", () => {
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
  const pda = (...seeds: (string | Buffer | PublicKey)[]) =>
    PublicKey.findProgramAddressSync(seeds.map((x) => (typeof x === "string" ? Buffer.from(x) : x instanceof PublicKey ? x.toBuffer() : x)), pid)[0];
  const hub = pda("hub");
  const mintOf = (x: Side) => (x === "base" ? baseMint : quoteMint);
  const custody = (x: Side) => pda("hub_custody", mintOf(x));
  const all: User[] = [];
  let curve: Curve;
  let pool: PublicKey, book: PublicKey, reserveBase: PublicKey, reserveQuote: PublicKey;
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
  const perpAddr = (u: User, slot = 0) => pda("perp", pool, u.kp.publicKey, Buffer.from([slot]));
  const fetchPerp = (u: User, slot = 0) => (program.account as any).perpLedger.fetch(perpAddr(u, slot), "confirmed");
  const fetchBal = (u: User, x: Side) => (program.account as any).balance.fetch(u.acc[x], "confirmed");
  const fetchHolder = (u: User) => (program.account as any).holder.fetch(u.holder, "confirmed");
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

  /**
   * Queue one computation, run `queued` on its signature, and wait for the callback. A computation the
   * cluster failed is an error here: the model has already moved on, so asking again would hide it.
   */
  async function mpc(label: string, build: (o: anchor.BN) => any, kp: Keypair, queued?: (sig: string) => Promise<void>, wantFailed = false) {
    const t0 = Date.now();
    const o = newOffset();
    // With preflight: a refusal must show its error, not time out waiting for a callback.
    // Queuing can pass the default 200,000 compute units, so the limit is raised, as the app does.
    const sig = await send((await build(o)).preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 })]), kp);
    await queued?.(sig);
    await awaitComputationFinalization(provider, o, pid, "confirmed", 120_000);
    const seconds = (Date.now() - t0) / 1000;
    const t: (typeof timings)[number] = { step: label, seconds };
    timings.push(t);
    costs.push(callbackCost(o).then((c) => void Object.assign(t, c), () => {}));
    costs.push(conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).then((r) => void Object.assign(t, { queueCu: r?.meta?.computeUnitsConsumed }), () => {}));
    console.log(`  ⏱ ${label}: ${seconds.toFixed(2)} s`);
    expect((await events(o)).some((e) => /Failed$/.test(e)), `${label}: the computation failed`).to.equal(wantFailed);
  }
  /** Events of the callback that landed. */
  async function events(o: anchor.BN): Promise<string[]> {
    const sigs = (await conn.getSignaturesForAddress(getComputationAccAddress(clusterOffset, o), {}, "confirmed")).filter((x) => !x.err);
    const parser = new anchor.EventParser(pid, program.coder);
    const logs = await Promise.all(sigs.map(async (x) => (await rawTx(x.signature))?.meta.logMessages ?? []));
    return logs.flatMap((l) => [...parser.parseLogs(l)].map((e) => e.name));
  }
  /** web3.js can't read the callbacks' version 1 transactions. */
  const rawTx = async (sig: string) => (await (conn as any)._rpcRequest("getTransaction", [sig, { commitment: "confirmed", maxSupportedTransactionVersion: 1, encoding: "base64" }])).result;
  /** The callback's cost and size. Both nodes submit it and the slower one fails, so take the one that landed. */
  async function callbackCost(o: anchor.BN): Promise<{ cu: number; bytes: number } | undefined> {
    const sigs = await conn.getSignaturesForAddress(getComputationAccAddress(clusterOffset, o), {}, "confirmed");
    const txs = await Promise.all(sigs.filter((s) => !s.err).map(async (s) => {
      const r = await rawTx(s.signature);
      return r && { cu: r.meta.computeUnitsConsumed as number, bytes: Buffer.from(r.transaction[0], "base64").length };
    }));
    return txs.filter(Boolean).reduce((x, y) => (!x || y.bytes > x.bytes ? y : x), undefined);
  }

  // ---- calls ----
  const seal = (u: User, values: bigint[]) => {
    const nonce = randomBytes(16);
    return [Array.from(u.pk), new anchor.BN(deserializeLE(nonce).toString()), u.cipher.encrypt(values, nonce).map((c) => Array.from(c))] as const;
  };
  /** The pool a balance is still unsettled in, when it isn't `here`. */
  async function unsettled(u: User, x: Side, here?: PublicKey): Promise<PublicKey | null> {
    const p: PublicKey = (await fetchBal(u, x)).unsettledPool;
    return p.equals(PublicKey.default) || here?.equals(p) ? null : p;
  }
  const others = async (u: User, here: PublicKey) => ({ balanceQuote: u.acc.quote, balanceBase: u.acc.base, unsettledQuote: await unsettled(u, "quote", here), unsettledBase: await unsettled(u, "base", here) });
  const depositIx = (u: User, n: bigint) => async (o: anchor.BN) =>
    methods.hubDeposit(o, bn(n)).accountsPartial({ payer: u.kp.publicKey, hub, holder: u.holder, balance: u.acc.quote, source: u.ata.quote, custody: custody("quote"), unsettled: await unsettled(u, "quote"), ...arciumAccounts("deposit_v5", o) });
  const withdrawIx = (u: User, n: bigint) => async (o: anchor.BN) =>
    methods.hubWithdraw(o, bn(n)).accountsPartial({ payer: u.kp.publicKey, hub, holder: u.holder, balance: u.acc.quote, custody: custody("quote"), destination: u.ata.quote, unsettled: await unsettled(u, "quote"), ...arciumAccounts("withdraw_v5", o) });
  const swapIx = (u: User, buyBase: boolean, n: bigint) => async (o: anchor.BN) =>
    methods.hubSwap(o, ...seal(u, [buyBase ? 1n : 0n, n])).accountsPartial({ payer: u.kp.publicKey, pool, hub, holder: u.holder, ...(await others(u, pool)), reserveBase, reserveQuote, perpBook: book, ...arciumAccounts("swap_v5", o) });
  const provideIx = (u: User, add: boolean, n: bigint) => async (o: anchor.BN) =>
    methods.hubProvide(o, ...seal(u, [add ? 1n : 0n, 0n, n])).accountsPartial({ payer: u.kp.publicKey, pool, hub, holder: u.holder, lpPosition: lpAddr(u), ...(await others(u, pool)), reserveBase, reserveQuote, perpBook: book, ...arciumAccounts("provide_v5", o) });
  const lpAddr = (u: User) => pda("lp", pool, u.kp.publicKey);
  const perpIx = (u: User, values: bigint[], slot = 0, payer = u.kp, raw?: number[][]) => async (o: anchor.BN) => {
    const [, nonce, sealed] = seal(u, values);
    return methods.perp(o, nonce, raw ?? sealed).accountsPartial({ payer: payer.publicKey, pool, hub, holder: u.holder, perpLedger: perpAddr(u, slot), perpBook: book, ...(await others(u, pool)), reserveBase, reserveQuote, ...arciumAccounts("perp_v5", o) });
  };
  const liquidateIx = (u: User, by: Keypair, slot = 0) => (o: anchor.BN) =>
    methods.liquidate(o).accountsPartial({ payer: by.publicKey, pool, hub, holder: u.holder, perpLedger: perpAddr(u, slot), perpBook: book, reserveBase, reserveQuote, ...arciumAccounts("liquidate_v5", o) });
  const collectIx = (u: User, by: Keypair, slot = 0) => async (o: anchor.BN) =>
    methods.collect(o).accountsPartial({ payer: by.publicKey, pool, hub, holder: u.holder, perpLedger: perpAddr(u, slot), perpBook: book, ...(await others(u, pool)), ...arciumAccounts("collect_v5", o) });
  const liquidityIx = (add: boolean, isBase: boolean, n: bigint) =>
    (add ? methods.seedLiquidity(isBase, bn(n)) : methods.removeLiquidity(isBase, bn(n))).accountsPartial({ lpAuthority: lp.publicKey, pool, reserveBase, reserveQuote, lpToken: isBase ? lpBase : lpQuote });

  const both = (ok: boolean): Record<Side, boolean> => ({ quote: ok, base: ok });
  const deposit = (u: User, n: bigint, label = "deposit") =>
    mpc(label, depositIx(u, n), u.kp).then(() => {
      u.bal.quote += n;
      u.ok.quote = true;
    });
  async function withdraw(u: User, n: bigint, label: string) {
    const had = await amount(u.ata.quote);
    await mpc(label, withdrawIx(u, n), u.kp);
    u.bal.quote -= n;
    u.ok.quote = true;
    expect((await amount(u.ata.quote)) - had, label).to.equal(n);
  }
  /** Buy SOL on the curve pool, which leaves both balances unsettled there. */
  async function curveSwap(u: User, n: bigint) {
    const at = { quote: await amount(curve.reserveQuote), base: await amount(curve.reserveBase) };
    const { out } = quoteSwap({ priceQuote: at.quote, priceBase: at.base, feeBps: 30n, maxFlowBps: CURVE_FLOW_BPS, minOut: 0n, buyBase: true, amount: n, prevIn: curveIn });
    await mpc("swap on the curve", async (o) =>
      methods.hubSwapAmm(o, ...seal(u, [1n, n, 0n])).accountsPartial({ payer: u.kp.publicKey, pool: curve.pool, hub, holder: u.holder, ...(await others(u, curve.pool)), reserveBase: curve.reserveBase, reserveQuote: curve.reserveQuote, ammConfig: curve.config, ...arciumAccounts("swap_amm_v5", o) }), u.kp);
    curveIn += n;
    u.bal.quote -= n;
    u.bal.base += out;
    u.ok = both(true);
  }
  let curveIn = 0n;
  async function settleCurve() {
    const from = Number((await program.account.pool.fetch(curve.pool, "confirmed")).epochStartSlot);
    while ((await conn.getSlot("confirmed")) <= from + EPOCH_SLOTS) await sleep(300);
    await mpc("settle the curve", (o) => methods.settleEpoch(o).accountsPartial({ payer: lp.publicKey, pool: curve.pool, perpBook: pda("perp_book", curve.pool), ...arciumAccounts("settle_epoch_v2", o) }), lp);
    curveIn = 0n;
    await books();
  }

  /** Open, with the model's verdict: the circuit must agree, in the openings, on refusals too. */
  async function open(label: string, u: User, market: number, isLong: boolean, size: bigint, collateral: bigint, want?: P.OpenRefusal, slot = 0, params_ = params) {
    await mpc(label, perpIx(u, [0n, BigInt(market), isLong ? 1n : 0n, size, collateral], slot), u.kp, async (sig) => {
      const r = P.openPosition(u.pos[slot]!, side, { market, isLong, size, collateral, quotes: quotes(), idx: await indexesAt(sig), custodyQuote: u.bal.quote, isDelegate: false }, params_);
      expect(r.refusal, label).to.equal(want);
      u.bal.quote -= r.debit;
      u.pos[slot] = r.position;
      side.flow = r.flow;
      side.book = r.book;
      u.ok = both(want === undefined);
      u.posOk[slot] = want === undefined;
    });
    await check(u, slot);
  }
  /** `toSlot`: the owner's balances are unsettled in another pool, so the payout waits in the slot. */
  async function close(label: string, u: User, slot = 0, toSlot = false): Promise<P.CloseResult> {
    let r!: P.CloseResult;
    await mpc(label, perpIx(u, [1n, 0n, 0n, 0n, 0n], slot), u.kp, async (sig) => {
      r = P.closePosition(u.pos[slot]!, side, quotes(), await indexesAt(sig), params);
      expect(r.ok, label).to.equal(true);
      if (!toSlot) {
        u.bal.quote += r.payout.quote;
        u.bal.base += r.payout.base;
        u.ok = both(true);
      }
      u.pos[slot] = toSlot ? payout(r.payout.quote, r.payout.base) : P.NO_POSITION;
      u.posOk[slot] = true;
      side.flow = r.flow;
      side.book = r.book;
    });
    await check(u, slot);
    expect((await fetchPerp(u, slot)).payoutPending).to.equal(toSlot);
    return r;
  }
  async function add(label: string, u: User, n: bigint, slot = 0) {
    await mpc(label, perpIx(u, [2n, 0n, 0n, 0n, n], slot), u.kp, async () => {
      const r = P.addCollateral(u.pos[slot]!, side, n, u.bal.quote, params);
      expect(r.ok, label).to.equal(true);
      [u.pos[slot], side.flow, side.book] = [r.position, r.flow, r.book];
      u.bal.quote -= n;
      u.ok = both(true);
      u.posOk[slot] = true;
    });
    await check(u, slot);
  }
  /** The keeper (or `by`) checks a position. What a liquidation leaves waits in the slot: the balances aren't touched. */
  async function liquidate(label: string, u: User, want: boolean, by = keeper.kp, slot = 0) {
    await mpc(label, liquidateIx(u, by, slot), by, async (sig) => {
      const r = P.liquidate(u.pos[slot]!, side, mids, await indexesAt(sig), params);
      expect(r.liquidated, label).to.equal(want);
      if (!r.liquidated) return;
      u.pos[slot] = payout(r.refund.quote, r.refund.base);
      u.posOk[slot] = true;
      side.flow = r.flow;
      side.book = r.book;
    });
  }
  /** Model a payout reaching the balances. */
  function collected(u: User, slot = 0) {
    const { collateral, entryPrice } = u.pos[slot]!;
    u.bal.quote += collateral;
    u.bal.base += entryPrice;
    u.ok = both(true);
    u.pos[slot] = P.NO_POSITION;
  }
  async function collect(label: string, u: User, by = u.kp, slot = 0) {
    await mpc(label, collectIx(u, by, slot), by);
    collected(u, slot);
    await check(u, slot);
    await expectFail(async () => send(await collectIx(u, by, slot)(newOffset()), by), "NoPayout");
  }

  /** null: never used, so empty. */
  async function openBal(u: User, x: Side) {
    const b = await fetchBal(u, x);
    if (!b.funded) return null;
    const o = balOpening.unpack(u.cipher.decrypt(cts(b.opening), nonceBytes(b.openingNonce)) as any) as { amount: bigint; owed_in: bigint; owed_out: bigint; salt: bigint; ok: boolean };
    expect(Buffer.from(b.commitment).equals(sha3([o.amount, o.owed_in, o.owed_out], o.salt)), `${x} commitment`).to.equal(true);
    return { ...o, account: b };
  }
  async function openShares(u: User) {
    const l = await (program.account as any).lpPosition.fetch(lpAddr(u), "confirmed");
    const o = sharesOpening.unpack(u.cipher.decrypt(cts(l.opening), nonceBytes(l.openingNonce)) as any) as { shares: bigint; salt: bigint; ok: boolean };
    expect(Buffer.from(l.commitment).equals(sha3([o.shares], o.salt)), "shares commitment").to.equal(true);
    return o;
  }
  async function positionOpening(u: User, slot = 0) {
    const p = await fetchPerp(u, slot);
    const o: bigint[] = u.cipher.decrypt(cts(p.opening), nonceBytes(p.openingNonce));
    const pos: P.Position = { market: Number(o[0]), isLong: o[1] === 1n, size: o[2]!, entryPrice: o[3]!, collateral: o[4]!, borrowIndexAtOpen: o[5]! };
    expect(Buffer.from(p.commitment).equals(Buffer.from(P.positionCommitment(pos, o[6]!))), "position commitment").to.equal(true);
    return { pos, salt: o[6]!, ok: o[7] === 1n, account: p };
  }
  /** The owner's balances and one slot equal the model, and every commitment opens. */
  async function check(u: User, slot = 0) {
    const [q, b, p] = await Promise.all([openBal(u, "quote"), openBal(u, "base"), fetchPerp(u, slot)]);
    for (const [x, o] of [["quote", q], ["base", b]] as const) expect(o ? [o.amount, o.ok] : [0n, true], `${x} balance`).to.deep.equal([u.bal[x], o ? u.ok[x] : true]);
    if (!p.used) return expect(u.pos[slot], "an unused slot").to.deep.equal(P.NO_POSITION);
    const o = await positionOpening(u, slot);
    expect(o.pos, "position").to.deep.equal(u.pos[slot]);
    expect(o.ok, "position ok").to.equal(u.posOk[slot]);
  }

  /**
   * The hub's one invariant, to the base unit, at any moment no request is in flight: it holds the balances
   * (less what an unsettled epoch still owes them, plus what they still owe it), what can be claimed, and
   * settled payouts nobody has collected.
   */
  async function books() {
    const epochs = new Map<string, bigint>();
    for (const k of [pool, curve.pool]) epochs.set(k.toBase58(), big((await program.account.pool.fetch(k, "confirmed")).epoch));
    const parts = await Promise.all(all.map(async (u) => {
      const sum: Record<Side, bigint> = { quote: 0n, base: 0n };
      for (const x of SIDES) {
        const o = await openBal(u, x);
        const b = o?.account ?? (await fetchBal(u, x));
        sum[x] += big(b.claimable) + big(b.pendingDeposit);
        if (!o || b.exited) continue;
        const open = !b.unsettledPool.equals(PublicKey.default) && epochs.get(b.unsettledPool.toBase58())! < big(b.unsettledEpoch);
        sum[x] += o.amount - (open ? o.owed_in - o.owed_out : 0n);
      }
      for (const slot of [0, 1]) {
        if (!(await conn.getAccountInfo(perpAddr(u, slot), "confirmed"))) continue;
        const l = await fetchPerp(u, slot);
        if (!l.payoutPending || l.exited || big(l.payoutEpoch) > epochs.get(pool.toBase58())!) continue;
        const { pos } = await positionOpening(u, slot);
        sum.quote += pos.collateral;
        sum.base += pos.entryPrice;
      }
      return sum;
    }));
    for (const x of SIDES) expect(await amount(custody(x)), `hub ${x} custody`).to.equal(parts.reduce((n, y) => n + y[x], 0n));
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
    await books();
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
    const at = async (mint: PublicKey) => (await getOrCreateAssociatedTokenAccount(conn, lp, mint, kp.publicKey, false, "confirmed")).address;
    const ata = { base: await at(baseMint), quote: await at(quoteMint) };
    await mintTo(conn, lp, quoteMint, ata.quote, lp, quote, [], { commitment: "confirmed" });
    const acc = { base: pda("balance", baseMint, kp.publicKey), quote: pda("balance", quoteMint, kp.publicKey) };
    const holder = pda("holder", kp.publicKey);
    const initBalance = (x: Side) => methods.initBalance().accountsPartial({ owner: kp.publicKey, mint: mintOf(x), balance: acc[x] }).instruction();
    await send(methods.initHolder(Array.from(pk)).accountsPartial({ owner: kp.publicKey, holder }).postInstructions([await initBalance("base"), await initBalance("quote")]), kp);
    const u: User = { kp, sk, pk, cipher: new RescueCipher(x25519.getSharedSecret(sk, mxe)), holder, acc, ata, bal: { quote: 0n, base: 0n }, ok: both(true), pos: [P.NO_POSITION, P.NO_POSITION], posOk: [true, true] };
    all.push(u);
    return u;
  }
  const fund = (kps: Keypair[]) =>
    sendAndConfirmTransaction(conn, new Transaction().add(...kps.map((k) => SystemProgram.transfer({ fromPubkey: lp.publicKey, toPubkey: k.publicKey, lamports: 500_000_000 }))), [lp], { commitment: "confirmed" });
  const initPerpLedger = (u: User, slot: number) => send(methods.initPerpLedger(slot).accountsPartial({ owner: u.kp.publicKey, pool, perpBook: book, holder: u.holder, perpLedger: perpAddr(u, slot) }), u.kp);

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
    [reserveBase, reserveQuote] = [pda("reserve", pool, baseMint), pda("reserve", pool, quoteMint)];
    await prepareHub(program, lp, [baseMint, quoteMint]);
    await send(
      methods.initPool({
        feeBps: Number(FEE_BPS), epochSlots: bn(EPOCH_SLOTS), minOrders: 0, stallSlots: bn(SHORT_STALL_SLOTS), lpExitDelaySlots: bn(SHORT_STALL_SLOTS), maxPriceAgeSecs: bn(3_600), priceSource: 0,
        expectedFeedId: Array(32).fill(0), maxConfBps: 100, kConfBps: 0, kSkewBps: 0, targetBaseBps: 5_000, maxSpreadBps: 1_000,
      }).accounts({ payer: lp.publicKey, baseMint, quoteMint }),
      lp,
    );
    await send(methods.setPrice(bn(mids[0]!), Number(CONF_BPS)).accountsPartial({ priceAuthority: lp.publicKey, pool }), lp);
    await send(liquidityIx(true, true, 200n * E9), lp);
    await send(liquidityIx(true, false, 20_000n * U), lp);
    side.reserves = { quote: 20_000n * U, base: 200n * E9 };

    const args = (over: object = {}) => ({ ...programParams(params), ...over });
    const init = (over: object = {}, by = lp) =>
      send(methods.initPerps(args(over), keeper.kp.publicKey, Array.from(x25519.getPublicKey(keeper.sk))).accountsPartial({ lpAuthority: by.publicKey, pool, perpBook: book, reserveBase, reserveQuote }), by);
    await expectFail(() => init(), "NotSeeded");
    const settleV2 = (o: anchor.BN) => methods.settleEpoch(o).accountsPartial({ payer: lp.publicKey, pool, perpBook: book, ...arciumAccounts("settle_epoch_v2", o) });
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

    // A second pool on the same hub, for balances that are busy elsewhere.
    const fee = Buffer.from([30, 0]);
    const at = pda("amm_v1", baseMint, quoteMint, fee, Buffer.alloc(8));
    curve = { pool: at, config: pda("amm", at), reserveBase: pda("reserve", at, baseMint), reserveQuote: pda("reserve", at, quoteMint) };
    await send(
      methods.initAmmPool({ feeBps: 30, epochSlots: bn(EPOCH_SLOTS), stallSlots: bn(STALL_SLOTS), lpExitDelaySlots: bn(STALL_SLOTS), maxFlowBps: Number(CURVE_FLOW_BPS), creatorLockSecs: bn(0), priceMin: bn(0), priceMax: bn(0) }, bn(0), bn(100n * E9), bn(10_000n * U))
        .accountsPartial({ creator: lp.publicKey, baseMint, quoteMint, prevPool: null, creatorBase: lpBase, creatorQuote: lpQuote, slot: pda("amm_slot", baseMint, quoteMint, fee), pool: curve.pool, ammConfig: curve.config }),
      lp,
    );
    await settleCurve();

    [A, B, C, D, E] = (await Promise.all([1, 2, 3, 4, 5].map(() => newUser(20_000n * U)))) as [User, User, User, User, User];
    await Promise.all([...[A, B, C, D].map((u) => initPerpLedger(u, 0)), initPerpLedger(D, 1)]);
    await expectFail(() => initPerpLedger(A, 3), "BadParams");
    await Promise.all([A, B, C, D, E].map((u) => deposit(u, 10_000n * U)));
    await books();
  });

  it("lets go of everything when the cluster can't compute an order, the pool's first one included", async () => {
    const before = [await fetchBal(A, "quote"), await fetchPerp(A)];
    // Not field elements, so the nodes can't run it.
    await mpc("open SOL long (can't be computed)", perpIx(A, [], 0, A.kp, Array(5).fill(Array(32).fill(255))), A.kp, async () => void expect(big((await fetchBook()).seedingSince) > 0n).to.equal(true), true);
    expect([await fetchBal(A, "quote"), await fetchPerp(A)]).to.deep.equal(before);
    const b = await fetchBook();
    expect([b.seeded, big(b.seedingSince), (await fetchPool()).swapsPending, big((await fetchHolder(A)).pendingSince)]).to.deep.equal([false, 0n, 0, 0n]);
  });

  it("opens positions in all three markets, and refuses, unchanged, what breaks a limit", async () => {
    // The first order writes the encrypted book, so nothing may run beside it.
    const first = open("open SOL long (first)", A, SOL, true, 20n * E9, 800n * U);
    while (big((await fetchBook()).seedingSince) === 0n) await sleep(100);
    await expectFail(async () => send(await perpIx(B, [0n, 1n, 0n, E9 / 50n, 800n * U])(newOffset()), B.kp), "Pending");
    await first;
    await Promise.all([open("open BTC short (2 at once)", B, BTC, false, E9 / 50n, 800n * U), open("open ETH long (2 at once)", C, ETH, true, E9, 1_500n * U)]);

    await open("refused: over 3x", D, SOL, true, 30n * E9, 900n * U, "leverage");
    await open("refused: under the minimum size", D, SOL, true, (149n * E9) / 100n, 100n * U, "min-size");
    await open("refused: over the ETH cap", D, ETH, true, E9 / 2n, 1_000n * U, "market-cap");
    await open("refused: over utilization", D, BTC, true, (39n * E9) / 1_000n, 3_500n * U, "utilization");

    // Humans first: the delegate can't trade perps, whatever its caps.
    const none = PublicKey.default;
    const caps = [{ mint: quoteMint, maxIn: bn(1_000_000n * U) }, { mint: baseMint, maxIn: bn(1_000_000n * U) }, { mint: none, maxIn: bn(0) }, { mint: none, maxIn: bn(0) }];
    await send(methods.setHolderDelegate(stranger.publicKey, Array.from(A.pk), { caps, pools: [pool, none, none, none], maxTradesPerDay: 10, canProvide: true }).accountsPartial({ owner: A.kp.publicKey, holder: A.holder }), A.kp);
    await expectFail(async () => send(await perpIx(A, [1n, 0n, 0n, 0n, 0n], 0, stranger)(newOffset()), stranger), "NotAuthorized");
    await send(methods.revokeHolderDelegate().accountsPartial({ owner: A.kp.publicKey, holder: A.holder }), A.kp);
  });

  it("adds collateral, and never lets swaps or LPs take what perps may need", async () => {
    await add("add collateral", C, 100n * U);

    // 85% utilization plus buffer is held: 40 of the 200 SOL is free.
    await mpc("swap refused: 80 SOL out", swapIx(D, true, 8_000n * U), D.kp);
    D.ok = both(false);
    await check(D);
    await mpc("swap: 30 SOL out", swapIx(D, true, 3_000n * U), D.kp);
    const got = (3_000n * U * E9) / swapAsk();
    D.bal.quote -= 3_000n * U;
    D.bal.base += got;
    side.flow = { ...side.flow, quoteIn: side.flow.quoteIn + 3_000n * U, baseOut: side.flow.baseOut + got };
    D.ok = both(true);
    await check(D); // the slot still shows its own last order, which was refused

    const shares = big((await fetchPool()).totalShares);
    const minted = (5_000n * U * shares) / nav();
    await send(methods.initLpPosition().accountsPartial({ owner: E.kp.publicKey, pool, lpPosition: lpAddr(E) }), E.kp);
    await mpc("provide 5,000 USDC", provideIx(E, true, 5_000n * U), E.kp);
    E.bal.quote -= 5_000n * U;
    side.flow = { ...side.flow, quoteIn: side.flow.quoteIn + 5_000n * U };
    expect((await openShares(E)).shares).to.equal(minted);
    await expectFail(() => send(liquidityIx(false, false, 1n * U), lp), "EpochOpen");
    await settle("settle (book revealed)");

    // Between epochs the protocol LP is held to the same line, to the base unit.
    const free = P.swappableReserves(side.reserves, side.limits);
    await expectFail(() => send(liquidityIx(false, false, free.quote + 1n), lp), "LockedByPerps");
    await expectFail(() => send(liquidityIx(false, true, free.base + 1n), lp), "LockedByPerps");
    await send(liquidityIx(false, false, 100n * U), lp);
    side.reserves.quote -= 100n * U;
    await checkLimits();

    await mpc("withdrawal refused: all of E's shares", provideIx(E, false, minted), E.kp);
    E.ok = both(false);
    const o = await openShares(E);
    expect([o.ok, o.shares], "more than the free USDC").to.deep.equal([false, minted]);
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
    const check1 = liquidate("liquidate: healthy", B, false);
    while (big((await fetchPerp(B)).liquidatingSince) === 0n) await sleep(100);
    // A check doesn't tie up the owner's money.
    await withdraw(B, 10n * U, "withdraw beside a check");
    await check1;
    const after = await fetchPerp(B);
    expect([after.posNonce, after.commitment, after.openingNonce].map(String)).to.deep.equal([before.posNonce, before.commitment, before.openingNonce].map(String));
    await expectFail(() => send(liquidateIx(B, stranger)(newOffset()), stranger), "LiquidationCooldown");
    await settle();
  });

  it("one shield, two pools: while a balance settles elsewhere you can close, and collect, but not open", async () => {
    await open("open SOL long", A, SOL, true, 5n * E9, 300n * U);
    await settle();
    await curveSwap(A, 200n * U);
    const before = await openBal(A, "quote");
    for (const [label, order, slot] of [["refused: open while settling elsewhere", [0n, 0n, 1n, 5n * E9, 300n * U], 1], ["refused: add while settling elsewhere", [2n, 0n, 0n, 0n, 50n * U], 0]] as const) {
      if (slot === 1) await initPerpLedger(A, 1);
      await mpc(label, perpIx(A, [...order], slot), A.kp);
      A.posOk[slot] = false;
      await check(A, slot);
    }
    const r = await close("close while settling elsewhere", A, 0, true);
    expect(r.payout.quote > 0n).to.equal(true);
    expect((await openBal(A, "quote"))!.salt, "the balance wasn't touched").to.equal(before!.salt);

    await expectFail(async () => send(await perpIx(A, [0n, 0n, 1n, 5n * E9, 300n * U])(newOffset()), A.kp), "PayoutPending");
    await expectFail(async () => send(await collectIx(A, A.kp)(newOffset()), A.kp), "Unsettled");
    await settle();
    await expectFail(async () => send(await collectIx(A, stranger)(newOffset()), stranger), "NotAuthorized");
    // The curve's epoch still hasn't settled: the payout arrives all the same, and what is owed there stays.
    const owed = (await openBal(A, "quote"))!.owed_out;
    await collect("collect while settling elsewhere", A);
    expect((await openBal(A, "quote"))!.owed_out).to.equal(owed);
    await books();
    await settleCurve();
    await open("open in the slot again", A, SOL, true, 5n * E9, 300n * U);
    await close("close into the balance", A);
    await settle();
  });

  it("liquidates whatever the owner is doing, pays into the position, and collects after the settle", async () => {
    await initPerpLedger(E, 0);
    await open("open ETH short", C, ETH, false, E9 / 2n, 800n * U);
    for (const u of [D, E]) await open("open BTC short", u, BTC, false, E9 / 100n, 400n * U);
    await open("open SOL short", D, SOL, false, 10n * E9, 500n * U, undefined, 1);
    await settle();
    const before = big((await fetchPool()).shareValueE9);
    await curveSwap(E, 100n * U);
    await setPrices(172n, 140_000n, 5_500n); // every short is under water

    // Beside a swap, a deposit and a withdrawal: both land each time, and neither loses the other's change.
    const inFlight = async (u: User) => {
      while (big((await fetchHolder(u)).pendingSince) === 0n) await sleep(50);
    };
    const spend = 50n * U;
    const s = mpc("swap (in flight)", swapIx(B, true, spend), B.kp);
    await inFlight(B);
    await liquidate("liquidate beside the owner's swap", B, true);
    await s;
    const got = (spend * E9) / swapAsk();
    B.bal.quote -= spend;
    B.bal.base += got;
    B.ok = both(true);
    side.flow = { ...side.flow, quoteIn: side.flow.quoteIn + spend, baseOut: side.flow.baseOut + got };
    const d = deposit(C, 100n * U, "deposit (in flight)");
    await inFlight(C);
    await liquidate("liquidate beside the owner's deposit", C, true);
    await d;
    const w = withdraw(D, 20n * U, "withdraw (in flight)");
    await inFlight(D);
    await liquidate("liquidate beside the owner's withdrawal", D, true);
    await w;
    // Its balances are unsettled in the curve pool, which the owner could keep up for ever.
    await liquidate("liquidate while settling elsewhere", E, true);
    for (const u of [B, C, D, E]) await check(u);

    // An open sent before the liquidation landed runs after it, and must not replace the payout.
    const l = liquidate("liquidate, an open racing it", D, true, keeper.kp, 1);
    while (big((await fetchPerp(D, 1)).liquidatingSince) === 0n) await sleep(50);
    await mpc("refused: open over a payout", perpIx(D, [0n, 0n, 1n, 5n * E9, 300n * U], 1), D.kp);
    await l;
    D.ok = both(false);
    D.posOk[1] = false;
    await check(D, 1);
    expect((await fetchPerp(D, 1)).payoutPending).to.equal(true);
    expect([B, C, D, E].map((u) => u.pos[0]!.collateral > 0n), "something was left to pay").to.include(true);

    await expectFail(async () => send(await collectIx(B, keeper.kp)(newOffset()), keeper.kp), "Unsettled");
    await expectFail(() => send(liquidateIx(B, keeper.kp)(newOffset()), keeper.kp), "PayoutPending");
    await settle();
    expect(side.book, "nothing left open").to.deep.equal(P.emptyBook(params));
    expect(big((await fetchPool()).shareValueE9) > before, "traders lost, so shares are worth more").to.equal(true);
    await collect("collect, by the owner", B);
    await Promise.all([collect("collect, by the keeper", C, keeper.kp), collect("collect, by the keeper", E, keeper.kp)]);
    await collect("collect slot 0", D, keeper.kp);
    await collect("collect slot 1", D, keeper.kp, 1);
    await settleCurve();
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
    await add("add collateral while paused", B, 50n * U);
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

  it("the agent's keeper closes a crowd by itself, leaves the healthy one, and pays the crowd after the settle", async () => {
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
    const queuedAt: number[] = [];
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
      for (const u of crowd) {
        // Newest first: the callback, then the transaction that queued it.
        const [, queued] = (await conn.getSignaturesForAddress(perpAddr(u), {}, "confirmed")).filter((s) => !s.err);
        queuedAt.push(queued!.slot);
        const r = P.liquidate(u.pos[0]!, side, mids, await indexesAt(queued!.signature), params);
        expect(r.liquidated).to.equal(true);
        u.pos[0] = payout(r.refund.quote, r.refund.base);
        side.flow = r.flow;
        side.book = r.book;
        await check(u);
      }
      await settle();
      const t1 = Date.now();
      while ((await Promise.all(crowd.map((u) => fetchPerp(u)))).some((p) => p.payoutPending)) {
        if (Date.now() - t1 > 120_000) throw new Error(`payouts still waiting after 2 minutes:\n${out.join("")}`);
        await sleep(250);
      }
      timings.push({ step: "keeper service: 8 payouts collected, from the settle", seconds: (Date.now() - t1) / 1000 });
      for (const u of crowd) {
        collected(u);
        await check(u);
      }
      await books();
    } finally {
      service.kill();
    }
    expect(Math.max(...queuedAt.slice(4)) <= Math.min(...queuedAt.slice(0, 4)), "the largest four were queued first").to.equal(true);
    expect((await positionOpening(A)).pos, "A's 2x position is untouched").to.deep.equal(A.pos[0]);
    await setPrices(100n, 100_000n, 4_000n);
  });

  it("exit mode: owners close positions from their openings, before and after LPs redeem", async () => {
    await open("open BTC short", D, BTC, false, E9 / 50n, 1_200n * U);
    await open("open BTC short", E, BTC, false, E9 / 100n, 350n * U);
    for (const u of [B, C]) await open("open ETH short", u, ETH, false, (3n * E9) / 10n, 420n * U);
    await settle();
    await setPrices(100n, 100_000n, 5_040n);
    for (const u of [B, C]) await liquidate("liquidate, never collected", u, true, next.kp);
    await settle();
    // The epoch that never settles: E's payout and two new positions. The settle before showed E's short open.
    await setPrices(100n, 127_000n, 5_040n);
    await liquidate("liquidate, never settled", E, true, next.kp);
    for (const u of [B, C, E]) expect(u.pos[0]!.collateral > 0n, "a payout worth having").to.equal(true);
    await open("open ETH long, never settled", D, ETH, true, E9 / 4n, 500n * U, undefined, 1);
    await initPerpLedger(B, 1);
    await open("open ETH long, never settled", B, ETH, true, E9 / 4n, 500n * U, undefined, 1);
    await open("refused: A's slot is in use, never settled", A, SOL, true, E9, 100n * U, "has-position");
    await setPrices(120n, 110_000n, 4_200n);

    execSync(`docker stop ${NODES.join(" ")}`, { stdio: "ignore" });
    // The only request that stalls is a liquidation: that alone is enough to open the exit.
    await send(liquidateIx(A, stranger)(newOffset()), stranger).catch(async (e) => {
      if (!String(e).includes("LiquidationCooldown")) throw e;
      await waitSlots(COOLDOWN_SLOTS);
      await send(liquidateIx(A, stranger)(newOffset()), stranger);
    });
    const enter = () => methods.exitPool().accountsPartial({ caller: stranger.publicKey, hub, pool, holder: null, ledger: null, perpBook: book, perpLedger: perpAddr(A) }).signers([stranger]).rpc({ commitment: "confirmed" });
    await expectFail(enter, "NotStalled");
    await waitSlots(SHORT_STALL_SLOTS + 1);
    await expectFail(enter, "NotStalled"); // the period the pool was created with no longer counts
    await waitSlots(STALL_SLOTS + 2);
    const idx = await indexesAt(await enter());
    const b = await fetchBook();
    expect([big(b.indexQuote), big(b.indexBase)], "borrow stops at the exit").to.deep.equal([idx.quote, idx.base]);
    await expectFail(() => send(methods.setPerpPrice(BTC, bn(1), 0).accountsPartial({ priceAuthority: lp.publicKey, pool, perpBook: book }), lp), "ExitMode");

    const paidFrom = { reserveBase, reserveQuote };
    const exitPerp = async (u: User, slot: number, over: Partial<P.Position> = {}, before: TransactionInstruction[] = []) => {
      const { pos, salt } = await positionOpening(u, slot);
      const x = { ...pos, ...over };
      return send(
        methods.exitPerp({ market: x.market, isLong: x.isLong, size: bn(x.size), entryPrice: bn(x.entryPrice), collateral: bn(x.collateral), borrowIndex: bn(x.borrowIndexAtOpen) }, bn(salt))
          .accountsPartial({ owner: u.kp.publicKey, pool, perpBook: book, perpLedger: perpAddr(u, slot), balanceQuote: u.acc.quote, balanceBase: u.acc.base, ...paidFrom, ownerBase: u.ata.base, ownerQuote: u.ata.quote })
          .preInstructions(before),
        u.kp,
      );
    };
    const wallet = async (u: User) => [await amount(u.ata.quote), await amount(u.ata.base)] as const;
    const paid = async (u: User, slot: number, before: TransactionInstruction[] = []) => {
      const had = await wallet(u);
      await exitPerp(u, slot, {}, before);
      const want = P.exitPayout(u.pos[slot]!, mids, idx, params);
      const has = await wallet(u);
      expect([has[0] - had[0], has[1] - had[1]], "exit payout").to.deep.equal([want.quote, want.base]);
      return want;
    };
    const exitPayout = async (u: User, over: { quote?: bigint } = {}) => {
      const { pos, salt } = await positionOpening(u);
      return send(
        methods.exitPayout(bn(over.quote ?? pos.collateral), bn(pos.entryPrice), bn(salt))
          .accountsPartial({ owner: u.kp.publicKey, hub, pool, perpLedger: perpAddr(u), balanceQuote: u.acc.quote, balanceBase: u.acc.base, custodyBase: custody("base"), custodyQuote: custody("quote"), ...paidFrom, ownerBase: u.ata.base, ownerQuote: u.ata.quote }),
        u.kp,
      );
    };
    /** Takes a payout publicly, once. Resolves with what the hub and the reserve paid of it. */
    const takePayout = async (u: User) => {
      const [had, h, r] = [await wallet(u), await amount(custody("quote")), await amount(reserveQuote)];
      await exitPayout(u);
      expect((await wallet(u))[0] - had[0], "payout").to.equal(u.pos[0]!.collateral);
      await expectFail(() => exitPayout(u), "NoPayout");
      return { hub: h - (await amount(custody("quote"))), reserve: r - (await amount(reserveQuote)) };
    };
    const exitArgs = (o: any) => ({ amount: bn(o.amount), owedIn: bn(o.owed_in), owedOut: bn(o.owed_out), salt: bn(o.salt) });
    const settleBalance = async (u: User, x: Side) =>
      methods.exitSettleBalance(exitArgs(await openBal(u, x))).accountsPartial({ owner: u.kp.publicKey, hub, pool, balance: u.acc[x], custody: custody(x), reserve: x === "base" ? reserveBase : reserveQuote }).instruction() as Promise<TransactionInstruction>;
    const settleBalances = async (u: User) => [await settleBalance(u, "quote"), await settleBalance(u, "base")];

    // From an epoch that never settled, the collateral is still in the hub: it comes over first, in the same
    // transaction, or the LPs would be paying.
    await expectFail(() => exitPerp(A, 0), "Unsettled");
    await sendAndConfirmTransaction(conn, new Transaction().add(...(await settleBalances(A))), [A.kp], { commitment: "confirmed" });
    await expectFail(() => exitPerp(A, 0, { collateral: 1_000_000n * U }), "BadOpening");
    expect((await paid(A, 0)).base > 0n, "a SOL long's gain is paid in SOL").to.equal(true);
    await expectFail(() => exitPerp(A, 0), "AlreadyExited");
    await expectFail(() => exitPerp(D, 1), "Unsettled");
    await paid(D, 1, await settleBalances(D));
    await expectFail(() => exitPayout(D), "NoPayout");

    // Payouts: one settled, from the hub, while a collect for it is in flight; one that never settled, from the reserve.
    const late = newOffset();
    await send(await collectIx(B, next.kp)(late), next.kp);
    await expectFail(() => exitPayout(B, { quote: B.pos[0]!.collateral + 1n }), "BadOpening");
    expect(await takePayout(B)).to.deep.equal({ hub: B.pos[0]!.collateral, reserve: 0n });
    expect(await takePayout(E)).to.deep.equal({ hub: 0n, reserve: E.pos[0]!.collateral });

    // D's settled BTC short is still unclaimed when shares are redeemed: its money must stay behind.
    await waitSlots(STALL_SLOTS + 1);
    const sh = await openShares(E);
    await send(methods.exitRedeemPosition(bn(sh.shares), bn(sh.salt), false).accountsPartial({ owner: E.kp.publicKey, pool, lpPosition: lpAddr(E), balanceQuote: E.acc.quote, balanceBase: E.acc.base, reserveBase, reserveQuote, ownerBase: E.ata.base, ownerQuote: E.ata.quote, perpBook: book }), E.kp);
    // So are A's and E's, though both were paid: each changed after the last settle, which had shown them open.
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
    expect(left, "only A's and E's are still listed").to.deep.equal([[A.pos[0]!.size, 0n], [0n, E9 / 100n], [0n, 0n]]);

    // After a second window what was kept for it goes back to the shares: nothing is stranded.
    const heldBase = await amount(reserveBase);
    await expectFail(() => send(liquidityIx(false, true, heldBase), lp), "LockedByPerps");
    const until = Number((await fetchPool()).exitModeSlot) + 2 * STALL_SLOTS;
    while ((await conn.getSlot("confirmed")) <= until) await sleep(300);
    const last = await amount(reserveQuote);
    if (last > 0n) await send(liquidityIx(false, false, last), lp);
    await send(liquidityIx(false, true, heldBase - 1_000n), lp);
    expect([await amount(reserveQuote), await amount(reserveBase)]).to.deep.equal([0n, 1_000n]);

    // The cluster is back and answers the late collect, by success or failure: B is not paid again.
    execSync(`docker start ${NODES.join(" ")}`, { stdio: "ignore" });
    await awaitComputationFinalization(provider, late, pid, "confirmed", 180_000);
    expect(big((await fetchHolder(B)).pendingSince), "released").to.equal(0n);
    expect((await openBal(B, "quote"))!.amount, "not credited too").to.equal(B.bal.quote);

    // Then it goes for good, and the whole hub exits. C's payout was never collected, and B still holds a
    // position from the epoch that never settled.
    execSync(`docker stop ${NODES.join(" ")}`, { stdio: "ignore" });
    await send(await depositIx(D, 7n * U)(newOffset()), D.kp);
    const exitHub = () => methods.exitHub().accountsPartial({ caller: stranger.publicKey, hub, holder: D.holder }).signers([stranger]).rpc({ commitment: "confirmed" });
    await expectFail(exitHub, "NotStalled");
    await waitSlots(HUB_STALL_SLOTS + 2);
    await exitHub();
    await expectFail(async () => send(await collectIx(C, C.kp)(newOffset()), C.kp), "ExitMode");
    expect(await takePayout(C)).to.deep.equal({ hub: C.pos[0]!.collateral, reserve: 0n });
    for (const u of all)
      for (const x of SIDES) {
        const o = await openBal(u, x);
        if (!o) continue;
        const [had, from] = [await amount(u.ata[x]), await unsettled(u, x)];
        const reserve = from && (from.equals(pool) ? { base: reserveBase, quote: reserveQuote } : { base: curve.reserveBase, quote: curve.reserveQuote })[x];
        await send(methods.exitWithdrawBalance(exitArgs(o), false).accountsPartial({ owner: u.kp.publicKey, hub, balance: u.acc[x], custody: custody(x), destination: u.ata[x], unsettled: from, reserve }), u.kp);
        expect((await amount(u.ata[x])) - had, "a balance, paid once and in full").to.equal(u.bal[x] + (u === D && x === "quote" ? 7n * U : 0n));
      }
    expect([await amount(custody("quote")), await amount(custody("base"))], "the hub is empty").to.deep.equal([0n, 0n]);
    // Withdrawing moved B's collateral to the reserve, which pays the position.
    await paid(B, 1);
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
