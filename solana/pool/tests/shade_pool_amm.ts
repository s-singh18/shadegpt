// shade_pool v4: constant-product curve pools (docs/dex-pool-creation.md). Localnet only: it stops
// the cluster's Docker nodes to force exit mode, as the main suite's escape-hatch test does.
//
// The expected fills and shares come from packages/shared/src/amm.ts, the spec the circuits mirror,
// so every equality below is the circuit and the spec agreeing to the base unit.
//
//   ARCIUM_CLUSTER_OFFSET=0 ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 ANCHOR_WALLET=~/.config/solana/id.json \
//     npx ts-mocha -p ./tsconfig.json -t 3000000 tests/shade_pool_amm.ts
import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { PublicKey, Keypair, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount } from "@solana/spl-token";
import { ShadePool } from "../target/types/shade_pool";
import { randomBytes } from "crypto";
import { execSync } from "child_process";
import {
  awaitComputationFinalization,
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
import { MIN_LOCKED_SHARES, curveSpotPrice, initShares, lpAdd, lpRemove, pricingReserves, quoteSwap, spotPrice } from "../../../packages/shared/src/amm";
import { makePoolLegacy, prepareHub } from "./legacyPool";

const LOCALNET = (process.env.ARCIUM_CLUSTER_OFFSET ?? "0") === "0";
const CIRCUITS = ["deposit_v2", "settle_epoch_v2", "withdraw_v2", "swap_amm_v4", "provide_amm_v4"] as const;
type Circuit = (typeof CIRCUITS)[number];
const BASE_SCALE = 1_000_000_000n;
const SOL = BASE_SCALE;
const USDC = 1_000_000n;
const EPOCH_SLOTS = 5;
const STALL_SLOTS = 40;
const LP_EXIT_DELAY_SLOTS = 40;
const MAX_FLOW_BPS = 1_000n;
const CLUSTER_NODES = ["artifacts-arx-node-0-1", "artifacts-arx-node-1-1"];

interface User {
  kp: Keypair;
  pk: Uint8Array;
  cipher: RescueCipher;
  ledger: PublicKey;
  base: PublicKey;
  quote: PublicKey;
  bal: { quote: bigint; base: bigint; shares: bigint };
}

interface Pair {
  base: PublicKey;
  quote: PublicKey;
  lpBase: PublicKey;
  lpQuote: PublicKey;
}
interface CurvePool {
  pair: Pair;
  pool: PublicKey;
  config: PublicKey;
  slot: PublicKey;
  feeBps: bigint;
  custodyBase: PublicKey;
  custodyQuote: PublicKey;
  reserveBase: PublicKey;
  reserveQuote: PublicKey;
}

(LOCALNET ? describe : describe.skip)("shade_pool curve pools (v4, localnet)", () => {
  {
    const env = anchor.AnchorProvider.env();
    const opts = { commitment: "confirmed", preflightCommitment: "confirmed" } as const;
    anchor.setProvider(new anchor.AnchorProvider(new anchor.web3.Connection(env.connection.rpcEndpoint, "confirmed"), env.wallet, opts));
  }
  const program = anchor.workspace.ShadePool as Program<ShadePool>;
  const provider = anchor.getProvider() as anchor.AnchorProvider;
  const conn = provider.connection;
  const arciumProgram = getArciumProgram(provider);
  const clusterOffset = getArciumEnv().arciumClusterOffset;
  const lp = Keypair.fromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync(`${os.homedir()}/.config/solana/id.json`).toString())));
  let mxePublicKey: Uint8Array;
  let baseMint: PublicKey, quoteMint: PublicKey;
  let lpBase: PublicKey, lpQuote: PublicKey;
  let main: CurvePool;
  const users: User[] = [];
  const timings: { step: string; seconds: number }[] = [];

  const arciumAccounts = (circuit: Circuit, offset: anchor.BN) => ({
    computationAccount: getComputationAccAddress(clusterOffset, offset),
    clusterAccount: getClusterAccAddress(clusterOffset),
    mxeAccount: getMXEAccAddress(program.programId),
    mempoolAccount: getMempoolAccAddress(clusterOffset),
    executingPool: getExecutingPoolAccAddress(clusterOffset),
    compDefAccount: getCompDefAccAddress(program.programId, Buffer.from(getCompDefAccOffset(circuit)).readUInt32LE()),
  });
  const amount = async (acc: PublicKey) => (await getAccount(conn, acc, "confirmed")).amount;
  const tokens = async (p: CurvePool) => ({
    custodyBase: await amount(p.custodyBase),
    custodyQuote: await amount(p.custodyQuote),
    reserveBase: await amount(p.reserveBase),
    reserveQuote: await amount(p.reserveQuote),
  });
  const fetchPool = (p: CurvePool) => program.account.pool.fetch(p.pool, "confirmed");

  async function mpcStep(label: string, queue: (offset: anchor.BN) => Promise<string>) {
    const t0 = Date.now();
    const offset = new anchor.BN(randomBytes(8), "hex");
    await queue(offset);
    await awaitComputationFinalization(provider, offset, program.programId, "confirmed", 180_000);
    const seconds = (Date.now() - t0) / 1000;
    timings.push({ step: label, seconds });
    console.log(`  ⏱ ${label}: ${seconds.toFixed(2)} s`);
  }

  // ---- pools ----

  const mainPair = (): Pair => ({ base: baseMint, quote: quoteMint, lpBase, lpQuote });

  async function newPair(): Promise<Pair> {
    const base = await createMint(conn, lp, lp.publicKey, null, 9, undefined, { commitment: "confirmed" });
    const quote = await createMint(conn, lp, lp.publicKey, null, 6, undefined, { commitment: "confirmed" });
    const ata = async (mint: PublicKey, n: bigint) => {
      const a = (await getOrCreateAssociatedTokenAccount(conn, lp, mint, lp.publicKey, false, "confirmed")).address;
      await mintTo(conn, lp, mint, a, lp, n, [], { commitment: "confirmed" });
      return a;
    };
    return { base, quote, lpBase: await ata(base, 1_000n * SOL), lpQuote: await ata(quote, 100_000n * USDC) };
  }

  function addresses(feeBps: bigint, index: bigint, pair: Pair = mainPair()): CurvePool {
    const { base: baseMint, quote: quoteMint } = pair;
    const fee = Buffer.alloc(2);
    fee.writeUInt16LE(Number(feeBps));
    const idx = Buffer.alloc(8);
    idx.writeBigUInt64LE(index);
    const [pool] = PublicKey.findProgramAddressSync([Buffer.from("amm_v1"), baseMint.toBuffer(), quoteMint.toBuffer(), fee, idx], program.programId);
    const [config] = PublicKey.findProgramAddressSync([Buffer.from("amm"), pool.toBuffer()], program.programId);
    const [slot] = PublicKey.findProgramAddressSync([Buffer.from("amm_slot"), baseMint.toBuffer(), quoteMint.toBuffer(), fee], program.programId);
    const pda = (seed: string, mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from(seed), pool.toBuffer(), mint.toBuffer()], program.programId)[0];
    return {
      pair,
      pool,
      config,
      slot,
      feeBps,
      custodyBase: pda("custody", baseMint),
      custodyQuote: pda("custody", quoteMint),
      reserveBase: pda("reserve", baseMint),
      reserveQuote: pda("reserve", quoteMint),
    };
  }

  const createPool = async (feeBps: bigint, index: bigint, base: bigint, quote: bigint, lockSecs: number, prevPool: PublicKey | null = null, range: [bigint, bigint] = [0n, 0n], pair: Pair = mainPair()) => {
    const p = addresses(feeBps, index, pair);
    await prepareHub(program, lp, [pair.base, pair.quote]);
    return program.methods
      .initAmmPool(
        {
          feeBps: Number(feeBps),
          epochSlots: new anchor.BN(EPOCH_SLOTS),
          stallSlots: new anchor.BN(STALL_SLOTS),
          lpExitDelaySlots: new anchor.BN(LP_EXIT_DELAY_SLOTS),
          maxFlowBps: Number(MAX_FLOW_BPS),
          creatorLockSecs: new anchor.BN(lockSecs),
          priceMin: new anchor.BN(range[0].toString()),
          priceMax: new anchor.BN(range[1].toString()),
        },
        new anchor.BN(index.toString()),
        new anchor.BN(base.toString()),
        new anchor.BN(quote.toString()),
      )
      .accountsPartial({ creator: lp.publicKey, baseMint: pair.base, quoteMint: pair.quote, prevPool, creatorBase: pair.lpBase, creatorQuote: pair.lpQuote, slot: p.slot, pool: p.pool, ammConfig: p.config })
      .signers([lp])
      .rpc({ commitment: "confirmed" })
      .then(() => makePoolLegacy(program, lp, p.pool, pair.base, pair.quote))
      .then(() => p);
  };

  const settle = (p: CurvePool, label = "settle_epoch") =>
    mpcStep(label, (offset) =>
      program.methods
        .settleEpoch(offset)
        .accountsPartial({ payer: lp.publicKey, pool: p.pool, ...arciumAccounts("settle_epoch_v2", offset) })
        .signers([lp])
        .rpc({ skipPreflight: true, commitment: "confirmed" }),
    );

  async function settleDue(p: CurvePool) {
    while ((await fetchPool(p)).swapsPending > 0) await sleep(400);
    const s = await fetchPool(p);
    while ((await conn.getSlot("confirmed")) < Number(s.epochStartSlot) + EPOCH_SLOTS) await sleep(400);
    await settle(p);
  }

  const removeCreator = (p: CurvePool, shares: bigint) =>
    program.methods
      .removeAmmCreatorLiquidity(new anchor.BN(shares.toString()))
      .accountsPartial({ lpAuthority: lp.publicKey, pool: p.pool, ammConfig: p.config, reserveBase: p.reserveBase, reserveQuote: p.reserveQuote, lpBase, lpQuote })
      .signers([lp])
      .rpc({ commitment: "confirmed" });

  // ---- users ----

  async function newUser(p: CurvePool, quote: bigint, base: bigint): Promise<User> {
    const kp = Keypair.generate();
    await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: lp.publicKey, toPubkey: kp.publicKey, lamports: 200_000_000 })), [lp], { commitment: "confirmed" });
    const sk = x25519.utils.randomSecretKey();
    const pk = x25519.getPublicKey(sk);
    const ata = async (mint: PublicKey, n: bigint) => {
      const a = (await getOrCreateAssociatedTokenAccount(conn, lp, mint, kp.publicKey, false, "confirmed")).address;
      if (n > 0n) await mintTo(conn, lp, mint, a, lp, n, [], { commitment: "confirmed" });
      return a;
    };
    const [ledger] = PublicKey.findProgramAddressSync([Buffer.from("ledger"), p.pool.toBuffer(), kp.publicKey.toBuffer()], program.programId);
    await program.methods.initLedger(Array.from(pk)).accounts({ owner: kp.publicKey, pool: p.pool }).signers([kp]).rpc({ commitment: "confirmed" });
    return { kp, pk, cipher: new RescueCipher(x25519.getSharedSecret(sk, mxePublicKey)), ledger, base: await ata(p.pair.base, base), quote: await ata(p.pair.quote, quote), bal: { quote: 0n, base: 0n, shares: 0n } };
  }

  async function opening(u: User) {
    const l = await program.account.ledger.fetch(u.ledger, "confirmed");
    const n = BigInt(l.openingNonce.toString());
    const nonce = Buffer.alloc(16);
    nonce.writeBigUInt64LE(n & ((1n << 64n) - 1n), 0);
    nonce.writeBigUInt64LE(n >> 64n, 8);
    const [quote, base, shares, salt, ok] = u.cipher.decrypt(l.opening.map((c: number[]) => Uint8Array.from(c)), nonce);
    return { quote, base, shares, salt, ok: ok === 1n, commitment: Buffer.from(l.commitment) };
  }

  async function expectBalances(u: User, ok = true) {
    const o = await opening(u);
    expect([o.quote, o.base, o.shares, o.ok]).to.deep.equal([u.bal.quote, u.bal.base, u.bal.shares, ok]);
    expect(o.commitment.equals(commitment(o.quote, o.base, o.shares, o.salt))).to.equal(true);
    return o;
  }

  const deposit = (p: CurvePool, u: User, isBase: boolean, n: bigint) =>
    mpcStep(`deposit ${isBase ? "base" : "quote"}`, (offset) =>
      program.methods
        .deposit(offset, isBase, new anchor.BN(n.toString()))
        .accountsPartial({ payer: u.kp.publicKey, pool: p.pool, ledger: u.ledger, source: isBase ? u.base : u.quote, custody: isBase ? p.custodyBase : p.custodyQuote, ...arciumAccounts("deposit_v2", offset) })
        .signers([u.kp])
        .rpc({ skipPreflight: true, commitment: "confirmed" }),
    ).then(() => {
      if (isBase) u.bal.base += n;
      else u.bal.quote += n;
    });

  const queueSwapAmm = (p: CurvePool, u: User, buyBase: boolean, n: bigint, minOut: bigint, offset: anchor.BN, skipPreflight = true) => {
    const nonce = randomBytes(16);
    const cts = u.cipher.encrypt([buyBase ? 1n : 0n, n, minOut], nonce);
    return program.methods
      .swapAmm(offset, Array.from(u.pk), new anchor.BN(deserializeLE(nonce).toString()), cts.map((c) => Array.from(c)))
      .accountsPartial({ payer: u.kp.publicKey, pool: p.pool, ledger: u.ledger, reserveBase: p.reserveBase, reserveQuote: p.reserveQuote, ammConfig: p.config, ...arciumAccounts("swap_amm_v4", offset) })
      .signers([u.kp])
      .rpc({ skipPreflight, commitment: "confirmed" });
  };
  const swapAmm = (p: CurvePool, u: User, buyBase: boolean, n: bigint, minOut = 0n, label = "swap_amm") => mpcStep(label, (o) => queueSwapAmm(p, u, buyBase, n, minOut, o));

  const provideAmm = (p: CurvePool, u: User, add: boolean, quote: bigint, base: bigint, shares: bigint) =>
    mpcStep(`provide_amm (${add ? "add" : "remove"})`, (offset) => {
      const nonce = randomBytes(16);
      const cts = u.cipher.encrypt([add ? 1n : 0n, quote, base, shares], nonce);
      return program.methods
        .provideAmm(offset, Array.from(u.pk), new anchor.BN(deserializeLE(nonce).toString()), cts.map((c) => Array.from(c)))
        .accountsPartial({ payer: u.kp.publicKey, pool: p.pool, ledger: u.ledger, reserveBase: p.reserveBase, reserveQuote: p.reserveQuote, ...arciumAccounts("provide_amm_v4", offset) })
        .signers([u.kp])
        .rpc({ skipPreflight: true, commitment: "confirmed" });
    });

  const queueWithdraw = (p: CurvePool, u: User, isBase: boolean, n: bigint, offset: anchor.BN) =>
    program.methods
      .withdraw(offset, isBase, new anchor.BN(n.toString()))
      .accountsPartial({ payer: u.kp.publicKey, pool: p.pool, ledger: u.ledger, destination: isBase ? u.base : u.quote, ...arciumAccounts("withdraw_v2", offset) })
      .signers([u.kp])
      .rpc({ skipPreflight: true, commitment: "confirmed" });

  after(() => {
    try {
      execSync(`docker start ${CLUSTER_NODES.join(" ")}`, { stdio: "ignore" });
    } catch {}
    console.log("\n=== curve pool timings ===");
    console.table(timings.map((t) => ({ step: t.step, seconds: t.seconds.toFixed(2) })));
  });

  // ---- tests ----

  it("registers the v4 circuits and creates a pool: reserve seeded, MIN_LOCKED_SHARES locked, spot price set", async () => {
    for (const c of CIRCUITS) await initCompDef(c);
    mxePublicKey = await mxeKey();
    baseMint = await createMint(conn, lp, lp.publicKey, null, 9, undefined, { commitment: "confirmed" });
    quoteMint = await createMint(conn, lp, lp.publicKey, null, 6, undefined, { commitment: "confirmed" });
    lpBase = (await getOrCreateAssociatedTokenAccount(conn, lp, baseMint, lp.publicKey, false, "confirmed")).address;
    lpQuote = (await getOrCreateAssociatedTokenAccount(conn, lp, quoteMint, lp.publicKey, false, "confirmed")).address;
    await mintTo(conn, lp, baseMint, lpBase, lp, 1_000n * SOL, [], { commitment: "confirmed" });
    await mintTo(conn, lp, quoteMint, lpQuote, lp, 100_000n * USDC, [], { commitment: "confirmed" });

    // Bad parameters are refused before anything is created.
    await expectFail(() => createPool(31n, 0n, 50n * SOL, 3_000n * USDC, 20), "BadParams");
    // A pool that would be nothing but the locked shares is refused too.
    await expectFail(() => createPool(30n, 0n, 1n, 500n, 20), "ZeroAmount");

    // 50 base / 3,000 quote: spot 60. The creator's lock is short so the test can wait it out.
    main = await createPool(30n, 0n, 50n * SOL, 3_000n * USDC, 20);
    const p = await fetchPool(main);
    const init = initShares(50n * SOL, 3_000n * USDC)!;
    expect(p.priceSource).to.equal(2);
    expect(BigInt(p.totalShares.toString())).to.equal(init.totalShares);
    expect(BigInt(p.protocolShares.toString())).to.equal(init.creatorShares);
    expect(BigInt(p.totalShares.toString()) - BigInt(p.protocolShares.toString()), "locked, owned by nobody").to.equal(MIN_LOCKED_SHARES);
    expect(BigInt(p.price.toString())).to.equal(spotPrice(3_000n * USDC, 50n * SOL, BASE_SCALE));
    expect(p.lpAuthority.equals(lp.publicKey)).to.equal(true);
    expect(await tokens(main)).to.deep.equal({ custodyBase: 0n, custodyQuote: 0n, reserveBase: 50n * SOL, reserveQuote: 3_000n * USDC });
    const slot = await program.account.ammSlot.fetch(main.slot, "confirmed");
    expect(slot.currentPool.equals(main.pool) && slot.currentIndex.toNumber() === 0).to.equal(true);

    // The pair and fee are taken: a second pool at the next index is refused while this one lives.
    await expectFail(() => createPool(30n, 1n, 1n * SOL, 60n * USDC, 0, main.pool), "PoolStillLive");
    // The oracle paths refuse a curve pool.
    await expectFail(
      () =>
        program.methods
          .seedLiquidity(false, new anchor.BN(1))
          .accountsPartial({ lpAuthority: lp.publicKey, pool: main.pool, reserveBase: main.reserveBase, reserveQuote: main.reserveQuote, lpToken: lpQuote })
          .signers([lp])
          .rpc(),
      "WrongPriceSource",
    );

    await settle(main, "settle_epoch (seed)");
    expect((await fetchPool(main)).flowSeeded).to.equal(true);
  });

  it("shielded swaps fill exactly as amm.ts says; later orders in the epoch pay more; nothing moves until settle, then only the net", async () => {
    const a = await newUser(main, 1_000n * USDC, 0n);
    const c = await newUser(main, 0n, 10n * SOL);
    users.push(a, c);
    await deposit(main, a, false, 500n * USDC);
    await deposit(main, c, true, 5n * SOL);
    await expectBalances(a);
    await expectBalances(c);

    const before = await tokens(main);
    const R = { priceQuote: before.reserveQuote, priceBase: before.reserveBase, feeBps: 30n, maxFlowBps: MAX_FLOW_BPS, minOut: 0n };
    let quoteIn = 0n;
    let baseIn = 0n;

    // a buys with 60 quote, then 100 more in the same epoch: the second is priced further along the curve.
    const buy1 = quoteSwap({ ...R, buyBase: true, amount: 60n * USDC, prevIn: quoteIn });
    expect(buy1.ok).to.equal(true);
    await swapAmm(main, a, true, 60n * USDC);
    a.bal.quote -= 60n * USDC;
    a.bal.base += buy1.out;
    quoteIn += 60n * USDC;
    await expectBalances(a);

    const buy2 = quoteSwap({ ...R, buyBase: true, amount: 100n * USDC, prevIn: quoteIn });
    await swapAmm(main, a, true, 100n * USDC);
    a.bal.quote -= 100n * USDC;
    a.bal.base += buy2.out;
    quoteIn += 100n * USDC;
    await expectBalances(a);
    expect(buy2.out * 60n < buy1.out * 100n, "the later buy got a worse price").to.equal(true);

    // c sells 1 base; the other direction starts from the epoch-start reserves.
    const sell = quoteSwap({ ...R, buyBase: false, amount: 1n * SOL, prevIn: baseIn });
    await swapAmm(main, c, false, 1n * SOL);
    c.bal.base -= 1n * SOL;
    c.bal.quote += sell.out;
    baseIn += 1n * SOL;
    await expectBalances(c);

    // Refusals change nothing and show only in the opening: a min_out above the fill, and an order
    // past the per-epoch cap (10% of 3,000 quote, of which 160 is used).
    const tight = quoteSwap({ ...R, buyBase: true, amount: 10n * USDC, prevIn: quoteIn });
    await swapAmm(main, a, true, 10n * USDC, tight.out + 1n, "swap_amm (below min_out)");
    await expectBalances(a, false);
    expect(quoteSwap({ ...R, buyBase: true, amount: 141n * USDC, prevIn: quoteIn }).reason).to.equal("over_flow_cap");
    await swapAmm(main, a, true, 141n * USDC, 0n, "swap_amm (over the flow cap)");
    await expectBalances(a, false);

    // Nothing has moved on chain yet.
    expect(await tokens(main)).to.deep.equal(before);

    await settleDue(main);
    const quoteNet = 160n * USDC - sell.out; // users paid in on net
    const baseNet = buy1.out + buy2.out - 1n * SOL; // users took out on net
    const after = await tokens(main);
    expect(after).to.deep.equal({
      custodyQuote: before.custodyQuote - quoteNet,
      reserveQuote: before.reserveQuote + quoteNet,
      custodyBase: before.custodyBase + baseNet,
      reserveBase: before.reserveBase - baseNet,
    });
    // The curve moved: spot is now the post-settle reserves' ratio, and k grew (fee + the pool-
    // favouring expansion).
    const p = await fetchPool(main);
    expect(BigInt(p.price.toString())).to.equal(spotPrice(after.reserveQuote, after.reserveBase, BASE_SCALE));
    expect(after.reserveQuote * after.reserveBase > before.reserveQuote * before.reserveBase, "k grew").to.equal(true);
  });

  it("two-sided liquidity: add takes only what the mint needs at the reserve ratio; remove pays both assets pro rata", async () => {
    const [a] = users;
    const t = await tokens(main);
    const S = BigInt((await fetchPool(main)).totalShares.toString());
    const terms = { reserveQuote: t.reserveQuote, reserveBase: t.reserveBase, totalShares: S };
    // a offers 100 quote and all its base; the quote side binds.
    const add = lpAdd(100n * USDC, a.bal.base, terms);
    expect(add.ok).to.equal(true);
    await provideAmm(main, a, true, 100n * USDC, a.bal.base, 0n);
    a.bal.quote -= add.usedQuote;
    a.bal.base -= add.usedBase;
    a.bal.shares += add.minted;
    await expectBalances(a);
    await settleDue(main);
    expect(BigInt((await fetchPool(main)).totalShares.toString())).to.equal(S + add.minted);

    const t2 = await tokens(main);
    const terms2 = { reserveQuote: t2.reserveQuote, reserveBase: t2.reserveBase, totalShares: S + add.minted };
    const half = add.minted / 2n;
    const out = lpRemove(half, terms2);
    await provideAmm(main, a, false, 0n, 0n, half);
    a.bal.shares -= half;
    a.bal.quote += out.quote;
    a.bal.base += out.base;
    await expectBalances(a);
    // More shares than the ledger holds: refused.
    await provideAmm(main, a, false, 0n, 0n, a.bal.shares + 1n);
    await expectBalances(a, false);
    await settleDue(main);
  });

  it("a ranged pool prices from its virtual reserves, refuses a buy past its real base, and stays inside its range", async () => {
    // Phase B: 50 base / 3,000 quote in a 59–61 range, on a pair of its own (the main pair's fee tiers are taken).
    const LO = 59_000_000n;
    const HI = 61_000_000n;
    const pair = await newPair();
    await expectFail(() => createPool(30n, 0n, 50n * SOL, 3_000n * USDC, 0, null, [HI, LO], pair), "BadParams");
    await expectFail(() => createPool(30n, 0n, 50n * SOL, 3_000n * USDC, 0, null, [LO, LO + LO / 200n], pair), "BadParams");
    const ranged = await createPool(30n, 0n, 50n * SOL, 3_000n * USDC, 0, null, [LO, HI], pair);
    const pricing0 = pricingReserves(50n * SOL, 3_000n * USDC, LO, HI, BASE_SCALE)!;
    const p0 = await fetchPool(ranged);
    const init = initShares(50n * SOL, 3_000n * USDC, pricing0)!;
    expect(BigInt(p0.totalShares.toString())).to.equal(init.totalShares);
    expect(BigInt(p0.price.toString())).to.equal(curveSpotPrice(50n * SOL, 3_000n * USDC, LO, HI, BASE_SCALE));
    await settle(ranged, "settle_epoch (seed, ranged)");

    const u = await newUser(ranged, 5_000n * USDC, 0n);
    await deposit(ranged, u, false, 4_000n * USDC);
    await expectBalances(u);

    // 60 quote buys about 2% more base than at full range: the fill is amm.ts's on the pricing reserves.
    const R = { ...pricing0, feeBps: 30n, maxFlowBps: MAX_FLOW_BPS, minOut: 0n };
    const buy = quoteSwap({ ...R, buyBase: true, amount: 60n * USDC, prevIn: 0n });
    expect(buy.out).to.equal(996_972_311n);
    await swapAmm(ranged, u, true, 60n * USDC, 0n, "swap_amm (ranged)");
    u.bal.quote -= 60n * USDC;
    u.bal.base += buy.out;
    await expectBalances(u);

    // 3,100 more is far under the flow cap (10% of the pricing reserve) but would take more base
    // than the pool really holds, past the range's top: refused, nothing changes.
    const past = quoteSwap({ ...R, buyBase: true, amount: 3_100n * USDC, prevIn: 60n * USDC });
    expect(past.ok, "the curve alone would fill it").to.equal(true);
    expect(past.out + buy.out > 50n * SOL).to.equal(true);
    await swapAmm(ranged, u, true, 3_100n * USDC, 0n, "swap_amm (past the range)");
    await expectBalances(u, false);

    await settleDue(ranged);
    const t = await tokens(ranged);
    expect([t.reserveBase, t.reserveQuote]).to.deep.equal([50n * SOL - buy.out, 3_060n * USDC]);
    const price = BigInt((await fetchPool(ranged)).price.toString());
    expect(price).to.equal(curveSpotPrice(t.reserveBase, t.reserveQuote, LO, HI, BASE_SCALE));
    expect(price > BigInt(p0.price.toString()) && price <= HI, "moved up, inside the range").to.equal(true);
  });

  it("the creator's liquidity stays locked until lock_until, then comes out pro rata, never the locked shares", async () => {
    const p0 = await fetchPool(main);
    const creator = BigInt(p0.protocolShares.toString());
    const lockUntil = (await program.account.ammConfig.fetch(main.config, "confirmed")).lockUntil.toNumber();
    if (Math.floor(Date.now() / 1000) < lockUntil - 2) await expectFail(() => removeCreator(main, 1_000n), "Locked");
    while (Math.floor(Date.now() / 1000) <= lockUntil + 1) await sleep(1_000);

    await expectFail(() => removeCreator(main, creator + 1n), "NotEnoughShares");
    const t = await tokens(main);
    const S = BigInt(p0.totalShares.toString());
    const take = creator / 4n;
    const expected = lpRemove(take, { reserveQuote: t.reserveQuote, reserveBase: t.reserveBase, totalShares: S });
    const [q0, b0] = [await amount(lpQuote), await amount(lpBase)];
    await removeCreator(main, take);
    expect([(await amount(lpQuote)) - q0, (await amount(lpBase)) - b0]).to.deep.equal([expected.quote, expected.base]);
    const p1 = await fetchPool(main);
    expect(BigInt(p1.protocolShares.toString())).to.equal(creator - take);
    expect(BigInt(p1.totalShares.toString())).to.equal(S - take);
  });

  it("a pool emptied down to its locked shares can be replaced at the same fee; the old one keeps its own address", async () => {
    // A second tier with no lock, so the creator can empty it right away.
    const small = await createPool(100n, 0n, 1n * SOL, 60n * USDC, 0);
    const creator = BigInt((await fetchPool(small)).protocolShares.toString());
    await expectFail(() => createPool(100n, 1n, 1n * SOL, 60n * USDC, 0, small.pool), "PoolStillLive");
    await removeCreator(small, creator);
    expect(BigInt((await fetchPool(small)).totalShares.toString())).to.equal(MIN_LOCKED_SHARES);
    // The index must be the next one, and the slot's live pool must be named.
    await expectFail(() => createPool(100n, 2n, 1n * SOL, 60n * USDC, 0, small.pool), "BadPoolIndex");
    const next = await createPool(100n, 1n, 1n * SOL, 60n * USDC, 0, small.pool);
    const slot = await program.account.ammSlot.fetch(next.slot, "confirmed");
    expect(slot.currentPool.equals(next.pool) && slot.currentIndex.toNumber() === 1).to.equal(true);
    expect(next.pool.equals(small.pool)).to.equal(false);
  });

  it("exit mode does not end the creator's lock early; users still exit; a pool in exit mode can be replaced", async () => {
    // A pool with a day-long lock, and a user with a balance in it.
    const locked = await createPool(5n, 0n, 10n * SOL, 600n * USDC, 86_400);
    await settle(locked, "settle_epoch (seed)");
    const u = await newUser(locked, 100n * USDC, 0n);
    await deposit(locked, u, false, 50n * USDC);
    await expectBalances(u);

    // The attack the lock must survive: a request that never completes (here the cluster stops),
    // then a quiet stall period, then anyone switches the pool to exit mode.
    execSync(`docker stop ${CLUSTER_NODES.join(" ")}`, { stdio: "ignore" });
    try {
      await queueWithdraw(locked, u, false, 10n * USDC, new anchor.BN(randomBytes(8), "hex"));
      await waitSlots(STALL_SLOTS + 2);
      await program.methods.enterExitMode().accounts({ caller: lp.publicKey, pool: locked.pool, ledger: u.ledger, perpLedger: null }).signers([lp]).rpc({ commitment: "confirmed" });
      await waitSlots(LP_EXIT_DELAY_SLOTS + 1);

      // Past the exit delay, the creator is still refused: the lock holds in exit mode.
      const creator = BigInt((await fetchPool(locked)).protocolShares.toString());
      await expectFail(() => removeCreator(locked, creator), "Locked");

      // Users exit from their opening as always.
      const o = await opening(u);
      const q0 = await amount(u.quote);
      await program.methods
        .exitWithdraw(new anchor.BN(o.quote.toString()), new anchor.BN(o.base.toString()), new anchor.BN(o.shares.toString()), new anchor.BN(o.salt.toString()))
        .accountsPartial({ owner: u.kp.publicKey, pool: locked.pool, ledger: u.ledger, custodyBase: locked.custodyBase, custodyQuote: locked.custodyQuote, reserveBase: locked.reserveBase, reserveQuote: locked.reserveQuote, ownerBase: u.base, ownerQuote: u.quote })
        .signers([u.kp])
        .rpc({ commitment: "confirmed" });
      expect((await amount(u.quote)) - q0).to.equal(50n * USDC);

      // The fee tier isn't blocked: a pool in exit mode can be replaced.
      const next = await createPool(5n, 1n, 1n * SOL, 60n * USDC, 0, locked.pool);
      expect((await program.account.ammSlot.fetch(next.slot, "confirmed")).currentPool.equals(next.pool)).to.equal(true);
    } finally {
      execSync(`docker start ${CLUSTER_NODES.join(" ")}`, { stdio: "ignore" });
    }
  });

  // ---- helpers ----

  async function initCompDef(circuit: Circuit) {
    const offset = getCompDefAccOffset(circuit);
    const compDefPDA = PublicKey.findProgramAddressSync([getArciumAccountBaseSeed("ComputationDefinitionAccount"), program.programId.toBuffer(), offset], getArciumProgramId())[0];
    const mxeAccount = getMXEAccAddress(program.programId);
    const mxeAcc = await arciumProgram.account.mxeAccount.fetch(mxeAccount);
    const lutAddress = getLookupTableAddress(program.programId, mxeAcc.lutOffsetSlot);
    if (!(await conn.getAccountInfo(compDefPDA, "confirmed"))) {
      const method = {
        deposit_v2: () => program.methods.initDepositCompDef(),
        settle_epoch_v2: () => program.methods.initSettleEpochCompDef(),
        withdraw_v2: () => program.methods.initWithdrawCompDef(),
        swap_amm_v4: () => program.methods.initSwapAmmCompDef(),
        provide_amm_v4: () => program.methods.initProvideAmmCompDef(),
      }[circuit];
      await method().accounts({ compDefAccount: compDefPDA, payer: lp.publicKey, mxeAccount, addressLookupTable: lutAddress }).signers([lp]).rpc({ commitment: "confirmed" });
    }
    await uploadCircuit(provider, circuit, program.programId, fs.readFileSync(`build/${circuit}.arcis`), false, undefined, { commitment: "confirmed" });
  }

  async function mxeKey(): Promise<Uint8Array> {
    for (let i = 0; i < 40; i++) {
      try {
        const k = await getMXEPublicKey(provider, program.programId);
        if (k) return k;
      } catch {}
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

function commitment(quote: bigint, base: bigint, shares: bigint, salt: bigint): Buffer {
  const msg = Buffer.alloc(40);
  msg.writeBigUInt64LE(quote, 0);
  msg.writeBigUInt64LE(base, 8);
  msg.writeBigUInt64LE(shares, 16);
  msg.writeBigUInt64LE(salt & ((1n << 64n) - 1n), 24);
  msg.writeBigUInt64LE(salt >> 64n, 32);
  return Buffer.from(sha3_256(msg));
}

async function expectFail(fn: () => Promise<unknown>, code: string) {
  try {
    await fn();
  } catch (e) {
    if (!String(e).includes(code) && !((e as { logs?: string[] }).logs ?? []).join("\n").includes(code)) {
      const logs = (e as { logs?: string[] }).logs ?? [];
      throw new Error(`expected ${code}, got: ${String(e)}\n${logs.join("\n")}`);
    }
    return;
  }
  throw new Error(`expected ${code}`);
}
