// Golden vectors from the real @arcium-hq/client, for packages/shared's vendored Rescue cipher and
// its hand-written Arcium PDAs (packages/shared/test/shadePool.test.ts). Offline: no RPC, no SOL.
//   cd solana/pool && npx ts-node -T scripts/cipher-vectors.ts > ../../packages/shared/test/fixtures/arcium-vectors.json
import * as anchor from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import { BorshAccountsCoder } from "@anchor-lang/core";
import * as fs from "fs";
import {
  RescueCipher,
  x25519,
  getCompDefAccOffset,
  getComputationAccAddress,
  getMXEAccAddress,
  getMempoolAccAddress,
  getExecutingPoolAccAddress,
  getCompDefAccAddress,
  getClusterAccAddress,
  getClockAccAddress,
  getFeePoolAccAddress,
} from "@arcium-hq/client";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const bytes = (seed: number, n = 32) => Uint8Array.from({ length: n }, (_, i) => (seed * 31 + i * 7) & 0xff);

const userSk = bytes(1);
const mxeSk = bytes(2);
const mxePk = x25519.getPublicKey(mxeSk);
const shared = x25519.getSharedSecret(userSk, mxePk);
const cipher = new RescueCipher(shared);
const nonce = bytes(3, 16);
const plaintexts = [[1n, 1_500_000n], [0n, 0n], [7n, 18446744073709551615n, 123456789012345678901234567890n, 1n]];
const cipherCases = plaintexts.map((pt) => ({ plaintext: pt.map(String), ciphertext: cipher.encrypt(pt, nonce).map((c) => Buffer.from(c).toString("hex")) }));

const program = new PublicKey("FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo");
const cluster = 456;
const offset = new anchor.BN("1234567890123456789");
const out = {
  x25519: { userSk: hex(userSk), mxeSk: hex(mxeSk), mxePk: hex(mxePk), userPk: hex(x25519.getPublicKey(userSk)), shared: hex(shared) },
  nonce: hex(nonce),
  cipherCases,
  pdas: {
    program: program.toBase58(),
    cluster,
    computationOffset: offset.toString(),
    computation: getComputationAccAddress(cluster, offset).toBase58(),
    mxe: getMXEAccAddress(program).toBase58(),
    mempool: getMempoolAccAddress(cluster).toBase58(),
    executingPool: getExecutingPoolAccAddress(cluster).toBase58(),
    cluster_: getClusterAccAddress(cluster).toBase58(),
    clock: getClockAccAddress().toBase58(),
    feePool: getFeePoolAccAddress().toBase58(),
    compDefs: Object.fromEntries(
      ["deposit_v2", "swap_v2", "provide_v2", "settle_epoch_v2", "withdraw_v2"].map((c) => [c, getCompDefAccAddress(program, Buffer.from(getCompDefAccOffset(c)).readUInt32LE()).toBase58()]),
    ),
  },
};

// Golden accounts, encoded by Anchor's own coder from the built IDL (account layouts don't depend on
// the localnet feature). (The MXE account golden is the
// real devnet one, captured read-only, since Anchor's coder can't encode Arcium's generic SetUnset.)
const poolIdl = JSON.parse(fs.readFileSync(`${__dirname}/../target/idl/shade_pool.json`, "utf8"));
const coder = new BorshAccountsCoder(poolIdl);
const k = (n: number) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (n * 13 + i) & 0xff));
const BN = anchor.BN;
const ct = (n: number, m: number) => Array.from({ length: m }, (_, j) => Array.from(bytes(n + j)));
const poolFields = {
  flowNonce: new BN("123456789012345678901234567"), flow: ct(10, 6), flowSeeded: true,
  baseMint: k(1), quoteMint: k(2), baseScale: new BN(1_000_000_000),
  custodyBase: k(3), custodyQuote: k(4), reserveBase: k(5), reserveQuote: k(6), lpAuthority: k(7), priceAuthority: k(8),
  feeBps: 20, epochSlots: new BN(150), minOrders: 0, stallSlots: new BN(40), lpExitDelaySlots: new BN(40), maxPriceAgeSecs: new BN(15),
  price: new BN(123_456_789), pricePublishTime: new BN(1_766_500_000), quoteScale: new BN(1_000_000), quoteDecimals: 6, priceSource: 1,
  expectedFeedId: Array.from(Buffer.from("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", "hex")),
  maxConfBps: 100, kConfBps: 5000, kSkewBps: 200, targetBaseBps: 5000, maxSpreadBps: 200, confBps: 4,
  epoch: new BN(7), epochStartSlot: new BN(536_700_000), ordersInEpoch: 3, swapsPending: 1, settleSince: new BN(0), closing: false,
  lastCallbackSlot: new BN(536_700_123), exitMode: false, exitModeSlot: new BN(0),
  totalShares: new BN(5_000_000_000), protocolShares: new BN(4_000_000_000), shareValueE9: new BN(1_002_000_000),
  // A ring that has wrapped: nav_next = 2, so slots 2..31 are older than slots 0..1.
  // Nested structs aren't renamed by `snake` below, so their keys are written snake_case here.
  nav: Array.from({ length: 32 }, (_, i) => ({ ts: new BN(1_766_400_000 + ((i + 30) % 32) * 3600), share_value_e9: new BN(1_000_000_000 + ((i + 30) % 32) * 100) })),
  navNext: 2, exitPrice: new BN(0), exitNavSet: false, exitReserveValue: new BN(0), exitTotalShares: new BN(0), bump: 254,
};
const ledgerFields = {
  balNonce: new BN(1), bal: ct(20, 3), openingNonce: new BN("98765432109876543210"), opening: ct(30, 5),
  agentOpeningNonce: new BN(42), agentOpening: ct(40, 5), commitment: Array.from(bytes(50)),
  pool: k(9), owner: k(10), x25519: Array.from(bytes(51)), delegate: k(11), delegateX25519: Array.from(bytes(52)),
  maxInQuote: new BN(25_000_000), maxInBase: new BN(500_000_000), maxTradesPerDay: 12, delegateCanProvide: true, day: new BN(20446), tradesToday: 2,
  swapEpoch: new BN(8), funded: true, pendingSince: new BN(536_700_200), pendingQuote: new BN(1), pendingBase: new BN(2),
  pendingWithdraw: new BN(3), pendingWithdrawBase: true, pendingWithdrawTo: k(12), exited: false, exitShares: new BN(77), bump: 253,
};
// The coder reads the IDL's snake_case field names; a camelCase key would silently encode as zero.
const snake = (v: object) => Object.fromEntries(Object.entries(v).map(([key, x]) => [key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), x]));
// Anchor's own encode, but into a buffer big enough for the v2 Pool (`encode` allocates 1000 bytes).
const encodeBig = (c: BorshAccountsCoder, name: string, v: object): Buffer => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { layout } = (c as any).accountLayouts.get(name);
  const buf = Buffer.alloc(10_000);
  const len = layout.encode(snake(v), buf);
  return Buffer.concat([c.accountDiscriminator(name), buf.subarray(0, len)]);
};
const enc = async (c: BorshAccountsCoder, name: string, v: object) => encodeBig(c, name, v).toString("hex");
// The devnet MXE golden was captured once from devnet (read-only) and is carried forward from the
// checked-in fixture, so regenerating stays offline.
const FIXTURE = `${__dirname}/../../../packages/shared/test/fixtures/arcium-vectors.json`;
const mxeDevnet = fs.existsSync(FIXTURE) ? JSON.parse(fs.readFileSync(FIXTURE, "utf8")).accounts?.mxeDevnet : undefined;
if (!mxeDevnet) throw new Error(`no accounts.mxeDevnet in ${FIXTURE}: restore it from git before regenerating`);
(async () => {
  const accounts = {
    mxeDevnet,
    pool: { fields: { ...poolFields, flowNonce: poolFields.flowNonce.toString() }, hex: await enc(coder, "Pool", poolFields) },
    ledger: { hex: await enc(coder, "Ledger", ledgerFields), size: encodeBig(coder, "Ledger", ledgerFields).length },
  };
  console.log(JSON.stringify({ ...out, accounts }, null, 2));
})();
