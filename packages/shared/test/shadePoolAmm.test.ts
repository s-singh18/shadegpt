// Curve (AMM) pool builders in shadePool.ts, checked against the program's IDL (the fixture is the
// localnet build's IDL, a superset of devnet's) and against the account layouts.
import { describe, expect, it } from "vitest";
import {
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { WSOL_MINT, accountDiscriminator, ataAddress, ixDiscriminator } from "../src/vault";
import { DEVNET_AMM_PARAMS } from "../src/amm";
import {
  DEVNET_SHADE_POOL_PROGRAM_ID,
  POOL_PRICE_SOURCE_OFFSET,
  ammConfigAddress,
  ammPoolAddress,
  ammSlotAddress,
  createAmmPoolFromWalletIxs,
  curvePoolIndex,
  curvePoolRange,
  decodeAmmConfig,
  decodeAmmSlot,
  decodePool,
  encryptAmmLpOrder,
  encryptAmmOrder,
  initAmmPoolIx,
  isCurvePool,
  provideAmmIx,
  removeCreatorLiquidityIx,
  swapAmmIx,
} from "../src/shadePool";
import idl from "./fixtures/shade_pool.idl.json";
import vectors from "./fixtures/arcium-vectors.json";

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((h) => parseInt(h, 16)));
const toHex = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
// Distinct valid addresses: the system program and a few well-known ones.
const [A, B, C, D, E, F, G] = [
  "11111111111111111111111111111112",
  "So11111111111111111111111111111111111111112",
  "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  "Arcj82pX7HxYKLR92qvgZUAd7vGS1k4hQvAFcPATFdEQ",
  "G2sRWJvi3xoyh5k2gY49eG9L8YhAEWQPtNb1zb1GXTtC",
  "7EbMUTLo5DjdzbN7s8BXeZwXzEwNQb1hScfRvWg8a6ot",
  "9jq8yjLzeEJVsPUJZ3PQNoA9Ncz16F5JCu8w7K5fLcan",
];
const cfg = { programId: DEVNET_SHADE_POOL_PROGRAM_ID, clusterOffset: 456, baseMint: B, quoteMint: C };
const mxePk = hex(vectors.x25519.mxePk);

type IdlIx = { name: string; discriminator: number[]; accounts: { name: string; writable?: boolean; signer?: boolean; address?: string }[] };
const idlIx = (name: string) => (idl.instructions as IdlIx[]).find((i) => i.name === name)!;
function expectMatchesIdl(name: string, ix: { data?: Uint8Array | ArrayLike<number>; accounts?: readonly { address: string; role: number }[] }) {
  const want = idlIx(name);
  expect(Array.from(ix.data!).slice(0, 8)).toEqual(want.discriminator);
  expect(ix.accounts!.length).toBe(want.accounts.length);
  want.accounts.forEach((a, i) => {
    const role = ix.accounts![i]!.role;
    expect({ name: a.name, writable: (role & 1) === 1, signer: (role & 2) === 2 }).toEqual({ name: a.name, writable: !!a.writable, signer: !!a.signer });
    if (a.address) expect(ix.accounts![i]!.address).toBe(a.address);
  });
}

describe("curve pool instructions", () => {
  it("encode accounts and discriminators as the IDL lists them", async () => {
    const { ix: init, pool } = await initAmmPoolIx({ programId: cfg.programId, creator: A, baseMint: B, quoteMint: C, creatorBase: D, creatorQuote: E, params: DEVNET_AMM_PARAMS, index: 0n, baseAmount: 1n, quoteAmount: 2n, hub: true });
    expectMatchesIdl("init_amm_pool", init);
    expect(init.accounts![5]!.address).toBe(pool);
    // No previous pool: Anchor's "absent" marker is the program id.
    expect(init.accounts![4]!.address).toBe(cfg.programId);
    const replace = await initAmmPoolIx({ programId: cfg.programId, creator: A, baseMint: B, quoteMint: C, creatorBase: D, creatorQuote: E, params: DEVNET_AMM_PARAMS, index: 1n, prevPool: pool, baseAmount: 1n, quoteAmount: 2n });
    expect(replace.ix.accounts![4]!.address).toBe(pool);
    expect(replace.pool).not.toBe(pool);

    const order = encryptAmmOrder(new Uint8Array(32).fill(1), mxePk, { buyBase: true, amount: 10n, minOut: 9n });
    const swap = await swapAmmIx({ cfg, payer: A, pool, ledger: D, reserveBase: E, reserveQuote: F, offset: 2n, order });
    expectMatchesIdl("swap_amm", swap);
    expect(swap.accounts!.at(-1)!.address).toBe(await ammConfigAddress(cfg.programId, pool));
    expect(swap.data!.length).toBe(8 + 8 + 32 + 16 + 3 * 32);

    const lp = encryptAmmLpOrder(new Uint8Array(32).fill(1), mxePk, { add: true, quote: 5n, base: 6n, shares: 0n });
    const prov = await provideAmmIx({ cfg, payer: A, pool, ledger: D, reserveBase: E, reserveQuote: F, offset: 3n, order: lp });
    expectMatchesIdl("provide_amm", prov);
    expect(prov.data!.length).toBe(8 + 8 + 32 + 16 + 4 * 32);

    const rm = await removeCreatorLiquidityIx({ programId: cfg.programId, creator: A, pool, reserveBase: E, reserveQuote: F, creatorBase: D, creatorQuote: G, shares: 7n });
    expectMatchesIdl("remove_amm_creator_liquidity", rm);
    expect(toHex(rm.data!.slice(8))).toBe("0700000000000000");
  });

  it("encodes init_amm_pool's arguments in the IDL's order and widths", async () => {
    const params = { ...DEVNET_AMM_PARAMS, feeBps: 100n, epochSlots: 1n, stallSlots: 2n, lpExitDelaySlots: 3n, maxFlowBps: 500n, creatorLockSecs: 4n, priceMin: 8n, priceMax: 9n };
    const { ix } = await initAmmPoolIx({ programId: cfg.programId, creator: A, baseMint: B, quoteMint: C, creatorBase: D, creatorQuote: E, params, index: 5n, baseAmount: 6n, quoteAmount: 7n });
    const le = (n: number, w: number) => toHex(Array.from({ length: w }, (_, i) => (i === 0 ? n : 0)));
    expect(toHex(ix.data!.slice(8))).toBe(
      "6400" + le(1, 8) + le(2, 8) + le(3, 8) + "f401" + le(4, 8) + le(8, 8) + le(9, 8) + le(5, 8) + le(6, 8) + le(7, 8),
    );
  });

  it("derives one pool per pair, fee and index, and a slot per pair and fee", async () => {
    // Pinned from @solana/web3.js findProgramAddressSync with the program's seeds.
    expect(await ammPoolAddress(cfg.programId, B, C, 30n, 1n)).toBe("8MhevgT5rPuqToNCnttxXcAEESxvCDkaSspu3uRT17od");
    expect(await ammSlotAddress(cfg.programId, B, C, 30n)).toBe("9nHiY4VbHqbMou37CGo8CnBxykC24gXQxkK8iLyLGgeD");
    const p0 = await ammPoolAddress(cfg.programId, B, C, 30n, 0n);
    expect(await ammPoolAddress(cfg.programId, B, C, 30n, 1n)).not.toBe(p0);
    expect(await ammPoolAddress(cfg.programId, B, C, 5n, 0n)).not.toBe(p0);
    expect(await ammPoolAddress(cfg.programId, C, B, 30n, 0n)).not.toBe(p0);
    expect(await ammSlotAddress(cfg.programId, B, C, 30n)).not.toBe(await ammSlotAddress(cfg.programId, B, C, 5n));
  });

  it("refuses an order amount outside u64", () => {
    expect(() => encryptAmmOrder(new Uint8Array(32).fill(1), mxePk, { buyBase: false, amount: -1n, minOut: 0n })).toThrow();
    expect(() => encryptAmmLpOrder(new Uint8Array(32).fill(1), mxePk, { add: false, quote: 0n, base: 0n, shares: 1n << 64n })).toThrow();
  });
});

describe("curve pool accounts", () => {
  const key = (a: string) => getAddressEncoder().encode(address(a));
  const le = (n: bigint, w: number) => Uint8Array.from({ length: w }, (_, i) => Number((BigInt.asUintN(w * 8, n) >> BigInt(8 * i)) & 0xffn));

  it("decodes AmmConfig and AmmSlot at the IDL's offsets", () => {
    const cfgBytes = new Uint8Array([...accountDiscriminator("AmmConfig"), ...key(B), ...key(C), ...le(3n, 8), ...le(1000n, 2), ...le(1_800_000_000n, 8), 254]);
    expect(decodeAmmConfig(cfgBytes)).toEqual({ pool: B, creator: C, index: 3n, maxFlowBps: 1000n, lockUntil: 1_800_000_000n });
    const slotBytes = new Uint8Array([...accountDiscriminator("AmmSlot"), ...key(B), ...key(C), ...le(30n, 2), ...le(2n, 8), ...key(D), 255]);
    expect(decodeAmmSlot(slotBytes)).toEqual({ baseMint: B, quoteMint: C, feeBps: 30n, currentIndex: 2n, currentPool: D });
    expect(() => decodeAmmConfig(slotBytes)).toThrow();
  });

  it("reads a curve pool's index from the feed-id bytes", () => {
    const feed = toHex(le(258n, 8)) + "00".repeat(24);
    expect(curvePoolIndex({ expectedFeedId: feed })).toBe(258n);
    expect(curvePoolRange({ expectedFeedId: feed })).toEqual({ priceMin: 0n, priceMax: 0n });
    const ranged = toHex(le(258n, 8)) + toHex(le(59_000_000n, 8)) + toHex(le(61_000_000n, 8)) + "00".repeat(8);
    expect(curvePoolRange({ expectedFeedId: ranged })).toEqual({ priceMin: 59_000_000n, priceMax: 61_000_000n });
    expect(curvePoolIndex({ expectedFeedId: ranged })).toBe(258n);
    expect(isCurvePool({ priceSource: 2 })).toBe(true);
    expect(isCurvePool({ priceSource: 1 })).toBe(false);
  });

  it("uses Anchor's discriminators", () => {
    for (const name of ["init_amm_pool", "swap_amm", "provide_amm", "remove_amm_creator_liquidity"]) expect(Array.from(ixDiscriminator(name))).toEqual(idlIx(name).discriminator);
  });
});

describe("creating a curve pool from a wallet", () => {
  it("wraps SOL, creates the pool and unwraps the rest in one transaction that fits", async () => {
    const creator = await generateKeyPairSigner();
    const { ixs, pool } = await createAmmPoolFromWalletIxs({ programId: cfg.programId, creator, baseMint: WSOL_MINT, quoteMint: C, params: DEVNET_AMM_PARAMS, index: 0n, baseAmount: 1_000_000_000n, quoteAmount: 150_000_000n, hub: { newCustody: [] } });
    expect(ixs.map((ix) => ix.programAddress)).toEqual([
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      "11111111111111111111111111111111",
      "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      cfg.programId,
      "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    ]);
    expectMatchesIdl("init_amm_pool", ixs[3]!);
    expect(ixs[3]!.accounts![5]!.address).toBe(pool);
    expect(ixs[3]!.accounts![11]!.address).toBe(await ataAddress(creator.address, WSOL_MINT));
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(creator, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 0n }, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
    );
    expect(getTransactionEncoder().encode(compileTransaction(msg)).length).toBeLessThanOrEqual(1232);
  });

  it("finds a curve pool's price source at POOL_PRICE_SOURCE_OFFSET", () => {
    const data = new Uint8Array(4096);
    data.set(accountDiscriminator("Pool"));
    data[POOL_PRICE_SOURCE_OFFSET] = 2;
    expect(decodePool(data).priceSource).toBe(2);
  });
});
