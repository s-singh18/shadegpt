// shade_pool on Arcium (M1: SPL custody, settle moves real tokens, protocol liquidity, delegate
// caps, escape hatch; M2: Pyth pricing; v2: users' shares of the reserve, moved in and out of custody
// by encrypted `provide` orders netted with the swaps). Design: solana/pool/README.md.
//
// Localnet (ARCIUM_CLUSTER_OFFSET=0, the `localnet` feature build): the main pool is priced by the
// set_price stub and the escape-hatch test stops the cluster's Docker nodes.
// Devnet (ARCIUM_CLUSTER_OFFSET=456, the default build): the main pool prices from the live Pyth
// SOL/USD account with the confidence and skew terms off, so ask/bid are still exactly the fee
// either side of the pool's price; amounts shrink 100x; the escape hatch is skipped; the LP takes
// its liquidity back at the end; every computation's rent is claimed and every throwaway account
// is closed and swept to REFUND_TO. See solana/pool/README.md for both commands.
//
// Persistent fixtures (always on devnet; on localnet with POOL_PERSIST=1): the test users, the
// agent, the stranger, and the test mints are kept in a fixtures file outside the repo and reused
// on every run, so the pools, vaults, mints and ledgers, whose rent the program can't return, are
// paid for once. A reused ledger's starting balance is read from its opening. Each run ends by
// withdrawing what's left in every ledger. POOL_SWEEP_ALL=1 also sweeps the fixture signers' SOL
// and closes their token accounts when you're done with the cluster.
import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { PublicKey, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount, burn, closeAccount, AccountLayout, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ShadePool } from "../target/types/shade_pool";
import { randomBytes } from "crypto";
import { exec } from "child_process";
import { promisify } from "util";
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
import { createRequire } from "module";
// The Pyth SDKs load through their CommonJS builds: the receiver's ESM build imports jito-ts by
// extensionless paths, which Node's ESM loader refuses.
const requireCjs = createRequire(__filename);
const { HermesClient } = requireCjs("@pythnetwork/hermes-client") as typeof import("@pythnetwork/hermes-client");
const { PythSolanaReceiver } = requireCjs("@pythnetwork/pyth-solana-receiver") as typeof import("@pythnetwork/pyth-solana-receiver");
import * as fs from "fs";
import * as os from "os";
import { expect } from "chai";
import { makePoolLegacy, prepareHub } from "./legacyPool";

/** Offset 0 is the Arcium localnet; anything else (456) is devnet. */
const LOCALNET = (process.env.ARCIUM_CLUSTER_OFFSET ?? "0") === "0";
/** Where throwaway accounts' SOL and token-account rent go when the run ends (the user's devnet wallet). */
const REFUND_TO = new PublicKey(process.env.POOL_REFUND_TO ?? "2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4");
/** Reuse test signers, mints, pools and ledgers across runs (see the header). */
const PERSIST = !LOCALNET || process.env.POOL_PERSIST === "1";
/** Where the persistent fixtures live: outside the repo, mode 600, never committed or printed. */
const FIXTURES_PATH = process.env.POOL_FIXTURES ?? `${os.homedir()}/.config/solana/shade-pool-${LOCALNET ? "localnet" : "devnet"}-fixtures.json`;
/** Also sweep the fixture signers' SOL and close their token accounts at the end. */
const SWEEP_ALL = process.env.POOL_SWEEP_ALL === "1";
/** Devnet runs move 1/100 of the localnet amounts: the test mints its own tokens, but the pool stays small. */
const D = LOCALNET ? 1n : 100n;
const sc = (n: bigint) => n / D;
/** The most MPC steps any one payer queues in a run (user a: 2 deposits, 5 swaps, 2 withdrawals, a
 *  few liquidity moves, and up to 3 more to empty its ledger at the end), for its Arcium fees. */
const MAX_STEPS_PER_USER = 16;
/** Each computation's rent is claimed back as soon as it finalizes, so a payer holds only a few
 *  computation accounts at once (one, plus slack for a claim that has to wait for `giveBack`). */
const COMPUTATIONS_HELD = 3;
/** Room for the largest computation account plus Arcium's per-step fee (10k lamports + ACU). */
const COMPUTATION_BYTES = 1_024;
const STEP_FEE_LAMPORTS = 20_000;
/** The devnet pool's price limit. Production pools should use 5-15 s (README, pre-devnet audit). */
const DEVNET_MAX_PRICE_AGE_SECS = 30;

const CIRCUITS = ["deposit_v2", "swap_v2", "provide_v2", "settle_epoch_v2", "withdraw_v2"] as const;
/** v2 pools live at new addresses (programs/shade_pool/src/lib.rs, POOL_SEED). */
const POOL_SEED = "pool_v2";
const BASE_DECIMALS = 9; // test "SOL"
const QUOTE_DECIMALS = 6; // test "USDC"
const BASE_SCALE = 1_000_000_000n; // 10^BASE_DECIMALS
const PRICE_SOURCE_STUB = 0;
const PRICE_SOURCE_PYTH_PULL = 1;
/// Pyth's SOL/USD feed id, and a real PriceUpdateV2 for it loaded into the localnet validator from
/// tests/fixtures/pyth_sol_usd.json (dumped from devnet 2026-12-23).
const PYTH_SOL_USD_FEED = Buffer.from("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", "hex");
/// On devnet: the shard-0 SOL/USD push account of Pyth's push oracle, which `pushPythPrice` rewrites
/// before each refresh. (`HB9yUZ6…` was a third party's account that stopped updating on 2026-12-24.)
const PYTH_SOL_USD_ACCOUNT = new PublicKey(LOCALNET ? "HB9yUZ6mchjhWLU7EYxYNPH2Yox4uiJuSYN2KxtZ5i9T" : "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
/** Hermes needs a Pyth API key since Pyth's Core upgrade (2026-08-26), sent as a Bearer token. On
 *  devnet nobody keeps the SOL/USD push account fresh, so each refresh first posts a fresh update. */
const HERMES_URL = process.env.PYTH_HERMES_URL ?? "https://pyth.dourolabs.app/hermes";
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
/** The reserve at the mid, in quote base units: what a share is a fraction of. */
const reserveValue = (rb: bigint, rq: bigint) => rq + (rb * px) / BASE_SCALE;
/** provide_v2's arithmetic, all rounding down: the base leg is valued at the bid going in and the
 *  ask coming out. `T`/`RV` are the total shares and reserve value when the order was queued. */
const sharesMinted = (isBase: boolean, n: bigint, T: bigint, RV: bigint) => ((isBase ? (n * bid()) / BASE_SCALE : n) * T) / RV;
const sharesPaid = (isBase: boolean, sh: bigint, T: bigint, RV: bigint) => {
  const v = (sh * RV) / T;
  return isBase ? (v * BASE_SCALE) / ask() : v;
};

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
  bal: { quote: bigint; base: bigint; shares: bigint };
}

const SIGNERS = ["a", "b", "c", "whale", "agent", "stranger", "other"] as const;
type SignerName = (typeof SIGNERS)[number];
const MINTS = ["base", "quote", "base2", "quote2"] as const;
type MintName = (typeof MINTS)[number];
/** The fixtures file. Secret keys: mints (so a missing mint can be recreated at its address),
 *  signers, and each signer's x25519 key (without it a reused ledger's balance can't be read). */
interface Fixtures {
  version: 1;
  mints: Record<MintName, number[]>;
  signers: Record<SignerName, { secretKey: number[]; x25519: number[] }>;
}

interface Step {
  step: string;
  seconds: number;
  queueCu?: number;
  callbackCu?: number;
}
const steps: Step[] = [];

/** Async on purpose: blocking Node while Docker stops a node (about 10 s) drops the RPC websocket, and every
 *  later transaction then times out waiting for a confirmation it can no longer hear. */
const docker = promisify(exec);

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
  /** Throwaway signers and token accounts, closed and swept to REFUND_TO at the end. Fixture
   *  signers and their token accounts are left for the next run, unless POOL_SWEEP_ALL=1. */
  const throwaways: Keypair[] = [];
  const tokenAccounts: { account: PublicKey; mint: PublicKey; owner: Keypair; persisted: boolean }[] = [];
  /** Loaded (or created and written) before anything is spent. Null when PERSIST is off. */
  let fixtures: Fixtures | null = null;
  const persistedKeys = new Set<string>();

  const arciumAccounts = (circuit: string, offset: anchor.BN) => ({
    computationAccount: getComputationAccAddress(clusterOffset, offset),
    clusterAccount,
    mxeAccount: getMXEAccAddress(program.programId),
    mempoolAccount: getMempoolAccAddress(clusterOffset),
    executingPool: getExecutingPoolAccAddress(clusterOffset),
    compDefAccount: getCompDefAccAddress(program.programId, Buffer.from(getCompDefAccOffset(circuit)).readUInt32LE()),
  });

  // A load-balanced RPC (Helius on devnet) can answer a read from a node a slot or two behind the
  // one that confirmed our last transaction. `readSlot` is the newest slot a transaction or callback
  // we depend on landed in; reads that check results pass it as minContextSlot, so a lagging node
  // errors (and we retry) rather than returning the account as it was before.
  let readSlot = 0;
  async function noteSlot(sig: string) {
    for (let i = 0; i < 20; i++) {
      const slot = (await conn.getSignatureStatuses([sig])).value[0]?.slot;
      if (slot !== undefined) {
        readSlot = Math.max(readSlot, slot);
        return;
      }
      await sleep(500);
    }
  }
  async function infoAt(pk: PublicKey) {
    for (let i = 0; ; i++) {
      try {
        return await conn.getAccountInfo(pk, { commitment: "confirmed", minContextSlot: readSlot });
      } catch (e) {
        if (i >= 20) throw e;
        await sleep(500);
      }
    }
  }
  const amount = async (acc: PublicKey) => (LOCALNET ? (await getAccount(conn, acc, "confirmed")).amount : AccountLayout.decode((await infoAt(acc))!.data).amount);
  const poolTokens = async () => ({
    custodyBase: await amount(custodyBase),
    custodyQuote: await amount(custodyQuote),
    reserveBase: await amount(reserveBase),
    reserveQuote: await amount(reserveQuote),
  });

  /** Wait for one computation's callback. Localnet's cluster answers in seconds; devnet's can stall
   *  for minutes and then finish, and a test that gives up early leaves its order in flight for the
   *  next test to trip over, so on devnet wait it out (and say so). */
  async function finalized(offset: anchor.BN): Promise<string> {
    const t0 = Date.now();
    const sig = await awaitComputationFinalization(provider, offset, program.programId, "confirmed", LOCALNET ? 120_000 : 600_000);
    const secs = (Date.now() - t0) / 1000;
    if (secs > 60) console.log(`  slow cluster: computation ${offset.toString()} took ${secs.toFixed(0)} s to finalize`);
    if (!LOCALNET) await noteSlot(sig);
    return sig;
  }

  async function mpcStep(label: string, payer: Keypair, queue: (offset: anchor.BN) => Promise<string>): Promise<void> {
    const t0 = Date.now();
    const offset = new anchor.BN(randomBytes(8), "hex");
    track(offset, payer);
    const queueSig = await queue(offset);
    const callbackSig = await finalized(offset);
    const seconds = (Date.now() - t0) / 1000;
    steps.push({ step: label, seconds, queueCu: await cuOf(queueSig), callbackCu: await cuOf(callbackSig) });
    console.log(`  ⏱ ${label}: ${seconds.toFixed(2)} s`);
    await claimRent(offset);
  }

  /** Claim a finished computation's rent back to its payer now, so payers need only a few
   *  computation accounts' worth of SOL. A claim that fails stays queued for `giveBack`. */
  async function claimRent(offset: anchor.BN): Promise<number> {
    const q = queued.get(offset.toString());
    if (!q) return 0;
    const comp = getComputationAccAddress(clusterOffset, offset);
    const info = await conn.getAccountInfo(comp, "confirmed").catch(() => null);
    if (!info) {
      queued.delete(offset.toString());
      return 0;
    }
    try {
      await arciumProgram.methods
        .claimComputationRent(offset, clusterOffset)
        .accountsPartial({ signer: q.payer.publicKey, comp })
        .signers([q.payer])
        .rpc({ commitment: "confirmed" });
      queued.delete(offset.toString());
      return info.lamports;
    } catch {
      return 0;
    }
  }

  /** On devnet (or with POOL_PERSIST=1), load the fixtures file, or create every key it holds and
   *  write it before anything is spent, so a crash mid-run can't orphan a funded key. */
  function loadFixtures() {
    if (!PERSIST) return;
    if (fs.existsSync(FIXTURES_PATH)) {
      fixtures = JSON.parse(fs.readFileSync(FIXTURES_PATH).toString()) as Fixtures;
      const missing = [...SIGNERS.filter((s) => !fixtures!.signers[s]), ...MINTS.filter((m) => !fixtures!.mints[m])];
      if (fixtures.version !== 1 || missing.length) throw new Error(`fixtures file ${FIXTURES_PATH} is incomplete (${missing.join(", ")}); move it aside to start over`);
      console.log(`  reusing test fixtures from ${FIXTURES_PATH}`);
    } else {
      const sign = () => ({ secretKey: Array.from(Keypair.generate().secretKey), x25519: Array.from(x25519.utils.randomSecretKey()) });
      fixtures = {
        version: 1,
        mints: Object.fromEntries(MINTS.map((m) => [m, Array.from(Keypair.generate().secretKey)])) as Fixtures["mints"],
        signers: Object.fromEntries(SIGNERS.map((s) => [s, sign()])) as Fixtures["signers"],
      };
      fs.writeFileSync(FIXTURES_PATH, JSON.stringify(fixtures), { mode: 0o600 });
      console.log(`  created test fixtures at ${FIXTURES_PATH}`);
    }
    fs.chmodSync(FIXTURES_PATH, 0o600);
    for (const s of SIGNERS) persistedKeys.add(Keypair.fromSecretKey(Uint8Array.from(fixtures.signers[s].secretKey)).publicKey.toBase58());
  }

  /** A fixture signer when persisting and `name` is given; otherwise a fresh throwaway. */
  function party(name?: SignerName): Party {
    const f = name && fixtures ? fixtures.signers[name] : null;
    const kp = f ? Keypair.fromSecretKey(Uint8Array.from(f.secretKey)) : Keypair.generate();
    const sk = f ? Uint8Array.from(f.x25519) : x25519.utils.randomSecretKey();
    const pk = x25519.getPublicKey(sk);
    return { kp, sk, pk, cipher: new RescueCipher(x25519.getSharedSecret(sk, mxePublicKey)) };
  }
  const isPersisted = (kp: Keypair) => persistedKeys.has(kp.publicKey.toBase58());

  /** Top `to` up to `lamports`. A fresh account gets all of it; a reused fixture signer gets only
   *  what it's short of. Throwaways are remembered for the sweep. */
  async function fund(to: Keypair, lamports: number) {
    if (!isPersisted(to)) throwaways.push(to);
    const short = lamports - (await conn.getBalance(to.publicKey, "confirmed"));
    if (short <= 0) return;
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: lp.publicKey, toPubkey: to.publicKey, lamports: short }));
    await sendAndConfirmTransaction(conn, tx, [lp], { commitment: "confirmed" });
  }
  const rent = (bytes: number) => conn.getMinimumBalanceForRentExemption(bytes, "confirmed");
  /** Only what a payer's own steps lock (on localnet too, so this path is tested for free): its
   *  ledger's rent if the ledger is new, a few computation accounts (each claimed back as soon as it
   *  finalizes), Arcium's fee for every step, and a little for transaction fees, on top of the
   *  rent-exempt minimum a funded system account must keep. */
  async function fundPayer(kp: Keypair, newLedger = true) {
    const ledgerRent = newLedger ? await rent(8 + (program.account.ledger as unknown as { size: number }).size) : 0;
    await fund(kp, (await rent(0)) + ledgerRent + COMPUTATIONS_HELD * (await rent(COMPUTATION_BYTES)) + MAX_STEPS_PER_USER * STEP_FEE_LAMPORTS + 100_000);
  }
  /** A signer that only pays transaction fees. */
  const fundFees = async (kp: Keypair) => fund(kp, (await rent(0)) + 100_000);

  /** A test mint: the fixture's when persisting (created at its stored address if it isn't on chain
   *  yet, e.g. a restarted localnet), otherwise a fresh one. */
  async function testMint(name: MintName, decimals: number): Promise<PublicKey> {
    if (!fixtures) return createMint(conn, lp, lp.publicKey, null, decimals, undefined, { commitment: "confirmed" });
    const kp = Keypair.fromSecretKey(Uint8Array.from(fixtures.mints[name]));
    if (await conn.getAccountInfo(kp.publicKey, "confirmed")) return kp.publicKey;
    return createMint(conn, lp, lp.publicKey, null, decimals, kp, { commitment: "confirmed" });
  }

  /** `owner`'s token account for `mint`, holding at least `target` (minted up to it). */
  async function tokenAccount(mint: PublicKey, owner: Keypair, target = 0n): Promise<PublicKey> {
    const acc = (await getOrCreateAssociatedTokenAccount(conn, lp, mint, owner.publicKey, false, "confirmed")).address;
    tokenAccounts.push({ account: acc, mint, owner, persisted: isPersisted(owner) || (PERSIST && owner === lp) });
    const have = await amount(acc);
    if (have < target) await mintTo(conn, lp, mint, acc, lp, target - have, [], { commitment: "confirmed" });
    return acc;
  }

  /** A user holding `quote` and `base` in its wallet, with a ledger on the main pool. With `name`
   *  (persisting) it's a fixture user: a ledger that already exists is reused, and the user's
   *  balance starts from what its opening says rather than zero. */
  async function newUser(quote: bigint, base: bigint, name?: SignerName): Promise<User> {
    const p = party(name);
    const [ledger] = PublicKey.findProgramAddressSync([Buffer.from("ledger"), pool.toBuffer(), p.kp.publicKey.toBuffer()], program.programId);
    let existing = await program.account.ledger.fetchNullable(ledger, "confirmed");
    await fundPayer(p.kp, !existing);
    const baseAcc = await tokenAccount(baseMint, p.kp, base);
    const quoteAcc = await tokenAccount(quoteMint, p.kp, quote);
    const u: User = { ...p, ledger, base: baseAcc, quote: quoteAcc, bal: { quote: 0n, base: 0n, shares: 0n } };
    if (!existing) {
      await program.methods.initLedger(Array.from(p.pk)).accounts({ owner: p.kp.publicKey, pool }).signers([p.kp]).rpc({ commitment: "confirmed" });
      return u;
    }
    if (existing.exited) throw new Error(`${name}'s ledger exited the pool; move ${FIXTURES_PATH} aside to start over`);
    expect(Buffer.from(existing.x25519).equals(Buffer.from(p.pk)), `${name}'s ledger key matches the fixture`).to.equal(true);
    // A request a crashed run left in flight lands on its own; wait for it.
    for (let i = 0; existing.pendingSince.toNumber() !== 0; i++) {
      if (i === 150) throw new Error(`${name}'s ledger still has a pending request after 60 s`);
      await sleep(400);
      existing = (await program.account.ledger.fetch(ledger, "confirmed"))!;
    }
    // A delegate left from the last run would own the agent's copy of the opening; the suite
    // expects no delegate until it sets one. The agent copy moves back to the owner's key at the
    // next MPC step, which comes before the first check of both copies.
    if (!existing.delegate.equals(PublicKey.default)) {
      await program.methods.revokeDelegate().accountsPartial({ owner: p.kp.publicKey, ledger }).signers([p.kp]).rpc({ commitment: "confirmed" });
    }
    if (existing.funded) {
      const o = await opening(u);
      expect(o.commitment.equals(commitment(o.quote, o.base, o.shares, o.salt)), `${name}'s opening matches its commitment`).to.equal(true);
      u.bal = { quote: o.quote, base: o.base, shares: o.shares };
    }
    console.log(`  reusing ${name}'s ledger: ${u.bal.quote} quote, ${u.bal.base} base, ${u.bal.shares} shares`);
    return u;
  }

  /** Decrypt the owner's (or, with `as`, the agent's) copy of the opening, offline. */
  async function opening(u: User, as: "owner" | "agent" = "owner", cipher?: RescueCipher) {
    const l = LOCALNET ? await program.account.ledger.fetch(u.ledger, "confirmed") : program.coder.accounts.decode("ledger", (await infoAt(u.ledger))!.data);
    const n = BigInt((as === "owner" ? l.openingNonce : l.agentOpeningNonce).toString());
    const nonce = Buffer.alloc(16);
    nonce.writeBigUInt64LE(n & ((1n << 64n) - 1n), 0);
    nonce.writeBigUInt64LE(n >> 64n, 8);
    const cts = (as === "owner" ? l.opening : l.agentOpening).map((c: number[]) => Uint8Array.from(c));
    const [quote, base, shares, salt, ok] = (cipher ?? u.cipher).decrypt(cts, nonce);
    return { quote, base, shares, salt, ok: ok === 1n, commitment: Buffer.from(l.commitment), ledger: l };
  }

  /** SHA3-256(quote ‖ base ‖ shares ‖ salt), the 40 bytes the circuits and the program hash. */
  function commitment(quote: bigint, base: bigint, shares: bigint, salt: bigint): Buffer {
    const msg = Buffer.alloc(40);
    msg.writeBigUInt64LE(quote, 0);
    msg.writeBigUInt64LE(base, 8);
    msg.writeBigUInt64LE(shares, 16);
    msg.writeBigUInt64LE(salt & ((1n << 64n) - 1n), 24);
    msg.writeBigUInt64LE(salt >> 64n, 32);
    return Buffer.from(sha3_256(msg));
  }

  /** Both copies of the opening agree with what the test tracked, and the commitment opens. */
  async function expectBalances(u: User, ok = true, agentCipher?: RescueCipher) {
    const o = await opening(u);
    expect([o.quote, o.base, o.shares, o.ok]).to.deep.equal([u.bal.quote, u.bal.base, u.bal.shares, ok]);
    expect(o.commitment.equals(commitment(o.quote, o.base, o.shares, o.salt))).to.equal(true);
    const a = await opening(u, "agent", agentCipher);
    expect([a.quote, a.base, a.shares, a.salt, a.ok]).to.deep.equal([o.quote, o.base, o.shares, o.salt, o.ok]);
    return o;
  }

  const deposit = (u: User, isBase: boolean, n: bigint) =>
    mpcStep(`deposit ${isBase ? "base" : "quote"}`, u.kp, (offset) =>
      program.methods
        .deposit(offset, isBase, new anchor.BN(n.toString()))
        .accountsPartial({ payer: u.kp.publicKey, pool, ledger: u.ledger, source: isBase ? u.base : u.quote, custody: isBase ? custodyBase : custodyQuote, ...arciumAccounts("deposit_v2", offset) })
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
      .accountsPartial({ payer: signer.kp.publicKey, pool, ledger: u.ledger, reserveBase, reserveQuote, ...arciumAccounts("swap_v2", offset) })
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

  /** Queue an encrypted liquidity order: `add` moves `n` of one asset from custody into the reserve
   *  for shares; otherwise `n` shares go back to custody as that asset. */
  const queueProvide = async (u: User, add: boolean, isBase: boolean, n: bigint, offset: anchor.BN, signer: Party = u, skipPreflight = true, refresh = true) => {
    if (refresh) await freshPrice();
    const nonce = randomBytes(16);
    const cts = signer.cipher.encrypt([add ? 1n : 0n, isBase ? 1n : 0n, n], nonce);
    return program.methods
      .provide(offset, Array.from(signer.pk), new anchor.BN(deserializeLE(nonce).toString()), cts.map((c) => Array.from(c)))
      .accountsPartial({ payer: signer.kp.publicKey, pool, ledger: u.ledger, reserveBase, reserveQuote, ...arciumAccounts("provide_v2", offset) })
      .signers([signer.kp])
      .rpc({ skipPreflight, commitment: "confirmed" });
  };
  /** Pass `refresh = false` after `freshPrice()` + `shareTerms()`, so the order is priced at the
   *  same price the expected shares were worked out at (on devnet each refresh moves the price). */
  const provide = (u: User, add: boolean, isBase: boolean, n: bigint, signer: Party = u, label?: string, refresh = true) =>
    mpcStep(label ?? `provide (${add ? "add" : "remove"} ${isBase ? "base" : "quote"})`, signer.kp, (o) => queueProvide(u, add, isBase, n, o, signer, true, refresh));
  /** The reserve's total shares and value right now: what an order queued now is priced against. */
  const shareTerms = async () => {
    const t = await poolTokens();
    const p = await program.account.pool.fetch(pool, "confirmed");
    return { T: BigInt(p.totalShares.toString()), RV: reserveValue(t.reserveBase, t.reserveQuote), protocol: BigInt(p.protocolShares.toString()) };
  };

  const queueWithdraw = (u: User, isBase: boolean, n: bigint, offset: anchor.BN, destination?: PublicKey, skipPreflight = true) =>
    program.methods
      .withdraw(offset, isBase, new anchor.BN(n.toString()))
      .accountsPartial({ payer: u.kp.publicKey, pool, ledger: u.ledger, destination: destination ?? (isBase ? u.base : u.quote), ...arciumAccounts("withdraw_v2", offset) })
      .signers([u.kp])
      .rpc({ skipPreflight, commitment: "confirmed" });

  const queueSettle = (offset: anchor.BN, skipPreflight = true) =>
    program.methods
      .settleEpoch(offset)
      .accountsPartial({ payer: lp.publicKey, pool, ...arciumAccounts("settle_epoch_v2", offset) })
      .signers([lp])
      .rpc({ skipPreflight, commitment: "confirmed" });

  /** Wait out the epoch, settle, and return the revealed net. */
  async function settle(): Promise<{
    quoteNetIn: boolean;
    quoteAmount: anchor.BN;
    baseNetIn: boolean;
    baseAmount: anchor.BN;
    sharesNetMinted: boolean;
    sharesAmount: anchor.BN;
    shareValueE9: anchor.BN;
  }> {
    // With swaps still in flight a due settle only closes the epoch and queues
    // nothing, so wait for every swap callback first.
    while ((await program.account.pool.fetch(pool, "confirmed")).swapsPending > 0) await sleep(400);
    const p = await program.account.pool.fetch(pool, "confirmed");
    while ((await conn.getSlot("confirmed")) < Number(p.epochStartSlot) + EPOCH_SLOTS) await sleep(400);
    const settled = awaitEvent(program, "epochSettled");
    await mpcStep("settle_epoch", lp, queueSettle);
    return settled;
  }

  /** Protocol liquidity: both reserve accounts go in, because the value per share depends on both. */
  const liquidity = async (add: boolean, isBase: boolean, n: bigint) => {
    await freshPrice();
    return (add ? program.methods.seedLiquidity(isBase, new anchor.BN(n.toString())) : program.methods.removeLiquidity(isBase, new anchor.BN(n.toString())))
      .accountsPartial({ lpAuthority: lp.publicKey, pool, reserveBase, reserveQuote, lpToken: isBase ? lpBase : lpQuote })
      .signers([lp])
      .rpc({ commitment: "confirmed" });
  };

  /** Devnet: fetch the latest signed SOL/USD update from Hermes and post it into the shard-0 push
   *  account (`PYTH_SOL_USD_ACCOUNT`) through Pyth's push oracle, signed and paid by the provider
   *  wallet. The builder closes the encoded VAA account it opens, so only fees are spent. */
  let pythReceiver: InstanceType<typeof PythSolanaReceiver> | undefined;
  async function pushPythPrice() {
    if (LOCALNET) return;
    const accessToken = process.env.PYTH_API_KEY;
    if (!accessToken) throw new Error("PYTH_API_KEY is not set: Hermes refuses unauthenticated price updates (put it in .env.devnet)");
    pythReceiver ??= new PythSolanaReceiver({ connection: conn, wallet: provider.wallet as any });
    expect(pythReceiver.getPriceFeedAccountAddress(0, PYTH_SOL_USD_FEED).equals(PYTH_SOL_USD_ACCOUNT), "shard-0 SOL/USD push account").to.equal(true);
    const hermes = new HermesClient(HERMES_URL, { accessToken });
    // The builder sends several transactions in turn (open and write the encoded VAA, then post and
    // close it). A load-balanced RPC can simulate the post on a node that hasn't seen the VAA yet
    // (WrongVaaOwner): close what the failed attempt left open, then retry once with a fresh update.
    for (let attempt = 1; ; attempt++) {
      try {
        const upd = await hermes.getLatestPriceUpdates(["0x" + PYTH_SOL_USD_FEED.toString("hex")], { encoding: "base64" });
        const builder = pythReceiver.newTransactionBuilder({ closeUpdateAccounts: true });
        await builder.addUpdatePriceFeed(upd.binary.data, 0);
        const txs = await builder.buildVersionedTransactions({ computeUnitPriceMicroLamports: 1 });
        await pythReceiver.provider.sendAll(txs, { commitment: "confirmed" });
        return;
      } catch (e) {
        await closeStrayVaas();
        if (attempt >= 2) throw e;
        console.log(`  Pyth price post failed (${String((e as Error).message).split("\n")[0].slice(0, 80)}); retrying once`);
        await sleep(2_000);
      }
    }
  }

  /** Encoded VAA accounts this wallet opened and a failed Pyth post never closed: close them, which
   *  returns their rent. Returns the lamports recovered. */
  async function closeStrayVaas(): Promise<number> {
    if (LOCALNET || !pythReceiver) return 0;
    const receiver = pythReceiver;
    const me = provider.wallet.publicKey;
    // EncodedVaa: 8-byte discriminator, 1-byte status, then the write authority.
    const stray = await conn.getProgramAccounts(receiver.wormhole.programId, { commitment: "confirmed", filters: [{ memcmp: { offset: 9, bytes: me.toBase58() } }], dataSlice: { offset: 0, length: 0 } });
    let got = 0;
    for (const { pubkey, account } of stray) {
      try {
        const ix = await receiver.buildCloseEncodedVaaInstruction(pubkey);
        await provider.sendAndConfirm(new Transaction().add(ix.instruction), ix.signers, { commitment: "confirmed" });
        got += account.lamports;
      } catch (e) {
        console.log(`  couldn't close stray encoded VAA ${pubkey.toBase58()}: ${String((e as Error).message).split("\n")[0].slice(0, 80)}`);
      }
    }
    return got;
  }

  /** Devnet: pull the live Pyth price into the pool and use it for the next expectations. Localnet:
   *  the stub price was set once and never changes. */
  async function freshPrice() {
    if (LOCALNET) return;
    await pushPythPrice();
    const sig = await program.methods
      .refreshPrice()
      .accountsPartial({ pool, priceUpdate: PYTH_SOL_USD_ACCOUNT, reserveBase, reserveQuote })
      .rpc({ commitment: "confirmed" });
    // Read the price from a node that has reached the refresh, not one still holding the old price.
    await noteSlot(sig);
    px = BigInt(program.coder.accounts.decode("pool", (await infoAt(pool))!.data).price.toString());
  }

  after(async () => {
    if (LOCALNET) {
      try {
        await docker(`docker start ${CLUSTER_NODES.join(" ")}`);
      } catch {}
    }
    await giveBack();
    console.log("\n=== shade_pool measurements ===");
    console.table(steps.map((s) => ({ step: s.step, seconds: s.seconds.toFixed(2), queueCu: s.queueCu ?? "", callbackCu: s.callbackCu ?? "" })));
    fs.writeFileSync("pool-measurements.json", JSON.stringify(steps, null, 2));
  });

  it("sets up circuits, test mints, the pool, its liquidity and the first epoch", async () => {
    loadFixtures();
    for (const c of CIRCUITS) {
      const t0 = Date.now();
      const source = await initCompDef(c);
      console.log(`  comp def ${c}: ${((Date.now() - t0) / 1000).toFixed(1)} s, circuit source ${source}`);
    }
    // On devnet the cluster runs keygen after `arcium deploy` inits the MXE, which can take minutes.
    mxePublicKey = await getMXEPublicKeyWithRetry(provider, program.programId, LOCALNET ? 40 : 300, LOCALNET ? 500 : 1000);
    baseMint = await testMint("base", BASE_DECIMALS);
    quoteMint = await testMint("quote", QUOTE_DECIMALS);
    [pool] = PublicKey.findProgramAddressSync([Buffer.from(POOL_SEED), baseMint.toBuffer(), quoteMint.toBuffer()], program.programId);
    const pda = (seed: string, mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from(seed), pool.toBuffer(), mint.toBuffer()], program.programId)[0];
    [custodyBase, custodyQuote, reserveBase, reserveQuote] = [pda("custody", baseMint), pda("custody", quoteMint), pda("reserve", baseMint), pda("reserve", quoteMint)];

    const reused = await program.account.pool.fetchNullable(pool, "confirmed");
    if (reused) {
      expect(reused.exitMode, `the reused pool ${pool.toBase58()} is in exit mode; move ${FIXTURES_PATH} aside to start over`).to.equal(false);
      console.log(`  reusing pool ${pool.toBase58()} (epoch ${reused.epoch})`);
    } else {
      await prepareHub(program, lp, [baseMint, quoteMint]);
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
      await makePoolLegacy(program, lp, pool, baseMint, quoteMint);
    }
    const p = await program.account.pool.fetch(pool);
    expect(p.custodyBase.equals(custodyBase) && p.reserveQuote.equals(reserveQuote)).to.equal(true);
    expect(p.lpAuthority.equals(lp.publicKey)).to.equal(true);

    // A reused pool can hold custody (users' balances) and, if a run stopped early, an open epoch
    // or reserve: everything below is checked against these.
    const start = await poolTokens();

    // Price the pool first: protocol shares are minted at the reserve's value, and base is valued
    // at the price.
    if (LOCALNET) {
      // set_price exists only in the localnet build, so it isn't in a devnet build's IDL.
      await (program.methods as any).setPrice(new anchor.BN(PRICE.toString()), 0).accounts({ priceAuthority: lp.publicKey, pool }).signers([lp]).rpc({ commitment: "confirmed" });
    } else {
      await freshPrice();
      console.log(`  devnet pool priced from Pyth: ${px} quote units per base`);
    }

    // The LP (the user, on devnet) seeds both sides of the reserve: 10 base and 3,000 quote on
    // localnet, 0.1 and 30 on devnet, and is credited protocol shares at the value per share.
    lpBase = await tokenAccount(baseMint, lp, sc(100n * BASE_SCALE));
    lpQuote = await tokenAccount(quoteMint, lp, sc(100_000_000_000n));
    // On devnet each `liquidity` call refreshes the Pyth price first, so each seed is valued at the
    // price it ran at: keep the token snapshots and value them at that price, not at a later `px`.
    // The tests size their orders for localnet's stub price (150 quote per base). At devnet's live
    // price 10 base is worth less, and a reserve that thin in base refuses buys the tests expect to
    // fill (the circuit's solvency check), so on devnet seed the same value of base instead. The
    // base mint is a test mint: this costs no SOL, and the LP takes it all back at the end.
    const seedBaseAmount = LOCALNET ? sc(10n * BASE_SCALE) : (sc(10n * BASE_SCALE) * PRICE) / px;
    const before = await shareTerms();
    const beforeTokens = await poolTokens();
    await liquidity(true, true, seedBaseAmount);
    const pxBase = px;
    const mid = await shareTerms();
    const midTokens = await poolTokens();
    await liquidity(true, false, sc(3_000_000_000n));
    const pxQuote = px;
    const seededTerms = await shareTerms();
    const seedBase = (seedBaseAmount * pxBase) / BASE_SCALE;
    const rvBefore = beforeTokens.reserveQuote + (beforeTokens.reserveBase * pxBase) / BASE_SCALE;
    const rvMid = midTokens.reserveQuote + (midTokens.reserveBase * pxQuote) / BASE_SCALE;
    const expectBase = before.T === 0n || rvBefore === 0n ? seedBase : (seedBase * before.T) / rvBefore;
    const expectQuote = mid.T === 0n || rvMid === 0n ? sc(3_000_000_000n) : (sc(3_000_000_000n) * mid.T) / rvMid;
    expect(seededTerms.T - before.T, "protocol shares minted at the value per share").to.equal(expectBase + expectQuote);
    expect(seededTerms.protocol - before.protocol).to.equal(expectBase + expectQuote);
    // A stranger can't touch the reserve.
    const stranger = party("stranger").kp;
    await fundFees(stranger);
    await expectFail(
      () =>
        program.methods
          .removeLiquidity(false, new anchor.BN(1))
          .accountsPartial({ lpAuthority: stranger.publicKey, pool, reserveBase, reserveQuote, lpToken: lpQuote })
          .signers([stranger])
          .rpc(),
      "NotAuthorized",
    );

    if (!reused?.flowSeeded) {
      await mpcStep("settle_epoch (seed)", lp, queueSettle); // makes the first encrypted zero inside MPC
      expect((await program.account.pool.fetch(pool)).flowSeeded).to.equal(true);
    }
    // A run that stopped mid-epoch left orders behind: settle them first.
    const seeded = await program.account.pool.fetch(pool, "confirmed");
    let leftover = { quote: 0n, base: 0n };
    if (seeded.ordersInEpoch > 0) {
      console.log(`  settling ${seeded.ordersInEpoch} orders a previous run left open`);
      const e = await settle();
      const q = BigInt(e.quoteAmount.toString()), b = BigInt(e.baseAmount.toString());
      leftover = { quote: e.quoteNetIn ? q : -q, base: e.baseNetIn ? b : -b };
    }
    // Nothing to settle: refused until an order arrives.
    await expectFail(() => queueSettle(new anchor.BN(randomBytes(8), "hex"), false), "EpochNotReady");
    expect(await poolTokens()).to.deep.equal({
      custodyBase: start.custodyBase - leftover.base,
      custodyQuote: start.custodyQuote - leftover.quote,
      reserveBase: start.reserveBase + leftover.base + seedBaseAmount,
      reserveQuote: start.reserveQuote + leftover.quote + sc(3_000_000_000n),
    });
  });

  it("deposits move tokens into custody and credit both openings", async () => {
    for (const name of ["a", "b", "c"] as const) users.push(await newUser(sc(2_000_000_000n), sc(20n * BASE_SCALE), name));
    const [a, b, c] = users;
    const before = await poolTokens();
    await deposit(a, false, sc(1_000_000_000n)); // 1,000 quote (10 on devnet)
    await deposit(b, false, sc(1_000_000_000n));
    await deposit(c, true, sc(10n * BASE_SCALE)); // 10 base (0.1 on devnet)
    await expectBalances(a);
    await expectBalances(c);
    await deposit(a, true, sc(1n * BASE_SCALE)); // a second deposit adds to the stored ciphertext
    await expectBalances(a);
    expect(await poolTokens()).to.include({ custodyQuote: before.custodyQuote + sc(2_000_000_000n), custodyBase: before.custodyBase + sc(11n * BASE_SCALE) });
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
    await Promise.all(offsets.map((o) => finalized(o)));
    steps.push({ step: "3 swaps queued concurrently (wall clock)", seconds: (Date.now() - t0) / 1000 });
    for (const o of offsets) await claimRent(o);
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

    // The net the settle should move, at the batch's price: worked out now, because `liquidity`
    // below refreshes the price (on devnet it moves) and the orders were filled at this one.
    const [[, , qa], [, , qb], [, , bc]] = orders;
    const quoteNet = qa + qb - sellOut(bc); // users paid in
    const baseNet = buyOut(qa) + buyOut(qb) - bc; // users took out
    const pxBatch = px;

    // Withdrawing before the epoch settles is refused (custody may not hold the fill yet), and so
    // is removing liquidity.
    await expectFail(() => queueWithdraw(a, true, 1n, new anchor.BN(randomBytes(8), "hex"), undefined, false), "Unsettled");
    await expectFail(() => liquidity(false, false, 1n), "EpochOpen");

    const e = await settle();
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
    const value = (q: bigint, s: bigint) => q + (s * pxBatch) / BASE_SCALE;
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

  it("liquidity moves: custody into the reserve for shares, netted with a swap; only the net moves and the fee raises the value per share", async () => {
    const [a, b, c] = users;
    await freshPrice(); // one price for the whole batch
    const before = await poolTokens();
    const { T, RV } = await shareTerms();
    const valueBefore = BigInt((await program.account.pool.fetch(pool, "confirmed")).shareValueE9.toString());
    const qAdd = sc(400_000_000n); // b: 400 quote into the reserve
    const xAdd = sc(2n * BASE_SCALE); // c: 2 base into the reserve
    const qs = sc(100_000_000n); // a: an ordinary swap in the same epoch
    const offsets = [0, 1, 2].map(() => new anchor.BN(randomBytes(8), "hex"));
    [b, c, a].forEach((u, i) => track(offsets[i], u.kp));
    const sigs = await Promise.all([
      queueProvide(b, true, false, qAdd, offsets[0], b, true, false),
      queueProvide(c, true, true, xAdd, offsets[1], c, true, false),
      queueSwap(a, true, qs, offsets[2], a, true, false),
    ]);
    await Promise.all(offsets.map((o) => finalized(o)));
    for (const o of offsets) await claimRent(o);
    const mintedB = sharesMinted(false, qAdd, T, RV);
    const mintedC = sharesMinted(true, xAdd, T, RV);
    expect(mintedB > 0n && mintedC > 0n).to.equal(true);
    b.bal.quote -= qAdd;
    b.bal.shares += mintedB;
    c.bal.base -= xAdd;
    c.bal.shares += mintedC;
    filled(a, true, qs);
    for (const u of [a, b, c]) await expectBalances(u);

    // Before settle: no token moved, and no amount appears in any order or ledger.
    expect(await poolTokens()).to.deep.equal(before);
    const leaks = [le64(qAdd), le64(xAdd), le64(mintedB), le64(mintedC), le64(qs)];
    for (const sig of sigs) {
      const raw = await rawTx(sig);
      for (const needle of leaks) expect(raw.includes(needle), `order bytes in ${sig}`).to.equal(false);
    }
    for (const u of [a, b, c]) {
      const data = (await conn.getAccountInfo(u.ledger, "confirmed"))!.data;
      for (const needle of leaks) expect(data.includes(needle), "order bytes in a ledger").to.equal(false);
    }
    // Unshielding waits for the liquidity move's epoch too.
    await expectFail(() => queueWithdraw(b, false, 1n, new anchor.BN(randomBytes(8), "hex"), undefined, false), "Unsettled");

    const e = await settle();
    const baseIn = xAdd;
    const baseOut = buyOut(qs);
    expect([e.quoteNetIn, e.quoteAmount.toString()]).to.deep.equal([true, (qAdd + qs).toString()]);
    expect([e.baseNetIn, e.baseAmount.toString()]).to.deep.equal([baseIn >= baseOut, (baseIn >= baseOut ? baseIn - baseOut : baseOut - baseIn).toString()]);
    expect([e.sharesNetMinted, e.sharesAmount.toString()]).to.deep.equal([true, (mintedB + mintedC).toString()]);
    const after = await poolTokens();
    expect(after).to.deep.equal({
      custodyQuote: before.custodyQuote - qAdd - qs,
      reserveQuote: before.reserveQuote + qAdd + qs,
      custodyBase: before.custodyBase - baseIn + baseOut,
      reserveBase: before.reserveBase + baseIn - baseOut,
    });
    const settled = await shareTerms();
    expect(settled.T).to.equal(T + mintedB + mintedC);
    // Every rounding and the swap fee went the pool's way, so a share is worth more than before.
    // (On devnet the price moves between refreshes and moves the value with it.)
    if (LOCALNET) expect(BigInt(e.shareValueE9.toString()) > valueBefore, `share value ${e.shareValueE9} > ${valueBefore}`).to.equal(true);
    console.log(`  shares: b ${mintedB}, c ${mintedC}; value per share ${valueBefore} → ${e.shareValueE9} (e9)`);

    // The protocol can never take users' shares out with its own: asking for more than its shares
    // are worth is refused.
    const protocolValue = (settled.protocol * settled.RV) / settled.T;
    await expectFail(() => liquidity(false, false, protocolValue + sc(100_000_000n)), "NotEnoughShares");

    // Shares back to custody: b takes half its shares out as base. c asks to burn more shares than
    // it holds: refused inside the circuit, visible only in the openings.
    const half = b.bal.shares / 2n;
    await freshPrice();
    const terms = await shareTerms();
    const paid = sharesPaid(true, half, terms.T, terms.RV);
    await provide(b, false, true, half, b, undefined, false);
    b.bal.shares -= half;
    b.bal.base += paid;
    await expectBalances(b);
    await provide(c, false, false, c.bal.shares + 1n, c, "provide (refused: shares)");
    await expectBalances(c, false);
    const tokens = await poolTokens();
    const e2 = await settle();
    expect([e2.baseNetIn, e2.baseAmount.toString(), e2.sharesNetMinted, e2.sharesAmount.toString()]).to.deep.equal([false, paid.toString(), false, half.toString()]);
    expect(await poolTokens()).to.deep.equal({ ...tokens, custodyBase: tokens.custodyBase + paid, reserveBase: tokens.reserveBase - paid });
    expect((await shareTerms()).T).to.equal(terms.T - half);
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
    const whale = await newUser(sc(5_000_000_000n), 0n, "whale");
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
    agent = party("agent");
    await fundPayer(agent.kp, false);
    // The delegate's trade count survives revoke and set_delegate within a day, so a reused ledger
    // may already have used some of today's trades. Allow 3 more than that.
    const l = await program.account.ledger.fetch(a.ledger, "confirmed");
    const today = Math.floor((await conn.getBlockTime(await conn.getSlot("confirmed")))! / 86_400);
    const usedToday = l.day.toNumber() === today ? l.tradesToday : 0;
    await program.methods
      .setDelegate(agent.kp.publicKey, Array.from(agent.pk), new anchor.BN(sc(200_000_000n).toString()), new anchor.BN(sc(BASE_SCALE).toString()), usedToday + 3, false)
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
    // Moving liquidity needs the owner's say-so, separately from swapping.
    await expectFail(() => queueProvide(a, true, false, 1n, new anchor.BN(randomBytes(8), "hex"), agent, false), "ProvideNotAllowed");
    // With it (and room for two more orders today), the agent moves a's custody into the reserve.
    await program.methods
      .setDelegate(agent.kp.publicKey, Array.from(agent.pk), new anchor.BN(sc(200_000_000n).toString()), new anchor.BN(sc(BASE_SCALE).toString()), usedToday + 5, true)
      .accounts({ owner: a.kp.publicKey, ledger: a.ledger })
      .signers([a.kp])
      .rpc({ commitment: "confirmed" });
    {
      await freshPrice();
      const { T, RV } = await shareTerms();
      await provide(a, true, false, sc(10_000_000n), agent, "provide (delegate)", false);
      a.bal.quote -= sc(10_000_000n);
      a.bal.shares += sharesMinted(false, sc(10_000_000n), T, RV);
      await expectBalances(a, true, agent.cipher);
    }
    // An order encrypted to the owner's key but signed by the agent is refused.
    await freshPrice();
    await expectFail(
      () => {
        const nonce = randomBytes(16);
        const cts = agent.cipher.encrypt([1n, 1n], nonce);
        const offset = new anchor.BN(randomBytes(8), "hex");
        return program.methods
          .swap(offset, Array.from(a.pk), new anchor.BN(deserializeLE(nonce).toString()), cts.map((c) => Array.from(c)))
          .accountsPartial({ payer: agent.kp.publicKey, pool, ledger: a.ledger, reserveBase, reserveQuote, ...arciumAccounts("swap_v2", offset) })
          .signers([agent.kp])
          .rpc();
      },
      "WrongKey",
    );
    // A stranger can't swap on a's ledger.
    const s = party("stranger");
    await fundFees(s.kp);
    await expectFail(() => queueSwap(a, true, 1n, new anchor.BN(randomBytes(8), "hex"), s, false), "NotAuthorized");
    // The agent can't withdraw a's funds: the withdraw accounts tie the ledger to the signer.
    const offset = new anchor.BN(randomBytes(8), "hex");
    await expectFail(
      () =>
        program.methods
          .withdraw(offset, false, new anchor.BN(1))
          .accountsPartial({ payer: agent.kp.publicKey, pool, ledger: a.ledger, destination: a.quote, ...arciumAccounts("withdraw_v2", offset) })
          .signers([agent.kp])
          .rpc(),
      "Error",
    );
    await settle();
  });

  it("after revoke the agent can't swap, provide or re-grant itself, and the next step seals its copy to the owner", async () => {
    const [a] = users;
    const before = await program.account.ledger.fetch(a.ledger, "confirmed");
    // Only the owner revokes.
    await expectFail(() => program.methods.revokeDelegate().accountsPartial({ owner: agent.kp.publicKey, ledger: a.ledger }).signers([agent.kp]).rpc(), "NotAuthorized");
    await program.methods.revokeDelegate().accountsPartial({ owner: a.kp.publicKey, ledger: a.ledger }).signers([a.kp]).rpc({ commitment: "confirmed" });
    const l = await program.account.ledger.fetch(a.ledger, "confirmed");
    expect(l.delegate.equals(PublicKey.default)).to.equal(true);
    expect(Buffer.from(l.delegateX25519).equals(Buffer.alloc(32))).to.equal(true);
    expect([l.maxInQuote.toString(), l.maxInBase.toString(), l.maxTradesPerDay, l.delegateCanProvide]).to.deep.equal(["0", "0", 0, false]);

    // The revoked agent's orders are refused before anything is queued.
    await expectFail(() => queueSwap(a, true, sc(1_000_000n), new anchor.BN(randomBytes(8), "hex"), agent, false), "NotAuthorized");
    await expectFail(() => queueProvide(a, true, false, 1n, new anchor.BN(randomBytes(8), "hex"), agent, false), "NotAuthorized");
    // It can't hand itself access back.
    await expectFail(
      () =>
        program.methods
          .setDelegate(agent.kp.publicKey, Array.from(agent.pk), new anchor.BN(1), new anchor.BN(1), 1, false)
          .accountsPartial({ owner: agent.kp.publicKey, ledger: a.ledger })
          .signers([agent.kp])
          .rpc(),
      "NotAuthorized",
    );
    expect((await program.account.ledger.fetch(a.ledger, "confirmed")).delegate.equals(PublicKey.default)).to.equal(true);

    // The owner's next MPC step re-seals the agent copy under the owner's own key, so a revoked
    // agent can't read the new balance.
    const agentNonceBefore = BigInt(l.agentOpeningNonce.toString());
    await deposit(a, false, 1n);
    const o = await expectBalances(a, true, a.cipher);
    expect(BigInt(o.ledger.agentOpeningNonce.toString())).to.not.equal(agentNonceBefore);
    const asAgent = await opening(a, "agent", agent.cipher);
    expect([asAgent.quote, asAgent.base, asAgent.shares, asAgent.salt]).to.not.deep.equal([o.quote, o.base, o.shares, o.salt]);

    // Grant the same access back for the tests that follow; the next MPC step re-seals to the agent.
    await program.methods
      .setDelegate(before.delegate, Array.from(before.delegateX25519), before.maxInQuote, before.maxInBase, before.maxTradesPerDay, before.delegateCanProvide)
      .accountsPartial({ owner: a.kp.publicKey, ledger: a.ledger })
      .signers([a.kp])
      .rpc({ commitment: "confirmed" });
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

    // Someone else's token account: refused before anything is queued. Its owner's key is kept
    // (a fixture when persisting), so the account can be closed and its rent returned.
    const other = await tokenAccount(quoteMint, party("other").kp);
    await expectFail(() => queueWithdraw(a, false, 1n, new anchor.BN(randomBytes(8), "hex"), other, false), "WrongAccount");
  });

  // Persistent fixtures only: empty every ledger, so the next run starts near zero and custody
  // doesn't build up. Shares go back to custody first (one epoch each, so no two payouts compete for
  // the same reserve), then custody comes out.
  (PERSIST ? it : it.skip)("each user takes its shares back to custody, then everything out, and custody ends empty", async () => {
    for (const u of users) {
      const o = await opening(u);
      expect([o.quote, o.base, o.shares]).to.deep.equal([u.bal.quote, u.bal.base, u.bal.shares]);
      if (o.shares === 0n) continue;
      await freshPrice();
      const { T, RV } = await shareTerms();
      const asBase = sharesPaid(false, o.shares, T, RV) > (await poolTokens()).reserveQuote;
      const paid = sharesPaid(asBase, o.shares, T, RV);
      await provide(u, false, asBase, o.shares, u, "provide (end of run)", false);
      u.bal.shares = 0n;
      if (asBase) u.bal.base += paid;
      else u.bal.quote += paid;
      await expectBalances(u, true, u === users[0] ? agent.cipher : undefined);
      await settle();
    }
    for (const u of users) {
      const o = await opening(u);
      if (o.quote > 0n) await mpcStep("withdraw (end of run)", u.kp, (off) => queueWithdraw(u, false, o.quote, off));
      if (o.base > 0n) await mpcStep("withdraw (end of run)", u.kp, (off) => queueWithdraw(u, true, o.base, off));
      u.bal = { quote: 0n, base: 0n, shares: 0n };
      if (o.quote > 0n || o.base > 0n) await expectBalances(u, true, u === users[0] ? agent.cipher : undefined);
    }
    expect(await poolTokens(), "custody holds exactly the users' balances, which are now zero").to.include({ custodyQuote: 0n, custodyBase: 0n });
  });

  // Devnet and persistent localnet: the fresh-localnet escape-hatch test below already ends with
  // the LP taking its share of the reserve back, and it would leave a reused pool in exit mode for
  // good. Users have taken their shares out above, so the protocol owns every share left.
  (LOCALNET && !PERSIST ? it.skip : it)("the LP takes its liquidity back once the epoch is settled", async () => {
    const terms = await shareTerms();
    expect(terms.protocol, "the protocol holds every share left").to.equal(terms.T);
    // Base first: its value rounds up when burning, which the quote that follows absorbs exactly.
    await liquidity(false, true, (await poolTokens()).reserveBase);
    await liquidity(false, false, (await poolTokens()).reserveQuote);
    expect(await poolTokens()).to.include({ reserveQuote: 0n, reserveBase: 0n });
  });

  // Fresh localnet only: it stops the cluster's Docker nodes, and leaves the pool in exit mode.
  (LOCALNET && !PERSIST ? it : it.skip)("escape hatch: a stalled cluster lets anyone enter exit mode; owners exit from their openings, drawing on the reserve for an unsettled epoch", async () => {
    const [a, b, c] = users;
    // An epoch that never settles: c sells 2 base. The quote c is owed still sits in the reserve.
    await swap(c, false, 2n * BASE_SCALE);
    filled(c, false, 2n * BASE_SCALE);
    await expectBalances(c);

    await docker(`docker stop ${CLUSTER_NODES.join(" ")}`);
    const offset = new anchor.BN(randomBytes(8), "hex");
    track(offset, b.kp);
    await queueWithdraw(b, false, 10_000_000n, offset);
    await expectFail(() => program.methods.enterExitMode().accounts({ caller: lp.publicKey, pool, ledger: b.ledger, perpLedger: null }).signers([lp]).rpc(), "NotStalled");
    await waitSlots(STALL_SLOTS + 2);
    await program.methods.enterExitMode().accounts({ caller: c.kp.publicKey, pool, ledger: b.ledger, perpLedger: null }).signers([c.kp]).rpc({ commitment: "confirmed" });
    console.log(`  exit mode entered by an unrelated user after ${STALL_SLOTS} stalled slots`);

    const tokensBefore = await poolTokens();
    let paidQuote = 0n;
    let paidBase = 0n;
    for (const u of users) {
      const o = await opening(u);
      expect([o.quote, o.base, o.shares]).to.deep.equal([u.bal.quote, u.bal.base, u.bal.shares]); // b's pending withdrawal never ran
      if (u === a) {
        await expectFail(() => exitWithdraw(u, o.quote + 1n, o.base, o.shares, o.salt), "BadOpening");
        await expectFail(() => exitWithdraw(u, o.quote, o.base, o.shares + 1n, o.salt), "BadOpening");
      }
      const [q0, s0] = [await amount(u.quote), await amount(u.base)];
      await exitWithdraw(u, o.quote, o.base, o.shares, o.salt);
      expect([(await amount(u.quote)) - q0, (await amount(u.base)) - s0]).to.deep.equal([o.quote, o.base]);
      expect(BigInt((await program.account.ledger.fetch(u.ledger, "confirmed")).exitShares.toString()), "shares recorded for later").to.equal(o.shares);
      paidQuote += o.quote;
      paidBase += o.base;
      await expectFail(() => exitWithdraw(u, o.quote, o.base, o.shares, o.salt), "AlreadyExited");
    }
    const tokensAfter = await poolTokens();
    expect(tokensBefore.custodyQuote + tokensBefore.reserveQuote - (tokensAfter.custodyQuote + tokensAfter.reserveQuote)).to.equal(paidQuote);
    expect(tokensBefore.custodyBase + tokensBefore.reserveBase - (tokensAfter.custodyBase + tokensAfter.reserveBase)).to.equal(paidBase);
    expect(tokensAfter.reserveQuote < tokensBefore.reserveQuote, "the unsettled epoch's quote came from the reserve").to.equal(true);
    console.log(`  after all exits: custody quote ${tokensAfter.custodyQuote}, base ${tokensAfter.custodyBase}; reserve quote ${tokensAfter.reserveQuote}, base ${tokensAfter.reserveBase}`);

    // Shares wait out the owners' exit window, the protocol's included.
    const holder = users.find((u) => u.bal.shares > 0n)!;
    expect(holder, "some user holds shares").to.not.equal(undefined);
    await expectFail(() => liquidity(false, false, 1n), "LpExitTooEarly");
    await expectFail(() => exitRedeem(holder, false), "LpExitTooEarly");
    await waitSlots(LP_EXIT_DELAY_SLOTS + 1);

    // Then every share is redeemed at one frozen value per share, from the reserve only: custody,
    // which backs the custody claims, is never touched.
    const price = BigInt((await program.account.pool.fetch(pool, "confirmed")).exitPrice.toString());
    for (const u of users) {
      if (u.bal.shares === 0n) continue;
      const custody = await poolTokens();
      const [q0, s0] = [await amount(u.quote), await amount(u.base)];
      await exitRedeem(u, false);
      const after = await poolTokens();
      const got = { quote: (await amount(u.quote)) - q0, base: (await amount(u.base)) - s0 };
      expect(got.quote + (got.base * price) / BASE_SCALE > 0n, "a redemption pays something").to.equal(true);
      expect([after.custodyQuote, after.custodyBase], "custody untouched").to.deep.equal([custody.custodyQuote, custody.custodyBase]);
      expect([custody.reserveQuote - after.reserveQuote, custody.reserveBase - after.reserveBase]).to.deep.equal([got.quote, got.base]);
      await expectFail(() => exitRedeem(u, false), "NothingToRedeem");
    }
    // The protocol redeems its own shares the same way, and never more than they are worth.
    const p = await program.account.pool.fetch(pool, "confirmed");
    const worth = (BigInt(p.protocolShares.toString()) * BigInt(p.exitReserveValue.toString())) / BigInt(p.exitTotalShares.toString());
    await expectFail(() => liquidity(false, false, worth + 1_000_000n), "NotEnoughShares");
    const take = worth - 1n < (await poolTokens()).reserveQuote ? worth - 1n : (await poolTokens()).reserveQuote;
    await liquidity(false, false, take);

    // The cluster comes back and finishes b's stale withdrawal: it must change nothing.
    const bLedger = JSON.stringify(await program.account.ledger.fetch(b.ledger, "confirmed"));
    const bQuote = await amount(b.quote);
    await docker(`docker start ${CLUSTER_NODES.join(" ")}`);
    await sleep(30_000);
    expect(JSON.stringify(await program.account.ledger.fetch(b.ledger, "confirmed"))).to.equal(bLedger);
    expect(await amount(b.quote)).to.equal(bQuote);
    console.log(`  after the cluster restarts (30 s): b's exited ledger and tokens are unchanged`);
  });

  it("prices from Pyth on chain: permissionless refresh, pinned feed, and every guard that stands in front of it", async () => {
    // A second pool, so the stub-priced pool the rest of the suite uses is left alone. Same mints
    // would collide with its PDA, so this one gets its own pair. Reused, like the main pool, when
    // persisting.
    const b2 = await testMint("base2", BASE_DECIMALS);
    const q2 = await testMint("quote2", QUOTE_DECIMALS);
    const [pool2] = PublicKey.findProgramAddressSync([Buffer.from(POOL_SEED), b2.toBuffer(), q2.toBuffer()], program.programId);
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

    if (!(await program.account.pool.fetchNullable(pool2, "confirmed"))) {
      await prepareHub(program, lp, [b2, q2]);
      await program.methods
        .initPool(params(PYTH_SOL_USD_FEED, 100))
        .accounts({ payer: lp.publicKey, baseMint: b2, quoteMint: q2 })
        .signers([lp])
        .rpc({ commitment: "confirmed" });
    }

    // Decode the account independently of the program, so the assertion is a real cross-check of the
    // hand-written layout rather than the program agreeing with itself. On localnet it is a fixed
    // fixture; on devnet it is live, so it is read on both sides of the refresh and the copy whose
    // publish_time the pool stored is the one compared.
    const readUpdate = async () => (await conn.getAccountInfo(PYTH_SOL_USD_ACCOUNT, "confirmed"))!.data;
    await pushPythPrice();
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
    const stranger = party("stranger").kp;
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
    const [pool3] = PublicKey.findProgramAddressSync([Buffer.from(POOL_SEED), b3.toBuffer(), q3.toBuffer()], program.programId);
    const pda3 = (seed: string, mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from(seed), pool3.toBuffer(), mint.toBuffer()], program.programId)[0];
    const otherFeed = Buffer.from(PYTH_SOL_USD_FEED);
    otherFeed[0] ^= 0xff;
    await prepareHub(program, lp, [b3, q3]);
    await program.methods
      .initPool(params(otherFeed, 100))
      .accounts({ payer: lp.publicKey, baseMint: b3, quoteMint: q3 })
      .signers([lp])
      .rpc({ commitment: "confirmed" });
    await expectFail(() => refresh(pool3, PYTH_SOL_USD_ACCOUNT, pda3("reserve", b3), pda3("reserve", q3)), "FeedMismatch");

    // A confidence ceiling of zero refuses a real feed rather than quoting against it.
    const b4 = await createMint(conn, lp, lp.publicKey, null, BASE_DECIMALS, undefined, { commitment: "confirmed" });
    const q4 = await createMint(conn, lp, lp.publicKey, null, QUOTE_DECIMALS, undefined, { commitment: "confirmed" });
    const [pool4] = PublicKey.findProgramAddressSync([Buffer.from(POOL_SEED), b4.toBuffer(), q4.toBuffer()], program.programId);
    const pda4 = (seed: string, mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from(seed), pool4.toBuffer(), mint.toBuffer()], program.programId)[0];
    await prepareHub(program, lp, [b4, q4]);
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
    const [pool5] = PublicKey.findProgramAddressSync([Buffer.from(POOL_SEED), b5.toBuffer(), q5.toBuffer()], program.programId);
    const pda5 = (seed: string, mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from(seed), pool5.toBuffer(), mint.toBuffer()], program.programId)[0];
    await prepareHub(program, lp, [b5, q5]);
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

  function exitWithdraw(u: User, quote: bigint, base: bigint, shares: bigint, salt: bigint) {
    return program.methods
      .exitWithdraw(new anchor.BN(quote.toString()), new anchor.BN(base.toString()), new anchor.BN(shares.toString()), new anchor.BN(salt.toString()))
      .accountsPartial({ owner: u.kp.publicKey, pool, ledger: u.ledger, custodyBase, custodyQuote, reserveBase, reserveQuote, ownerBase: u.base, ownerQuote: u.quote })
      .signers([u.kp])
      .rpc({ commitment: "confirmed" });
  }

  function exitRedeem(u: User, preferBase: boolean) {
    return program.methods
      .exitRedeem(preferBase)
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
        deposit_v2: () => program.methods.initDepositCompDef(),
        swap_v2: () => program.methods.initSwapCompDef(),
        provide_v2: () => program.methods.initProvideCompDef(),
        settle_epoch_v2: () => program.methods.initSettleEpochCompDef(),
        withdraw_v2: () => program.methods.initWithdrawCompDef(),
      }[circuit];
      await method().accounts({ compDefAccount: compDefPDA, payer: lp.publicKey, mxeAccount, addressLookupTable: lutAddress }).signers([lp]).rpc({ commitment: "confirmed" });
    }
    if (LOCALNET) await uploadCircuit(provider, circuit, program.programId, fs.readFileSync(`build/${circuit}.arcis`), false, undefined, { commitment: "confirmed" });
    const def = await arciumProgram.account.computationDefinitionAccount.fetch(compDefPDA, "confirmed");
    const src = def.circuitSource as { offChain?: { 0: { source: string } } };
    return src.offChain ? `off-chain ${src.offChain[0].source}` : Object.keys(def.circuitSource).join(",");
  }

  /** Claim back the rent of any computation not claimed yet (to its payer); burn and close every
   *  throwaway token account (rent to REFUND_TO); sweep each throwaway signer's SOL to REFUND_TO,
   *  the LP paying the fees. Fixture signers and their token accounts are kept for the next run,
   *  unless POOL_SWEEP_ALL=1: then every fixture signer's token accounts, and the LP's for the
   *  fixture mints, are burned and closed, and the signers swept, wherever those accounts came from.
   *  What stays spent: fees, Arcium's per-step fee, ledger, pool and mint rent, and any computation
   *  that never finished. Never throws: it runs in `after`, failure or not. */
  async function giveBack() {
    const sol = (l: number) => (l / LAMPORTS_PER_SOL).toFixed(6);
    let claimed = 0, unclaimed = 0, closed = 0, swept = 0;
    // A Pyth post that failed partway (this run or an earlier one) can leave an encoded VAA open.
    pythReceiver ??= LOCALNET ? undefined : new PythSolanaReceiver({ connection: conn, wallet: provider.wallet as any });
    const vaaRent = await closeStrayVaas().catch(() => 0);
    if (vaaRent) console.log(`  closed stray Pyth encoded VAA accounts for ${sol(vaaRent)} SOL`);
    for (const { offset } of [...queued.values()]) {
      const comp = getComputationAccAddress(clusterOffset, offset);
      const lamports = (await conn.getAccountInfo(comp, "confirmed").catch(() => null))?.lamports ?? 0;
      const got = await claimRent(offset);
      claimed += got;
      if (!got) unclaimed += lamports;
    }

    const toClose = tokenAccounts.filter((t) => !t.persisted);
    const toSweep = [...throwaways];
    if (SWEEP_ALL && fixtures) {
      const f = fixtures;
      const mints = new Set(MINTS.map((m) => Keypair.fromSecretKey(Uint8Array.from(f.mints[m])).publicKey.toBase58()));
      for (const s of SIGNERS) toSweep.push(Keypair.fromSecretKey(Uint8Array.from(f.signers[s].secretKey)));
      for (const owner of [...toSweep.slice(throwaways.length), lp]) {
        const accs = await conn.getTokenAccountsByOwner(owner.publicKey, { programId: TOKEN_PROGRAM_ID }, "confirmed").catch(() => ({ value: [] }));
        for (const { pubkey, account } of accs.value) {
          const mint = AccountLayout.decode(account.data).mint;
          if (owner === lp && !mints.has(mint.toBase58())) continue; // the LP's own, unrelated accounts
          toClose.push({ account: pubkey, mint, owner, persisted: true });
        }
      }
    }
    const done = new Set<string>();
    for (const { account, mint, owner } of toClose) {
      if (done.has(account.toBase58())) continue;
      done.add(account.toBase58());
      try {
        const acc = await getAccount(conn, account, "confirmed");
        if (acc.amount > 0n) await burn(conn, lp, account, mint, owner, acc.amount, [], { commitment: "confirmed" });
        const lamports = await conn.getBalance(account, "confirmed");
        await closeAccount(conn, lp, account, REFUND_TO, owner, [], { commitment: "confirmed" });
        closed += lamports;
      } catch {}
    }
    for (const kp of toSweep) {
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
    let kept = "";
    if (fixtures && !SWEEP_ALL) {
      const f = fixtures;
      const held = await Promise.all(SIGNERS.map((s) => conn.getBalance(Keypair.fromSecretKey(Uint8Array.from(f.signers[s].secretKey)).publicKey, "confirmed").catch(() => 0)));
      kept = `; ${sol(held.reduce((a, b) => a + b, 0))} SOL kept in the ${SIGNERS.length} fixture signers for the next run (POOL_SWEEP_ALL=1 returns it)`;
    }
    console.log(
      `\n  give-back: claimed ${sol(claimed)} SOL of computation rent at the end (the rest was claimed after each step), closed token accounts for ${sol(closed)} SOL, ` +
        `swept ${sol(swept)} SOL from ${toSweep.length} test signers to ${REFUND_TO.toBase58()}` +
        kept +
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
