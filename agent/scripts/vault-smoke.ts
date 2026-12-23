// Drives a deployed shade_vault program (localnet or devnet) through the same instruction
// builders the browser uses (packages/shared/src/vault.ts) and reads the result back the way the
// agent does (SolanaVaultMarket). It is the check that our hand-written encoders match the real
// program, not just the IDL. Swaps are covered by solana/tests (Anchor's own client).
//
// Localnet (airdrops, whole SOL):
//   cd solana && solana-test-validator -r --bpf-program CwM26Q7SXMuDoDzzoU8nW5qUuxZakr4VQTnbhHtBuo72 target/deploy/shade_vault.so
//   pnpm --filter agent exec tsx scripts/vault-smoke.ts
// Devnet (the faucet is rate-limited, so a funded keypair pays, in hundredths of a SOL; what is left
// goes back to it at the end):
//   SOLANA_CLUSTER=devnet SOLANA_RPC_URL=https://api.devnet.solana.com \
//   SOLANA_VAULT_PROGRAM_ID=6quxXmGYgUsDYEPPa9rAARPyFXb8bDgRL2ifiFaWuNDQ FUNDER_KEYPAIR=~/.config/solana/id.json \
//   pnpm --filter agent exec tsx scripts/vault-smoke.ts
import {
  DELEGATE_FEE_TOPUP_LAMPORTS,
  LOCALNET_VAULT_PROGRAM_ID,
  WSOL_MINT,
  createVaultIxs,
  decodeVault,
  depositIxs,
  revokeDelegateIx,
  setDelegateIxs,
  vaultAddress,
  withdrawIxs,
} from "@shade/shared";
import {
  AccountRole,
  type Instruction,
  type KeyPairSigner,
  address,
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { SolanaVaultMarket } from "../src/adapters/solanaVault";
import { readConfig } from "../src/config";
import { keysFromRoot } from "../src/enclave/keys";

const RPC_URL = process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899";
const CLUSTER = process.env.SOLANA_CLUSTER ?? "localnet";
const PROGRAM = process.env.SOLANA_VAULT_PROGRAM_ID ?? LOCALNET_VAULT_PROGRAM_ID;
const FUNDER = process.env.FUNDER_KEYPAIR?.replace(/^~/, homedir());
const rpc = createSolanaRpc(RPC_URL);
const SOL = 1_000_000_000n;
/** The test's unit of value: a whole SOL on localnet, a hundredth when a real keypair pays. */
const U = FUNDER ? SOL / 100n : SOL;
const show = (lamports: bigint) => `${Number(lamports) / 1e9} SOL`;

/** A System Program transfer (instruction 2: u32 tag, u64 lamports). */
function transferIx(from: KeyPairSigner, to: string, amount: bigint): Instruction {
  const data = new Uint8Array(12);
  const v = new DataView(data.buffer);
  v.setUint32(0, 2, true);
  v.setBigUint64(4, amount, true);
  return {
    programAddress: address("11111111111111111111111111111111"),
    accounts: [
      { address: from.address, role: AccountRole.WRITABLE_SIGNER, signer: from } as never,
      { address: address(to), role: AccountRole.WRITABLE },
    ],
    data,
  };
}

/** Public RPCs (devnet's included) answer 429 under load: back off and retry. */
async function retry<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= 8 || !/429|Too Many/i.test(String(e))) throw e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** Math.min(i, 4)));
    }
  }
}

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`FAILED: ${what}`);
  console.log(`ok  ${what}`);
}

async function confirm(signature: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const { value } = await retry(() => rpc.getSignatureStatuses([signature as never]).send());
    const s = value[0];
    if (s?.err) throw new Error(`transaction ${signature} failed: ${JSON.stringify(s.err)}`);
    if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return;
    await new Promise((r) => setTimeout(r, FUNDER ? 1500 : 500));
  }
  throw new Error(`transaction ${signature} not confirmed`);
}

async function send(payer: KeyPairSigner, ixs: Instruction[]): Promise<string> {
  const { value: blockhash } = await retry(() => rpc.getLatestBlockhash({ commitment: "confirmed" }).send());
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const tx = await signTransactionMessageWithSigners(msg);
  await retry(() => rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }).send());
  const sig = getSignatureFromTransaction(tx);
  await confirm(sig);
  return sig;
}

async function expectFailure(payer: KeyPairSigner, ixs: Instruction[], what: string): Promise<void> {
  try {
    await send(payer, ixs);
  } catch (e) {
    if (/429|Too Many/i.test(String(e))) throw e;
    console.log(`ok  ${what}`);
    return;
  }
  throw new Error(`FAILED: ${what} (the transaction went through)`);
}

async function readVault(vault: string) {
  const { value } = await retry(() => rpc.getAccountInfo(address(vault), { encoding: "base64" }).send());
  return decodeVault(Buffer.from(value!.data[0], "base64"));
}

async function lamportsOf(a: string): Promise<bigint> {
  return (await retry(() => rpc.getBalance(address(a), { commitment: "confirmed" }).send())).value;
}

async function main(): Promise<void> {
  const owner = await generateKeyPairSigner();
  const stranger = await generateKeyPairSigner();
  const funder = FUNDER ? await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(FUNDER, "utf8")) as number[])) : null;
  if (funder) await send(funder, [transferIx(funder, owner.address, 5n * U + 30_000_000n), transferIx(funder, stranger.address, 5_000_000n)]);
  else for (const who of [owner, stranger]) await confirm(await rpc.requestAirdrop(who.address, lamports(5n * SOL)).send());
  const keys = keysFromRoot(new Uint8Array(randomBytes(32)));
  try {
    const vault = await vaultAddress(PROGRAM, owner.address);
    console.log(`owner ${owner.address}\nvault ${vault}`);

    const cfg = readConfig({ NODE_ENV: "test", CHAIN: "solana", MARKET: "solana", SOLANA_CLUSTER: CLUSTER, SOLANA_RPC_URL: RPC_URL, SOLANA_VAULT_PROGRAM_ID: PROGRAM });
    const market = new SolanaVaultMarket(cfg);
    check((await retry(() => market.balances(owner.address))).SOL === 0, "the agent reads a vault that doesn't exist yet as empty");

    await send(owner, await createVaultIxs({ programId: PROGRAM, owner, mints: [WSOL_MINT] }));
    const created = await readVault(vault);
    check(created.owner === owner.address && created.delegate === null && created.mode === 0, "create vault: owned by the wallet, no delegate, plain mode");

    await send(owner, await depositIxs({ programId: PROGRAM, owner, mint: WSOL_MINT, decimals: 9, amount: 2n * U }));
    check((await retry(() => market.balances(owner.address))).SOL === Number(2n * U) / 1e9, `deposit ${show(2n * U)}: the agent reads it in the vault`);

    const delegate = keys.solanaDelegateFor(owner.address).publicKey;
    const before = await lamportsOf(delegate);
    await send(owner, await setDelegateIxs({ programId: PROGRAM, owner, delegate, caps: [{ mint: WSOL_MINT, maxIn: U / 2n }], maxTradesPerDay: 5 }));
    const withDelegate = await readVault(vault);
    check(withDelegate.delegate === delegate, "set delegate: the vault names the enclave's per-account key");
    check(withDelegate.caps.length === 1 && withDelegate.caps[0]!.mint === WSOL_MINT && withDelegate.caps[0]!.maxIn === U / 2n && withDelegate.maxTradesPerDay === 5, "set delegate: caps stored as sent");
    check((await lamportsOf(delegate)) - before === DELEGATE_FEE_TOPUP_LAMPORTS, "set delegate: the delegate got its fee top-up");

    // Only the owner can withdraw: a stranger signing as fee payer can't name themselves owner.
    const strangerWithdraw = await withdrawIxs({ programId: PROGRAM, owner: stranger, mint: WSOL_MINT, amount: U });
    await expectFailure(stranger, strangerWithdraw, "withdraw by anyone but the owner is refused");

    const walletBefore = await lamportsOf(owner.address);
    await send(owner, await withdrawIxs({ programId: PROGRAM, owner, mint: WSOL_MINT, amount: (U * 3n) / 4n }));
    check((await retry(() => market.balances(owner.address))).SOL === Number((U * 5n) / 4n) / 1e9, `withdraw ${show((U * 3n) / 4n)}: the vault holds ${show((U * 5n) / 4n)}`);
    const gained = (await lamportsOf(owner.address)) - walletBefore;
    check(gained > (U * 3n) / 4n - 3_000_000n && gained <= (U * 3n) / 4n + 2_100_000n, "withdraw: unwrapped to the wallet as SOL (less fees, plus the temp account's rent back)");

    await send(owner, [revokeDelegateIx({ programId: PROGRAM, owner: owner.address, vault })]);
    const revoked = await readVault(vault);
    check(revoked.delegate === null, "revoke: the vault has no delegate");

    await send(owner, await withdrawIxs({ programId: PROGRAM, owner, mint: WSOL_MINT, amount: (U * 5n) / 4n }));
    check((await retry(() => market.balances(owner.address))).SOL === 0, "withdraw after revoke: the vault is empty");
    console.log(`\nall ${CLUSTER} vault checks passed`);
  } finally {
    if (funder) {
      // Hand back what is left, pass or fail (the vault account's own rent stays: the program has
      // no close, and a failed run may leave SOL in the vault, which only the owner key here could take).
      const delegateSigner = await createKeyPairSignerFromPrivateKeyBytes(keys.solanaDelegateFor(owner.address).secretKey);
      for (const who of [owner, stranger, delegateSigner]) {
        const left = (await lamportsOf(who.address)) - 5_000n;
        if (left > 0n) await send(who, [transferIx(who, funder.address, left)]).catch((e: unknown) => console.error(`couldn't return ${who.address}'s SOL: ${String(e)}`));
      }
      console.log(`returned the rest to ${funder.address}`);
    }
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
