// Pools start on the hub since v5 (shade_pool_hub.ts). The suites for the per-pool ledgers, which stay only to
// wind old balances down, put their pools back on their own custody with a localnet-only instruction.
import { PublicKey, Keypair } from "@solana/web3.js";

/** Creates the hub and its custody accounts for these mints if they don't exist. `initPool` needs them. */
export async function prepareHub(program: any, payer: Keypair, mints: PublicKey[]) {
  const conn = program.provider.connection;
  const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const hub = pda(Buffer.from("hub"));
  const missing = async (k: PublicKey) => !(await conn.getAccountInfo(k, "confirmed"));
  if (await missing(hub)) await program.methods.initHub().accountsPartial({ payer: payer.publicKey, hub }).signers([payer]).rpc({ commitment: "confirmed" });
  for (const mint of mints) {
    const custody = pda(Buffer.from("hub_custody"), mint.toBuffer());
    if (await missing(custody)) await program.methods.initHubCustody().accountsPartial({ payer: payer.publicKey, hub, mint, custody }).signers([payer]).rpc({ commitment: "confirmed" });
  }
}

export const makePoolLegacy = (program: any, lpAuthority: Keypair, pool: PublicKey, baseMint: PublicKey, quoteMint: PublicKey) =>
  program.methods.makePoolLegacy(null).accountsPartial({ lpAuthority: lpAuthority.publicKey, pool, baseMint, quoteMint }).signers([lpAuthority]).rpc({ commitment: "confirmed" });
