/**
 * Print a user's vault state on any cluster: the PDA, its decoded fields (delegate, caps, trade
 * counters) and its token balances. Read-only; spends nothing.
 *
 *   SOLANA_RPC_URL=... pnpm --filter agent exec tsx scripts/vault-state.ts <ownerAddress>
 */
import { SOLANA_ASSETS, ataAddress, decodeVault, defaultVaultProgramId, vaultAddress } from "@shade/shared";
import { createSolanaRpc } from "@solana/kit";

const big = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

async function main() {
  const owner = process.argv[2];
  if (!owner) throw new Error("usage: vault-state.ts <ownerAddress>");
  const cluster = process.env.SOLANA_CLUSTER ?? "devnet";
  const programId = process.env.SOLANA_VAULT_PROGRAM_ID ?? defaultVaultProgramId(cluster);
  if (!programId) throw new Error(`no vault program id for cluster ${cluster}`);
  const rpc = createSolanaRpc(process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com");

  const pda = await vaultAddress(programId, owner);
  console.log(`cluster ${cluster}  program ${programId}`);
  console.log(`owner   ${owner}`);
  console.log(`vault   ${String(pda)}`);

  const acct = await rpc.getAccountInfo(pda, { encoding: "base64", commitment: "confirmed" }).send();
  if (!acct.value) {
    console.log("vault:  DOES NOT EXIST");
    return;
  }
  console.log(`rent    ${acct.value.lamports} lamports`);
  console.log(JSON.stringify(decodeVault(new Uint8Array(Buffer.from(acct.value.data[0], "base64"))), big, 2));

  const assets = SOLANA_ASSETS[cluster as keyof typeof SOLANA_ASSETS] ?? {};
  for (const a of Object.values(assets)) {
    if (!a.mint) continue;
    const ata = await ataAddress(String(pda), a.mint);
    const bal = await rpc
      .getTokenAccountBalance(ata, { commitment: "confirmed" })
      .send()
      .catch(() => null);
    console.log(`${a.symbol.padEnd(5)} ${String(ata)}  ${bal ? bal.value.uiAmountString : "(no account)"}`);
  }
  const wallet = await rpc.getBalance(owner as Parameters<typeof rpc.getBalance>[0], { commitment: "confirmed" }).send();
  console.log(`wallet  ${Number(wallet.value) / 1e9} SOL`);
}

main().catch((e: unknown) => {
  console.error("ERROR:", String((e as Error)?.message ?? e).replace(/api-key=[0-9a-f-]+/g, "api-key=<redacted>"));
  process.exit(1);
});
