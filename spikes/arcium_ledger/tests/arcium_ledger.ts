// Phase 2 spike test (docs/arcium-spike.md). Runs the whole ledger against the Arcium localnet and
// prints a timing and cost line for every MPC step:
//   comp defs → seed epoch → 3 users deposit → 3 swaps queued at once → settle → withdraw (ok and
//   refused) → stop the cluster → stalled withdraw → exit mode → exit_withdraw from openings.
//
// Run (see README): ARCIUM_CLUSTER_OFFSET=0 ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 \
//   ANCHOR_WALLET=~/.config/solana/id.json npx ts-mocha -p ./tsconfig.json -t 3000000 tests/arcium_ledger.ts
import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { PublicKey, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { ArciumLedger } from "../target/types/arcium_ledger";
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
  x25519,
} from "@arcium-hq/client";
import { sha3_256 } from "@noble/hashes/sha3";
import * as fs from "fs";
import * as os from "os";
import { expect } from "chai";

const CIRCUITS = ["deposit", "swap", "settle_epoch", "withdraw"] as const;
const PRICE = 150_000_000n; // 150 USDC per SOL, in USDC base units
const STALL_SLOTS = 40;
const CLUSTER_NODES = ["artifacts-arx-node-0-1", "artifacts-arx-node-1-1"];
/** Offset 0 is the Arcium localnet; 456 is devnet. Only on localnet can the test stop the cluster
 *  (to simulate a stall). */
const LOCALNET = (process.env.ARCIUM_CLUSTER_OFFSET ?? "0") === "0";
/** Where the throwaway test users' leftover SOL goes when the run ends (the user's devnet wallet).
 *  Devnet SOL is scarce: users get only what their steps need, every computation's rent is claimed
 *  back, and each user's balance is swept here, so a run spends only fees and the ledgers' rent. */
const REFUND_TO = new PublicKey(process.env.SPIKE_REFUND_TO ?? "2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4");
/** The most MPC steps any one user queues in this test (user a: 2 deposits, 2 swaps, 2 withdrawals). */
const MAX_STEPS_PER_USER = 6;

interface User {
  kp: Keypair;
  sk: Uint8Array;
  pk: Uint8Array;
  cipher: RescueCipher;
  ledger: PublicKey;
}

interface Step {
  step: string;
  seconds: number;
  lamports: number;
  /** Compute units of the user's queue transaction (or of the plain instruction for non-MPC steps). */
  queueCu?: number;
  /** Compute units of the callback transaction the cluster submits (paid by the cluster, not the user). */
  callbackCu?: number;
}
const steps: Step[] = [];

describe("ArciumLedger spike", () => {
  // `confirmed`, not AnchorProvider.env()'s `processed`: behind a load-balanced RPC (devnet via
  // Helius) a `processed` blockhash is often unknown to the node that simulates the transaction
  // ("Blockhash not found").
  {
    const env = anchor.AnchorProvider.env();
    const opts = { commitment: "confirmed", preflightCommitment: "confirmed" } as const;
    anchor.setProvider(new anchor.AnchorProvider(new anchor.web3.Connection(env.connection.rpcEndpoint, "confirmed"), env.wallet, opts));
  }
  const program = anchor.workspace.ArciumLedger as Program<ArciumLedger>;
  const provider = anchor.getProvider() as anchor.AnchorProvider;
  const arciumProgram = getArciumProgram(provider);
  const arciumEnv = getArciumEnv();
  const clusterOffset = arciumEnv.arciumClusterOffset;
  const clusterAccount = getClusterAccAddress(clusterOffset);
  const [poolPda] = PublicKey.findProgramAddressSync([Buffer.from("pool")], program.programId);
  const owner = readKpJson(`${os.homedir()}/.config/solana/id.json`);
  let mxePublicKey: Uint8Array;
  const users: User[] = [];
  /** Every computation this run queued, with its payer: the rent is claimed back at the end. */
  const queued = new Map<string, { offset: anchor.BN; payer: Keypair }>();
  const track = (offset: anchor.BN, payer: Keypair) => queued.set(offset.toString(), { offset, payer });
  /** Pool custody before this run's users deposit. A reused pool (devnet, or a localnet rerun)
   *  already holds earlier runs' funds, so custody checks are relative to this. */
  let custodyStart: { usdc: anchor.BN; sol: anchor.BN };

  const arciumAccounts = (circuit: string, offset: anchor.BN) => ({
    computationAccount: getComputationAccAddress(clusterOffset, offset),
    clusterAccount,
    mxeAccount: getMXEAccAddress(program.programId),
    mempoolAccount: getMempoolAccAddress(clusterOffset),
    executingPool: getExecutingPoolAccAddress(clusterOffset),
    compDefAccount: getCompDefAccAddress(program.programId, Buffer.from(getCompDefAccOffset(circuit)).readUInt32LE()),
  });

  /** Queue, wait for the callback, and record seconds and the payer's lamports spent. */
  async function mpcStep(label: string, payer: Keypair, queue: (offset: anchor.BN) => Promise<string>): Promise<void> {
    const before = await provider.connection.getBalance(payer.publicKey, "confirmed");
    const t0 = Date.now();
    const offset = new anchor.BN(randomBytes(8), "hex");
    track(offset, payer);
    const queueSig = await queue(offset);
    const callbackSig = await awaitComputationFinalization(provider, offset, program.programId, "confirmed");
    const seconds = (Date.now() - t0) / 1000;
    const after = await provider.connection.getBalance(payer.publicKey, "confirmed");
    steps.push({ step: label, seconds, lamports: before - after, queueCu: await cuOf(queueSig), callbackCu: await cuOf(callbackSig) });
    console.log(`  ⏱ ${label}: ${seconds.toFixed(2)} s, ${((before - after) / LAMPORTS_PER_SOL).toFixed(6)} SOL`);
  }

  async function newUser(): Promise<User> {
    const kp = Keypair.generate();
    // Funded from the deploy wallet (on localnet too, so this path is tested for free) with only
    // what the user's own steps lock: its ledger's rent plus MAX_STEPS_PER_USER computation
    // accounts (the largest is 665 bytes; 700 leaves room) and their Arcium fees (about 11k
    // lamports each). The provider wallet pays every transaction fee.
    const rent = (bytes: number) => provider.connection.getMinimumBalanceForRentExemption(bytes, "confirmed");
    const lamports = (await rent(8 + 364)) + MAX_STEPS_PER_USER * ((await rent(700)) + 20_000) + 100_000;
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: owner.publicKey, toPubkey: kp.publicKey, lamports }));
    await sendAndConfirmTransaction(provider.connection, tx, [owner], { commitment: "confirmed" });
    const sk = x25519.utils.randomSecretKey();
    const pk = x25519.getPublicKey(sk);
    const cipher = new RescueCipher(x25519.getSharedSecret(sk, mxePublicKey));
    const [ledger] = PublicKey.findProgramAddressSync([Buffer.from("ledger"), kp.publicKey.toBuffer()], program.programId);
    await program.methods
      .initLedger(Array.from(pk))
      .accounts({ owner: kp.publicKey })
      .signers([kp])
      .rpc({ commitment: "confirmed" });
    return { kp, sk, pk, cipher, ledger };
  }

  /** The user's own decryption of their opening: no cluster involved, just their x25519 key. */
  async function opening(u: User) {
    const l = await program.account.ledger.fetch(u.ledger, "confirmed");
    const nonce = Buffer.alloc(16);
    nonce.writeBigUInt64LE(BigInt(l.openingNonce.toString()) & ((1n << 64n) - 1n), 0);
    nonce.writeBigUInt64LE(BigInt(l.openingNonce.toString()) >> 64n, 8);
    const [usdc, sol, salt, ok] = u.cipher.decrypt(l.opening.map((c: number[]) => Uint8Array.from(c)), nonce);
    return { usdc, sol, salt, ok: ok === 1n, commitment: Buffer.from(l.commitment), ledger: l };
  }

  function commitment(usdc: bigint, sol: bigint, salt: bigint): Buffer {
    const msg = Buffer.alloc(32);
    msg.writeBigUInt64LE(usdc, 0);
    msg.writeBigUInt64LE(sol, 8);
    msg.writeBigUInt64LE(salt & ((1n << 64n) - 1n), 16);
    msg.writeBigUInt64LE(salt >> 64n, 24);
    return Buffer.from(sha3_256(msg));
  }

  async function expectOpening(u: User, usdc: bigint, sol: bigint, ok = true) {
    const o = await opening(u);
    expect(o.usdc).to.equal(usdc);
    expect(o.sol).to.equal(sol);
    expect(o.ok).to.equal(ok);
    // Q2: the circuit's revealed SHA3-256 equals the client's, over the client-decrypted opening.
    expect(o.commitment.equals(commitment(o.usdc, o.sol, o.salt))).to.equal(true);
    return o;
  }

  const deposit = (u: User, isSol: boolean, amount: bigint) =>
    mpcStep(`deposit ${isSol ? "SOL" : "USDC"}`, u.kp, (offset) =>
      program.methods
        .deposit(offset, isSol, new anchor.BN(amount.toString()))
        .accountsPartial({ payer: u.kp.publicKey, pool: poolPda, ledger: u.ledger, ...arciumAccounts("deposit", offset) })
        .signers([u.kp])
        .rpc({ skipPreflight: true, commitment: "confirmed" }),
    );

  const queueSwap = (u: User, buySol: boolean, amount: bigint, offset: anchor.BN) => {
    track(offset, u.kp);
    const nonce = randomBytes(16);
    const cts = u.cipher.encrypt([buySol ? 1n : 0n, amount], nonce);
    return program.methods
      .swap(offset, Array.from(u.pk), new anchor.BN(deserializeLE(nonce).toString()), cts.map((c) => Array.from(c)), new anchor.BN(PRICE.toString()))
      .accountsPartial({ payer: u.kp.publicKey, pool: poolPda, ledger: u.ledger, ...arciumAccounts("swap", offset) })
      .signers([u.kp])
      .rpc({ skipPreflight: true, commitment: "confirmed" });
  };

  const queueWithdraw = (u: User, isSol: boolean, amount: bigint, offset: anchor.BN) => {
    track(offset, u.kp);
    return program.methods
      .withdraw(offset, isSol, new anchor.BN(amount.toString()))
      .accountsPartial({ payer: u.kp.publicKey, pool: poolPda, ledger: u.ledger, ...arciumAccounts("withdraw", offset) })
      .signers([u.kp])
      .rpc({ skipPreflight: true, commitment: "confirmed" });
  };

  const settle = () =>
    mpcStep("settle_epoch", owner, (offset) =>
      program.methods
        .settleEpoch(offset)
        .accountsPartial({ payer: owner.publicKey, pool: poolPda, ...arciumAccounts("settle_epoch", offset) })
        .signers([owner])
        .rpc({ skipPreflight: true, commitment: "confirmed" }),
    );

  after(async () => {
    // Leave the cluster running for the next run, whatever happened.
    if (LOCALNET) {
      try {
        execSync(`docker start ${CLUSTER_NODES.join(" ")}`, { stdio: "ignore" });
      } catch {}
    }
    await giveBack();
    console.log("\n=== spike measurements ===");
    console.table(
      steps.map((s) => ({
        step: s.step,
        seconds: s.seconds.toFixed(2),
        sol: (s.lamports / LAMPORTS_PER_SOL).toFixed(6),
        queueCu: s.queueCu ?? "",
        callbackCu: s.callbackCu ?? "",
      })),
    );
    fs.writeFileSync("spike-measurements.json", JSON.stringify(steps, null, 2));
  });

  it("sets up computation definitions, the pool and the first epoch", async () => {
    for (const c of CIRCUITS) {
      const t0 = Date.now();
      const source = await initCompDef(c);
      console.log(`  comp def ${c}: ${((Date.now() - t0) / 1000).toFixed(1)} s, circuit source ${source}`);
    }
    // On devnet the cluster runs keygen after `arcium deploy` inits the MXE, which can take minutes.
    mxePublicKey = await getMXEPublicKeyWithRetry(provider, program.programId, LOCALNET ? 20 : 300, LOCALNET ? 500 : 1000);
    // Devnet state persists between runs: a rerun reuses the pool (settle below resets the epoch).
    if (!(await provider.connection.getAccountInfo(poolPda, "confirmed")))
      await program.methods.initPool(new anchor.BN(STALL_SLOTS), new anchor.BN(0), new anchor.BN(5_000_000_000)).accounts({ payer: owner.publicKey }).signers([owner]).rpc({ commitment: "confirmed" });
    await settle(); // fresh: makes the first encrypted zero inside MPC
    const pool = await program.account.pool.fetch(poolPda);
    expect(pool.flowSeeded).to.equal(true);
  });

  it("deposits: balances, openings and commitments agree (Q1, Q2)", async () => {
    const pool0 = await program.account.pool.fetch(poolPda, "confirmed");
    custodyStart = { usdc: pool0.custodyUsdc, sol: pool0.custodySol };
    for (let i = 0; i < 3; i++) users.push(await newUser());
    const [a, b, c] = users;
    await deposit(a, false, 1_000_000_000n); // 1,000 USDC
    await deposit(b, false, 1_000_000_000n);
    await deposit(c, true, 10_000_000_000n); // 10 SOL
    await expectOpening(a, 1_000_000_000n, 0n);
    await expectOpening(c, 0n, 10_000_000_000n);
    await deposit(a, true, 1_000_000_000n); // a second deposit adds to the stored ciphertext
    await expectOpening(a, 1_000_000_000n, 1_000_000_000n);
  });

  it("three swaps queued at once all land in one epoch's flow, and settle reveals only the net (Q6)", async () => {
    const [a, b, c] = users;
    const t0 = Date.now();
    const offsets = [0, 1, 2].map(() => new anchor.BN(randomBytes(8), "hex"));
    await Promise.all([
      queueSwap(a, true, 150_000_000n, offsets[0]), // 150 USDC → 1 SOL
      queueSwap(b, true, 300_000_000n, offsets[1]), // 300 USDC → 2 SOL
      queueSwap(c, false, 1_000_000_000n, offsets[2]), // 1 SOL → 150 USDC
    ]);
    await Promise.all(offsets.map((o) => awaitComputationFinalization(provider, o, program.programId, "confirmed")));
    const seconds = (Date.now() - t0) / 1000;
    steps.push({ step: "3 swaps queued concurrently (wall clock)", seconds, lamports: 0 });
    console.log(`  ⏱ 3 concurrent swaps: ${seconds.toFixed(2)} s`);

    await expectOpening(a, 850_000_000n, 2_000_000_000n);
    await expectOpening(b, 700_000_000n, 2_000_000_000n);
    await expectOpening(c, 150_000_000n, 9_000_000_000n);

    const settled = awaitEvent(program, "epochSettled");
    await settle();
    const e = await settled;
    // Pool got 450 USDC and paid 150: net +300 USDC. Paid 3 SOL, got 1: net −2 SOL.
    console.log("  epoch net:", JSON.stringify({ usdcNetIn: e.usdcNetIn, usdc: e.usdcAmount.toString(), solNetIn: e.solNetIn, sol: e.solAmount.toString() }));
    expect(e.usdcNetIn).to.equal(true);
    expect(e.usdcAmount.toString()).to.equal("300000000");
    expect(e.solNetIn).to.equal(false);
    expect(e.solAmount.toString()).to.equal("2000000000");
  });

  it("a swap the balance can't cover changes nothing and says so only to the user", async () => {
    const [a] = users;
    await mpcStep("swap (refused)", a.kp, (o) => queueSwap(a, true, 999_000_000_000n, o));
    await expectOpening(a, 850_000_000n, 2_000_000_000n, false);
  });

  it("withdraws, and refuses an over-balance withdrawal", async () => {
    const [a] = users;
    const custody0 = await program.account.pool.fetch(poolPda);
    await mpcStep("withdraw", a.kp, (o) => queueWithdraw(a, false, 50_000_000n, o));
    await expectOpening(a, 800_000_000n, 2_000_000_000n, true);
    await mpcStep("withdraw (refused)", a.kp, (o) => queueWithdraw(a, false, 5_000_000_000n, o));
    await expectOpening(a, 800_000_000n, 2_000_000_000n, false);
    const custody1 = await program.account.pool.fetch(poolPda);
    expect(custody0.custodyUsdc.sub(custody1.custodyUsdc).toString()).to.equal("50000000");
  });

  // Needs to stop the cluster's nodes, which only the localnet allows.
  (LOCALNET ? it : it.skip)("escape hatch: when the cluster stalls, anyone enters exit mode and users exit from their openings", async () => {
    const [a, b, c] = users;
    // Nothing is stalled yet: refused.
    execSync(`docker stop ${CLUSTER_NODES.join(" ")}`, { stdio: "ignore" });
    const offset = new anchor.BN(randomBytes(8), "hex");
    await queueWithdraw(b, false, 10_000_000n, offset);
    await expectFail(() => program.methods.enterExitMode().accounts({ caller: owner.publicKey, pool: poolPda, ledger: b.ledger }).signers([owner]).rpc(), "NotStalled");

    // Q5: watch the queued computation while the cluster is down.
    const queuedAt = await provider.connection.getSlot("confirmed");
    await waitSlots(STALL_SLOTS + 2);
    // Q5: can the payer reclaim a computation that is still queued? (Observed, not assumed.)
    console.log(`  claim_computation_rent at ${(await provider.connection.getSlot("confirmed")) - queuedAt} slots: ${await tryClaim(b, offset)}`);
    const exitSig = await program.methods.enterExitMode().accounts({ caller: c.kp.publicKey, pool: poolPda, ledger: b.ledger }).signers([c.kp]).rpc({ commitment: "confirmed" });
    console.log(`  exit mode entered by an unrelated user after ${STALL_SLOTS} stalled slots: ${exitSig}`);
    steps.push({ step: "enter_exit_mode", seconds: 0, lamports: 5000, queueCu: await cuOf(exitSig) });

    // b's pending withdrawal never ran, so b exits with the last commitment's balances.
    for (const [u, usdc, sol] of [
      [a, 800_000_000n, 2_000_000_000n],
      [b, 700_000_000n, 2_000_000_000n],
      [c, 150_000_000n, 9_000_000_000n],
    ] as const) {
      const o = await opening(u);
      expect([o.usdc, o.sol]).to.deep.equal([usdc, sol]);
      if (u === a) {
        // A wrong opening is refused.
        await expectFail(
          () => program.methods.exitWithdraw(new anchor.BN((o.usdc + 1n).toString()), new anchor.BN(o.sol.toString()), new anchor.BN(o.salt.toString())).accounts({ owner: u.kp.publicKey, pool: poolPda }).signers([u.kp]).rpc(),
          "BadOpening",
        );
      }
      const t0 = Date.now();
      const sig = await program.methods
        .exitWithdraw(new anchor.BN(o.usdc.toString()), new anchor.BN(o.sol.toString()), new anchor.BN(o.salt.toString()))
        .accounts({ owner: u.kp.publicKey, pool: poolPda })
        .signers([u.kp])
        .rpc({ commitment: "confirmed" });
      const seconds = (Date.now() - t0) / 1000;
      const meta = await txMeta(sig);
      steps.push({ step: "exit_withdraw (no MPC, on-chain SHA3)", seconds, lamports: meta?.fee ?? 0, queueCu: meta?.computeUnitsConsumed });
    }
    const pool = await program.account.pool.fetch(poolPda);
    // Users deposited 2,000 USDC + 11 SOL, a withdrew 50 USDC, and they exit with the rest. What
    // remains is what custody held before (on a fresh pool, the LPs' 5 SOL) plus the epoch's net:
    // +300 USDC, −2 SOL.
    console.log(`  custody after all exits: usdc=${pool.custodyUsdc.toString()} sol=${pool.custodySol.toString()} (before deposits: usdc=${custodyStart.usdc.toString()} sol=${custodyStart.sol.toString()})`);
    expect(pool.custodyUsdc.sub(custodyStart.usdc).toString()).to.equal("300000000");
    expect(custodyStart.sol.sub(pool.custodySol).toString()).to.equal("2000000000");

    // Q5: keep the cluster down past the 180-slot mempool expiry, then reclaim the queued fee.
    console.log(`  queued computation after ${(await provider.connection.getSlot("confirmed")) - queuedAt} slots down: ${await computationStatus(offset)}`);
    while ((await provider.connection.getSlot("confirmed")) < queuedAt + 185) await new Promise((r) => setTimeout(r, 400));
    console.log(`  queued computation after ${(await provider.connection.getSlot("confirmed")) - queuedAt} slots down: ${await computationStatus(offset)}`);
    console.log(`  claim_computation_rent at 185 slots: ${await tryClaim(b, offset)}; computation now: ${await computationStatus(offset)}`);

    // The cluster comes back: nothing it does may change the exited ledgers.
    const bLedger = JSON.stringify(await program.account.ledger.fetch(b.ledger, "confirmed"));
    execSync(`docker start ${CLUSTER_NODES.join(" ")}`, { stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 30_000));
    expect(JSON.stringify(await program.account.ledger.fetch(b.ledger, "confirmed"))).to.equal(bLedger);
    console.log(`  after the cluster restarts (30 s): b's exited ledger is unchanged; computation: ${await computationStatus(offset)}`);
    console.log(`  claim_computation_rent after restart: ${await tryClaim(b, offset)}`);
  });

  // ---- helpers ---------------------------------------------------------------------------------

  /** Claim back every finished computation's rent (to its payer), then sweep each throwaway user's
   *  whole balance to REFUND_TO, with the deploy wallet paying the fee. What stays spent: fees,
   *  Arcium's per-step fee, the ledgers' rent, and any computation that never finished. */
  async function giveBack() {
    let claimed = 0;
    let unclaimed = 0;
    for (const { offset, payer } of queued.values()) {
      const comp = getComputationAccAddress(clusterOffset, offset);
      const info = await provider.connection.getAccountInfo(comp, "confirmed");
      if (!info) continue; // already claimed (the escape-hatch test claims its own)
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
    let swept = 0;
    for (const u of users) {
      const balance = await provider.connection.getBalance(u.kp.publicKey, "confirmed");
      if (balance === 0) continue;
      const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: u.kp.publicKey, toPubkey: REFUND_TO, lamports: balance }));
      tx.feePayer = owner.publicKey;
      try {
        await sendAndConfirmTransaction(provider.connection, tx, [owner, u.kp], { commitment: "confirmed" });
        swept += balance;
      } catch (e) {
        console.log(`  could not sweep ${u.kp.publicKey.toBase58()}: ${String(e).slice(0, 120)}`);
      }
    }
    const sol = (l: number) => (l / LAMPORTS_PER_SOL).toFixed(6);
    console.log(`\n  give-back: claimed ${sol(claimed)} SOL of computation rent, swept ${sol(swept)} SOL from ${users.length} test users to ${REFUND_TO.toBase58()}` +
      (unclaimed ? `; ${sol(unclaimed)} SOL still locked in unfinished computations` : ""));
  }

  async function initCompDef(circuit: string): Promise<string> {
    const offset = getCompDefAccOffset(circuit);
    const compDefPDA = PublicKey.findProgramAddressSync([getArciumAccountBaseSeed("ComputationDefinitionAccount"), program.programId.toBuffer(), offset], getArciumProgramId())[0];
    const mxeAccount = getMXEAccAddress(program.programId);
    const mxeAcc = await arciumProgram.account.mxeAccount.fetch(mxeAccount);
    const lutAddress = getLookupTableAddress(program.programId, mxeAcc.lutOffsetSlot);
    // Devnet state persists between runs: an existing definition is reused, not re-created.
    const exists = !!(await provider.connection.getAccountInfo(compDefPDA, "confirmed"));
    const method = {
      deposit: () => program.methods.initDepositCompDef(),
      swap: () => program.methods.initSwapCompDef(),
      settle_epoch: () => program.methods.initSettleEpochCompDef(),
      withdraw: () => program.methods.initWithdrawCompDef(),
    }[circuit]!;
    if (!exists) await method()
      .accounts({ compDefAccount: compDefPDA, payer: owner.publicKey, mxeAccount, addressLookupTable: lutAddress })
      .signers([owner])
      .rpc({ commitment: "confirmed" });
    // The program registers an off-chain source (a GitHub release URL plus the circuit's SHA-256),
    // so nothing is uploaded: the ARX nodes fetch and hash-check the file themselves.
    const def = await arciumProgram.account.computationDefinitionAccount.fetch(compDefPDA, "confirmed");
    const src = def.circuitSource as { offChain?: { 0: { source: string } } };
    return src.offChain ? `off-chain ${src.offChain[0].source}` : JSON.stringify(Object.keys(def.circuitSource));
  }

  /** Fee and compute units of a landed transaction. Arcium 0.20's cluster sends its callbacks as
   *  version 1 transactions, which web3.js 1.x can't decode, so this asks the RPC for the raw
   *  transaction (base64) and reads only `meta`. */
  async function txMeta(sig: string): Promise<{ fee?: number; computeUnitsConsumed?: number } | undefined> {
    const res = (await (provider.connection as any)._rpcRequest("getTransaction", [
      sig,
      { commitment: "confirmed", maxSupportedTransactionVersion: 1, encoding: "base64" },
    ])) as { result?: { meta?: { fee?: number; computeUnitsConsumed?: number } }; error?: { message: string } };
    if (res.error) throw new Error(`getTransaction ${sig}: ${res.error.message}`);
    return res.result?.meta ?? undefined;
  }

  async function cuOf(sig: string): Promise<number | undefined> {
    return (await txMeta(sig))?.computeUnitsConsumed ?? undefined;
  }

  /** Arcium's own instruction: anyone may close an expired computation and refund its rent. */
  function claimRent(u: User, offset: anchor.BN): Promise<string> {
    return arciumProgram.methods
      .claimComputationRent(offset, clusterOffset)
      .accountsPartial({ signer: u.kp.publicKey, comp: getComputationAccAddress(clusterOffset, offset) })
      .signers([u.kp])
      .rpc({ commitment: "confirmed" });
  }

  /** Try the claim; report the refund or the error name, never throw. */
  async function tryClaim(u: User, offset: anchor.BN): Promise<string> {
    const before = await provider.connection.getBalance(u.kp.publicKey, "confirmed");
    try {
      const sig = await claimRent(u, offset);
      const refunded = (await provider.connection.getBalance(u.kp.publicKey, "confirmed")) - before + ((await txMeta(sig))?.fee ?? 0);
      return `ok, ${refunded} lamports back to the payer`;
    } catch (e) {
      return `refused (${String(e).match(/Error Code: (\w+)/)?.[1] ?? String(e).slice(0, 120)})`;
    }
  }

  async function waitSlots(n: number) {
    const start = await provider.connection.getSlot("confirmed");
    while ((await provider.connection.getSlot("confirmed")) < start + n) await new Promise((r) => setTimeout(r, 400));
  }

  async function computationStatus(offset: anchor.BN): Promise<string> {
    const addr = getComputationAccAddress(clusterOffset, offset);
    const info = await provider.connection.getAccountInfo(addr, "confirmed");
    if (!info) return "account closed";
    try {
      const acc = await arciumProgram.account.computationAccount.fetch(addr);
      return JSON.stringify((acc as unknown as { status: unknown }).status);
    } catch {
      return `account exists (${info.data.length} bytes)`;
    }
  }
});

async function expectFail(fn: () => Promise<unknown>, code: string) {
  try {
    await fn();
  } catch (e) {
    if (!String(e).includes(code)) {
      const logs = (e as { logs?: string[] }).logs ?? [];
      throw new Error(`expected ${code}, got: ${String(e)}\n${logs.join("\n")}`);
    }
    return;
  }
  throw new Error(`expected ${code}`);
}

function awaitEvent<E extends string>(program: Program<ArciumLedger>, name: E): Promise<any> {
  return new Promise((res) => {
    const id = program.addEventListener(name as any, (event: unknown) => {
      void program.removeEventListener(id);
      res(event);
    });
  });
}

async function getMXEPublicKeyWithRetry(provider: anchor.AnchorProvider, programId: PublicKey, maxRetries = 20, retryDelayMs = 500): Promise<Uint8Array> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const k = await getMXEPublicKey(provider, programId);
      if (k) return k;
    } catch {}
    await new Promise((r) => setTimeout(r, retryDelayMs));
  }
  throw new Error(`Failed to fetch MXE public key after ${maxRetries} attempts`);
}

function readKpJson(path: string): Keypair {
  return Keypair.fromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync(path).toString())));
}
