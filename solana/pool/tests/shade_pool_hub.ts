// shade_pool v5: the hub, one shielded balance per mint for every pool (docs: README.md § The hub).
// Localnet only: it stops the cluster's Docker nodes to force both exit modes, so run it on its own.
//
//   ARCIUM_CLUSTER_OFFSET=0 ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 ANCHOR_WALLET=~/.config/solana/id.json \
//     npx ts-mocha -p ./tsconfig.json -t 3000000 tests/shade_pool_hub.ts
//
// The expected fills come from amm.ts and the pool's own quote, so an equality below is the circuit and the
// spec agreeing to the base unit. `books()` checks the hub's one invariant after every settle.
import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { PublicKey, Keypair, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount, closeAccount, transfer } from "@solana/spl-token";
import { ShadePool } from "../target/types/shade_pool";
import { randomBytes } from "crypto";
import { execSync } from "child_process";
import {
  awaitComputationFinalization,
  createPacker,
  getArciumEnv,
  getCompDefAccOffset,
  getArciumAccountBaseSeed,
  getArciumProgramId,
  getArciumProgram,
  RescueCipher,
  deserializeLE,
  getMXEPublicKey,
  getMXEAccAddress,
  getMempoolAccAddress,
  getCompDefAccAddress,
  getExecutingPoolAccAddress,
  getComputationAccAddress,
  getClusterAccAddress,
  getLookupTableAddress,
  uploadCircuit,
  x25519,
} from "@arcium-hq/client";
import { sha3_256 } from "@noble/hashes/sha3";
import * as fs from "fs";
import * as os from "os";
import { expect } from "chai";
import { lpAdd, lpRemove, quoteSwap } from "../../../packages/shared/src/amm";

const LOCALNET = (process.env.ARCIUM_CLUSTER_OFFSET ?? "0") === "0";
const INIT = {
  deposit_v5: "initHubDepositCompDef",
  withdraw_v5: "initHubWithdrawCompDef",
  swap_v5: "initHubSwapCompDef",
  swap_amm_v5: "initHubSwapAmmCompDef",
  provide_v5: "initHubProvideCompDef",
  provide_amm_v5: "initHubProvideAmmCompDef",
  settle_epoch_v2: "initSettleEpochCompDef",
  deposit_v2: "initDepositCompDef",
  withdraw_v2: "initWithdrawCompDef",
} as const;
type Circuit = keyof typeof INIT;
const SOL = 1_000_000_000n;
const USDC = 1_000_000n;
const PRICE = 60n * USDC;
const ASK = (PRICE * 10_020n) / 10_000n;
const BID = (PRICE * 9_980n) / 10_000n;
const EPOCH_SLOTS = 5;
const STALL_SLOTS = 40;
const SHORT_STALL_SLOTS = 10; // the pool from before the hub: under the program's minimum
const MIN_STALL_SLOTS = 20; // the program's, on localnet
const HUB_STALL_SLOTS = 60;
const MAX_FLOW_BPS = 1_000n;
const NODES = ["artifacts-arx-node-0-1", "artifacts-arx-node-1-1"];
const NONE = PublicKey.default;

const u = (width: number) => ({ Integer: { signed: false, width } }) as const;
const balOpening = createPacker<any, any>([{ name: "amount", type: u(64) }, { name: "owed_in", type: u(64) }, { name: "owed_out", type: u(64) }, { name: "salt", type: u(128) }, { name: "ok", type: "Bool" }] as any, "BalOpening");
const balView = createPacker<any, any>([{ name: "amount", type: u(64) }, { name: "ok", type: "Bool" }] as any, "BalView");
const sharesOpening = createPacker<any, any>([{ name: "shares", type: u(64) }, { name: "salt", type: u(128) }, { name: "ok", type: "Bool" }] as any, "SharesOpening");

interface Pool {
  pool: PublicKey;
  curve: boolean;
  config: PublicKey;
  reserveBase: PublicKey;
  reserveQuote: PublicKey;
}
interface User {
  kp: Keypair;
  pk: Uint8Array;
  cipher: RescueCipher;
  holder: PublicKey;
  bal: { base: PublicKey; quote: PublicKey };
  ata: { base: PublicKey; quote: PublicKey };
  /** What the test expects each balance to hold. */
  has: { base: bigint; quote: bigint };
  shares: Map<string, bigint>;
}
type Side = "base" | "quote";

(LOCALNET ? describe : describe.skip)("shade_pool hub (v5, localnet)", () => {
  {
    const env = anchor.AnchorProvider.env();
    anchor.setProvider(new anchor.AnchorProvider(new anchor.web3.Connection(env.connection.rpcEndpoint, "confirmed"), env.wallet, { commitment: "confirmed", preflightCommitment: "confirmed" }));
  }
  const program = anchor.workspace.ShadePool as Program<ShadePool>;
  const m = program.methods as any;
  const provider = anchor.getProvider() as anchor.AnchorProvider;
  const conn = provider.connection;
  const cluster = getArciumEnv().arciumClusterOffset;
  const lp = Keypair.fromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync(`${os.homedir()}/.config/solana/id.json`).toString())));
  const pda = (...seeds: (string | Buffer | PublicKey)[]) =>
    PublicKey.findProgramAddressSync(seeds.map((s) => (typeof s === "string" ? Buffer.from(s) : s instanceof PublicKey ? s.toBuffer() : s)), program.programId)[0];
  const bn = (v: bigint | number) => new anchor.BN(v.toString());
  const hub = pda("hub");
  let mxe: Uint8Array;
  let mint: { base: PublicKey; quote: PublicKey };
  let lpAta: { base: PublicKey; quote: PublicKey };
  let oracle: Pool, curve: Pool, old: Pool;
  let a: User, b: User;
  const all: User[] = [];
  const timings: { step: string; seconds: number; bytes: number; cu: number }[] = [];

  const arcium = (circuit: Circuit, offset: anchor.BN) => ({
    computationAccount: getComputationAccAddress(cluster, offset),
    clusterAccount: getClusterAccAddress(cluster),
    mxeAccount: getMXEAccAddress(program.programId),
    mempoolAccount: getMempoolAccAddress(cluster),
    executingPool: getExecutingPoolAccAddress(cluster),
    compDefAccount: getCompDefAccAddress(program.programId, Buffer.from(getCompDefAccOffset(circuit)).readUInt32LE()),
  });
  const amount = async (k: PublicKey) => (await getAccount(conn, k, "confirmed")).amount;
  const custody = (s: Side) => pda("hub_custody", mint[s]);
  const reserves = async (p: Pool) => ({ base: await amount(p.reserveBase), quote: await amount(p.reserveQuote) });
  const getPool = (p: Pool) => program.account.pool.fetch(p.pool, "confirmed");
  const getBalance = (x: User, s: Side) => (program.account as any).balance.fetch(x.bal[s], "confirmed");
  const newOffset = () => new anchor.BN(randomBytes(8), "hex");

  /** Events of the callback that landed. */
  async function outcome(offset: anchor.BN): Promise<string[]> {
    const sigs = (await conn.getSignaturesForAddress(getComputationAccAddress(cluster, offset), {}, "confirmed")).filter((x) => !x.err);
    const logs = (await Promise.all(sigs.map((x) => landed(x.signature)))).map((t) => t?.meta.logMessages ?? []);
    const parser = new anchor.EventParser(program.programId, program.coder);
    return logs.flatMap((l) => [...parser.parseLogs(l)].map((e) => e.name));
  }

  /** Queues and waits. A computation that fails (nodes just restarted do that) is asked for again, as a client would. */
  async function mpc(step: string, queue: (offset: anchor.BN) => Promise<string>, tries = 4): Promise<void> {
    const t0 = Date.now();
    const offset = newOffset();
    const queued = await landed(await queue(offset));
    if (queued?.meta.err) throw new Error(`${step}: ${JSON.stringify(queued.meta.err)}\n${queued.meta.logMessages.join("\n")}`);
    await awaitComputationFinalization(provider, offset, program.programId, "confirmed", 120_000);
    const seconds = (Date.now() - t0) / 1000;
    // Both nodes submit the callback and the slower one fails: the one that landed is the larger success.
    const sigs = (await conn.getSignaturesForAddress(getComputationAccAddress(cluster, offset), {}, "confirmed")).filter((s) => !s.err);
    const cost = (await Promise.all(sigs.map((s) => landed(s.signature)))).reduce((x, t) => (t && t.bytes > x.bytes ? { bytes: t.bytes, cu: t.meta.computeUnitsConsumed } : x), { bytes: 0, cu: 0 });
    const failed = (await outcome(offset)).some((e) => e === "requestFailed" || e === "settleFailed");
    timings.push({ step: failed ? `${step} (failed)` : step, seconds, ...cost });
    if (!failed) return;
    if (tries === 1) throw new Error(`${step}: the computation kept failing`);
    return mpc(step, queue, tries - 1);
  }
  /** web3.js can't read the callbacks' version 1 transactions. */
  async function landed(sig: string): Promise<{ meta: any; bytes: number } | null> {
    const { result } = await (conn as any)._rpcRequest("getTransaction", [sig, { commitment: "confirmed", maxSupportedTransactionVersion: 1, encoding: "base64" }]);
    return result && { meta: result.meta, bytes: Buffer.from(result.transaction[0], "base64").length };
  }

  // ---- users ----

  async function newUser(base: bigint, quote: bigint): Promise<User> {
    const kp = Keypair.generate();
    await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: lp.publicKey, toPubkey: kp.publicKey, lamports: 300_000_000 })), [lp], { commitment: "confirmed" });
    const sk = x25519.utils.randomSecretKey();
    const pk = x25519.getPublicKey(sk);
    const ata = async (k: PublicKey, n: bigint) => {
      const at = (await getOrCreateAssociatedTokenAccount(conn, lp, k, kp.publicKey, false, "confirmed")).address;
      if (n > 0n) await mintTo(conn, lp, k, at, lp, n, [], { commitment: "confirmed" });
      return at;
    };
    const key = kp.publicKey;
    const x: User = {
      kp,
      pk,
      cipher: new RescueCipher(x25519.getSharedSecret(sk, mxe)),
      holder: pda("holder", key),
      bal: { base: pda("balance", mint.base, key), quote: pda("balance", mint.quote, key) },
      ata: { base: await ata(mint.base, base), quote: await ata(mint.quote, quote) },
      has: { base: 0n, quote: 0n },
      shares: new Map(),
    };
    await m
      .initHolder(Array.from(pk))
      .accountsPartial({ owner: key, holder: x.holder })
      .postInstructions([
        await m.initBalance().accountsPartial({ owner: key, mint: mint.base, balance: x.bal.base }).instruction(),
        await m.initBalance().accountsPartial({ owner: key, mint: mint.quote, balance: x.bal.quote }).instruction(),
      ])
      .signers([kp])
      .rpc({ commitment: "confirmed" });
    all.push(x);
    return x;
  }

  const read = (packer: any, c: RescueCipher, nonce: anchor.BN, cts: number[][]) => packer.unpack(c.decrypt(cts.map((x) => Uint8Array.from(x)) as any, le16(BigInt(nonce.toString()))));

  async function open(x: User, s: Side) {
    const acc = await getBalance(x, s);
    const o = read(balOpening, x.cipher, acc.openingNonce, acc.opening);
    expect(Buffer.from(acc.commitment).equals(sha3([o.amount, o.owed_in, o.owed_out], o.salt)), "the opening opens the commitment").to.equal(true);
    return o as { amount: bigint; owed_in: bigint; owed_out: bigint; salt: bigint; ok: boolean };
  }
  const exitOpening = (o: any) => ({ amount: bn(o.amount), owedIn: bn(o.owed_in), owedOut: bn(o.owed_out), salt: bn(o.salt) });

  async function check(x: User, ok = true, sides: Side[] = ["base", "quote"]) {
    for (const s of sides) {
      const o = await open(x, s);
      expect([o.amount, o.ok], s).to.deep.equal([x.has[s], ok]);
    }
  }
  async function openShares(x: User, p: Pool) {
    const acc = await (program.account as any).lpPosition.fetch(pda("lp", p.pool, x.kp.publicKey), "confirmed");
    const o = read(sharesOpening, x.cipher, acc.openingNonce, acc.opening);
    expect(Buffer.from(acc.commitment).equals(sha3([o.shares], o.salt))).to.equal(true);
    return o as { shares: bigint; salt: bigint; ok: boolean };
  }

  /** Once everything has settled, the hub holds exactly what the balances say, plus what is claimable. */
  async function books() {
    for (const s of ["base", "quote"] as Side[]) {
      let sum = 0n;
      for (const x of all) {
        const acc = await getBalance(x, s);
        if (acc.funded) sum += (await open(x, s)).amount;
        sum += BigInt(acc.claimable.toString()) + BigInt(acc.pendingDeposit.toString());
      }
      expect(await amount(custody(s)), `hub ${s} custody`).to.equal(sum);
    }
  }

  // ---- requests ----

  /** The balance's unsettled pool, when it isn't `here`. */
  async function unsettled(x: User, s: Side, here?: Pool) {
    const p: PublicKey = (await getBalance(x, s)).unsettledPool;
    return p.equals(NONE) || (here && p.equals(here.pool)) ? null : p;
  }
  const queueDeposit = async (x: User, s: Side, n: bigint, offset: anchor.BN) =>
    m
      .hubDeposit(offset, bn(n))
      .accountsPartial({ payer: x.kp.publicKey, hub, holder: x.holder, balance: x.bal[s], source: x.ata[s], custody: custody(s), unsettled: await unsettled(x, s), ...arcium("deposit_v5", offset) })
      .signers([x.kp])
      .rpc({ skipPreflight: true, commitment: "confirmed" });
  const deposit = async (x: User, s: Side, n: bigint) => {
    await mpc(`deposit ${s}`, (o) => queueDeposit(x, s, n, o));
    x.has[s] += n;
  };
  const withdraw = async (x: User, s: Side, n: bigint, offset: anchor.BN, skipPreflight = true) =>
    m
      .hubWithdraw(offset, bn(n))
      .accountsPartial({ payer: x.kp.publicKey, hub, holder: x.holder, balance: x.bal[s], custody: custody(s), destination: x.ata[s], unsettled: await unsettled(x, s), ...arcium("withdraw_v5", offset) })
      .signers([x.kp])
      .rpc({ skipPreflight, commitment: "confirmed" });

  async function order(x: User, p: Pool, kind: "swap" | "provide", values: bigint[], offset: anchor.BN, o: { as?: { kp: Keypair; pk: Uint8Array; cipher: RescueCipher }; preflight?: boolean; cts?: number[][] } = {}) {
    const by = o.as ?? x;
    const nonce = randomBytes(16);
    const cts = o.cts ?? by.cipher.encrypt(values, nonce).map((c) => Array.from(c));
    const [method, circuit] = (
      { swap: p.curve ? ["hubSwapAmm", "swap_amm_v5"] : ["hubSwap", "swap_v5"], provide: p.curve ? ["hubProvideAmm", "provide_amm_v5"] : ["hubProvide", "provide_v5"] } as const
    )[kind] as [string, Circuit];
    return m[method](offset, Array.from(by.pk), new anchor.BN(deserializeLE(nonce).toString()), cts)
      .accountsPartial({
        payer: by.kp.publicKey,
        pool: p.pool,
        hub,
        holder: x.holder,
        balanceQuote: x.bal.quote,
        balanceBase: x.bal.base,
        unsettledQuote: await unsettled(x, "quote", p),
        unsettledBase: await unsettled(x, "base", p),
        reserveBase: p.reserveBase,
        reserveQuote: p.reserveQuote,
        ...(p.curve ? (kind === "swap" ? { ammConfig: p.config } : {}) : { perpBook: pda("perp_book", p.pool) }),
        ...(kind === "provide" ? { lpPosition: pda("lp", p.pool, x.kp.publicKey) } : {}),
        ...arcium(circuit, offset),
      })
      .signers([by.kp])
      .rpc({ skipPreflight: !o.preflight, commitment: "confirmed" });
  }
  const swapValues = (p: Pool, buy: boolean, n: bigint, minOut = 0n) => (p.curve ? [buy ? 1n : 0n, n, minOut] : [buy ? 1n : 0n, n]);
  const swap = (x: User, p: Pool, buy: boolean, n: bigint, step = `swap ${p.curve ? "curve" : "oracle"}`) => mpc(step, (o) => order(x, p, "swap", swapValues(p, buy, n), o));
  const filled = (x: User, buy: boolean, n: bigint, out: bigint) => {
    x.has[buy ? "quote" : "base"] -= n;
    x.has[buy ? "base" : "quote"] += out;
  };
  const provide = (x: User, p: Pool, values: bigint[]) => mpc(`provide ${p.curve ? "curve" : "oracle"}`, (o) => order(x, p, "provide", values, o));
  const initLp = (x: User, p: Pool) => m.initLpPosition().accountsPartial({ owner: x.kp.publicKey, pool: p.pool, lpPosition: pda("lp", p.pool, x.kp.publicKey) }).signers([x.kp]).rpc({ commitment: "confirmed" });

  const settle = (p: Pool) => mpc("settle", (o) => m.settleEpoch(o).accountsPartial({ payer: lp.publicKey, pool: p.pool, perpBook: pda("perp_book", p.pool), ...arcium("settle_epoch_v2", o) }).signers([lp]).rpc({ skipPreflight: true, commitment: "confirmed" }));
  async function settleDue(p: Pool) {
    const s = await getPool(p);
    while ((await conn.getSlot("confirmed")) <= Number(s.epochStartSlot) + EPOCH_SLOTS) await sleep(300);
    await settle(p);
  }

  // ---- pools ----

  const at = (pool: PublicKey, isCurve: boolean): Pool => ({ pool, curve: isCurve, config: pda("amm", pool), reserveBase: pda("reserve", pool, mint.base), reserveQuote: pda("reserve", pool, mint.quote) });

  async function newCurve(feeBps: number, legacy = false): Promise<Pool> {
    const fee = Buffer.alloc(2);
    fee.writeUInt16LE(feeBps);
    const p = at(pda("amm_v1", mint.base, mint.quote, fee, Buffer.alloc(8)), true);
    const stall = bn(legacy ? SHORT_STALL_SLOTS : STALL_SLOTS);
    await m
      .initAmmPool({ feeBps, epochSlots: bn(EPOCH_SLOTS), stallSlots: stall, lpExitDelaySlots: stall, maxFlowBps: Number(MAX_FLOW_BPS), creatorLockSecs: bn(0), priceMin: bn(0), priceMax: bn(0) }, bn(0), bn(50n * SOL), bn(3_000n * USDC))
      .accountsPartial({ creator: lp.publicKey, baseMint: mint.base, quoteMint: mint.quote, prevPool: null, creatorBase: lpAta.base, creatorQuote: lpAta.quote, slot: pda("amm_slot", mint.base, mint.quote, fee), pool: p.pool, ammConfig: p.config })
      .signers([lp])
      .rpc({ commitment: "confirmed" });
    if (legacy) await m.makePoolLegacy().accountsPartial({ lpAuthority: lp.publicKey, pool: p.pool, baseMint: mint.base, quoteMint: mint.quote }).signers([lp]).rpc({ commitment: "confirmed" });
    await settle(p);
    return p;
  }

  async function newOracle(): Promise<Pool> {
    const p = at(pda("pool_v2", mint.base, mint.quote), false);
    await m
      .initPool({ feeBps: 20, epochSlots: bn(EPOCH_SLOTS), minOrders: 0, stallSlots: bn(STALL_SLOTS), lpExitDelaySlots: bn(STALL_SLOTS), maxPriceAgeSecs: bn(86_400), priceSource: 0, expectedFeedId: Array(32).fill(0), maxConfBps: 100, kConfBps: 0, kSkewBps: 0, targetBaseBps: 5_000, maxSpreadBps: 200 })
      .accountsPartial({ payer: lp.publicKey, baseMint: mint.base, quoteMint: mint.quote, pool: p.pool })
      .signers([lp])
      .rpc({ commitment: "confirmed" });
    await m.setPrice(bn(PRICE), 0).accountsPartial({ priceAuthority: lp.publicKey, pool: p.pool }).signers([lp]).rpc({ commitment: "confirmed" });
    for (const [isBase, n] of [[true, 100n * SOL], [false, 6_000n * USDC]] as const)
      await m.seedLiquidity(isBase, bn(n)).accountsPartial({ lpAuthority: lp.publicKey, pool: p.pool, reserveBase: p.reserveBase, reserveQuote: p.reserveQuote, lpToken: isBase ? lpAta.base : lpAta.quote }).signers([lp]).rpc({ commitment: "confirmed" });
    await settle(p);
    return p;
  }

  after(() => {
    docker("start");
    console.table(timings.map((t) => ({ ...t, seconds: t.seconds.toFixed(1) })));
  });

  // ---- tests ----

  it("sets up the hub, an oracle pool and a curve pool on it; init is once only", async () => {
    await Promise.all((Object.keys(INIT) as Circuit[]).map(initCompDef));
    mxe = await mxeKey();
    const newMint = (d: number) => createMint(conn, lp, lp.publicKey, null, d, undefined, { commitment: "confirmed" });
    mint = { base: await newMint(9), quote: await newMint(6) };
    const ata = async (k: PublicKey, n: bigint) => {
      const x = (await getOrCreateAssociatedTokenAccount(conn, lp, k, lp.publicKey, false, "confirmed")).address;
      await mintTo(conn, lp, k, x, lp, n, [], { commitment: "confirmed" });
      return x;
    };
    lpAta = { base: await ata(mint.base, 1_000n * SOL), quote: await ata(mint.quote, 100_000n * USDC) };
    if (!(await conn.getAccountInfo(hub, "confirmed"))) await m.initHub().accountsPartial({ payer: lp.publicKey, hub }).signers([lp]).rpc({ commitment: "confirmed" });
    await expectFail(() => m.initHub().accountsPartial({ payer: lp.publicKey, hub }).signers([lp]).rpc(), "already in use");
    for (const s of ["base", "quote"] as Side[]) await m.initHubCustody().accountsPartial({ payer: lp.publicKey, hub, mint: mint[s], custody: custody(s) }).signers([lp]).rpc({ commitment: "confirmed" });
    [oracle, curve] = [await newOracle(), await newCurve(30)];
    const p = await getPool(oracle);
    expect([p.priceSource, p.custodyBase.equals(custody("base")), (await getPool(curve)).priceSource]).to.deep.equal([0x80, true, 0x82]);
  });

  it("one shield trades in both pools, one at a time; each settle moves only that pool's net", async () => {
    a = await newUser(5n * SOL, 2_000n * USDC);
    b = await newUser(20n * SOL, 1_000n * USDC);
    await expectFail(() => order(a, oracle, "swap", swapValues(oracle, true, 1n), newOffset(), { preflight: true }), "NotFunded");
    await deposit(a, "quote", 1_000n * USDC);
    await deposit(b, "base", 10n * SOL);
    await check(a, true, ["quote"]);

    // The oracle pool: a balance that was never funded (SOL) is credited.
    const r0 = await reserves(oracle);
    const buy = (120n * USDC * SOL) / ASK;
    await swap(a, oracle, true, 120n * USDC);
    filled(a, true, 120n * USDC, buy);
    await check(a);
    expect(await reserves(oracle), "nothing moves before the settle").to.deep.equal(r0);
    const o = await open(a, "base");
    expect([o.owed_in, o.owed_out]).to.deep.equal([buy, 0n]);

    // Unsettled in the oracle pool: no other pool, no withdrawal. A deposit is fine and keeps what is owed.
    await expectFail(() => order(a, curve, "swap", swapValues(curve, true, 1n), newOffset(), { preflight: true }), "Unsettled");
    await expectFail(() => withdraw(a, "quote", 1n, newOffset(), false), "Unsettled");
    await deposit(a, "quote", 50n * USDC);
    expect((await open(a, "quote")).owed_out).to.equal(120n * USDC);
    // An order in the same epoch adds up; one over the balance is refused and changes nothing.
    await swap(a, oracle, true, 5_000n * USDC, "swap refused");
    await check(a, false);

    await settleDue(oracle);
    expect(await reserves(oracle)).to.deep.equal({ base: r0.base - buy, quote: r0.quote + 120n * USDC });
    await books();

    // Now the same money trades on the curve, at amm.ts's price; b sells in the same epoch.
    const c0 = await reserves(curve);
    const q = (buyBase: boolean, n: bigint) => quoteSwap({ priceQuote: c0.quote, priceBase: c0.base, feeBps: 30n, maxFlowBps: MAX_FLOW_BPS, minOut: 0n, buyBase, amount: n, prevIn: 0n }).out;
    const [bought, sold] = [q(true, 60n * USDC), q(false, 2n * SOL)];
    await swap(a, curve, true, 60n * USDC);
    filled(a, true, 60n * USDC, bought);
    await swap(b, curve, false, 2n * SOL);
    filled(b, false, 2n * SOL, sold);
    await check(a);
    await check(b);
    expect((await open(a, "quote")).owed_out, "the oracle pool's owed amounts were reset").to.equal(60n * USDC);
    await settleDue(curve);
    expect(await reserves(curve)).to.deep.equal({ base: c0.base - bought + 2n * SOL, quote: c0.quote + 60n * USDC - sold });
    await books();
  });

  it("liquidity goes through a position per pool, from the same balances", async () => {
    await initLp(a, curve);
    await initLp(a, oracle);
    const r = await reserves(curve);
    const T = BigInt((await getPool(curve)).totalShares.toString());
    const add = lpAdd(90n * USDC, 2n * SOL, { reserveQuote: r.quote, reserveBase: r.base, totalShares: T });
    await provide(a, curve, [1n, 90n * USDC, 2n * SOL, 0n]);
    a.has.quote -= add.usedQuote;
    a.has.base -= add.usedBase;
    await check(a);
    expect((await openShares(a, curve)).shares).to.equal(add.minted);
    await settleDue(curve);
    await books();

    const r2 = await reserves(curve);
    const out = lpRemove(add.minted / 2n, { reserveQuote: r2.quote, reserveBase: r2.base, totalShares: T + add.minted });
    await provide(a, curve, [0n, 0n, 0n, add.minted / 2n]);
    a.has.quote += out.quote;
    a.has.base += out.base;
    await check(a);
    await settleDue(curve);
    await books();

    // The oracle pool: single-sided, at the value per share.
    const [p, o] = [await getPool(oracle), await reserves(oracle)];
    const S = BigInt(p.totalShares.toString());
    const minted = (100n * USDC * S) / (o.quote + (o.base * PRICE) / SOL);
    await provide(a, oracle, [1n, 0n, 100n * USDC]);
    a.has.quote -= 100n * USDC;
    await check(a);
    expect((await openShares(a, oracle)).shares).to.equal(minted);
    await settleDue(oracle);
    expect(BigInt((await getPool(oracle)).totalShares.toString())).to.equal(S + minted);
    await books();
  });

  it("the delegate trades only in its pools, within its caps, and reads its own view", async () => {
    const kp = Keypair.generate();
    await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: lp.publicKey, toPubkey: kp.publicKey, lamports: 100_000_000 })), [lp], { commitment: "confirmed" });
    const sk = x25519.utils.randomSecretKey();
    const agent = { kp, pk: x25519.getPublicKey(sk), cipher: new RescueCipher(x25519.getSharedSecret(sk, mxe)) };
    const caps = [{ mint: mint.quote, maxIn: bn(50n * USDC) }, ...Array(3).fill({ mint: NONE, maxIn: bn(0) })];
    await m.setHolderDelegate(kp.publicKey, Array.from(agent.pk), { caps, pools: [oracle.pool, NONE, NONE, NONE], maxTradesPerDay: 3, canProvide: false }).accountsPartial({ owner: a.kp.publicKey, holder: a.holder }).signers([a.kp]).rpc({ commitment: "confirmed" });
    await expectFail(() => order(a, curve, "swap", swapValues(curve, true, 1n), newOffset(), { as: agent, preflight: true }), "NotAuthorized");

    await mpc("delegate swap", (o) => order(a, oracle, "swap", swapValues(oracle, true, 30n * USDC), o, { as: agent }));
    filled(a, true, 30n * USDC, (30n * USDC * SOL) / ASK);
    await check(a);
    const acc = await getBalance(a, "quote");
    expect(read(balView, agent.cipher, acc.agentNonce, acc.agentView)).to.deep.equal({ amount: a.has.quote, ok: true });
    // Over the cap, and a mint with no cap at all: refused, never reduced.
    await mpc("delegate over cap", (o) => order(a, oracle, "swap", swapValues(oracle, true, 51n * USDC), o, { as: agent }));
    await check(a, false);
    await mpc("delegate no cap", (o) => order(a, oracle, "swap", swapValues(oracle, false, 1_000_000n), o, { as: agent }));
    await check(a, false);
    await expectFail(() => order(a, oracle, "swap", swapValues(oracle, true, 1n), newOffset(), { as: agent, preflight: true }), "DailyLimit");
    await m.revokeHolderDelegate().accountsPartial({ owner: a.kp.publicKey, holder: a.holder }).signers([a.kp]).rpc({ commitment: "confirmed" });
    await settleDue(oracle);
    await books();
  });

  it("a computation that fails releases the request and changes nothing", async () => {
    const before = await getBalance(a, "quote");
    const offset = newOffset();
    // Not field elements, so the nodes can't run it.
    await order(a, oracle, "swap", [], offset, { cts: [Array(32).fill(255), Array(32).fill(255)] });
    await awaitComputationFinalization(provider, offset, program.programId, "confirmed", 120_000);
    expect(await outcome(offset)).to.include("requestFailed");
    expect((await (program.account as any).holder.fetch(a.holder, "confirmed")).pendingSince.toNumber()).to.equal(0);
    expect(await getBalance(a, "quote")).to.deep.equal(before);
    expect((await getPool(oracle)).swapsPending).to.equal(0);
    await settleDue(oracle);
    await books();
  });

  it("a withdrawal pays out, or waits to be claimed when its destination is gone", async () => {
    const q0 = await amount(a.ata.quote);
    await mpc("withdraw", (o) => withdraw(a, "quote", 10n * USDC, o));
    a.has.quote -= 10n * USDC;
    await check(a, true, ["quote"]);
    expect((await amount(a.ata.quote)) - q0).to.equal(10n * USDC);

    // b empties and closes the destination while the request is in flight: the callback still lands.
    const slow = newOffset();
    await transfer(conn, b.kp, b.ata.base, lpAta.base, b.kp, await amount(b.ata.base), [], { commitment: "confirmed" });
    await withdraw(b, "base", 1n * SOL, slow);
    await closeAccount(conn, b.kp, b.ata.base, b.kp.publicKey, b.kp, [], { commitment: "processed" });
    await awaitComputationFinalization(provider, slow, program.programId, "confirmed", 120_000);
    b.has.base -= 1n * SOL;
    await check(b, true, ["base"]);
    expect((await getBalance(b, "base")).claimable.toString()).to.equal(SOL.toString());
    await books();
    await getOrCreateAssociatedTokenAccount(conn, lp, mint.base, b.kp.publicKey, false, "confirmed");
    const claim = () => m.claim().accountsPartial({ owner: b.kp.publicKey, hub, balance: b.bal.base, custody: custody("base"), destination: b.ata.base }).signers([b.kp]).rpc({ commitment: "confirmed" });
    await claim();
    expect(await amount(b.ata.base)).to.equal(1n * SOL);
    await expectFail(claim, "ZeroAmount");
    await books();
  });

  it("a pool from before the hub moves over; its old ledgers can still withdraw, and nothing else", async () => {
    old = await newCurve(100, true);
    const ledger = pda("ledger", old.pool, a.kp.publicKey);
    const oldCustody = pda("custody", old.pool, mint.quote);
    await m.initLedger(Array.from(a.pk)).accountsPartial({ owner: a.kp.publicKey, pool: old.pool, ledger }).signers([a.kp]).rpc({ commitment: "confirmed" });
    const oldDeposit = (o: anchor.BN, skipPreflight: boolean) =>
      m.deposit(o, false, bn(40n * USDC)).accountsPartial({ payer: a.kp.publicKey, pool: old.pool, ledger, source: a.ata.quote, custody: oldCustody, ...arcium("deposit_v2", o) }).signers([a.kp]).rpc({ skipPreflight, commitment: "confirmed" });
    await mpc("legacy deposit", (o) => oldDeposit(o, true));
    await expectFail(() => order(a, old, "swap", swapValues(old, true, 1n), newOffset(), { preflight: true }), "NotOnHub");

    const migrate = (by: Keypair) => m.migratePoolToHub().accountsPartial({ lpAuthority: by.publicKey, pool: old.pool, hubCustodyBase: custody("base"), hubCustodyQuote: custody("quote"), perpBook: pda("perp_book", old.pool) }).signers([by]).rpc({ commitment: "confirmed" });
    await expectFail(() => migrate(a.kp), "NotAuthorized");
    const periods = async () => [(await getPool(old)).stallSlots, (await getPool(old)).lpExitDelaySlots].map(Number);
    expect(await periods()).to.deep.equal([SHORT_STALL_SLOTS, SHORT_STALL_SLOTS]);
    await migrate(lp);
    expect(await periods(), "raised to the minimum").to.deep.equal([MIN_STALL_SLOTS, MIN_STALL_SLOTS]);
    await expectFail(() => migrate(lp), "AlreadyOnHub");
    await expectFail(() => oldDeposit(newOffset(), false), "MovedToHub");

    // The hub trades there now, and the old ledger is paid from the old custody.
    const r = await reserves(old);
    const out = quoteSwap({ priceQuote: r.quote, priceBase: r.base, feeBps: 100n, maxFlowBps: MAX_FLOW_BPS, minOut: 0n, buyBase: true, amount: 20n * USDC, prevIn: 0n }).out;
    await swap(a, old, true, 20n * USDC, "swap migrated");
    filled(a, true, 20n * USDC, out);
    await settleDue(old);
    const q0 = await amount(a.ata.quote);
    await mpc("legacy withdraw", (o) => m.withdraw(o, false, bn(40n * USDC)).accountsPartial({ payer: a.kp.publicKey, pool: old.pool, ledger, destination: a.ata.quote, ...arcium("withdraw_v2", o) }).signers([a.kp]).rpc({ skipPreflight: true, commitment: "confirmed" }));
    expect([(await amount(a.ata.quote)) - q0, await amount(oldCustody)]).to.deep.equal([40n * USDC, 0n]);
    await books();
  });

  const exitPool = (p: Pool, holder: PublicKey | null) => m.exitPool().accountsPartial({ caller: lp.publicKey, hub, pool: p.pool, holder, ledger: null, perpBook: pda("perp_book", p.pool), perpLedger: null }).signers([lp]).rpc({ commitment: "confirmed" });

  it("one pool in exit mode: what it owed is sorted out from the opening, and the balance trades elsewhere", async () => {
    // a buys, then sells more than it got, in one epoch: what it was credited is partly spent again.
    const buy = (60n * USDC * SOL) / ASK;
    await swap(a, oracle, true, 60n * USDC);
    filled(a, true, 60n * USDC, buy);
    const sell = buy + 500_000_000n;
    await swap(a, oracle, false, sell);
    filled(a, false, sell, (sell * BID) / SOL);
    await check(a);
    const r0 = await reserves(oracle);

    docker("stop");
    const [late, lateDeposit] = [newOffset(), newOffset()];
    await order(a, oracle, "swap", swapValues(oracle, true, 1n * USDC), late);
    await queueDeposit(b, "quote", 9n * USDC, lateDeposit);
    const h0 = { base: await amount(custody("base")), quote: await amount(custody("quote")) };
    await expectFail(() => exitPool(oracle, a.holder), "NotStalled");
    await waitSlots(STALL_SLOTS + 2);
    await exitPool(oracle, a.holder);
    docker("start");

    await expectFail(() => m.clearExitedRequest().accountsPartial({ pool: curve.pool, holder: a.holder }).rpc(), "NotExitMode");
    await m.clearExitedRequest().accountsPartial({ pool: oracle.pool, holder: a.holder }).rpc({ commitment: "confirmed" });
    const settleBalance = (s: Side, o: any) =>
      m.exitSettleBalance(exitOpening(o)).accountsPartial({ owner: a.kp.publicKey, hub, pool: oracle.pool, balance: a.bal[s], custody: custody(s), reserve: s === "base" ? oracle.reserveBase : oracle.reserveQuote }).signers([a.kp]).rpc({ commitment: "confirmed" });
    const [ob, oq] = [await open(a, "base"), await open(a, "quote")];
    await expectFail(() => settleBalance("base", { ...ob, owed_in: ob.owed_in + 1n }), "BadOpening");
    await settleBalance("base", ob);
    await settleBalance("quote", oq);
    await expectFail(() => settleBalance("quote", oq), "NothingToSettle");
    // Exactly the net the epoch would have settled.
    const [db, dq] = [sell - buy, (sell * BID) / SOL - 60n * USDC];
    expect(await reserves(oracle)).to.deep.equal({ base: r0.base + db, quote: r0.quote - dq });
    expect({ base: await amount(custody("base")), quote: await amount(custody("quote")) }).to.deep.equal({ base: h0.base - db, quote: h0.quote + dq });
    await books();

    // The cluster is back, and answers what it was asked while it was down: with a failure, usually. The late
    // order changes nothing either way. The deposit is credited, or given back to claim; never left pending.
    for (const o of [late, lateDeposit]) await awaitComputationFinalization(provider, o, program.programId, "confirmed", 180_000);
    await check(a);
    const refund = BigInt((await getBalance(b, "quote")).claimable.toString());
    console.log(`      the late deposit was ${refund ? "refunded" : "credited"}`);
    if (refund) {
      expect(refund).to.equal(9n * USDC);
      await m.claim().accountsPartial({ owner: b.kp.publicKey, hub, balance: b.bal.quote, custody: custody("quote"), destination: b.ata.quote }).signers([b.kp]).rpc({ commitment: "confirmed" });
    } else b.has.quote += 9n * USDC;
    expect((await (program.account as any).holder.fetch(b.holder, "confirmed")).pendingSince.toNumber()).to.equal(0);

    // The money trades elsewhere.
    const c = await reserves(curve);
    const out = quoteSwap({ priceQuote: c.quote, priceBase: c.base, feeBps: 30n, maxFlowBps: MAX_FLOW_BPS, minOut: 0n, buyBase: true, amount: 25n * USDC, prevIn: 0n }).out;
    await swap(a, curve, true, 25n * USDC, "swap after exit");
    filled(a, true, 25n * USDC, out);
    await check(a);
    await settleDue(curve);
    await books();

    // a's shares of the oracle pool, once the exit window is over.
    await waitSlots(STALL_SLOTS);
    const s = await openShares(a, oracle);
    const q0 = await amount(a.ata.quote);
    const redeem = () => redeemPosition(a, oracle, s);
    await redeem();
    expect((await amount(a.ata.quote)) > q0).to.equal(true);
    await expectFail(redeem, "AlreadyExited");
  });

  const redeemPosition = (x: User, p: Pool, s: { shares: bigint; salt: bigint }) =>
    m
      .exitRedeemPosition(bn(s.shares), bn(s.salt), false)
      .accountsPartial({ owner: x.kp.publicKey, pool: p.pool, lpPosition: pda("lp", p.pool, x.kp.publicKey), balanceQuote: x.bal.quote, balanceBase: x.bal.base, reserveBase: p.reserveBase, reserveQuote: p.reserveQuote, ownerBase: x.ata.base, ownerQuote: x.ata.quote, perpBook: pda("perp_book", p.pool) })
      .signers([x.kp])
      .rpc({ commitment: "confirmed" });

  it("the cluster gone: the whole hub exits, every balance and pending deposit is paid, and nothing is left over", async () => {
    // a holds an unsettled add on the curve, b an unsettled sale there; then b's deposit never lands.
    const r = await reserves(curve);
    const T = BigInt((await getPool(curve)).totalShares.toString());
    const add = lpAdd(30n * USDC, 1n * SOL, { reserveQuote: r.quote, reserveBase: r.base, totalShares: T });
    await provide(a, curve, [1n, 30n * USDC, 1n * SOL, 0n]);
    a.has.quote -= add.usedQuote;
    a.has.base -= add.usedBase;
    const sold = quoteSwap({ priceQuote: r.quote, priceBase: r.base, feeBps: 30n, maxFlowBps: MAX_FLOW_BPS, minOut: 0n, buyBase: false, amount: 1n * SOL, prevIn: add.usedBase }).out; // a's add is inflow too
    await swap(b, curve, false, 1n * SOL);
    filled(b, false, 1n * SOL, sold);
    await check(a);
    await check(b);

    docker("stop");
    await queueDeposit(b, "quote", 7n * USDC, newOffset());
    const exitHub = () => m.exitHub().accountsPartial({ caller: lp.publicKey, hub, holder: b.holder }).signers([lp]).rpc({ commitment: "confirmed" });
    const exit = (x: User, s: Side, o: any) =>
      m
        .exitWithdrawBalance(exitOpening(o), false)
        .accountsPartial({ owner: x.kp.publicKey, hub, balance: x.bal[s], custody: custody(s), destination: x.ata[s], unsettled: curve.pool, reserve: s === "base" ? curve.reserveBase : curve.reserveQuote })
        .signers([x.kp])
        .rpc({ commitment: "confirmed" });
    await expectFail(exitHub, "NotStalled");
    await expectFail(async () => exit(a, "quote", await open(a, "quote")), "NotExitMode");
    await waitSlots(HUB_STALL_SLOTS + 2);
    await exitHub();
    await expectFail(async () => exit(a, "quote", await open(a, "quote")), "NotExitMode"); // the pool, still
    await exitPool(curve, null);

    const s = await openShares(a, curve);
    await waitSlots(STALL_SLOTS + 1);
    await expectFail(() => redeemPosition(a, curve, s), "Unsettled");
    for (const x of [a, b])
      for (const side of ["base", "quote"] as Side[]) {
        const o = await open(x, side);
        const before = await amount(x.ata[side]);
        await exit(x, side, o);
        const extra = x === b && side === "quote" ? 7n * USDC : 0n;
        expect((await amount(x.ata[side])) - before).to.equal(x.has[side] + extra);
        await expectFail(() => exit(x, side, o), "AlreadyExited");
      }
    expect([await amount(custody("base")), await amount(custody("quote"))], "the hub is empty").to.deep.equal([0n, 0n]);
    expect(await reserves(curve)).to.deep.equal({ base: r.base + add.usedBase + 1n * SOL, quote: r.quote + add.usedQuote - sold });
    await redeemPosition(a, curve, s);
  });

  // ---- helpers ----

  async function initCompDef(circuit: Circuit) {
    const offset = getCompDefAccOffset(circuit);
    const compDefAccount = PublicKey.findProgramAddressSync([getArciumAccountBaseSeed("ComputationDefinitionAccount"), program.programId.toBuffer(), offset], getArciumProgramId())[0];
    const mxeAccount = getMXEAccAddress(program.programId);
    const { lutOffsetSlot } = await getArciumProgram(provider).account.mxeAccount.fetch(mxeAccount);
    if (!(await conn.getAccountInfo(compDefAccount, "confirmed")))
      await m[INIT[circuit]]().accountsPartial({ compDefAccount, payer: lp.publicKey, mxeAccount, addressLookupTable: getLookupTableAddress(program.programId, lutOffsetSlot) }).signers([lp]).rpc({ commitment: "confirmed" });
    await uploadCircuit(provider, circuit, program.programId, fs.readFileSync(`build/${circuit}.arcis`), false, undefined, { commitment: "confirmed" });
  }
  async function mxeKey(): Promise<Uint8Array> {
    for (let i = 0; i < 40; i++) {
      const k = await getMXEPublicKey(provider, program.programId).catch(() => null);
      if (k) return k;
      await sleep(500);
    }
    throw new Error("no MXE public key");
  }
  async function waitSlots(n: number) {
    const start = await conn.getSlot("confirmed");
    while ((await conn.getSlot("confirmed")) < start + n) await sleep(400);
  }
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const docker = (verb: "start" | "stop") => execSync(`docker ${verb} ${NODES.join(" ")}`, { stdio: "ignore" });

function le16(n: bigint): Buffer {
  const x = Buffer.alloc(16);
  x.writeBigUInt64LE(n & ((1n << 64n) - 1n), 0);
  x.writeBigUInt64LE(n >> 64n, 8);
  return x;
}
function sha3(u64s: bigint[], salt: bigint): Buffer {
  const parts = u64s.map((v) => {
    const x = Buffer.alloc(8);
    x.writeBigUInt64LE(v);
    return x;
  });
  return Buffer.from(sha3_256(Buffer.concat([...parts, le16(salt)])));
}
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
