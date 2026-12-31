import { describe, expect, it } from "vitest";
import { MIN_STALL_SLOTS } from "../src/amm";
import {
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { DEVNET_VAULT_PROGRAM_ID, WSOL_MINT, ataAddress, ixDiscriminator } from "../src/vault";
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
  encryptLpOrder,
  encryptOrder,
  exitRedeemIx,
  exitWithdrawIx,
  initLedgerIx,
  initPoolIx,
  ledgerCipher,
  ledgerCommitment,
  ledgerX25519FromSignature,
  liquidityIx,
  mxeAddress,
  navApr,
  openingMatches,
  provideIx,
  quoteProvide,
  quoteSwap,
  reserveValue,
  sharesForValue,
  sharesToBurn,
  shieldFromVaultIxs,
  valueOfShares,
  PYTH_SOL_USD_FEED_ID,
  PYTH_SOL_USD_PUSH_ACCOUNT,
  pythPushAccount,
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

describe("Pyth's push accounts", () => {
  it("are derived as the receiver SDK does", async () => {
    expect(await pythPushAccount(PYTH_SOL_USD_FEED_ID)).toBe(PYTH_SOL_USD_PUSH_ACCOUNT);
  });
});

describe("shade_pool instructions", () => {
  it("uses Anchor's discriminators", () => {
    for (const name of ["init_pool", "init_ledger", "deposit", "swap", "provide", "withdraw", "settle_epoch", "refresh_price", "seed_liquidity", "remove_liquidity", "set_delegate", "revoke_delegate", "exit_withdraw", "exit_redeem"]) {
      expect(Array.from(ixDiscriminator(name))).toEqual(idlIx(name).discriminator);
    }
  });

  it("encodes every instruction's accounts as the IDL lists them", async () => {
    const [a, b, c, d, e] = [keyOf(3), keyOf(4), keyOf(5), keyOf(6), keyOf(7)];
    expectMatchesIdl("init_pool", await initPoolIx({ programId: cfg.programId, payer: a, baseMint: cfg.baseMint, quoteMint: cfg.quoteMint, params: DEVNET_APP_POOL_PARAMS, hub: true }));
    expectMatchesIdl("init_ledger", initLedgerIx({ programId: cfg.programId, owner: a, pool: b, ledger: c, x25519: new Uint8Array(32) }));
    expectMatchesIdl("deposit", await depositIx({ cfg, payer: a, pool: b, ledger: c, source: d, custody: e, offset: 1n, isBase: true, amount: 5n }));
    const order = encryptOrder(new Uint8Array(32).fill(1), hex(vectors.x25519.mxePk), true, 10n);
    expectMatchesIdl("swap", await swapIx({ cfg, payer: a, pool: b, ledger: c, reserveBase: d, reserveQuote: e, offset: 2n, order }));
    const lp = encryptLpOrder(new Uint8Array(32).fill(1), hex(vectors.x25519.mxePk), { add: true, isBase: false, amount: 10n });
    expectMatchesIdl("provide", await provideIx({ cfg, payer: a, pool: b, ledger: c, reserveBase: d, reserveQuote: e, offset: 5n, order: lp }));
    expectMatchesIdl("withdraw", await withdrawIx({ cfg, payer: a, pool: b, ledger: c, destination: d, offset: 3n, isBase: false, amount: 1n }));
    expectMatchesIdl("settle_epoch", await settleEpochIx({ cfg, payer: a, pool: b, offset: 4n }));
    expectMatchesIdl("refresh_price", refreshPriceIx({ programId: cfg.programId, pool: b, priceUpdate: c, reserveBase: d, reserveQuote: e }));
    expectMatchesIdl("seed_liquidity", await liquidityIx({ programId: cfg.programId, lpAuthority: a, pool: b, reserveBase: c, reserveQuote: e, lpToken: d, add: true, isBase: true, amount: 1n }));
    expectMatchesIdl("remove_liquidity", await liquidityIx({ programId: cfg.programId, lpAuthority: a, pool: b, reserveBase: c, reserveQuote: e, lpToken: d, add: false, isBase: true, amount: 1n }));
    expectMatchesIdl("set_delegate", setLedgerDelegateIx({ programId: cfg.programId, owner: a, ledger: c, delegate: d, delegateX25519: new Uint8Array(32), maxInQuote: 1n, maxInBase: 2n, maxTradesPerDay: 3 }));
    expectMatchesIdl("revoke_delegate", revokeLedgerDelegateIx({ programId: cfg.programId, owner: a, ledger: c }));
    const opening = { quote: 1n, base: 2n, shares: 3n, salt: 4n };
    expectMatchesIdl("exit_withdraw", await exitWithdrawIx({ cfg, owner: a, pool: b, opening }));
    expectMatchesIdl("exit_redeem", await exitRedeemIx({ cfg, owner: a, pool: b, preferBase: true }));
  });

  it("encodes arguments in the IDL's order and widths", async () => {
    const dep = await depositIx({ cfg, payer: keyOf(3), pool: keyOf(4), ledger: keyOf(5), source: keyOf(6), custody: keyOf(7), offset: 0x0102n, isBase: true, amount: 300n });
    expect(toHex(dep.data!.slice(8))).toBe("0201000000000000" + "01" + "2c01000000000000");
    const sd = setLedgerDelegateIx({ programId: cfg.programId, owner: keyOf(3), ledger: keyOf(4), delegate: keyOf(5), delegateX25519: new Uint8Array(32).fill(9), maxInQuote: 1n, maxInBase: 2n, maxTradesPerDay: 3 });
    expect(sd.data!.length).toBe(8 + 32 + 32 + 8 + 8 + 2 + 1);
    expect(sd.data![sd.data!.length - 1]).toBe(0); // can_provide defaults to off
    const lp = encryptLpOrder(new Uint8Array(32).fill(1), hex(vectors.x25519.mxePk), { add: false, isBase: true, amount: 7n });
    const prov = await provideIx({ cfg, payer: keyOf(3), pool: keyOf(4), ledger: keyOf(5), reserveBase: keyOf(6), reserveQuote: keyOf(7), offset: 9n, order: lp });
    expect(prov.data!.length).toBe(8 + 8 + 32 + 16 + 3 * 32);
    const ew = await exitWithdrawIx({ cfg, owner: keyOf(3), pool: keyOf(4), opening: { quote: 1n, base: 2n, shares: 3n, salt: 4n } });
    expect(toHex(ew.data!.slice(8))).toBe("0100000000000000" + "0200000000000000" + "0300000000000000" + "04" + "00".repeat(15));
    const init = await initPoolIx({ programId: cfg.programId, payer: keyOf(3), baseMint: cfg.baseMint, quoteMint: cfg.quoteMint, params: DEVNET_APP_POOL_PARAMS });
    expect(init.data!.length).toBe(8 + 2 + 8 + 4 + 8 + 8 + 8 + 1 + 32 + 2 * 5);
  });

  it("encodes Arcium's claim_computation_rent", async () => {
    const ix = await claimComputationRentIx({ payer: keyOf(3), clusterOffset: 456, offset: 7n });
    expect(Array.from(ix.data!.slice(0, 8))).toEqual(Array.from(CLAIM_COMPUTATION_RENT_DISCRIMINATOR));
    expect(toHex(ix.data!.slice(8))).toBe("0700000000000000c8010000");
    expect(ix.accounts![1]!.address).toBe((await arciumAccounts(cfg.programId, 456, "swap_v2", 7n)).computation);
  });
});

describe("move to private", () => {
  it("withdraws from the vault and shields into custody in one transaction that fits", async () => {
    const owner = await generateKeyPairSigner();
    const sol = { ...cfg, baseMint: WSOL_MINT };
    const pool = keyOf(4);
    const ixs = await shieldFromVaultIxs({ cfg: sol, vaultProgramId: DEVNET_VAULT_PROGRAM_ID, owner, pool, custody: keyOf(5), offset: 11n, isBase: true, amount: 2_000_000_000n });
    expect(ixs.map((ix) => ix.programAddress)).toEqual([
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      DEVNET_VAULT_PROGRAM_ID,
      sol.programId,
      "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    ]);
    // The vault pays into the very account the deposit spends from.
    const ownerToken = ixs[1]!.accounts![4]!.address;
    expect(ixs[2]!.accounts![14]!.address).toBe(ownerToken);
    expect(ownerToken).toBe(await ataAddress(owner.address, WSOL_MINT));
    expectMatchesIdl("deposit", ixs[2]!);

    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(owner, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 0n }, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
    );
    const bytes = getTransactionEncoder().encode(compileTransaction(msg)).length;
    expect(bytes).toBeLessThanOrEqual(1232);
  });
});

describe("Arcium addresses", () => {
  it("match @arcium-hq/client", async () => {
    const p = vectors.pdas;
    const a = await arciumAccounts(p.program, p.cluster, "swap_v2", BigInt(p.computationOffset));
    expect(a.computation).toBe(p.computation);
    expect(a.mxe).toBe(p.mxe);
    expect(a.mempool).toBe(p.mempool);
    expect(a.executingPool).toBe(p.executingPool);
    expect(a.cluster).toBe(p.cluster_);
    expect(await mxeAddress(p.program)).toBe(vectors.accounts.mxeDevnet.address);
    expect(Object.keys(p.compDefs)).toHaveLength(5);
    for (const [c, want] of Object.entries(p.compDefs)) expect(await compDefAddress(p.program, c as "swap_v2")).toBe(want);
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
      totalShares: 5_000_000_000n,
      protocolShares: 4_000_000_000n,
      shareValueE9: 1_002_000_000n,
      exitPrice: 0n,
      exitNavSet: false,
    });
    // The ring had wrapped (nav_next = 2): decoded oldest first, one point an hour.
    expect(p.nav).toHaveLength(32);
    expect(p.nav[0]).toEqual({ ts: 1_766_400_000n, shareValueE9: 1_000_000_000n });
    expect(p.nav[31]).toEqual({ ts: 1_766_400_000n + 31n * 3600n, shareValueE9: 1_000_003_100n });
    expect(p.nav.every((pt, i) => i === 0 || pt.ts > p.nav[i - 1]!.ts)).toBe(true);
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
      delegateCanProvide: true,
      exitShares: 77n,
    });
    expect(l.opening.nonce).toBe(98765432109876543210n);
    expect(l.agentOpening.nonce).toBe(42n);
    expect(l.opening.ciphertexts).toHaveLength(5);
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
    const cts = ledgerCipher(sk, mxePk).encrypt([25_000_000n, 3_000_000_000n, 12_345n, salt, 1n], nb);
    const o = decryptOpening(ledgerCipher(sk, mxePk), { nonce, ciphertexts: cts.map((c) => Uint8Array.from(c)) });
    expect(o).toEqual({ quote: 25_000_000n, base: 3_000_000_000n, shares: 12_345n, salt, ok: true });
    const c = ledgerCommitment(25_000_000n, 3_000_000_000n, 12_345n, salt);
    // Golden, shared with the program's `the_commitment_covers_shares` test.
    expect(toHex(c)).toBe("b7a58c0393c3ac7b35c7d804d440dd0eccb6ea09cda00b20f2bbd4023a03d61e");
    expect(openingMatches(o, c)).toBe(true);
    expect(openingMatches({ ...o, quote: o.quote + 1n }, c)).toBe(false);
    expect(openingMatches({ ...o, shares: o.shares + 1n }, c)).toBe(false);
  });

  it("seals a liquidity order the MXE side can open", () => {
    const userSk = hex(vectors.x25519.userSk);
    const order = encryptLpOrder(userSk, hex(vectors.x25519.mxePk), { add: false, isBase: true, amount: 42n }, hex(vectors.nonce));
    expect(toHex(order.pubkey)).toBe(vectors.x25519.userPk);
    const mxe = ledgerCipher(hex(vectors.x25519.mxeSk), order.pubkey);
    expect(mxe.decrypt(order.ciphertexts.map((x) => Array.from(x)), hex(vectors.nonce))).toEqual([0n, 1n, 42n]);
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

describe("reserve shares", () => {
  // The same cases as the program's unit tests (programs/shade_pool/src/lib.rs, "reserve shares").
  it("matches the program's share math", () => {
    expect(sharesForValue(6_000_000_000n, 0n, 0n)).toBe(6_000_000_000n);
    expect(sharesForValue(5n, 0n, 1_000n)).toBe(5n);
    expect(sharesForValue(100n, 1_000n, 1_500n)).toBe(66n);
    expect(sharesToBurn(100n, 1_000n, 1_500n)).toBe(67n);
    expect(valueOfShares(67n, 1_000n, 1_500n)).toBe(100n);
    expect(valueOfShares(66n, 1_000n, 1_500n)).toBe(99n);
    expect(() => sharesToBurn(1n, 0n, 1_500n)).toThrow();
    expect(valueOfShares(5n, 0n, 1_500n)).toBe(0n);
    // 100 SOL at 60 + 6,000 USDC = 12,000 USDC.
    expect(reserveValue(100_000_000_000n, 6_000_000_000n, 60_000_000n, 1_000_000_000n)).toBe(12_000_000_000n);
  });

  it("never lets a round trip profit", () => {
    for (const [ts, rv] of [[1n, 1n], [1_000n, 1_500n], [7n, 1_000_003n], [10n ** 15n, 10n ** 15n + 17n]] as const) {
      for (const v of [1n, 2n, 99n, 100n, 1_000_000n, 10n ** 12n]) {
        const minted = sharesForValue(v, ts, rv);
        expect(valueOfShares(minted, ts + minted, rv + v)).toBeLessThanOrEqual(v);
      }
    }
  });

  it("quotes a liquidity move as the provide_v2 circuit computes it", () => {
    // 1,000 SOL at 150 + 150,000 USDC = 300,000 USDC over 300M shares: 1,000 quote units a share.
    const p = { ...flat(150_000_000n), totalShares: 300_000_000n };
    const reserves = { base: 1_000_000_000_000n, quote: 150_000_000_000n };
    const rv = 300_000_000_000n;
    const { ask, bid } = askBid(p, reserves.base, reserves.quote);
    // Quote in: minted at the mid value per share.
    expect(quoteProvide(p, reserves, { add: true, isBase: false, amount: 1_000_000n })).toMatchObject({ out: (1_000_000n * 300_000_000n) / rv, value: 1_000_000n });
    // Base in is valued at the bid, so it can't be a free mid-price swap.
    const baseIn = quoteProvide(p, reserves, { add: true, isBase: true, amount: 1_000_000_000n })!;
    expect(baseIn.value).toBe(bid);
    expect(baseIn.out).toBe((bid * 300_000_000n) / rv);
    // Base out is paid at the ask.
    const out = quoteProvide(p, reserves, { add: false, isBase: true, amount: 1_000_000n })!;
    expect(out.value).toBe((1_000_000n * rv) / 300_000_000n);
    expect(out.out).toBe((out.value * 1_000_000_000n) / ask);
    // Dust, an empty reserve, and a reserve that can't pay are refused.
    expect(quoteProvide(p, reserves, { add: true, isBase: false, amount: 1n })).toBeNull();
    expect(quoteProvide({ ...p, totalShares: 0n }, reserves, { add: true, isBase: false, amount: 1_000_000n })).toBeNull();
    // All quote out of a reserve that is nearly all base: worth plenty, but short of quote.
    expect(quoteProvide(p, { base: 2_000_000_000_000n, quote: 1_000n }, { add: false, isBase: false, amount: 1_000_000n })).toBeNull();
  });

  it("annualises share-value growth from the NAV history", () => {
    const day = 86_400n;
    const nav = [
      { ts: 0n, shareValueE9: 1_000_000_000n },
      { ts: 7n * day, shareValueE9: 1_001_000_000n },
    ];
    expect(navApr(nav)).toBeCloseTo((0.001 * 365) / 7, 10);
    expect(navApr(nav.slice(0, 1))).toBeNull();
    expect(navApr([{ ts: 0n, shareValueE9: 1n }, { ts: 60n, shareValueE9: 2n }])).toBeNull(); // under an hour
    // A window shorter than the history starts from the newest point old enough.
    const long = [{ ts: 0n, shareValueE9: 500_000_000n }, ...nav.map((pt) => ({ ...pt, ts: pt.ts + day }))];
    expect(navApr(long, 7n * day)).toBeCloseTo((0.001 * 365) / 7, 10);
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
    expect(checkPoolParams({ ...DEVNET_APP_POOL_PARAMS, lpExitDelaySlots: MIN_STALL_SLOTS - 1n })).toMatch(/exit delay/);
    expect(checkPoolParams({ ...DEVNET_APP_POOL_PARAMS, stallSlots: MIN_STALL_SLOTS - 1n })).toMatch(/stall period must be at least/);
    expect(checkPoolParams({ ...DEVNET_APP_POOL_PARAMS, priceSource: 0 })).toMatch(/Pyth/);
    expect(checkPoolParams({ ...DEVNET_APP_POOL_PARAMS, expectedFeedId: "00".repeat(32) })).toMatch(/feed/);
  });
});

