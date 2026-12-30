// Copies Pyth's programs and accounts from devnet (reads only) into target/pyth-localnet, and prints the
// Anchor.toml lines that load them into a localnet's genesis, so the app can post real prices there
// (perps-localnet.sh with PYTH=1).
import { Connection, PublicKey } from "@solana/web3.js";
import { execFileSync } from "child_process";
import * as fs from "fs";

const DEVNET = "https://api.devnet.solana.com";
const OUT = "target/pyth-localnet";
const RECEIVER = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
const WORMHOLE = new PublicKey("HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ");
const PUSH = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

const conn = new Connection(DEVNET, "confirmed");
const pda = (program: PublicKey, ...seeds: (string | Buffer)[]) => PublicKey.findProgramAddressSync(seeds.map((s) => Buffer.from(s as string)), program)[0];
const u32be = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const bridge = pda(WORMHOLE, "Bridge");
  const bridgeData = (await conn.getAccountInfo(bridge))?.data;
  if (!bridgeData) throw new Error("no Wormhole bridge account on devnet");
  // The guardian set signs every price, and it changes now and then: take the current one.
  const guardians = pda(WORMHOLE, "GuardianSet", u32be(bridgeData.readUInt32LE(0)));
  // The poster picks one of the receiver's treasuries at random.
  const treasuries = Array.from({ length: 256 }, (_, i) => pda(RECEIVER, "treasury", Buffer.from([i])));
  const wanted = [bridge, guardians, pda(WORMHOLE, "fee_collector"), pda(RECEIVER, "config"), ...treasuries];
  const lines: string[] = [];
  for (let i = 0; i < wanted.length; i += 100) {
    const keys = wanted.slice(i, i + 100);
    (await conn.getMultipleAccountsInfo(keys)).forEach((a, k) => {
      if (!a) return;
      const pubkey = keys[k]!.toBase58();
      fs.writeFileSync(`${OUT}/${pubkey}.json`, JSON.stringify({ pubkey, account: { lamports: a.lamports, data: [a.data.toString("base64"), "base64"], owner: a.owner.toBase58(), executable: false, rentEpoch: 0, space: a.data.length } }));
      lines.push(`[[test.validator.account]]\naddress = "${pubkey}"\nfilename = "${OUT}/${pubkey}.json"`);
    });
  }
  for (const p of [RECEIVER, WORMHOLE, PUSH]) {
    const file = `${OUT}/${p.toBase58()}.so`;
    if (!fs.existsSync(file)) execFileSync("solana", ["program", "dump", "-u", DEVNET, p.toBase58(), file], { stdio: ["ignore", "ignore", "inherit"] });
    lines.push(`[[test.genesis]]\naddress = "${p.toBase58()}"\nprogram = "${OUT}/${p.toBase58()}.so"`);
  }
  console.log(lines.join("\n"));
}
main().then(() => process.exit(0), (e) => (console.error((e as Error).message), process.exit(1)));
