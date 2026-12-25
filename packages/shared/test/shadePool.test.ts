import { describe, expect, it } from "vitest";
import { ixDiscriminator } from "../src/vault";
import {
  ARCIUM_CLOCK,
  ARCIUM_FEE_POOL,
  CLAIM_COMPUTATION_RENT_DISCRIMINATOR,
  DEVNET_APP_POOL_PARAMS,
  DEVNET_SHADE_POOL_PROGRAM_ID,
  LEDGER_ACCOUNT_BYTES,
  type PoolState,
  RescueCipher,
  arciumAccounts,
  askBid,
  buyOut,
  checkPoolParams,
  claimComputationRentIx,
  compDefAddress,
  decodeLedger,
  decodeMxeX25519,
  decodePool,
  decryptOpening,
  depositIx,
  encryptOrder,
  initLedgerIx,
  initPoolIx,
  ledgerCipher,
  ledgerCommitment,
  ledgerX25519FromSignature,
  liquidityIx,
  mxeAddress,
  openingMatches,
  quoteSwap,
  refreshPriceIx,
  revokeLedgerDelegateIx,
  sellOut,
  setLedgerDelegateIx,
  settleEpochIx,
  swapIx,
  withdrawIx,
  worstSpreadBps,
} from "../src/shadePool";
import idl from "./fixtures/shade_pool.idl.json";
import vectors from "./fixtures/arcium-vectors.json";

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((h) => parseInt(h, 16)));
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
function keyOf(n: number): string {
  // Same as the vector script's k(n): bytes (n*13 + i) & 0xff.
  const bytes = Uint8Array.from({ length: 32 }, (_, i) => (n * 13 + i) & 0xff);
  return bs58(bytes);
}
function bs58(b: Uint8Array): string {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt(`0x${toHex(b)}`);
  let s = "";
  while (n > 0n) {
    s = A[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const x of b) {
    if (x !== 0) break;
    s = `1${s}`;
  }
  return s;
}

const cfg = { programId: DEVNET_SHADE_POOL_PROGRAM_ID, clusterOffset: 456, baseMint: keyOf(1), quoteMint: keyOf(2) };
type IdlIx = { name: string; discriminator: number[]; accounts: { name: string; writable?: boolean; signer?: boolean; address?: string }[] };
const idlIx = (name: string) => (idl.instructions as IdlIx[]).find((i) => i.name === name)!;

/** Each instruction's discriminator and account roles match the IDL, in order. */
function expectMatchesIdl(name: string, ix: { data?: ArrayLike<number> & { slice(a: number, b?: number): ArrayLike<number> }; accounts?: readonly { address: string; role: number }[] }) {
  const want = idlIx(name);
  expect(Array.from(ix.data!.slice(0, 8))).toEqual(want.discriminator);
  expect(ix.accounts!.length).toBe(want.accounts.length);
  want.accounts.forEach((a, i) => {
    const role = ix.accounts![i]!.role;
    expect({ name: a.name, writable: (role & 1) === 1, signer: (role & 2) === 2 }).toEqual({ name: a.name, writable: !!a.writable, signer: !!a.signer });
    if (a.address) expect(ix.accounts![i]!.address).toBe(a.address);
  });
}

describe("shade_pool instructions", () => {
  it("uses Anchor's discriminators", () => {
    for (const name of ["init_pool", "init_ledger", "deposit", "swap", "withdraw", "settle_epoch", "refresh_price", "seed_liquidity", "remove_liquidity", "set_delegate", "revoke_delegate"]) {
      expect(Array.from(ixDiscriminator(name))).toEqual(idlIx(name).discriminator);
    }
  });

  it("encodes every instruction's accounts as the IDL lists them", async () => {
    const [a, b, c, d, e] = [keyOf(3), keyOf(4), keyOf(5), keyOf(6), keyOf(7)];
    expectMatchesIdl("init_pool", await initPoolIx({ programId: cfg.programId, payer: a, baseMint: cfg.baseMint, quoteMint: cfg.quoteMint, params: DEVNET_APP_POOL_PARAMS }));
    expectMatchesIdl("init_ledger", initLedgerIx({ programId: cfg.programId, owner: a, pool: b, ledger: c, x25519: new Uint8Array(32) }));
    expectMatchesIdl("deposit", await depositIx({ cfg, payer: a, pool: b, ledger: c, source: d, custody: e, offset: 1n, isBase: true, amount: 5n }));
    const order = encryptOrder(new Uint8Array(32).fill(1), hex(vectors.x25519.mxePk), true, 10n);
    expectMatchesIdl("swap", await swapIx({ cfg, payer: a, pool: b, ledger: c, reserveBase: d, reserveQuote: e, offset: 2n, order }));
    expectMatchesIdl("withdraw", await withdrawIx({ cfg, payer: a, pool: b, ledger: c, destination: d, offset: 3n, isBase: false, amount: 1n }));
    expectMatchesIdl("settle_epoch", await settleEpochIx({ cfg, payer: a, pool: b, offset: 4n }));
    expectMatchesIdl("refresh_price", refreshPriceIx({ programId: cfg.programId, pool: b, priceUpdate: c, reserveBase: d, reserveQuote: e }));
    expectMatchesIdl("seed_liquidity", liquidityIx({ programId: cfg.programId, lpAuthority: a, pool: b, reserve: c, lpToken: d, add: true, isBase: true, amount: 1n }));
    expectMatchesIdl("remove_liquidity", liquidityIx({ programId: cfg.programId, lpAuthority: a, pool: b, reserve: c, lpToken: d, add: false, isBase: true, amount: 1n }));
    expectMatchesIdl("set_delegate", setLedgerDelegateIx({ programId: cfg.programId, owner: a, ledger: c, delegate: d, delegateX25519: new Uint8Array(32), maxInQuote: 1n, maxInBase: 2n, maxTradesPerDay: 3 }));
    expectMatchesIdl("revoke_delegate", revokeLedgerDelegateIx({ programId: cfg.programId, owner: a, ledger: c }));
  });

  it("encodes arguments in the IDL's order and widths", async () => {
    const dep = await depositIx({ cfg, payer: keyOf(3), pool: keyOf(4), ledger: keyOf(5), source: keyOf(6), custody: keyOf(7), offset: 0x0102n, isBase: true, amount: 300n });
    expect(toHex(dep.data!.slice(8))).toBe("0201000000000000" + "01" + "2c01000000000000");
    const sd = setLedgerDelegateIx({ programId: cfg.programId, owner: keyOf(3), ledger: keyOf(4), delegate: keyOf(5), delegateX25519: new Uint8Array(32).fill(9), maxInQuote: 1n, maxInBase: 2n, maxTradesPerDay: 3 });
    expect(sd.data!.length).toBe(8 + 32 + 32 + 8 + 8 + 2);
    const init = await initPoolIx({ programId: cfg.programId, payer: keyOf(3), baseMint: cfg.baseMint, quoteMint: cfg.quoteMint, params: DEVNET_APP_POOL_PARAMS });
    expect(init.data!.length).toBe(8 + 2 + 8 + 4 + 8 + 8 + 8 + 1 + 32 + 2 * 5);
  });

  it("encodes Arcium's claim_computation_rent", async () => {
    const ix = await claimComputationRentIx({ payer: keyOf(3), clusterOffset: 456, offset: 7n });
    expect(Array.from(ix.data!.slice(0, 8))).toEqual(Array.from(CLAIM_COMPUTATION_RENT_DISCRIMINATOR));
    expect(toHex(ix.data!.slice(8))).toBe("0700000000000000c8010000");
    expect(ix.accounts![1]!.address).toBe((await arciumAccounts(cfg.programId, 456, "swap", 7n)).computation);
  });
});

describe("Arcium addresses", () => {
  it("match @arcium-hq/client", async () => {
    const p = vectors.pdas;
    const a = await arciumAccounts(p.program, p.cluster, "swap", BigInt(p.computationOffset));
    expect(a.computation).toBe(p.computation);
    expect(a.mxe).toBe(p.mxe);
    expect(a.mempool).toBe(p.mempool);
    expect(a.executingPool).toBe(p.executingPool);
    expect(a.cluster).toBe(p.cluster_);
    expect(await mxeAddress(p.program)).toBe(vectors.accounts.mxeDevnet.address);
    for (const [c, want] of Object.entries(p.compDefs)) expect(await compDefAddress(p.program, c as "swap")).toBe(want);
    expect(p.feePool).toBe(ARCIUM_FEE_POOL);
    expect(p.clock).toBe(ARCIUM_CLOCK);
  });
});

describe("accounts", () => {
  it("decodes a Pool encoded by Anchor", () => {
    const f = vectors.accounts.pool.fields;
    const p = decodePool(hex(vectors.accounts.pool.hex));
    expect(p).toMatchObject({
      flowSeeded: true,
      baseMint: keyOf(1),
      quoteMint: keyOf(2),
      baseScale: 1_000_000_000n,
      custodyBase: keyOf(3),
      reserveQuote: keyOf(6),
      lpAuthority: keyOf(7),
      feeBps: 20,
      epochSlots: 150n,
      maxPriceAgeSecs: 15n,
      price: 123_456_789n,
      pricePublishTime: 1_766_500_000n,
      quoteDecimals: 6,
      priceSource: 1,
      expectedFeedId: toHex(Uint8Array.from(f.expectedFeedId)),
      maxConfBps: 100,
      kConfBps: 5000,
      kSkewBps: 200,
      maxSpreadBps: 200,
      confBps: 4,
      epoch: 7n,
      ordersInEpoch: 3,
      swapsPending: 1,
      closing: false,
      lastCallbackSlot: 536_700_123n,
      exitMode: false,
    });
  });

  it("decodes a Ledger encoded by Anchor", () => {
    const bytes = hex(vectors.accounts.ledger.hex);
    expect(bytes.length).toBe(LEDGER_ACCOUNT_BYTES);
    const l = decodeLedger(bytes);
    expect(l).toMatchObject({
      pool: keyOf(9),
      owner: keyOf(10),
      delegate: keyOf(11),
      maxInQuote: 25_000_000n,
      maxInBase: 500_000_000n,
      maxTradesPerDay: 12,
      day: 20446n,
      tradesToday: 2,
      swapEpoch: 8n,
      funded: true,
      pendingSince: 536_700_200n,
      exited: false,
    });
    expect(l.opening.nonce).toBe(98765432109876543210n);
    expect(l.agentOpening.nonce).toBe(42n);
    expect(l.opening.ciphertexts).toHaveLength(4);
  });

  it("refuses another account type", () => {
    expect(() => decodePool(hex(vectors.accounts.ledger.hex))).toThrow(/Pool/);
    expect(() => decodeLedger(hex(vectors.accounts.pool.hex))).toThrow(/Ledger/);
  });

  it("reads the devnet MXE's x25519 key as @arcium-hq/client does", () => {
    expect(toHex(decodeMxeX25519(hex(vectors.accounts.mxeDevnet.hex))!)).toBe(vectors.accounts.mxeDevnet.x25519);
  });
});

describe("the vendored Rescue cipher", () => {
  it("matches @arcium-hq/client byte for byte", () => {
    const shared = hex(vectors.x25519.shared);
    const cipher = new RescueCipher(shared);
    for (const c of vectors.cipherCases) {
      const pt = c.plaintext.map(BigInt);
      expect(cipher.encrypt(pt, hex(vectors.nonce)).map((x) => toHex(Uint8Array.from(x)))).toEqual(c.ciphertext);
      expect(cipher.decrypt(c.ciphertext.map((x) => Array.from(hex(x))), hex(vectors.nonce))).toEqual(pt);
    }
  });

  it("derives the shared secret as the package does", () => {
    const c = ledgerCipher(hex(vectors.x25519.userSk), hex(vectors.x25519.mxePk));
    const cases = vectors.cipherCases[0]!;
    expect(c.encrypt(cases.plaintext.map(BigInt), hex(vectors.nonce)).map((x) => toHex(Uint8Array.from(x)))).toEqual(cases.ciphertext);
  });

  it("seals an order the MXE side can open", () => {
    const userSk = hex(vectors.x25519.userSk);
    const order = encryptOrder(userSk, hex(vectors.x25519.mxePk), true, 1_500_000n, hex(vectors.nonce));
    expect(toHex(order.pubkey)).toBe(vectors.x25519.userPk);
    expect(order.ciphertexts.map(toHex)).toEqual(vectors.cipherCases[0]!.ciphertext);
    // The MXE derives the same secret from its own key and the order's public key.
    const mxe = ledgerCipher(hex(vectors.x25519.mxeSk), order.pubkey);
    expect(mxe.decrypt(order.ciphertexts.map((x) => Array.from(x)), hex(vectors.nonce))).toEqual([1n, 1_500_000n]);
  });

  it("opens a stored opening and checks it against the commitment", () => {
    const sk = new Uint8Array(32).fill(3);
    const mxePk = hex(vectors.x25519.mxePk);
    const nonce = 0x0102030405060708090a0b0c0d0e0f10n;
    const nb = Uint8Array.from({ length: 16 }, (_, i) => Number((nonce >> BigInt(8 * i)) & 0xffn));
    const salt = (1n << 100n) + 77n;
    const cts = ledgerCipher(sk, mxePk).encrypt([25_000_000n, 3_000_000_000n, salt, 1n], nb);
    const o = decryptOpening(ledgerCipher(sk, mxePk), { nonce, ciphertexts: cts.map((c) => Uint8Array.from(c)) });
    expect(o).toEqual({ quote: 25_000_000n, base: 3_000_000_000n, salt, ok: true });
    expect(openingMatches(o, ledgerCommitment(25_000_000n, 3_000_000_000n, salt))).toBe(true);
    expect(openingMatches({ ...o, quote: o.quote + 1n }, ledgerCommitment(25_000_000n, 3_000_000_000n, salt))).toBe(false);
  });

  it("derives the same ledger key from the same wallet signature", () => {
    const sig = Uint8Array.from({ length: 64 }, (_, i) => i);
    expect(toHex(ledgerX25519FromSignature(sig))).toBe(toHex(ledgerX25519FromSignature(sig.slice())));
    expect(toHex(ledgerX25519FromSignature(sig))).not.toBe(toHex(ledgerX25519FromSignature(sig.map((x) => x ^ 1))));
    expect(() => ledgerX25519FromSignature(new Uint8Array(32))).toThrow();
  });
});

const flat = (price: bigint): Pick<PoolState, "price" | "baseScale" | "feeBps" | "kConfBps" | "confBps" | "kSkewBps" | "targetBaseBps" | "maxSpreadBps"> => ({
  price,
  baseScale: 1_000_000_000n,
  feeBps: 20,
  kConfBps: 0,
  confBps: 0,
  kSkewBps: 0,
  targetBaseBps: 5_000,
  maxSpreadBps: 20,
});

describe("quote math", () => {
  it("reproduces the localnet suite's flat-fee ask, bid and fills", () => {
    // tests/shade_pool.ts: ask = ceil(px·10020/10000), bid = floor(px·9980/10000).
    const px = 150_000_000n;
    const { ask, bid } = askBid(flat(px), 10n ** 10n, 3_000_000_000n);
    expect(ask).toBe((px * 10_020n + 9_999n) / 10_000n);
    expect(bid).toBe((px * 9_980n) / 10_000n);
    expect(buyOut(150_000_000n, ask, 1_000_000_000n)).toBe((150_000_000n * 1_000_000_000n) / ask);
    expect(sellOut(1_000_000_000n, bid, 1_000_000_000n)).toBe(bid);
  });

  it("rounds an odd price in the pool's favour", () => {
    const { ask, bid } = askBid(flat(123_456_789n), 0n, 0n);
    expect(ask).toBe(123_703_703n); // 123456789·1.002 = 123703702.578 → up
    expect(bid).toBe(123_209_875n); // 123456789·0.998 = 123209875.422 → down
  });

  it("widens by the confidence term and shifts by the skew", () => {
    const p = { ...flat(100_000_000n), kConfBps: 5_000, confBps: 10, kSkewBps: 200, maxSpreadBps: 200 };
    // Balanced reserve: no skew, widen = 20 + 5.
    expect(askBid(p, 1_000_000_000n, 100_000_000n)).toMatchObject({ ask: 100_250_000n, bid: 99_750_000n, spreadBps: 25 });
    // No base in the reserve: gap = 5000 bps → skew = +100, both sides move up.
    expect(askBid(p, 0n, 100_000_000n)).toMatchObject({ ask: 101_250_000n, bid: 100_750_000n, spreadBps: 125 });
    // All base: skew = -100.
    expect(askBid(p, 1_000_000_000n, 0n)).toMatchObject({ ask: 99_250_000n, bid: 98_750_000n });
  });

  it("refuses to quote over the spread ceiling, as the program does", () => {
    expect(() => askBid({ ...flat(100n), maxSpreadBps: 19 }, 0n, 0n)).toThrow(/spread/);
    expect(() => askBid({ ...flat(0n) }, 0n, 0n)).toThrow(/no price/);
  });

  it("refuses a dust order and one the reserve can't pay", () => {
    const p = flat(150_000_000n);
    expect(quoteSwap(p, { base: 10n ** 12n, quote: 10n ** 12n }, false, 6n)).toBeNull(); // 6 lamports → 0 quote
    expect(quoteSwap(p, { base: 10n ** 12n, quote: 10n ** 12n }, true, 0n)).toMatchObject({ amountOut: 0n }); // zero is a valid no-op
    expect(quoteSwap(p, { base: 1_000n, quote: 10n ** 12n }, true, 150_000_000n)).toBeNull(); // reserve short of base
    expect(quoteSwap(p, { base: 10n ** 12n, quote: 10n ** 12n }, true, 150_000_000n)).toMatchObject({ buyBase: true, fillPrice: 150_300_000n });
  });
});

describe("pool parameters", () => {
  it("accepts the app's devnet pool", () => {
    expect(checkPoolParams(DEVNET_APP_POOL_PARAMS)).toBeNull();
    expect(worstSpreadBps(DEVNET_APP_POOL_PARAMS)).toBeLessThanOrEqual(DEVNET_APP_POOL_PARAMS.maxSpreadBps);
  });

  it("refuses what PoolParams::check refuses", () => {
    // The Rust unit test's case: fee 20, k_conf 10000 at max_conf 50, k_skew 1000 at target 5000 → 20+50+500 = 570.
    const p = { ...DEVNET_APP_POOL_PARAMS, kConfBps: 10_000, maxConfBps: 50, kSkewBps: 1_000, maxSpreadBps: 569 };
    expect(checkPoolParams(p)).toMatch(/widest possible spread \(570/);
    expect(checkPoolParams({ ...p, maxSpreadBps: 570 })).toBeNull();
    expect(checkPoolParams({ ...DEVNET_APP_POOL_PARAMS, lpExitDelaySlots: 39n })).toMatch(/exit delay/);
    expect(checkPoolParams({ ...DEVNET_APP_POOL_PARAMS, priceSource: 0 })).toMatch(/Pyth/);
    expect(checkPoolParams({ ...DEVNET_APP_POOL_PARAMS, expectedFeedId: "00".repeat(32) })).toMatch(/feed/);
  });
});

