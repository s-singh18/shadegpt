// shade_pool on Arcium (M1: SPL custody, settle moves real tokens, protocol liquidity, delegate
// caps, escape hatch; M2: Pyth pricing). Plan: docs/handoff-confidential-swap-pool.md.
//
// Localnet (ARCIUM_CLUSTER_OFFSET=0, the `localnet` feature build): the main pool is priced by the
// set_price stub and the escape-hatch test stops the cluster's Docker nodes.
// Devnet (ARCIUM_CLUSTER_OFFSET=456, the default build): the main pool prices from the live Pyth
// SOL/USD account with the confidence and skew terms off, so ask/bid are still exactly the fee
// either side of the pool's price; amounts shrink 100x; the escape hatch is skipped; the LP takes
// its liquidity back at the end; every computation's rent is claimed and every throwaway account
// is closed and swept to REFUND_TO. See solana/pool/README.md for both commands.
import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { PublicKey, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount, createAccount, burn, closeAccount } from "@solana/spl-token";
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

/** Offset 0 is the Arcium localnet; anything else (456) is devnet. */
const LOCALNET = (process.env.ARCIUM_CLUSTER_OFFSET ?? "0") === "0";
/** Where throwaway accounts' SOL and token-account rent go when the run ends (the user's devnet wallet). */
const REFUND_TO = new PublicKey(process.env.POOL_REFUND_TO ?? "2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4");
/** Devnet runs move 1/100 of the localnet amounts: the test mints its own tokens, but the pool stays small. */
const D = LOCALNET ? 1n : 100n;
const sc = (n: bigint) => n / D;
/** The most MPC steps any one throwaway payer queues (user a: 2 deposits, 3 swaps, 2 withdrawals). */
const MAX_STEPS_PER_USER = 8;
/** Room for the largest computation account plus Arcium's per-step fee (10k lamports + ACU). */
const COMPUTATION_BYTES = 1_024;
const STEP_FEE_LAMPORTS = 20_000;
/** The devnet pool's price limit. Production pools should use 5-15 s (README, pre-devnet audit). */
const DEVNET_MAX_PRICE_AGE_SECS = 30;

const CIRCUITS = ["deposit", "swap", "settle_epoch", "withdraw"] as const;
const BASE_DECIMALS = 9; // test "SOL"
const QUOTE_DECIMALS = 6; // test "USDC"
const BASE_SCALE = 1_000_000_000n; // 10^BASE_DECIMALS
const PRICE_SOURCE_STUB = 0;
const PRICE_SOURCE_PYTH_PULL = 1;
/// Pyth's SOL/USD feed id, and a real PriceUpdateV2 for it loaded into the localnet validator from
/// tests/fixtures/pyth_sol_usd.json (dumped from devnet 2026-12-23).
const PYTH_SOL_USD_FEED = Buffer.from("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", "hex");
const PYTH_SOL_USD_ACCOUNT = new PublicKey("HB9yUZ6mchjhWLU7EYxYNPH2Yox4uiJuSYN2KxtZ5i9T");
const PRICE = 150_000_000n; // the localnet stub price: 150 quote per base, in quote base units
const FEE_BPS = 20n;
const EPOCH_SLOTS = 5;
const STALL_SLOTS = 40;
const LP_EXIT_DELAY_SLOTS = 40; // the program requires >= STALL_SLOTS
const CLUSTER_NODES = ["artifacts-arx-node-0-1", "artifacts-arx-node-1-1"];

/** The pool's price for the swaps being checked: the stub price on localnet, and on devnet whatever
 *  the last refresh read from Pyth (`freshPrice`). Expectations are computed right after each swap
 *  with no refresh in between. */
let px = PRICE;
const ask = () => (px * (10_000n + FEE_BPS) + 9_999n) / 10_000n; // rounds up
const bid = () => (px * (10_000n - FEE_BPS)) / 10_000n; // rounds down
const buyOut = (quoteIn: bigint) => (quoteIn * BASE_SCALE) / ask();
const sellOut = (baseIn: bigint) => (baseIn * bid()) / BASE_SCALE;

interface Party {
  kp: Keypair;
  sk: Uint8Array;
  pk: Uint8Array;
  cipher: RescueCipher;
}
interface User extends Party {
  ledger: PublicKey;
  base: PublicKey; // the user's token accounts
  quote: PublicKey;
  /** What the user expects the ledger to hold, tracked by the test alongside the circuit. */
  bal: { quote: bigint; base: bigint };
}

interface Step {
  step: string;
  seconds: number;
  queueCu?: number;
  callbackCu?: number;
}
const steps: Step[] = [];

describe(`shade_pool (${LOCALNET ? "localnet" : "devnet"})`, () => {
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
  const clusterAccount = getClusterAccAddress(clusterOffset);
  const lp = readKpJson(`${os.homedir()}/.config/solana/id.json`); // lp_authority and price_authority
  let mxePublicKey: Uint8Array;
  let baseMint: PublicKey;
  let quoteMint: PublicKey;
  let pool: PublicKey;
  let custodyBase: PublicKey, custodyQuote: PublicKey, reserveBase: PublicKey, reserveQuote: PublicKey;
  let lpBase: PublicKey, lpQuote: PublicKey;
  const users: User[] = [];
  let agent: Party;
  /** Every computation this run queued, with its payer: the rent is claimed back at the end. */
  const queued = new Map<string, { offset: anchor.BN; payer: Keypair }>();
  const track = (offset: anchor.BN, payer: Keypair) => queued.set(offset.toString(), { offset, payer });
  /** Throwaway signers and their token accounts, closed and swept to REFUND_TO at the end. */
  const throwaways: Keypair[] = [];
  const tokenAccounts: { account: PublicKey; mint: PublicKey; owner: Keypair }[] = [];

  const arciumAccounts = (circuit: string, offset: anchor.BN) => ({
    computationAccount: getComputationAccAddress(clusterOffset, offset),
    clusterAccount,
    mxeAccount: getMXEAccAddress(program.programId),
    mempoolAccount: getMempoolAccAddress(clusterOffset),
    executingPool: getExecutingPoolAccAddress(clusterOffset),
    compDefAccount: getCompDefAccAddress(program.programId, Buffer.from(getCompDefAccOffset(circuit)).readUInt32LE()),
  });

  const amount = async (acc: PublicKey) => (await getAccount(conn, acc, "confirmed")).amount;
  const poolTokens = async () => ({
    custodyBase: await amount(custodyBase),
    custodyQuote: await amount(custodyQuote),
    reserveBase: await amount(reserveBase),
    reserveQuote: await amount(reserveQuote),
  });

  async function mpcStep(label: string, payer: Keypair, queue: (offset: anchor.BN) => Promise<string>): Promise<void> {
    const t0 = Date.now();
    const offset = new anchor.BN(randomBytes(8), "hex");
    track(offset, payer);
    const queueSig = await queue(offset);
    const callbackSig = await awaitComputationFinalization(provider, offset, program.programId, "confirmed");
    const seconds = (Date.now() - t0) / 1000;
    steps.push({ step: label, seconds, queueCu: await cuOf(queueSig), callbackCu: await cuOf(callbackSig) });
    console.log(`  ⏱ ${label}: ${seconds.toFixed(2)} s`);
  }

  function party(): Party {
    const kp = Keypair.generate();
    const sk = x25519.utils.randomSecretKey();
    const pk = x25519.getPublicKey(sk);
    return { kp, sk, pk, cipher: new RescueCipher(x25519.getSharedSecret(sk, mxePublicKey)) };
  }

  async function fund(to: Keypair, lamports: number) {
    throwaways.push(to);
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: lp.publicKey, toPubkey: to.publicKey, lamports }));
    await sendAndConfirmTransaction(conn, tx, [lp], { commitment: "confirmed" });
  }
  const rent = (bytes: number) => conn.getMinimumBalanceForRentExemption(bytes, "confirmed");
  /** Only what a throwaway payer's own steps lock (on localnet too, so this path is tested for free):
   *  its ledger's rent, plus MAX_STEPS_PER_USER computation accounts and their Arcium fees, plus a
   *  little for transaction fees, on top of the rent-exempt minimum a funded system account must
   *  keep. The rest comes back in `giveBack`. */
  async function fundPayer(kp: Keypair) {
    const ledgerRent = await rent(8 + (program.account.ledger as unknown as { size: number }).size);
    await fund(kp, (await rent(0)) + ledgerRent + MAX_STEPS_PER_USER * ((await rent(COMPUTATION_BYTES)) + STEP_FEE_LAMPORTS) + 100_000);
  }
  /** A signer that only pays transaction fees. */
  const fundFees = async (kp: Keypair) => fund(kp, (await rent(0)) + 100_000);

  async function newUser(quote: bigint, base: bigint): Promise<User> {
    const p = party();
    await fundPayer(p.kp);
    const baseAcc = (await getOrCreateAssociatedTokenAccount(conn, lp, baseMint, p.kp.publicKey, false, "confirmed")).address;
    const quoteAcc = (await getOrCreateAssociatedTokenAccount(conn, lp, quoteMint, p.kp.publicKey, false, "confirmed")).address;
    tokenAccounts.push({ account: baseAcc, mint: baseMint, owner: p.kp }, { account: quoteAcc, mint: quoteMint, owner: p.kp });
    if (base) await mintTo(conn, lp, baseMint, baseAcc, lp, base, [], { commitment: "confirmed" });
    if (quote) await mintTo(conn, lp, quoteMint, quoteAcc, lp, quote, [], { commitment: "confirmed" });
    const [ledger] = PublicKey.findProgramAddressSync([Buffer.from("ledger"), pool.toBuffer(), p.kp.publicKey.toBuffer()], program.programId);
    await program.methods.initLedger(Array.from(p.pk)).accounts({ owner: p.kp.publicKey, pool }).signers([p.kp]).rpc({ commitment: "confirmed" });
    return { ...p, ledger, base: baseAcc, quote: quoteAcc, bal: { quote: 0n, base: 0n } };
  }

  /** Decrypt the owner's (or, with `as`, the agent's) copy of the opening, offline. */
  async function opening(u: User, as: "owner" | "agent" = "owner", cipher?: RescueCipher) {
    const l = await program.account.ledger.fetch(u.ledger, "confirmed");
    const n = BigInt((as === "owner" ? l.openingNonce : l.agentOpeningNonce).toString());
    const nonce = Buffer.alloc(16);
    nonce.writeBigUInt64LE(n & ((1n << 64n) - 1n), 0);
    nonce.writeBigUInt64LE(n >> 64n, 8);
    const cts = (as === "owner" ? l.opening : l.agentOpening).map((c: number[]) => Uint8Array.from(c));
    const [quote, base, salt, ok] = (cipher ?? u.cipher).decrypt(cts, nonce);
    return { quote, base, salt, ok: ok === 1n, commitment: Buffer.from(l.commitment), ledger: l };
  }

  function commitment(quote: bigint, base: bigint, salt: bigint): Buffer {
    const msg = Buffer.alloc(32);
    msg.writeBigUInt64LE(quote, 0);
    msg.writeBigUInt64LE(base, 8);
    msg.writeBigUInt64LE(salt & ((1n << 64n) - 1n), 16);
    msg.writeBigUInt64LE(salt >> 64n, 24);
    return Buffer.from(sha3_256(msg));
  }

  /** Both copies of the opening agree with what the test tracked, and the commitment opens. */
  async function expectBalances(u: User, ok = true, agentCipher?: RescueCipher) {
    const o = await opening(u);
    expect([o.quote, o.base, o.ok]).to.deep.equal([u.bal.quote, u.bal.base, ok]);
    expect(o.commitment.equals(commitment(o.quote, o.base, o.salt))).to.equal(true);
    const a = await opening(u, "agent", agentCipher);
    expect([a.quote, a.base, a.salt, a.ok]).to.deep.equal([o.quote, o.base, o.salt, o.ok]);
    return o;
  }

  const deposit = (u: User, isBase: boolean, n: bigint) =>
    mpcStep(`deposit ${isBase ? "base" : "quote"}`, u.kp, (offset) =>
      program.methods
        .deposit(offset, isBase, new anchor.BN(n.toString()))
        .accountsPartial({ payer: u.kp.publicKey, pool, ledger: u.ledger, source: isBase ? u.base : u.quote, custody: isBase ? custodyBase : custodyQuote, ...arciumAccounts("deposit", offset) })
        .signers([u.kp])
        .rpc({ skipPreflight: true, commitment: "confirmed" }),
    ).then(() => {
      if (isBase) u.bal.base += n;
      else u.bal.quote += n;
    });

  /** Queue an order for `u`'s ledger, signed by `signer` (the owner by default, or the agent). */
  /** `skipPreflight` is only for calls expected to succeed: a refusal needs preflight for its logs. */
  /** On devnet the price is refreshed from Pyth first (`swap` refuses a stale price), unless the
   *  caller already did so for a batch (`refresh = false`). */
  const queueSwap = async (u: User, buyBase: boolean, n: bigint, offset: anchor.BN, signer: Party = u, skipPreflight = true, refresh = true) => {
    if (refresh) await freshPrice();
    const nonce = randomBytes(16);
    const cts = signer.cipher.encrypt([buyBase ? 1n : 0n, n], nonce);
    return program.methods
      .swap(offset, Array.from(signer.pk), new anchor.BN(deserializeLE(nonce).toString()), cts.map((c) => Array.from(c)))
      .accountsPartial({ payer: signer.kp.publicKey, pool, ledger: u.ledger, reserveBase, reserveQuote, ...arciumAccounts("swap", offset) })
      .signers([signer.kp])
      .rpc({ skipPreflight, commitment: "confirmed" });
  };
  const swap = (u: User, buyBase: boolean, n: bigint, signer: Party = u, label = "swap") =>
    mpcStep(label, signer.kp, (o) => queueSwap(u, buyBase, n, o, signer));
  /** Apply a swap the circuit should accept to the tracked balance. */
  const filled = (u: User, buyBase: boolean, n: bigint) => {
    if (buyBase) {
      u.bal.quote -= n;
      u.bal.base += buyOut(n);
    } else {
      u.bal.base -= n;
      u.bal.quote += sellOut(n);
    }
  };

  const queueWithdraw = (u: User, isBase: boolean, n: bigint, offset: anchor.BN, destination?: PublicKey, skipPreflight = true) =>
    program.methods
      .withdraw(offset, isBase, new anchor.BN(n.toString()))
      .accountsPartial({ payer: u.kp.publicKey, pool, ledger: u.ledger, destination: destination ?? (isBase ? u.base : u.quote), ...arciumAccounts("withdraw", offset) })
      .signers([u.kp])
      .rpc({ skipPreflight, commitment: "confirmed" });

  const queueSettle = (offset: anchor.BN, skipPreflight = true) =>
    program.methods
      .settleEpoch(offset)
      .accountsPartial({ payer: lp.publicKey, pool, ...arciumAccounts("settle_epoch", offset) })
      .signers([lp])
      .rpc({ skipPreflight, commitment: "confirmed" });

  /** Wait out the epoch, settle, and return the revealed net. */
  async function settle(): Promise<{ quoteNetIn: boolean; quoteAmount: anchor.BN; baseNetIn: boolean; baseAmount: anchor.BN }> {
    // With swaps still in flight a due settle only closes the epoch and queues
    // nothing, so wait for every swap callback first.
    while ((await program.account.pool.fetch(pool, "confirmed")).swapsPending > 0) await sleep(400);
    const p = await program.account.pool.fetch(pool, "confirmed");
    while ((await conn.getSlot("confirmed")) < Number(p.epochStartSlot) + EPOCH_SLOTS) await sleep(400);
    const settled = awaitEvent(program, "epochSettled");
    await mpcStep("settle_epoch", lp, queueSettle);
    return settled;
  }

  const liquidity = (add: boolean, isBase: boolean, n: bigint) =>
    (add ? program.methods.seedLiquidity(isBase, new anchor.BN(n.toString())) : program.methods.removeLiquidity(isBase, new anchor.BN(n.toString())))
      .accounts({ lpAuthority: lp.publicKey, pool, reserve: isBase ? reserveBase : reserveQuote, lpToken: isBase ? lpBase : lpQuote })
      .signers([lp])
      .rpc({ commitment: "confirmed" });

  /** Devnet: pull the live Pyth price into the pool and use it for the next expectations. Localnet:
   *  the stub price was set once and never changes. */
  async function freshPrice() {
    if (LOCALNET) return;
    await program.methods
      .refreshPrice()
      .accountsPartial({ pool, priceUpdate: PYTH_SOL_USD_ACCOUNT, reserveBase, reserveQuote })
      .rpc({ commitment: "confirmed" });
    px = BigInt((await program.account.pool.fetch(pool, "confirmed")).price.toString());
  }

  after(async () => {
    if (LOCALNET) {
      try {
        execSync(`docker start ${CLUSTER_NODES.join(" ")}`, { stdio: "ignore" });
      } catch {}
    }
    await giveBack();
    console.log("\n=== shade_pool measurements ===");
    console.table(steps.map((s) => ({ step: s.step, seconds: s.seconds.toFixed(2), queueCu: s.queueCu ?? "", callbackCu: s.callbackCu ?? "" })));
    fs.writeFileSync("pool-measurements.json", JSON.stringify(steps, null, 2));
  });

  it("sets up circuits, test mints, the pool, its liquidity and the first epoch", async () => {
    for (const c of CIRCUITS) {
      const t0 = Date.now();
      const source = await initCompDef(c);
      console.log(`  comp def ${c}: ${((Date.now() - t0) / 1000).toFixed(1)} s, circuit source ${source}`);
    }
    // On devnet the cluster runs keygen after `arcium deploy` inits the MXE, which can take minutes.
    mxePublicKey = await getMXEPublicKeyWithRetry(provider, program.programId, LOCALNET ? 40 : 300, LOCALNET ? 500 : 1000);
    baseMint = await createMint(conn, lp, lp.publicKey, null, BASE_DECIMALS, undefined, { commitment: "confirmed" });
    quoteMint = await createMint(conn, lp, lp.publicKey, null, QUOTE_DECIMALS, undefined, { commitment: "confirmed" });
    [pool] = PublicKey.findProgramAddressSync([Buffer.from("pool"), baseMint.toBuffer(), quoteMint.toBuffer()], program.programId);
    const pda = (seed: string, mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from(seed), pool.toBuffer(), mint.toBuffer()], program.programId)[0];
    [custodyBase, custodyQuote, reserveBase, reserveQuote] = [pda("custody", baseMint), pda("custody", quoteMint), pda("reserve", baseMint), pda("reserve", quoteMint)];

    await program.methods
      .initPool({
        feeBps: Number(FEE_BPS),
        epochSlots: new anchor.BN(EPOCH_SLOTS),
        minOrders: 0,
        stallSlots: new anchor.BN(STALL_SLOTS),
        lpExitDelaySlots: new anchor.BN(LP_EXIT_DELAY_SLOTS),
        maxPriceAgeSecs: new anchor.BN(LOCALNET ? 100_000 : DEVNET_MAX_PRICE_AGE_SECS),
        // With the confidence and skew terms off, ask/bid are exactly the flat fee either side of
        // the pool's price, so every assertion below holds for any price. Localnet prices from the
        // stub; a devnet build refuses the stub (StubPriceNotAllowed), so there the price is live
        // Pyth SOL/USD, refreshed before each swap. The spread terms are covered separately (see
        // "prices from Pyth" below and the Rust unit tests in programs/shade_pool/src/lib.rs).
        priceSource: LOCALNET ? PRICE_SOURCE_STUB : PRICE_SOURCE_PYTH_PULL,
        expectedFeedId: LOCALNET ? Array(32).fill(0) : Array.from(PYTH_SOL_USD_FEED),
        maxConfBps: LOCALNET ? 0 : 200,
        kConfBps: 0,
        kSkewBps: 0,
        targetBaseBps: 5_000,
        maxSpreadBps: Number(FEE_BPS),
      })
      .accounts({ payer: lp.publicKey, baseMint, quoteMint })
      .signers([lp])
      .rpc({ commitment: "confirmed" });
    const p = await program.account.pool.fetch(pool);
    expect(p.custodyBase.equals(custodyBase) && p.reserveQuote.equals(reserveQuote)).to.equal(true);
    expect(p.lpAuthority.equals(lp.publicKey)).to.equal(true);

    // The LP (the user, on devnet) seeds both sides of the reserve: 10 base and 3,000 quote on
    // localnet, 0.1 and 30 on devnet.
    lpBase = (await getOrCreateAssociatedTokenAccount(conn, lp, baseMint, lp.publicKey, false, "confirmed")).address;
    lpQuote = (await getOrCreateAssociatedTokenAccount(conn, lp, quoteMint, lp.publicKey, false, "confirmed")).address;
    tokenAccounts.push({ account: lpBase, mint: baseMint, owner: lp }, { account: lpQuote, mint: quoteMint, owner: lp });
    await mintTo(conn, lp, baseMint, lpBase, lp, sc(100n * BASE_SCALE), [], { commitment: "confirmed" });
    await mintTo(conn, lp, quoteMint, lpQuote, lp, sc(100_000_000_000n), [], { commitment: "confirmed" });
    await liquidity(true, true, sc(10n * BASE_SCALE));
    await liquidity(true, false, sc(3_000_000_000n));
    // A stranger can't touch the reserve.
    const stranger = Keypair.generate();
    await fundFees(stranger);
    await expectFail(
      () => program.methods.removeLiquidity(false, new anchor.BN(1)).accounts({ lpAuthority: stranger.publicKey, pool, reserve: reserveQuote, lpToken: lpQuote }).signers([stranger]).rpc(),
      "NotAuthorized",
    );
    if (LOCALNET) {
      // set_price exists only in the localnet build, so it isn't in a devnet build's IDL.
      await (program.methods as any).setPrice(new anchor.BN(PRICE.toString()), 0).accounts({ priceAuthority: lp.publicKey, pool }).signers([lp]).rpc({ commitment: "confirmed" });
    } else {
      await freshPrice();
      console.log(`  devnet pool priced from Pyth: ${px} quote units per base`);
    }

    await mpcStep("settle_epoch (seed)", lp, queueSettle); // makes the first encrypted zero inside MPC
    expect((await program.account.pool.fetch(pool)).flowSeeded).to.equal(true);
    // Nothing to settle: refused until an order arrives.
    await expectFail(() => queueSettle(new anchor.BN(randomBytes(8), "hex"), false), "EpochNotReady");
    expect(await poolTokens()).to.deep.equal({ custodyBase: 0n, custodyQuote: 0n, reserveBase: sc(10n * BASE_SCALE), reserveQuote: sc(3_000_000_000n) });
  });

  it("deposits move tokens into custody and credit both openings", async () => {
    for (let i = 0; i < 3; i++) users.push(await newUser(sc(2_000_000_000n), sc(20n * BASE_SCALE)));
    const [a, b, c] = users;
    await deposit(a, false, sc(1_000_000_000n)); // 1,000 quote (10 on devnet)
    await deposit(b, false, sc(1_000_000_000n));
    await deposit(c, true, sc(10n * BASE_SCALE)); // 10 base (0.1 on devnet)
    await expectBalances(a);
    await expectBalances(c);
    await deposit(a, true, sc(1n * BASE_SCALE)); // a second deposit adds to the stored ciphertext
    await expectBalances(a);
    expect(await poolTokens()).to.include({ custodyQuote: sc(2_000_000_000n), custodyBase: sc(11n * BASE_SCALE) });
  });

  it("three swaps in one epoch: no token moves until settle, which moves exactly the net; the fee lands in the reserve", async () => {
    const [a, b, c] = users;
    const before = await poolTokens();
    const orders = [
      [a, true, sc(150_000_000n)], // 150 quote → base
      [b, true, sc(300_000_000n)], // 300 quote → base
      [c, false, sc(1n * BASE_SCALE)], // 1 base → quote
    ] as const;
    await freshPrice(); // one price for the whole batch
    const t0 = Date.now();
    const offsets = orders.map(() => new anchor.BN(randomBytes(8), "hex"));
    orders.forEach(([u], i) => track(offsets[i], u.kp));
    const sigs = await Promise.all(orders.map(([u, buy, n], i) => queueSwap(u, buy, n, offsets[i], u, true, false)));
    await Promise.all(offsets.map((o) => awaitComputationFinalization(provider, o, program.programId, "confirmed")));
    steps.push({ step: "3 swaps queued concurrently (wall clock)", seconds: (Date.now() - t0) / 1000 });
    for (const [u, buy, n] of orders) filled(u, buy, n);
    for (const u of users) await expectBalances(u);

    // What an outside observer sees before settle: no token account moved, and neither the order's
    // amount nor the fill appears in any swap transaction or ledger account.
    expect(await poolTokens()).to.deep.equal(before);
    const leaks = orders.flatMap(([u, buy, n]) => [le64(n), le64(buy ? buyOut(n) : sellOut(n))]);
    for (const sig of sigs) {
      const raw = await rawTx(sig);
      for (const needle of leaks) expect(raw.includes(needle), `order bytes in ${sig}`).to.equal(false);
    }
    for (const u of users) {
      const data = (await conn.getAccountInfo(u.ledger, "confirmed"))!.data;
      for (const needle of leaks) expect(data.includes(needle), "order bytes in a ledger").to.equal(false);
    }

    // Withdrawing before the epoch settles is refused (custody may not hold the fill yet), and so
    // is removing liquidity.
    await expectFail(() => queueWithdraw(a, true, 1n, new anchor.BN(randomBytes(8), "hex"), undefined, false), "Unsettled");
    await expectFail(() => liquidity(false, false, 1n), "EpochOpen");

    const e = await settle();
    const [[, , qa], [, , qb], [, , bc]] = orders;
    const quoteNet = qa + qb - sellOut(bc); // users paid in
    const baseNet = buyOut(qa) + buyOut(qb) - bc; // users took out
    console.log("  epoch net:", JSON.stringify({ quoteNetIn: e.quoteNetIn, quote: e.quoteAmount.toString(), baseNetIn: e.baseNetIn, base: e.baseAmount.toString() }));
    expect([e.quoteNetIn, e.quoteAmount.toString(), e.baseNetIn, e.baseAmount.toString()]).to.deep.equal([true, quoteNet.toString(), false, baseNet.toString()]);
    const after = await poolTokens();
    expect(after).to.deep.equal({
      custodyQuote: before.custodyQuote - quoteNet,
      reserveQuote: before.reserveQuote + quoteNet,
      custodyBase: before.custodyBase + baseNet,
      reserveBase: before.reserveBase - baseNet,
    });
    // The pool's inventory, valued at the mid price, grew: that is the fee (plus rounding).
    const value = (q: bigint, s: bigint) => q + (s * px) / BASE_SCALE;
    const gain = value(after.reserveQuote, after.reserveBase) - value(before.reserveQuote, before.reserveBase);
    console.log(`  reserve value gained at mid: ${gain} quote units (fee ${FEE_BPS} bps on ~600 quote of flow)`);
    expect(gain > 0n).to.equal(true);
    // Users' custody covers every user's balance.
    const owed = users.reduce((s, u) => ({ quote: s.quote + u.bal.quote, base: s.base + u.bal.base }), { quote: 0n, base: 0n });
    expect(after.custodyQuote >= owed.quote && after.custodyBase >= owed.base).to.equal(true);
  });

  it("an epoch whose orders net to zero moves no tokens", async () => {
    const [a, , c] = users;
    // Opposite orders sized so quote nets out exactly: c sells x base for sellOut(x) quote, and a
    // pays that same quote in. (Base nets to buyOut(q) − x ≠ 0 because of the fee, so only the quote
    // side is checked.)
    const x = sc(1n * BASE_SCALE);
    // On devnet a's swap may run at a newer price than c's. The quote side still nets to zero:
    // c is paid sellOut(x) at c's price and a pays in exactly that amount.
    const before = await poolTokens();
    await swap(c, false, x);
    const q = sellOut(x);
    filled(c, false, x);
    await swap(a, true, q);
    filled(a, true, q);
    const e = await settle();
    expect(e.quoteAmount.toString()).to.equal("0");
    const after = await poolTokens();
    expect([after.custodyQuote, after.reserveQuote]).to.deep.equal([before.custodyQuote, before.reserveQuote]);
    for (const u of [a, c]) await expectBalances(u);
  });

  it("a swap the balance can't cover changes nothing and says so only in the openings", async () => {
    const [a] = users;
    await swap(a, true, 999_000_000_000n, a, "swap (refused: balance)");
    await expectBalances(a, false);
  });

  it("a dust order whose fill rounds to zero is refused; a zero-amount order is a no-op", async () => {
    const [a] = users;
    // On SOL/USDC (9 vs 6 decimals) bid < base_scale, so selling 5 lamports pays 0 quote units.
    // Filling it would debit the base and credit nothing.
    expect(sellOut(5n)).to.equal(0n);
    await swap(a, false, 5n, a, "swap (refused: dust)");
    await expectBalances(a, false);
    // Zero stays valid (keeper dummies): accepted, nothing changes.
    await swap(a, true, 0n, a, "swap (zero)");
    await expectBalances(a, true);
  });

  // Localnet only: it mints ~2.77e18 quote units, which only test mints allow.
  (LOCALNET ? it : it.skip)("a swap whose fill would pass u64::MAX is refused, not wrapped", async () => {
    // The smallest buy whose base_out is ≥ 2^64. Truncated to u64 it would be 0–6 base units, small
    // enough to pass the solvency check, so before the fix this filled and took ~2.77e18 quote.
    const n = ((1n << 64n) * ask() + BASE_SCALE - 1n) / BASE_SCALE;
    expect(buyOut(n) >= 1n << 64n).to.equal(true);
    const huge = await newUser(n, 0n); // not in `users`: later tests loop over those
    await deposit(huge, false, n);
    await swap(huge, true, n, huge, "swap (refused: overflow)");
    await expectBalances(huge, false);
    // Take it all back out, so custody holds only what `users` are owed again: the escape-hatch
    // test relies on custody running short and the reserve paying the rest.
    await settle();
    await mpcStep("withdraw", huge.kp, (o) => queueWithdraw(huge, false, n, o));
    huge.bal.quote -= n;
    await expectBalances(huge);
  });

  it("a swap that would draw the reserve below zero is refused", async () => {
    // A fresh user with more quote than the reserve's base can fill.
    const whale = await newUser(sc(5_000_000_000n), 0n);
    users.push(whale);
    await deposit(whale, false, sc(5_000_000_000n));
    await freshPrice();
    const reserveBaseNow = await amount(reserveBase);
    const tooMuch = (reserveBaseNow * ask()) / BASE_SCALE + sc(10_000_000n); // fills more base than the reserve holds
    await swap(whale, true, tooMuch, whale, "swap (refused: reserve)");
    await expectBalances(whale, false);
  });

  it("the delegate swaps within its caps and daily limit, can't withdraw, and a stranger can't swap", async () => {
    const [a] = users;
    agent = party();
    await fundPayer(agent.kp);
    await program.methods
      .setDelegate(agent.kp.publicKey, Array.from(agent.pk), new anchor.BN(sc(200_000_000n).toString()), new anchor.BN(sc(BASE_SCALE).toString()), 3)
      .accounts({ owner: a.kp.publicKey, ledger: a.ledger })
      .signers([a.kp])
      .rpc({ commitment: "confirmed" });
    // Under the cap: filled. The agent reads the result with its own key.
    await swap(a, true, sc(100_000_000n), agent, "swap (delegate)");
    filled(a, true, sc(100_000_000n));
    await expectBalances(a, true, agent.cipher);
    // Over the cap: refused inside the circuit, visible only in the openings.
    await swap(a, true, sc(300_000_000n), agent, "swap (delegate, over cap)");
    await expectBalances(a, false, agent.cipher);
    // The third trade today is allowed, the fourth is refused on chain.
    await swap(a, false, sc(1_000_000n), agent, "swap (delegate)");
    filled(a, false, sc(1_000_000n));
    await expectFail(() => queueSwap(a, false, sc(1_000_000n), new anchor.BN(randomBytes(8), "hex"), agent, false), "DailyLimit");
    // An order encrypted to the owner's key but signed by the agent is refused.
    await freshPrice();
    await expectFail(
      () => {
        const nonce = randomBytes(16);
        const cts = agent.cipher.encrypt([1n, 1n], nonce);
        const offset = new anchor.BN(randomBytes(8), "hex");
        return program.methods
          .swap(offset, Array.from(a.pk), new anchor.BN(deserializeLE(nonce).toString()), cts.map((c) => Array.from(c)))
          .accountsPartial({ payer: agent.kp.publicKey, pool, ledger: a.ledger, reserveBase, reserveQuote, ...arciumAccounts("swap", offset) })
          .signers([agent.kp])
          .rpc();
      },
      "WrongKey",
    );
    // A stranger can't swap on a's ledger.
    const s = party();
    await fundFees(s.kp);
    await expectFail(() => queueSwap(a, true, 1n, new anchor.BN(randomBytes(8), "hex"), s, false), "NotAuthorized");
    // The agent can't withdraw a's funds: the withdraw accounts tie the ledger to the signer.
    const offset = new anchor.BN(randomBytes(8), "hex");
    await expectFail(
      () =>
        program.methods
          .withdraw(offset, false, new anchor.BN(1))
          .accountsPartial({ payer: agent.kp.publicKey, pool, ledger: a.ledger, destination: a.quote, ...arciumAccounts("withdraw", offset) })
          .signers([agent.kp])
          .rpc(),
      "Error",
    );
    await settle();
  });

  it("withdraws to the owner's own account, refuses another destination and an over-balance amount", async () => {
    const [a] = users;
    const tokenBefore = await amount(a.quote);
    const custodyBefore = await amount(custodyQuote);
    const w = sc(50_000_000n);
    await mpcStep("withdraw", a.kp, (o) => queueWithdraw(a, false, w, o));
    a.bal.quote -= w;
    await expectBalances(a, true, agent.cipher);
    expect((await amount(a.quote)) - tokenBefore).to.equal(w);
    expect(custodyBefore - (await amount(custodyQuote))).to.equal(w);

    await mpcStep("withdraw (refused)", a.kp, (o) => queueWithdraw(a, false, 999_000_000_000n, o));
    await expectBalances(a, false, agent.cipher);
    expect((await amount(a.quote)) - tokenBefore).to.equal(w);

    // Someone else's token account: refused before anything is queued.
    const other = await createAccount(conn, lp, quoteMint, Keypair.generate().publicKey, Keypair.generate(), { commitment: "confirmed" });
    await expectFail(() => queueWithdraw(a, false, 1n, new anchor.BN(randomBytes(8), "hex"), other, false), "WrongAccount");
  });

  // Devnet only: the localnet escape-hatch test below already ends with the LP taking the reserve back.
  (LOCALNET ? it.skip : it)("the LP takes its liquidity back once the epoch is settled", async () => {
    const reserve = await poolTokens();
    await liquidity(false, false, reserve.reserveQuote);
    await liquidity(false, true, reserve.reserveBase);
    expect(await poolTokens()).to.include({ reserveQuote: 0n, reserveBase: 0n });
  });

  // Localnet only: it stops the cluster's Docker nodes.
  (LOCALNET ? it : it.skip)("escape hatch: a stalled cluster lets anyone enter exit mode; owners exit from their openings, drawing on the reserve for an unsettled epoch", async () => {
    const [a, b, c] = users;
    // An epoch that never settles: c sells 2 base. The quote c is owed still sits in the reserve.
    await swap(c, false, 2n * BASE_SCALE);
    filled(c, false, 2n * BASE_SCALE);
    await expectBalances(c);

    execSync(`docker stop ${CLUSTER_NODES.join(" ")}`, { stdio: "ignore" });
    const offset = new anchor.BN(randomBytes(8), "hex");
    track(offset, b.kp);
    await queueWithdraw(b, false, 10_000_000n, offset);
    await expectFail(() => program.methods.enterExitMode().accounts({ caller: lp.publicKey, pool, ledger: b.ledger }).signers([lp]).rpc(), "NotStalled");
    await waitSlots(STALL_SLOTS + 2);
    await program.methods.enterExitMode().accounts({ caller: c.kp.publicKey, pool, ledger: b.ledger }).signers([c.kp]).rpc({ commitment: "confirmed" });
    console.log(`  exit mode entered by an unrelated user after ${STALL_SLOTS} stalled slots`);

    const tokensBefore = await poolTokens();
    let paidQuote = 0n;
    let paidBase = 0n;
    for (const u of users) {
      const o = await opening(u);
      expect([o.quote, o.base]).to.deep.equal([u.bal.quote, u.bal.base]); // b's pending withdrawal never ran
      if (u === a) {
        await expectFail(() => exitWithdraw(u, o.quote + 1n, o.base, o.salt), "BadOpening");
      }
      const [q0, s0] = [await amount(u.quote), await amount(u.base)];
      await exitWithdraw(u, o.quote, o.base, o.salt);
      expect([(await amount(u.quote)) - q0, (await amount(u.base)) - s0]).to.deep.equal([o.quote, o.base]);
      paidQuote += o.quote;
      paidBase += o.base;
      await expectFail(() => exitWithdraw(u, o.quote, o.base, o.salt), "AlreadyExited");
    }
    const tokensAfter = await poolTokens();
    expect(tokensBefore.custodyQuote + tokensBefore.reserveQuote - (tokensAfter.custodyQuote + tokensAfter.reserveQuote)).to.equal(paidQuote);
    expect(tokensBefore.custodyBase + tokensBefore.reserveBase - (tokensAfter.custodyBase + tokensAfter.reserveBase)).to.equal(paidBase);
    expect(tokensAfter.reserveQuote < tokensBefore.reserveQuote, "the unsettled epoch's quote came from the reserve").to.equal(true);
    console.log(`  after all exits: custody quote ${tokensAfter.custodyQuote}, base ${tokensAfter.custodyBase}; reserve quote ${tokensAfter.reserveQuote}, base ${tokensAfter.reserveBase}`);

    // The LP waits out the owners' exit window, then takes the reserve back.
    await expectFail(() => liquidity(false, false, 1n), "LpExitTooEarly");
    await waitSlots(LP_EXIT_DELAY_SLOTS + 1);
    await liquidity(false, false, tokensAfter.reserveQuote);
    await liquidity(false, true, tokensAfter.reserveBase);

    // The cluster comes back and finishes b's stale withdrawal: it must change nothing.
    const bLedger = JSON.stringify(await program.account.ledger.fetch(b.ledger, "confirmed"));
    const bQuote = await amount(b.quote);
    execSync(`docker start ${CLUSTER_NODES.join(" ")}`, { stdio: "ignore" });
    await sleep(30_000);
    expect(JSON.stringify(await program.account.ledger.fetch(b.ledger, "confirmed"))).to.equal(bLedger);
    expect(await amount(b.quote)).to.equal(bQuote);
    console.log(`  after the cluster restarts (30 s): b's exited ledger and tokens are unchanged`);
  });

  it("prices from Pyth on chain: permissionless refresh, pinned feed, and every guard that stands in front of it", async () => {
    // A second pool, so the stub-priced pool the rest of the suite uses is left alone. Same mints
    // would collide with its PDA, so this one gets its own pair.
    const b2 = await createMint(conn, lp, lp.publicKey, null, BASE_DECIMALS, undefined, { commitment: "confirmed" });
    const q2 = await createMint(conn, lp, lp.publicKey, null, QUOTE_DECIMALS, undefined, { commitment: "confirmed" });
    const [pool2] = PublicKey.findProgramAddressSync([Buffer.from("pool"), b2.toBuffer(), q2.toBuffer()], program.programId);
    const pda2 = (seed: string, mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from(seed), pool2.toBuffer(), mint.toBuffer()], program.programId)[0];
    const [rb2, rq2] = [pda2("reserve", b2), pda2("reserve", q2)];

    // The fixture was published 2026-12-23 and never changes, so it ages with the wall clock: these
    // pools accept ten years of age, and one pool below accepts 60 s to show StalePrice on chain.
    const TEN_YEARS_SECS = 10 * 365 * 86_400;
    const params = (feedId: Buffer, maxConfBps: number, maxAgeSecs = TEN_YEARS_SECS) => ({
      feeBps: Number(FEE_BPS),
      epochSlots: new anchor.BN(EPOCH_SLOTS),
      minOrders: 0,
      stallSlots: new anchor.BN(STALL_SLOTS),
      lpExitDelaySlots: new anchor.BN(LP_EXIT_DELAY_SLOTS),
      maxPriceAgeSecs: new anchor.BN(maxAgeSecs),
      priceSource: PRICE_SOURCE_PYTH_PULL,
      expectedFeedId: Array.from(feedId),
      maxConfBps,
      kConfBps: 10_000,
      kSkewBps: 0,
      targetBaseBps: 5_000,
      maxSpreadBps: 1_000,
    });

    await program.methods
      .initPool(params(PYTH_SOL_USD_FEED, 100))
      .accounts({ payer: lp.publicKey, baseMint: b2, quoteMint: q2 })
      .signers([lp])
      .rpc({ commitment: "confirmed" });

    // Decode the account independently of the program, so the assertion is a real cross-check of the
    // hand-written layout rather than the program agreeing with itself. On localnet it is a fixed
    // fixture; on devnet it is live, so it is read on both sides of the refresh and the copy whose
    // publish_time the pool stored is the one compared.
    const readUpdate = async () => (await conn.getAccountInfo(PYTH_SOL_USD_ACCOUNT, "confirmed"))!.data;
    const before = await readUpdate();
    expect(before.subarray(41, 73).equals(PYTH_SOL_USD_FEED), "the account is the SOL/USD feed").to.equal(true);
    expect(before[40], "the update is fully verified").to.equal(1);
    // quote base units per whole base token: price x 10^(expo + quote_decimals), truncated.
    const pow10 = (n: number) => { let r = 1n; for (let i = 0; i < n; i++) r *= 10n; return r; };
    const decode = (raw: Buffer) => {
      const shift = raw.readInt32LE(89) + QUOTE_DECIMALS;
      const rawPrice = raw.readBigInt64LE(73);
      return { price: shift >= 0 ? rawPrice * pow10(shift) : rawPrice / pow10(-shift), publishTime: raw.readBigInt64LE(93) };
    };

    // Permissionless: a stranger with no authority over the pool can refresh it.
    const stranger = Keypair.generate();
    await fundFees(stranger);
    // `refresh_price` takes no signer at all, so the only way a stranger can be shown to drive it is
    // to make them the fee payer: the transaction then carries their signature and nobody else's.
    const refresh = async (p: PublicKey, update: PublicKey, reserveBase: PublicKey, reserveQuote: PublicKey, signer = stranger) => {
      const tx = await program.methods
        .refreshPrice()
        .accountsPartial({ pool: p, priceUpdate: update, reserveBase, reserveQuote })
        .transaction();
      tx.feePayer = signer.publicKey;
      tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
      return sendAndConfirmTransaction(conn, tx, [signer], { commitment: "confirmed" });
    };

    await refresh(pool2, PYTH_SOL_USD_ACCOUNT, rb2, rq2);
    const after = await readUpdate();
    const p2 = await program.account.pool.fetch(pool2);
    const storedTime = BigInt(p2.pricePublishTime.toString());
    const seen = [decode(before), decode(after)].find((d) => d.publishTime === storedTime);
    expect(seen, "freshness is tracked on Pyth's publish_time").to.not.equal(undefined);
    expect(BigInt(p2.price.toString()), "stored price must match the independent decode").to.equal(seen!.price);
    expect(p2.confBps, "a real feed quotes inside 100 bps").to.be.greaterThan(0);
    expect(p2.confBps).to.be.at.most(100);

    // An account the Pyth receiver does not own is refused, whatever it contains. The pool's own
    // account is a convenient stand-in for "some other program's account".
    await expectFail(() => refresh(pool2, pool2, rb2, rq2), "BadFeed");

    // The rest runs on localnet only. Each check below needs a pool of its own, whose rent devnet
    // never returns, and the last two need a frozen feed and the stub instruction (devnet's live
    // feed is seconds old; set_price isn't in a devnet build). The Rust unit tests cover all of them.
    if (!LOCALNET) return;

    // The feed is pinned: a pool expecting a different feed refuses this very same account.
    const b3 = await createMint(conn, lp, lp.publicKey, null, BASE_DECIMALS, undefined, { commitment: "confirmed" });
    const q3 = await createMint(conn, lp, lp.publicKey, null, QUOTE_DECIMALS, undefined, { commitment: "confirmed" });
    const [pool3] = PublicKey.findProgramAddressSync([Buffer.from("pool"), b3.toBuffer(), q3.toBuffer()], program.programId);
    const pda3 = (seed: string, mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from(seed), pool3.toBuffer(), mint.toBuffer()], program.programId)[0];
    const otherFeed = Buffer.from(PYTH_SOL_USD_FEED);
    otherFeed[0] ^= 0xff;
    await program.methods
      .initPool(params(otherFeed, 100))
      .accounts({ payer: lp.publicKey, baseMint: b3, quoteMint: q3 })
      .signers([lp])
      .rpc({ commitment: "confirmed" });
    await expectFail(() => refresh(pool3, PYTH_SOL_USD_ACCOUNT, pda3("reserve", b3), pda3("reserve", q3)), "FeedMismatch");

    // A confidence ceiling of zero refuses a real feed rather than quoting against it.
    const b4 = await createMint(conn, lp, lp.publicKey, null, BASE_DECIMALS, undefined, { commitment: "confirmed" });
    const q4 = await createMint(conn, lp, lp.publicKey, null, QUOTE_DECIMALS, undefined, { commitment: "confirmed" });
    const [pool4] = PublicKey.findProgramAddressSync([Buffer.from("pool"), b4.toBuffer(), q4.toBuffer()], program.programId);
    const pda4 = (seed: string, mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from(seed), pool4.toBuffer(), mint.toBuffer()], program.programId)[0];
    await program.methods
      .initPool(params(PYTH_SOL_USD_FEED, 0))
      .accounts({ payer: lp.publicKey, baseMint: b4, quoteMint: q4 })
      .signers([lp])
      .rpc({ commitment: "confirmed" });
    await expectFail(() => refresh(pool4, PYTH_SOL_USD_ACCOUNT, pda4("reserve", b4), pda4("reserve", q4)), "WideConfidence");

    // Staleness is judged by when Pyth published the price, against the cluster clock. The fixture's
    // publish_time is fixed in the past, so a 60 s limit refuses it however recently it was loaded.
    const b5 = await createMint(conn, lp, lp.publicKey, null, BASE_DECIMALS, undefined, { commitment: "confirmed" });
    const q5 = await createMint(conn, lp, lp.publicKey, null, QUOTE_DECIMALS, undefined, { commitment: "confirmed" });
    const [pool5] = PublicKey.findProgramAddressSync([Buffer.from("pool"), b5.toBuffer(), q5.toBuffer()], program.programId);
    const pda5 = (seed: string, mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from(seed), pool5.toBuffer(), mint.toBuffer()], program.programId)[0];
    await program.methods
      .initPool(params(PYTH_SOL_USD_FEED, 100, 60))
      .accounts({ payer: lp.publicKey, baseMint: b5, quoteMint: q5 })
      .signers([lp])
      .rpc({ commitment: "confirmed" });
    await expectFail(() => refresh(pool5, PYTH_SOL_USD_ACCOUNT, pda5("reserve", b5), pda5("reserve", q5)), "StalePrice");

    // And the stub path is closed on a Pyth pool: no trusted human can post a price here.
    await expectFail(
      () => (program.methods as any).setPrice(new anchor.BN(1), 0).accountsPartial({ priceAuthority: lp.publicKey, pool: pool2 }).signers([lp]).rpc(),
      "WrongPriceSource",
    );
  });

  // ---- helpers ---------------------------------------------------------------------------------

  function exitWithdraw(u: User, quote: bigint, base: bigint, salt: bigint) {
    return program.methods
      .exitWithdraw(new anchor.BN(quote.toString()), new anchor.BN(base.toString()), new anchor.BN(salt.toString()))
      .accountsPartial({ owner: u.kp.publicKey, pool, ledger: u.ledger, custodyBase, custodyQuote, reserveBase, reserveQuote, ownerBase: u.base, ownerQuote: u.quote })
      .signers([u.kp])
      .rpc({ commitment: "confirmed" });
  }

  /** On localnet circuits are uploaded on chain (the program's `localnet` feature registers no
   *  off-chain source). On devnet the definition registers the GitHub release URL and hash, and the
   *  ARX nodes fetch and check the file themselves. Devnet definitions persist and are reused. */
  async function initCompDef(circuit: (typeof CIRCUITS)[number]): Promise<string> {
    const offset = getCompDefAccOffset(circuit);
    const compDefPDA = PublicKey.findProgramAddressSync([getArciumAccountBaseSeed("ComputationDefinitionAccount"), program.programId.toBuffer(), offset], getArciumProgramId())[0];
    const mxeAccount = getMXEAccAddress(program.programId);
    const mxeAcc = await arciumProgram.account.mxeAccount.fetch(mxeAccount);
    const lutAddress = getLookupTableAddress(program.programId, mxeAcc.lutOffsetSlot);
    if (!(await conn.getAccountInfo(compDefPDA, "confirmed"))) {
      const method = {
        deposit: () => program.methods.initDepositCompDef(),
        swap: () => program.methods.initSwapCompDef(),
        settle_epoch: () => program.methods.initSettleEpochCompDef(),
        withdraw: () => program.methods.initWithdrawCompDef(),
      }[circuit];
      await method().accounts({ compDefAccount: compDefPDA, payer: lp.publicKey, mxeAccount, addressLookupTable: lutAddress }).signers([lp]).rpc({ commitment: "confirmed" });
    }
    if (LOCALNET) await uploadCircuit(provider, circuit, program.programId, fs.readFileSync(`build/${circuit}.arcis`), false, undefined, { commitment: "confirmed" });
    const def = await arciumProgram.account.computationDefinitionAccount.fetch(compDefPDA, "confirmed");
    const src = def.circuitSource as { offChain?: { 0: { source: string } } };
    return src.offChain ? `off-chain ${src.offChain[0].source}` : Object.keys(def.circuitSource).join(",");
  }

  /** Claim back every finished computation's rent (to its payer); burn and close every test token
   *  account (rent to REFUND_TO); then sweep each throwaway signer's SOL to REFUND_TO, the LP paying
   *  the fees. What stays spent: fees, Arcium's per-step fee, ledger, pool and mint rent, and any
   *  computation that never finished. Never throws: it runs in `after`, failure or not. */
  async function giveBack() {
    const sol = (l: number) => (l / LAMPORTS_PER_SOL).toFixed(6);
    let claimed = 0, unclaimed = 0, closed = 0, swept = 0, largest = 0;
    for (const { offset, payer } of queued.values()) {
      const comp = getComputationAccAddress(clusterOffset, offset);
      const info = await conn.getAccountInfo(comp, "confirmed").catch(() => null);
      if (!info) continue;
      largest = Math.max(largest, info.data.length);
      try {
        await arciumProgram.methods
          .claimComputationRent(offset, clusterOffset)
          .accountsPartial({ signer: payer.publicKey, comp })
          .signers([payer])
          .rpc({ commitment: "confirmed" });
        claimed += info.lamports;
      } catch {
        unclaimed += info.lamports;
      }
    }
    for (const { account, mint, owner } of tokenAccounts) {
      try {
        const acc = await getAccount(conn, account, "confirmed");
        if (acc.amount > 0n) await burn(conn, lp, account, mint, owner, acc.amount, [], { commitment: "confirmed" });
        const lamports = (await conn.getBalance(account, "confirmed"));
        await closeAccount(conn, lp, account, REFUND_TO, owner, [], { commitment: "confirmed" });
        closed += lamports;
      } catch {}
    }
    for (const kp of throwaways) {
      const balance = await conn.getBalance(kp.publicKey, "confirmed").catch(() => 0);
      if (balance === 0) continue;
      const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: REFUND_TO, lamports: balance }));
      tx.feePayer = lp.publicKey;
      try {
        await sendAndConfirmTransaction(conn, tx, [lp, kp], { commitment: "confirmed" });
        swept += balance;
      } catch (e) {
        console.log(`  could not sweep a test account: ${String(e).slice(0, 120)}`);
      }
    }
    console.log(
      `\n  give-back: claimed ${sol(claimed)} SOL of computation rent (largest account ${largest} bytes), closed token accounts for ${sol(closed)} SOL, ` +
        `swept ${sol(swept)} SOL from ${throwaways.length} test signers to ${REFUND_TO.toBase58()}` +
        (unclaimed ? `; ${sol(unclaimed)} SOL still locked in unfinished computations` : ""),
    );
  }

  async function rawTx(sig: string): Promise<Buffer> {
    const res = (await (conn as any)._rpcRequest("getTransaction", [sig, { commitment: "confirmed", maxSupportedTransactionVersion: 1, encoding: "base64" }])) as {
      result?: { transaction: [string, string] };
    };
    return Buffer.from(res.result!.transaction[0], "base64");
  }

  async function cuOf(sig: string): Promise<number | undefined> {
    const res = (await (conn as any)._rpcRequest("getTransaction", [sig, { commitment: "confirmed", maxSupportedTransactionVersion: 1, encoding: "base64" }])) as {
      result?: { meta?: { computeUnitsConsumed?: number } };
    };
    return res.result?.meta?.computeUnitsConsumed;
  }

  async function waitSlots(n: number) {
    const start = await conn.getSlot("confirmed");
    while ((await conn.getSlot("confirmed")) < start + n) await sleep(400);
  }
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function le64(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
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

function awaitEvent<E extends string>(program: Program<ShadePool>, name: E): Promise<any> {
  return new Promise((res) => {
    const id = program.addEventListener(name as any, (event: unknown) => {
      void program.removeEventListener(id);
      res(event);
    });
  });
}

async function getMXEPublicKeyWithRetry(provider: anchor.AnchorProvider, programId: PublicKey, maxRetries = 40, retryDelayMs = 500): Promise<Uint8Array> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const k = await getMXEPublicKey(provider, programId);
      if (k) return k;
    } catch {}
    await sleep(retryDelayMs);
  }
  throw new Error(`Failed to fetch MXE public key after ${maxRetries} attempts`);
}

function readKpJson(path: string): Keypair {
  return Keypair.fromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync(path).toString())));
}
