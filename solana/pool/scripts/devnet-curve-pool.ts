// Create one curve pool on devnet from the provider wallet, then settle its first epoch so the
// spot price is set (the keeper never starts a pool's first epoch). Wraps the SOL side as wSOL in
// the same transaction and closes the wrapper afterwards. Claims the settle computation's rent back.
//
//   ANCHOR_PROVIDER_URL=https://api.devnet.solana.com ANCHOR_WALLET=~/.config/solana/id.json \
//     npx ts-node -P ./tsconfig.json scripts/devnet-curve-pool.ts <baseLamports> <quoteUnits> [feeBps=30] [lockSecs=86400] [priceMin priceMax]
//
// priceMin/priceMax: a pool-wide price range in quote base units per whole SOL (e.g. 40000000 80000000
// for 40–80 USDC); left out, the pool is full range.
import * as anchor from "@anchor-lang/core";
import { PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  NATIVE_MINT,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  awaitComputationFinalization,
  getArciumProgram,
  getClusterAccAddress,
  getCompDefAccAddress,
  getCompDefAccOffset,
  getComputationAccAddress,
  getExecutingPoolAccAddress,
  getMXEAccAddress,
  getMempoolAccAddress,
} from "@arcium-hq/client";
import { randomBytes } from "crypto";
import * as fs from "fs";

const USDC = new PublicKey("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
const CLUSTER_OFFSET = 456;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const [baseArg, quoteArg, feeArg = "30", lockArg = "86400", minArg = "0", maxArg = "0"] = process.argv.slice(2);
  if (!baseArg || !quoteArg) throw new Error("usage: devnet-curve-pool.ts <baseLamports> <quoteUnits> [feeBps] [lockSecs] [priceMin priceMax]");
  const base = BigInt(baseArg), quote = BigInt(quoteArg), feeBps = Number(feeArg);
  const idl = JSON.parse(fs.readFileSync("target/devnet-v5/shade_pool.json", "utf8"));
  const provider = anchor.AnchorProvider.env();
  const program = new anchor.Program(idl, provider) as any;
  const arcium = getArciumProgram(provider) as any;
  const conn = provider.connection;
  const me = provider.wallet.publicKey;
  const opts = { commitment: "confirmed" as const, preflightCommitment: "confirmed" as const };
  const before = await conn.getBalance(me);

  const fee = Buffer.alloc(2);
  fee.writeUInt16LE(feeBps);
  const [slot] = PublicKey.findProgramAddressSync([Buffer.from("amm_slot"), NATIVE_MINT.toBuffer(), USDC.toBuffer(), fee], program.programId);
  const slotAcc = await program.account.ammSlot.fetchNullable(slot, "confirmed");
  if (slotAcc) throw new Error(`slot already has pool ${slotAcc.currentPool.toBase58()} (index ${slotAcc.currentIndex}); replacing one is not this script's job`);
  const index = BigInt(0);
  const idx = Buffer.alloc(8);
  idx.writeBigUInt64LE(index);
  const [pool] = PublicKey.findProgramAddressSync([Buffer.from("amm_v1"), NATIVE_MINT.toBuffer(), USDC.toBuffer(), fee, idx], program.programId);
  const [ammConfig] = PublicKey.findProgramAddressSync([Buffer.from("amm"), pool.toBuffer()], program.programId);

  const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, me);
  const usdc = getAssociatedTokenAddressSync(USDC, me);
  const init = await program.methods
    .initAmmPool(
      {
        feeBps,
        epochSlots: new anchor.BN(150),
        stallSlots: new anchor.BN(216_000),
        lpExitDelaySlots: new anchor.BN(216_000),
        maxFlowBps: 1_000,
        creatorLockSecs: new anchor.BN(lockArg),
        priceMin: new anchor.BN(minArg),
        priceMax: new anchor.BN(maxArg),
      },
      new anchor.BN(index.toString()),
      new anchor.BN(base.toString()),
      new anchor.BN(quote.toString()),
    )
    .accountsPartial({ creator: me, baseMint: NATIVE_MINT, quoteMint: USDC, prevPool: null, creatorBase: wsol, creatorQuote: usdc, slot, pool, ammConfig })
    .instruction();
  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(me, wsol, me, NATIVE_MINT),
    SystemProgram.transfer({ fromPubkey: me, toPubkey: wsol, lamports: base }),
    createSyncNativeInstruction(wsol),
    init,
    createCloseAccountInstruction(wsol, me, me),
  );
  const sig = await provider.sendAndConfirm(tx, [], opts);
  console.log(`created pool ${pool.toBase58()} (config ${ammConfig.toBase58()}, slot ${slot.toBase58()}) tx ${sig}`);

  // First settle: wait for the epoch to come due, then queue settle_epoch_v2 and wait for the MPC.
  let p = await program.account.pool.fetch(pool, "confirmed");
  const due = Number(p.epochStartSlot) + Number(p.epochSlots);
  while ((await conn.getSlot("confirmed")) < due) await sleep(2_000);
  const offset = new anchor.BN(randomBytes(8), "hex");
  await program.methods
    .settleEpoch(offset)
    .accountsPartial({
      payer: me,
      pool,
      computationAccount: getComputationAccAddress(CLUSTER_OFFSET, offset),
      clusterAccount: getClusterAccAddress(CLUSTER_OFFSET),
      mxeAccount: getMXEAccAddress(program.programId),
      mempoolAccount: getMempoolAccAddress(CLUSTER_OFFSET),
      executingPool: getExecutingPoolAccAddress(CLUSTER_OFFSET),
      compDefAccount: getCompDefAccAddress(program.programId, Buffer.from(getCompDefAccOffset("settle_epoch_v2")).readUInt32LE()),
    })
    .rpc(opts);
  const t0 = Date.now();
  await awaitComputationFinalization(provider, offset, program.programId, "confirmed", 300_000);
  console.log(`first settle finalized in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const comp = getComputationAccAddress(CLUSTER_OFFSET, offset);
  if (await conn.getAccountInfo(comp, "confirmed")) {
    await arcium.methods.claimComputationRent(offset, CLUSTER_OFFSET).accountsPartial({ signer: me, comp }).rpc(opts).catch((e: Error) => console.log(`rent claim failed: ${e.message}`));
  }

  p = await program.account.pool.fetch(pool, "confirmed");
  const cfg = await program.account.ammConfig.fetch(ammConfig, "confirmed");
  console.log({
    epoch: p.epoch.toString(),
    price: p.price.toString(),
    priceSource: p.priceSource,
    totalShares: p.totalShares.toString(),
    protocolShares: p.protocolShares.toString(),
    lockUntil: new Date(Number(cfg.lockUntil) * 1000).toISOString(),
  });
  console.log(`spent ${((before - (await conn.getBalance(me))) / 1e9).toFixed(6)} SOL (incl. ${Number(base) / 1e9} SOL deposited)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
