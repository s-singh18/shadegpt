// Prints packages/shared/test/fixtures/hub-vectors.json: hub accounts and notes as Anchor encodes them, and packed
// openings as @arcium-hq/client packs them, for test/shadeHub.test.ts. Run it after `anchor build`:
//   node scripts/hub-vectors.cjs > ../../packages/shared/test/fixtures/hub-vectors.json
const { BorshAccountsCoder, BN } = require("@anchor-lang/core");
const { PublicKey } = require("@solana/web3.js");
const { RescueCipher, createPacker, deserializeLE, x25519 } = require("@arcium-hq/client");
const { sha3_256 } = require("@noble/hashes/sha3");

const idl = require("../target/idl/shade_pool.json");
const coder = new BorshAccountsCoder(idl);
const hex = (b) => Buffer.from(b).toString("hex");
const key = (n) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (n * 13 + i) & 0xff));
const bytes = (n, len = 32) => Array(len).fill(n);
const u = (width) => ({ Integer: { signed: false, width } });
const le = (v, n) => Uint8Array.from({ length: n }, (_, i) => Number((v >> BigInt(8 * i)) & 0xffn));

const secret = new Uint8Array(32).fill(7);
const mxe = x25519.getPublicKey(new Uint8Array(32).fill(8));
const nonce = new Uint8Array(16).fill(5);
const cipher = new RescueCipher(x25519.getSharedSecret(secret, mxe));
const MAX = (1n << 64n) - 1n;
const salt = (1n << 128n) - 3n;
const sealed = (name, fields, value, hashed) => {
  const packed = createPacker(fields, name).pack(value);
  return {
    fields: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
    cts: cipher.encrypt(packed, nonce).map(hex),
    commitment: hashed && hex(sha3_256(Buffer.concat([...hashed.map((h) => le(h, 8)), le(salt, 16)]))),
  };
};
const openings = {
  secret: hex(secret),
  mxe: hex(mxe),
  nonce: deserializeLE(nonce).toString(),
  balance: sealed("BalOpening", [{ name: "amount", type: u(64) }, { name: "owed_in", type: u(64) }, { name: "owed_out", type: u(64) }, { name: "salt", type: u(128) }, { name: "ok", type: "Bool" }], { amount: MAX, owed_in: 123456789n, owed_out: MAX - 1n, salt, ok: true }, [MAX, 123456789n, MAX - 1n]),
  view: sealed("BalView", [{ name: "amount", type: u(64) }, { name: "ok", type: "Bool" }], { amount: MAX - 7n, ok: true }),
  shares: sealed("SharesOpening", [{ name: "shares", type: u(64) }, { name: "salt", type: u(128) }, { name: "ok", type: "Bool" }], { shares: MAX - 9n, salt, ok: false }, [MAX - 9n]),
};

const bn = (n) => new BN(n);
const accounts = {
  Hub: { last_callback_slot: bn(11), failing_since: bn(12), last_failure_slot: bn(13), exit_mode: true, exit_mode_slot: bn(14), bump: 255 },
  Holder: {
    owner: key(1), x25519: bytes(2), delegate: key(3), delegate_x25519: bytes(4),
    limits: { caps: [1, 2, 0, 0].map((n) => ({ mint: n ? key(20 + n) : PublicKey.default, max_in: bn(n * 100) })), pools: [key(31), PublicKey.default, PublicKey.default, PublicKey.default], max_trades_per_day: 9, can_provide: true },
    day: bn(20800), trades_today: 3, pending_since: bn(77), pending_pool: key(31), pending_computation: key(32), bump: 254,
  },
  Balance: {
    bal_nonce: bn(1), bal: [bytes(1)], opening_nonce: bn(2), opening: [bytes(2), bytes(3)], agent_nonce: bn(3), agent_view: [bytes(4)], commitment: bytes(5),
    mint: key(6), owner: key(7), unsettled_pool: key(8), unsettled_epoch: bn(9), pending_deposit: bn(10), pending_withdraw: bn(11), pending_withdraw_to: key(12), claimable: bn(13), funded: true, exited: false, bump: 253,
  },
  LpPosition: { shares_nonce: bn(1), shares: [bytes(1)], opening_nonce: bn(2), opening: [bytes(2)], agent_nonce: bn(3), agent_view: [bytes(3)], commitment: bytes(4), pool: key(5), owner: key(6), funded: true, exited: true, bump: 252 },
  Note: { nonce: bn(1), sealed: [bytes(1), bytes(2), bytes(3)], commitment: bytes(4), memo: [bytes(5), bytes(6)], mint: key(7), from: key(8), id: bn(9), slot: bn(10), landed: true, bump: 251 },
  Spent: { used: true, bump: 250 },
};
(async () => {
  const encoded = Object.fromEntries(await Promise.all(Object.entries(accounts).map(async ([name, v]) => [name, hex(await coder.encode(name, v))])));
  console.log(JSON.stringify({ openings, accounts: encoded }, null, 2));
})();
