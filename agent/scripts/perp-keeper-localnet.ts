// The liquidation keeper alone, for the localnet suite (solana/pool/tests/shade_pool_perps.ts): the same
// class, venue and loop the agent runs, with keys from the environment. Localnet only, because it takes
// raw keys and sends without EXECUTION_ENABLED.
//
// SETTLE_EPOCHS=1 also settles the pool's epochs, as the agent does (solana/pool/scripts/perps-localnet.ts).
import { LiquidationKeeper, RpcPerpKeeperVenue, startPerpKeeper } from "../src/adapters/perpKeeper";
import { PoolKeeper } from "../src/adapters/shadePool";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};
const rpc = env("RPC_URL");
if (!["127.0.0.1", "localhost"].includes(new URL(rpc).hostname)) throw new Error("localnet only");

const venue = new RpcPerpKeeperVenue({ programId: env("PROGRAM_ID"), clusterOffset: Number(env("CLUSTER_OFFSET")), baseMint: env("BASE_MINT"), quoteMint: env("QUOTE_MINT") }, rpc);
const key = (k: string) => Uint8Array.from(Buffer.from(env(k), "hex"));
const keeper = new LiquidationKeeper(venue, { signer: key("KEEPER_SEED"), x25519: key("KEEPER_X25519") }, { executionEnabled: true, slot: () => venue.slot() });
startPerpKeeper(keeper, (m) => console.log(m), 1_000);

if (process.env.SETTLE_EPOCHS === "1") {
  const epochs = new PoolKeeper(venue, key("KEEPER_SEED"), { hold: () => keeper.busy() });
  let last = "";
  const tick = async () => {
    const outcome = await epochs.tick();
    if (outcome !== last && ["settled", "closed", "failed", "exit-mode"].includes(outcome)) console.log(`epoch keeper: ${outcome}`);
    last = outcome;
    setTimeout(() => void tick(), 2_000);
  };
  void tick();
}
