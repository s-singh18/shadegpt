/**
 * The LP wallet of an account (dev custody: ATTESTATION=dev only).
 *
 *   cd agent && npx tsx --env-file-if-exists=.env scripts/lp-wallet.ts <ownerAddress>           # address, balances, position
 *   cd agent && npx tsx --env-file-if-exists=.env scripts/lp-wallet.ts <ownerAddress> --sweep   # close and send everything back
 *
 * --sweep closes any position in an allowed pool, then sends every token and all the SOL to the
 * owner's address and closes the wallet's token accounts (their rent goes to the owner too). The
 * destination is always the owner the wallet belongs to: there is no way to name another. With
 * EXECUTION_ENABLED=0 every step is simulated, not sent. Reads the same dev root key as the agent
 * (agent/data/dev-root.key), so run it on the machine that runs the agent.
 */
import { LP_POOLS, ataAddress, isSolanaAddress } from "@shade/shared";
import { getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import { getCloseAccountInstruction, getCreateAssociatedTokenIdempotentInstruction, getTransferCheckedInstruction } from "@solana-program/token";
import {
  type Instruction,
  type KeyPairSigner,
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { OrcaLpVenue } from "../src/adapters/orca";
import { readConfig } from "../src/config";
import { loadKeys } from "../src/enclave/keys";

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const NATIVE_MINT = "So11111111111111111111111111111111111111112";

async function main() {
  const owner = process.argv[2];
  const sweep = process.argv.includes("--sweep");
  if (!owner || !isSolanaAddress(owner)) throw new Error("usage: lp-wallet.ts <ownerAddress> [--sweep]");
  const cfg = readConfig({ ...process.env, LP_SIMULATE_AS: "" });
  if (cfg.attestation !== "dev") throw new Error("the LP wallet is a dev-custody wallet: ATTESTATION=dev only");
  if (cfg.solana.cluster !== "mainnet-beta") throw new Error("set SOLANA_CLUSTER=mainnet-beta and a mainnet SOLANA_RPC_URL");
  const keys = await loadKeys(cfg);
  const k = keys.solanaLpWalletFor(owner);
  const venue = new OrcaLpVenue({ rpcUrl: cfg.solana.rpcUrl, executionEnabled: cfg.executionEnabled, simulateAs: null, priorityFeeMicroLamports: cfg.lp.priorityFeeMicroLamports });
  const rpc = createSolanaRpc(cfg.solana.rpcUrl);
  console.log(`owner      ${owner}`);
  console.log(`LP wallet  ${k.publicKey}   (fund this address; only this agent's dev root key can sign for it)`);
  console.log(`execution  ${cfg.executionEnabled ? "LIVE" : "off: every step is simulated"}`);

  for (const pool of LP_POOLS) {
    const { price } = await venue.pool(pool);
    const bal = await venue.balances(k.publicKey, pool);
    const pos = await venue.position(k.publicKey, pool, price);
    console.log(`\n${pool.name} @ ${price.toFixed(4)}: wallet ${bal.a.toFixed(6)} ${pool.symbolA}, ${bal.b.toFixed(6)} ${pool.symbolB} (native SOL ${bal.sol.toFixed(6)})`);
    if (pos) console.log(`  position ${pos.mint}: ${pos.lowerPrice.toFixed(4)}–${pos.upperPrice.toFixed(4)}, ${pos.amountA.toFixed(6)} ${pool.symbolA} + ${pos.amountB.toFixed(6)} ${pool.symbolB}, fees ${pos.feesA.toFixed(6)} / ${pos.feesB.toFixed(6)}`);
    if (sweep && pos) {
      const r = await venue.close(k, pool, pos.mint, 100);
      console.log(`  close: ${r.status} ${r.signatures.join(" ")} ${r.note ?? ""}`);
      if (r.status === "failed") throw new Error("close failed: nothing else was moved");
    }
  }
  if (!sweep) return;

  const signer = await createKeyPairSignerFromPrivateKeyBytes(k.secretKey);
  const dest = address(owner);
  // Every SPL token account the wallet holds in the allowed pools' mints: send it all, then close it.
  const mints = [...new Set(LP_POOLS.flatMap((p) => [[p.mintA, p.decimalsA] as const, [p.mintB, p.decimalsB] as const]).map((m) => JSON.stringify(m)))].map((s) => JSON.parse(s) as [string, number]);
  const ixs: Instruction[] = [getSetComputeUnitPriceInstruction({ microLamports: BigInt(cfg.lp.priorityFeeMicroLamports) })];
  for (const [mint, decimals] of mints) {
    const accounts = await rpc.getTokenAccountsByOwner(signer.address, { mint: address(mint) }, { encoding: "jsonParsed" }).send();
    for (const acc of accounts.value) {
      const amount = BigInt((acc.account.data as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info.tokenAmount.amount);
      if (mint !== NATIVE_MINT && amount > 0n) {
        const destAta = await ataAddress(owner, mint);
        ixs.push(getCreateAssociatedTokenIdempotentInstruction({ payer: signer, ata: destAta, owner: dest, mint: address(mint) }));
        ixs.push(getTransferCheckedInstruction({ source: acc.pubkey, mint: address(mint), destination: destAta, authority: signer, amount, decimals }));
      }
      // Closing returns the account's rent (and, for wrapped SOL, the SOL itself) to the owner.
      ixs.push(getCloseAccountInstruction({ account: acc.pubkey, destination: dest, owner: signer }));
    }
  }
  if (ixs.length > 1) await send(rpc, signer, ixs, cfg.executionEnabled, "tokens to owner");
  // Last, the native SOL, less this transaction's fee.
  const lamports = (await rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value;
  const fee = 5_000n + 2_000n; // base fee, and a little priority on 150 CU at most
  if (lamports > fee) await send(rpc, signer, [transferSol(signer, dest, lamports - fee)], cfg.executionEnabled, `${Number(lamports - fee) / 1e9} SOL to owner`);
  console.log("\nswept to", owner);
}

function transferSol(from: KeyPairSigner, to: ReturnType<typeof address>, lamports: bigint): Instruction {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true); // SystemInstruction::Transfer
  view.setBigUint64(4, lamports, true);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: from.address, role: 3, signer: from } as never, // writable signer
      { address: to, role: 1 }, // writable
    ],
    data,
  };
}

async function send(rpc: ReturnType<typeof createSolanaRpc>, signer: KeyPairSigner, ixs: Instruction[], live: boolean, label: string): Promise<void> {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const tx = await signTransactionMessageWithSigners(msg);
  const wire = getBase64EncodedWireTransaction(tx);
  if (!live) {
    const { value } = await rpc.simulateTransaction(wire, { encoding: "base64", commitment: "confirmed" }).send();
    console.log(`  ${label}: simulated, ${value.err ? `error ${JSON.stringify(value.err, (_k, v) => (typeof v === "bigint" ? String(v) : v))}` : "ok"}`);
    return;
  }
  const sig = getSignatureFromTransaction(tx);
  await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
  for (let i = 0; i < 40; i++) {
    const { value } = await rpc.getSignatureStatuses([sig]).send();
    if (value[0]?.err) throw new Error(`${label} failed on chain: ${sig}`);
    if (value[0]?.confirmationStatus === "confirmed" || value[0]?.confirmationStatus === "finalized") {
      console.log(`  ${label}: ${sig}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${label}: sent ${sig} but not confirmed in 40 s; run the sweep again once it settles`);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
