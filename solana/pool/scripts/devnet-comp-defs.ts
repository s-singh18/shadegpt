// Register the shade_pool comp defs that devnet is missing, then print where each one points.
// Each comp def is registered off-chain (the release URL plus the hash compiled into the program),
// so nothing is uploaded. Already-registered comp defs are skipped. Costs only rent and fees.
//
//   ANCHOR_PROVIDER_URL=<devnet rpc> ANCHOR_WALLET=~/.config/solana/id.json \
//     npx ts-node -P ./tsconfig.json scripts/devnet-comp-defs.ts [target/devnet-v4/shade_pool.json]
import * as anchor from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import {
  getArciumAccountBaseSeed,
  getArciumProgram,
  getArciumProgramId,
  getCompDefAccOffset,
  getLookupTableAddress,
  getMXEAccAddress,
} from "@arcium-hq/client";
import * as fs from "fs";

const METHODS: Record<string, string> = {
  deposit_v2: "initDepositCompDef",
  swap_v2: "initSwapCompDef",
  provide_v2: "initProvideCompDef",
  settle_epoch_v2: "initSettleEpochCompDef",
  withdraw_v2: "initWithdrawCompDef",
  swap_amm_v4: "initSwapAmmCompDef",
  provide_amm_v4: "initProvideAmmCompDef",
  deposit_v5: "initHubDepositCompDef",
  withdraw_v5: "initHubWithdrawCompDef",
  swap_v5: "initHubSwapCompDef",
  swap_amm_v5: "initHubSwapAmmCompDef",
  provide_v5: "initHubProvideCompDef",
  provide_amm_v5: "initHubProvideAmmCompDef",
  perp_v5: "initPerpCompDef",
  liquidate_v5: "initLiquidateCompDef",
  collect_v5: "initCollectCompDef",
  settle_epoch_v3: "initSettlePerpEpochCompDef",
  send_v6: "initSendCompDef",
  claim_v6: "initClaimNoteCompDef",
};

async function main() {
  const idl = JSON.parse(fs.readFileSync(process.argv[2] ?? "target/devnet-v4/shade_pool.json", "utf8"));
  const provider = anchor.AnchorProvider.env();
  const program = new anchor.Program(idl, provider) as anchor.Program<any>;
  const arcium = getArciumProgram(provider);
  const conn = provider.connection;
  const mxeAccount = getMXEAccAddress(program.programId);
  const mxe = await arcium.account.mxeAccount.fetch(mxeAccount);
  const addressLookupTable = getLookupTableAddress(program.programId, mxe.lutOffsetSlot);
  const before = await conn.getBalance(provider.wallet.publicKey);

  for (const [circuit, method] of Object.entries(METHODS)) {
    if (!(program.methods as any)[method]) {
      console.log(`${circuit.padEnd(16)} not in this build`);
      continue;
    }
    const compDefAccount = PublicKey.findProgramAddressSync(
      [getArciumAccountBaseSeed("ComputationDefinitionAccount"), program.programId.toBuffer(), getCompDefAccOffset(circuit)],
      getArciumProgramId(),
    )[0];
    let action = "exists";
    if (!(await conn.getAccountInfo(compDefAccount, "confirmed"))) {
      await (program.methods as any)[method]()
        .accounts({ compDefAccount, payer: provider.wallet.publicKey, mxeAccount, addressLookupTable })
        .rpc({ commitment: "confirmed", preflightCommitment: "confirmed" });
      action = "registered";
    }
    const def = await arcium.account.computationDefinitionAccount.fetch(compDefAccount, "confirmed");
    const src = (def.circuitSource as any).offChain?.[0];
    const where = src ? `${src.source} sha256=${Buffer.from(src.hash).toString("hex")}` : Object.keys(def.circuitSource).join(",");
    console.log(`${circuit.padEnd(16)} ${action.padEnd(10)} ${compDefAccount.toBase58()} ${where}`);
  }
  const spent = (before - (await conn.getBalance(provider.wallet.publicKey))) / 1e9;
  console.log(`spent ${spent.toFixed(6)} SOL`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
