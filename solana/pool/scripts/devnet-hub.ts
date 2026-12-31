// Set up the hub after the v5 upgrade, and move the pools this wallet runs onto it. Prints what it would do
// and what that costs; sends only with --send. Devnet or a localnet.
//
//   ANCHOR_PROVIDER_URL=<rpc> ANCHOR_WALLET=~/.config/solana/id.json \
//     ../../agent/node_modules/.bin/tsx scripts/devnet-hub.ts <command> [--send]
//
//   status         the hub, its circuits, and every pool: who can move it, and what stands in the way
//   init           create the hub and its SOL and USDC custody accounts, whichever are missing
//   move <pool>    move one pool, signed by its lp_authority. One-way
//
// A pool whose lp_authority is a browser wallet moves from its page in the app instead. Order: upgrade the
// program, `init`, scripts/devnet-comp-defs.ts, then the pools.
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import { accountDiscriminator } from "../../../packages/shared/src";
import { decodeHub, hubAddress, hubCustodyAddress, hubMoveBlock, hubPoolCircuits, initHubCustodyIx, initHubIx, migratePoolToHubIx, usersShares } from "../../../packages/shared/src/shadeHub";
import { type PoolState, compDefAddress, decodePool, defaultShadePoolProgramId, isCurvePool, perpBookAddress } from "../../../packages/shared/src/shadePool";
import { WSOL_MINT } from "../../../packages/shared/src/vault";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const RPC = process.env.ANCHOR_PROVIDER_URL;
if (!RPC) throw new Error("Set ANCHOR_PROVIDER_URL.");
const programId = process.env.SHADE_POOL_PROGRAM_ID || defaultShadePoolProgramId("devnet")!;
const mints = [WSOL_MINT, process.env.QUOTE_MINT || DEVNET_USDC];
const conn = new Connection(RPC, "confirmed");
const wallet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync((process.env.ANCHOR_WALLET ?? "~/.config/solana/id.json").replace(/^~/, os.homedir()), "utf8"))));
const me = wallet.publicKey.toBase58();
const sol = (lamports: number) => (lamports / 1e9).toFixed(6);

type Ix = Awaited<ReturnType<typeof initHubIx>>;
/** The shared builders make @solana/kit instructions. Roles: 1 writable, 2 signer, 3 both. */
const toWeb3 = (ix: Ix) =>
  new TransactionInstruction({
    programId: new PublicKey(ix.programAddress),
    keys: (ix.accounts ?? []).map((a) => ({ pubkey: new PublicKey(a.address), isWritable: (a.role & 1) === 1, isSigner: (a.role & 2) === 2 })),
    data: Buffer.from(ix.data ?? []),
  });
const read = async (addrs: string[]) => (await conn.getMultipleAccountsInfo(addrs.map((a) => new PublicKey(a)), "confirmed")).map((a) => (a ? Uint8Array.from(a.data) : null));

async function hubSetup() {
  const [hub, ...custody] = await read([await hubAddress(programId), ...(await Promise.all(mints.map((m) => hubCustodyAddress(programId, m))))]);
  return { hub: hub ? decodeHub(hub) : null, missing: mints.filter((_, i) => !custody[i]) };
}

async function check(pool: string, s: PoolState, hubReady: boolean) {
  const circuits = hubPoolCircuits(s);
  const [book, baseCustody, quoteCustody, ...defs] = await read([
    await perpBookAddress(programId, pool), await hubCustodyAddress(programId, s.baseMint), await hubCustodyAddress(programId, s.quoteMint), ...(await Promise.all(circuits.map((c) => compDefAddress(programId, c)))),
  ]);
  const missing = circuits.filter((_, i) => !defs[i]);
  const newCustody = [...(baseCustody ? [] : [s.baseMint]), ...(quoteCustody ? [] : [s.quoteMint])];
  return { block: hubMoveBlock(s, { hubReady, circuitsReady: missing.length === 0, hasPerps: !!book }), missing, newCustody };
}

/** Simulates, prints the cost, and sends only when asked to. */
async function submit(what: string, ixs: Ix[], send: boolean) {
  const tx = new Transaction().add(...ixs.map(toWeb3));
  tx.feePayer = wallet.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  const before = await conn.getBalance(wallet.publicKey, "confirmed");
  tx.sign(wallet);
  const sim = await conn.simulateTransaction(tx, undefined, [wallet.publicKey]);
  if (sim.value.err) throw new Error(`${what} would fail: ${JSON.stringify(sim.value.err)}\n${(sim.value.logs ?? []).slice(-6).join("\n")}`);
  // The simulated balance already has the fee taken out.
  const after = sim.value.accounts?.[0]?.lamports ?? before;
  console.log(`${what}: costs ${sol(before - after)} SOL from ${me}, which has ${sol(before)}`);
  if (!send) return console.log("Nothing sent. Add --send to do it.");
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(...ixs.map(toWeb3)), [wallet], { commitment: "confirmed" });
  console.log(`done: ${sig}, spent ${sol(before - (await conn.getBalance(wallet.publicKey, "confirmed")))} SOL`);
}

async function status() {
  const { hub, missing } = await hubSetup();
  console.log(`program ${programId}\nhub ${!hub ? "not set up" : hub.exitMode ? "IN EXIT MODE" : "ready"}${missing.length ? `, no custody for ${missing.join(", ")}` : ""}`);
  const found = await conn.getProgramAccounts(new PublicKey(programId), {
    commitment: "confirmed",
    filters: [{ memcmp: { offset: 0, bytes: Buffer.from(accountDiscriminator("Pool")).toString("base64"), encoding: "base64" } as any }],
  });
  for (const { pubkey, account } of found) {
    const pool = pubkey.toBase58();
    let s: PoolState;
    try {
      s = decodePool(Uint8Array.from(account.data));
    } catch {
      console.log(`\n${pool} has an older layout (${account.data.length} bytes), which the program no longer reads. Skipped.`);
      continue;
    }
    const c = await check(pool, s, !!hub);
    console.log(`\n${pool} ${isCurvePool(s) ? "curve" : "oracle"}, ${s.onHub ? "on the hub" : "not on the hub"}`);
    console.log(`  LP ${s.lpAuthority}${s.lpAuthority === me ? " (this wallet)" : ""}, users' shares ${usersShares(s)} of ${s.totalShares}`);
    if (!s.onHub) console.log(`  ${c.block ?? "can move now"}${c.missing.length ? ` Missing: ${c.missing.join(", ")}.` : ""}`);
  }
}

async function init(send: boolean) {
  const { hub, missing } = await hubSetup();
  const ixs = await Promise.all([...(hub ? [] : [initHubIx({ programId, payer: me })]), ...missing.map((mint) => initHubCustodyIx({ programId, payer: me, mint }))]);
  if (!ixs.length) return console.log("The hub and its custody accounts already exist.");
  await submit(`create ${hub ? "" : "the hub and "}${missing.length} custody account${missing.length === 1 ? "" : "s"}`, ixs, send);
}

async function move(pool: string, send: boolean) {
  const { hub } = await hubSetup();
  const [data] = await read([pool]);
  if (!data) throw new Error("Nothing is at that address on this cluster.");
  const s = decodePool(data);
  if (s.lpAuthority !== me) throw new Error(`Only the pool's LP can move it: ${s.lpAuthority}. This wallet is ${me}.`);
  const c = await check(pool, s, !!hub);
  if (c.block) throw new Error(`${c.block}${c.missing.length ? ` Missing: ${c.missing.join(", ")}.` : ""}`);
  const custody = await Promise.all(c.newCustody.map((mint) => initHubCustodyIx({ programId, payer: me, mint })));
  await submit(`move ${pool} to the hub`, [...custody, await migratePoolToHubIx({ programId, lpAuthority: me, pool, baseMint: s.baseMint, quoteMint: s.quoteMint })], send);
  if (send) {
    const [now] = await read([pool]);
    if (!now || !decodePool(now).onHub) throw new Error("The transaction landed, but the pool isn't on the hub.");
    console.log("The pool is on the hub.");
  }
}

async function main() {
  const args = process.argv.slice(2);
  const send = args.includes("--send");
  const [cmd = "status", pool, ...rest] = args.filter((a) => a !== "--send");
  const known = (cmd === "status" && !pool) || (cmd === "init" && !pool) || (cmd === "move" && !!pool);
  if (!known || rest.length || args.some((a) => a.startsWith("--") && a !== "--send")) throw new Error("usage: devnet-hub.ts [status | init | move <pool>] [--send]");
  const local = ["127.0.0.1", "localhost"].includes(new URL(RPC!).hostname);
  if (!local && (await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error("This script runs on devnet or a localnet only.");
  if (cmd === "status") await status();
  else if (cmd === "init") await init(send);
  else await move(pool!, send);
}

main().catch((e) => {
  // An RPC error can quote the URL, which may hold an API key.
  console.error(String((e as Error).message ?? e).replace(/api-key=[^ &"]*/g, "api-key=***"));
  process.exit(1);
});
