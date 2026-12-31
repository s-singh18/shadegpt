// The hub's client (shadeHub.ts) against the program's IDL, accounts encoded by Anchor, and openings packed
// by @arcium-hq/client (fixtures/hub-vectors.json, made by solana/pool/scripts/hub-vectors.cjs).
import { describe, expect, it } from "vitest";
import {
  type Instruction,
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
import { DEVNET_AMM_PARAMS } from "../src/amm";
import * as h from "../src/shadeHub";
import {
  DEVNET_APP_POOL_PARAMS,
  DEVNET_SHADE_POOL_PROGRAM_ID,
  createAmmPoolFromWalletIxs,
  decodePool,
  encryptAmmLpOrder,
  encryptAmmOrder,
  encryptLpOrder,
  encryptOrder,
  initAmmPoolIx,
  initPoolIx,
  ledgerCipher,
} from "../src/shadePool";
import { DEVNET_VAULT_PROGRAM_ID, WSOL_MINT } from "../src/vault";
import idl from "./fixtures/shade_pool.idl.json";
import vectors from "./fixtures/hub-vectors.json";
import arcium from "./fixtures/arcium-vectors.json";

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((x) => parseInt(x, 16)));
const toHex = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
// Distinct valid addresses.
const [OWNER, POOL, OTHER, USDC, RB, RQ, X, Y] = [
  "11111111111111111111111111111112",
  "Arcj82pX7HxYKLR92qvgZUAd7vGS1k4hQvAFcPATFdEQ",
  "G2sRWJvi3xoyh5k2gY49eG9L8YhAEWQPtNb1zb1GXTtC",
  "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  "7EbMUTLo5DjdzbN7s8BXeZwXzEwNQb1hScfRvWg8a6ot",
  "9jq8yjLzeEJVsPUJZ3PQNoA9Ncz16F5JCu8w7K5fLcan",
  "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
  "HB9yUZ6mchjhWLU7EYxYNPH2Yox4uiJuSYN2KxtZ5i9T",
] as [string, string, string, string, string, string, string, string];
const id = DEVNET_SHADE_POOL_PROGRAM_ID;
const cfg = { programId: id, clusterOffset: 456, baseMint: WSOL_MINT, quoteMint: USDC };
const oracle = { baseMint: WSOL_MINT, quoteMint: USDC, reserveBase: RB, reserveQuote: RQ, priceSource: 1 };
const curve = { ...oracle, priceSource: 2 };
const [sk, mxe] = [new Uint8Array(32).fill(1), hex(arcium.x25519.mxePk)];
const at = (unsettledPool: string | null) => ({ unsettledPool });

type IdlType = string | { array: [IdlType, number] } | { defined: { name: string } };
type IdlIx = { name: string; discriminator: number[]; accounts: { name: string; writable?: boolean; signer?: boolean; optional?: boolean; address?: string }[]; args: { name: string; type: IdlType }[] };
const types = idl.types as unknown as { name: string; type: { fields: { type: IdlType }[] } }[];
const SIZES: Record<string, number> = { bool: 1, u8: 1, u16: 2, u32: 4, u64: 8, i64: 8, u128: 16, pubkey: 32 };
const sizeOf = (t: IdlType): number =>
  typeof t === "string" ? SIZES[t]! : "array" in t ? sizeOf(t.array[0]) * t.array[1] : types.find((x) => x.name === t.defined.name)!.type.fields.reduce((n, f) => n + sizeOf(f.type), 0);

/** Discriminator, every account's role in order, and the arguments' total size, as the IDL lists them. */
function matches(name: string, ix: Instruction) {
  const want = (idl.instructions as unknown as IdlIx[]).find((i) => i.name === name)!;
  expect(Array.from(ix.data!.slice(0, 8)), name).toEqual(want.discriminator);
  expect(ix.data!.length, `${name} arguments`).toBe(8 + want.args.reduce((n, a) => n + sizeOf(a.type), 0));
  expect(ix.accounts!.length, name).toBe(want.accounts.length);
  want.accounts.forEach((a, i) => {
    const got = ix.accounts![i]!;
    const absent = !!a.optional && got.address === id;
    expect({ name: a.name, writable: (got.role & 1) === 1, signer: (got.role & 2) === 2 }).toEqual({ name: a.name, writable: !!a.writable && !absent, signer: !!a.signer });
    if (a.address) expect(got.address).toBe(a.address);
  });
  return Object.fromEntries(want.accounts.map((a, i) => [a.name, ix.accounts![i]!.address as string]));
}

describe("hub instructions", () => {
  it("match the IDL", async () => {
    const o = { programId: id, owner: OWNER };
    matches("init_hub", await h.initHubIx({ programId: id, payer: OWNER }));
    matches("init_hub_custody", await h.initHubCustodyIx({ programId: id, payer: OWNER, mint: USDC }));
    matches("init_holder", await h.initHolderIx({ ...o, x25519: new Uint8Array(32) }));
    matches("init_balance", await h.initBalanceIx({ ...o, mint: USDC }));
    matches("init_lp_position", await h.initLpPositionIx({ ...o, pool: POOL }));
    matches("set_holder_delegate", await h.setHolderDelegateIx({ ...o, delegate: X, delegateX25519: new Uint8Array(32), caps: [], pools: [], maxTradesPerDay: 1, canProvide: false }));
    matches("revoke_holder_delegate", await h.revokeHolderDelegateIx(o));
    matches("claim", await h.claimIx({ ...o, mint: USDC, destination: X }));
    matches("migrate_pool_to_hub", await h.migratePoolToHubIx({ programId: id, lpAuthority: OWNER, pool: POOL, baseMint: WSOL_MINT, quoteMint: USDC }));
    for (const holder of [undefined, X]) {
      matches("exit_pool", await h.exitPoolIx({ programId: id, caller: OWNER, pool: POOL, holder }));
      matches("exit_hub", await h.exitHubIx({ programId: id, caller: OWNER, holder }));
    }
    matches("clear_exited_request", await h.clearExitedRequestIx({ ...o, pool: POOL }));
    const opening = { amount: 1n, owedIn: 2n, owedOut: 3n, salt: 4n };
    matches("exit_settle_balance", await h.exitSettleBalanceIx({ ...o, mint: USDC, pool: POOL, reserve: RQ, opening }));
    const w = await h.exitWithdrawBalanceIx({ ...o, mint: USDC, destination: X, opening });
    matches("exit_withdraw_balance", w);
    expect(toHex(w.data!.slice(8))).toBe("0100000000000000" + "0200000000000000" + "0300000000000000" + "04".padEnd(32, "0") + "00");
    matches("exit_withdraw_balance", await h.exitWithdrawBalanceIx({ ...o, mint: USDC, destination: X, opening, unsettled: { pool: POOL, reserve: RQ } }));
    matches("exit_redeem_position", await h.exitRedeemPositionIx({ ...o, pool: POOL, poolState: oracle, ownerBase: X, ownerQuote: Y, opening: { shares: 1n, salt: 2n }, preferBase: true }));
  });

  it("name the unsettled pool only when the program needs it", async () => {
    const move = { cfg, owner: OWNER, mint: USDC, offset: 1n, amount: 5n };
    for (const [b, want] of [[null, id], [at(null), id], [at(POOL), POOL]] as const) {
      expect(matches("hub_deposit", await h.hubDepositIx({ ...move, balance: b, source: X })).unsettled).toBe(want);
      expect(matches("hub_withdraw", await h.hubWithdrawIx({ ...move, balance: b, destination: X })).unsettled).toBe(want);
    }
    const swap = await h.hubOrderIx({ cfg, kind: "swap", payer: X, owner: OWNER, pool: POOL, poolState: oracle, balances: { quote: at(POOL), base: at(OTHER) }, offset: 1n, order: encryptOrder(sk, mxe, true, 5n) });
    const a = matches("hub_swap", swap);
    expect([a.unsettled_quote, a.unsettled_base]).toEqual([id, OTHER]);
    // The delegate signs, for the owner's accounts.
    expect([a.payer, a.holder, a.balance_quote, a.balance_base]).toEqual([X, await h.holderAddress(id, OWNER), await h.balanceAddress(id, USDC, OWNER), await h.balanceAddress(id, WSOL_MINT, OWNER)]);
  });

  it("send each order to the instruction for its kind of pool", async () => {
    const p = { cfg, payer: OWNER, owner: OWNER, pool: POOL, balances: { quote: null, base: null }, offset: 1n };
    const lp = encryptLpOrder(sk, mxe, { add: true, isBase: false, amount: 5n });
    matches("hub_provide", await h.hubOrderIx({ ...p, kind: "provide", poolState: oracle, order: lp }));
    matches("hub_swap_amm", await h.hubOrderIx({ ...p, kind: "swap", poolState: curve, order: encryptAmmOrder(sk, mxe, { buyBase: true, amount: 5n, minOut: 1n }) }));
    matches("hub_provide_amm", await h.hubOrderIx({ ...p, kind: "provide", poolState: curve, order: encryptAmmLpOrder(sk, mxe, { add: true, quote: 5n, base: 1n, shares: 0n }) }));
    await expect(h.hubOrderIx({ ...p, kind: "swap", poolState: curve, order: encryptOrder(sk, mxe, true, 5n) })).rejects.toThrow(/other kind of pool/);
  });

  it("creates pools on the hub, on its custody accounts", async () => {
    const custody = [await h.hubCustodyAddress(id, WSOL_MINT), await h.hubCustodyAddress(id, USDC)];
    const init = matches("init_pool", await initPoolIx({ programId: id, payer: OWNER, baseMint: WSOL_MINT, quoteMint: USDC, params: DEVNET_APP_POOL_PARAMS, hub: true }));
    expect([init.custody_base, init.custody_quote]).toEqual(custody);
    // The program before the hub creates the pool's own custody accounts instead; nothing else differs.
    const [now, before] = await Promise.all([true, false].map((hub) => initPoolIx({ programId: id, payer: OWNER, baseMint: WSOL_MINT, quoteMint: USDC, params: DEVNET_APP_POOL_PARAMS, hub })));
    expect(before!.data).toEqual(now!.data);
    expect(before!.accounts!.flatMap((a, i) => (a.address === now!.accounts![i]!.address ? [] : [[i, a.role]]))).toEqual([[4, 1], [5, 1]]);
    const amm = { programId: id, baseMint: WSOL_MINT, quoteMint: USDC, params: DEVNET_AMM_PARAMS, index: 0n, baseAmount: 1n, quoteAmount: 2n };
    matches("init_amm_pool", (await initAmmPoolIx({ ...amm, creator: OWNER, creatorBase: X, creatorQuote: Y, hub: true })).ix);
    const creator = await generateKeyPairSigner();
    const { ixs } = await createAmmPoolFromWalletIxs({ ...amm, creator, hub: { newCustody: [USDC] } });
    matches("init_hub_custody", ixs[0]!);
    matches("init_amm_pool", ixs.at(-2)!);
  });

  it("puts a delegate's limits in fixed slots and refuses more than fit", async () => {
    const d = { programId: id, owner: OWNER, delegate: X, delegateX25519: new Uint8Array(32).fill(9), maxTradesPerDay: 3, canProvide: true };
    const data = (await h.setHolderDelegateIx({ ...d, caps: [{ mint: USDC, maxIn: 7n }], pools: [POOL] })).data!;
    expect(toHex(data.slice(8 + 64 + 32, 8 + 64 + 40))).toBe("0700000000000000");
    expect(Array.from(data.slice(8 + 64 + 40, 8 + 64 + 160)).every((b) => b === 0)).toBe(true);
    expect(toHex(data.slice(-3))).toBe("030001");
    await expect(h.setHolderDelegateIx({ ...d, caps: [], pools: Array(5).fill(POOL) })).rejects.toThrow(/at most 4/);
  });
});

describe("transactions fit in 1,232 bytes", () => {
  const size = async (make: (owner: Awaited<ReturnType<typeof generateKeyPairSigner>>) => Promise<Instruction[]>) => {
    const owner = await generateKeyPairSigner();
    const ixs = await make(owner);
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(owner, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash("EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N"), lastValidBlockHeight: 1n }, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
    );
    return getTransactionEncoder().encode(compileTransaction(msg)).length;
  };
  const move = { cfg, balance: at(OTHER), offset: 1n, amount: 5n };

  it("a first deposit, creating every account it needs", async () => {
    const bytes = await size(async (owner) => [
      ...(await h.hubSetupIxs({ programId: id, owner: owner.address, x25519: new Uint8Array(32).fill(1), hasHolder: false, missingBalances: [WSOL_MINT, USDC] })),
      ...(await h.hubDepositFromWalletIxs({ ...move, owner, mint: WSOL_MINT, balance: null })),
    ]);
    expect(bytes).toBeLessThanOrEqual(1232);
  });
  it("moving SOL from the public vault", async () => {
    expect(await size((owner) => h.hubShieldFromVaultIxs({ ...move, owner, mint: WSOL_MINT, vaultProgramId: DEVNET_VAULT_PROGRAM_ID }))).toBeLessThanOrEqual(1232);
  });
  it("adding curve liquidity while both balances are unsettled elsewhere, creating the position", async () => {
    const bytes = await size(async (owner) => [
      await h.initLpPositionIx({ programId: id, owner: owner.address, pool: POOL }),
      await h.hubOrderIx({ cfg, kind: "provide", payer: owner.address, owner: owner.address, pool: POOL, poolState: curve, balances: { quote: at(OTHER), base: at(X) }, offset: 1n, order: encryptAmmLpOrder(sk, mxe, { add: true, quote: 5n, base: 1n, shares: 0n }) }),
    ]);
    expect(bytes).toBeLessThanOrEqual(1232);
  });
});

describe("hub accounts", () => {
  const data = Object.fromEntries(Object.entries(vectors.accounts).map(([k, v]) => [k, hex(v)])) as Record<keyof typeof vectors.accounts, Uint8Array>;
  const filled = (n: number) => new Uint8Array(32).fill(n);

  it("decode as Anchor encodes them", () => {
    expect(h.decodeHub(data.Hub)).toEqual({ lastCallbackSlot: 11n, failingSince: 12n, lastFailureSlot: 13n, exitMode: true, exitModeSlot: 14n });
    const holder = h.decodeHolder(data.Holder);
    expect(holder).toMatchObject({ x25519: filled(2), delegateX25519: filled(4), day: 20800n, tradesToday: 3, pendingSince: 77n });
    expect(holder.limits).toMatchObject({ maxTradesPerDay: 9, canProvide: true });
    // Empty slots are dropped.
    expect(holder.limits.caps.map((c) => c.maxIn)).toEqual([100n, 200n]);
    expect(holder.limits.pools).toEqual([holder.pendingPool]);
    const b = h.decodeBalance(data.Balance);
    expect(b).toMatchObject({ commitment: filled(5), unsettledEpoch: 9n, pendingDeposit: 10n, pendingWithdraw: 11n, claimable: 13n, funded: true, exited: false });
    expect(b.opening).toEqual({ nonce: 2n, ciphertexts: [filled(2), filled(3)] });
    expect(b.agentView).toEqual({ nonce: 3n, ciphertexts: [filled(4)] });
    expect(new Set([b.mint, b.owner, b.unsettledPool]).size).toBe(3);
    expect(h.decodeLpPosition(data.LpPosition)).toMatchObject({ opening: { nonce: 2n, ciphertexts: [filled(2)] }, commitment: filled(4), funded: true, exited: true });
    expect(() => h.decodeBalance(data.Holder)).toThrow(/Balance/);
  });

  it("have the sizes used for their rent", () => {
    expect([data.Holder.length, data.Balance.length, data.LpPosition.length]).toEqual([h.HOLDER_ACCOUNT_BYTES, h.BALANCE_ACCOUNT_BYTES, h.LP_POSITION_ACCOUNT_BYTES]);
  });

  it("reads the hub flag apart from the price source", () => {
    const pool = hex(arcium.accounts.pool.hex);
    expect(decodePool(pool)).toMatchObject({ onHub: false, priceSource: 1 });
    pool[544]! |= 0x80;
    expect(decodePool(pool)).toMatchObject({ onHub: true, priceSource: 1 });
  });

  it("frees a balance once its epoch has settled", () => {
    const b = { unsettledPool: POOL, unsettledEpoch: 5n };
    expect([h.balanceSettled(b, 4n), h.balanceSettled(b, 5n), h.balanceSettled(b, null), h.balanceSettled({ ...b, unsettledPool: null }, null)]).toEqual([false, true, false, true]);
  });
});

describe("packed openings", () => {
  const v = vectors.openings;
  const cipher = ledgerCipher(hex(v.secret), hex(v.mxe));
  const stored = (cts: string[]) => ({ nonce: BigInt(v.nonce), ciphertexts: cts.map(hex) });

  it("open what @arcium-hq/client packed, and match the commitment", () => {
    const f = v.balance.fields;
    const b = h.decryptBalance(cipher, stored(v.balance.cts));
    expect(b).toEqual({ amount: BigInt(f.amount), owedIn: BigInt(f.owed_in), owedOut: BigInt(f.owed_out), salt: BigInt(f.salt), ok: true });
    expect(h.balanceOpeningMatches(b, hex(v.balance.commitment))).toBe(true);
    expect(h.balanceOpeningMatches({ ...b, owedIn: b.owedIn + 1n }, hex(v.balance.commitment))).toBe(false);
    expect(h.decryptAgentView(cipher, stored(v.view.cts))).toEqual({ amount: BigInt(v.view.fields.amount), ok: true });
    expect(h.decryptAgentView(ledgerCipher(new Uint8Array(32).fill(3), hex(v.mxe)), stored(v.view.cts)), "sealed to another key").toBeNull();
    const s = h.decryptShares(cipher, stored(v.shares.cts));
    expect(s).toEqual({ shares: BigInt(v.shares.fields.shares), salt: BigInt(v.shares.fields.salt), ok: false });
    expect(h.sharesOpeningMatches(s, hex(v.shares.commitment))).toBe(true);
  });
});

describe("moving a pool to the hub", () => {
  const ready = { hubReady: true, circuitsReady: true, hasPerps: false };
  const oracle = { onHub: false, exitMode: false, flowSeeded: true, ordersInEpoch: 0, swapsPending: 0, settleSince: 0n, closing: false, priceSource: 1, totalShares: 500n, protocolShares: 500n };
  it("needs an idle pool with no user's shares, the hub, and its circuits", () => {
    expect(h.hubMoveBlock(oracle, ready)).toBeNull();
    for (const [at, want] of [[{ hubReady: false }, "isn't set up"], [{ circuitsReady: false }, "circuits"], [{ hasPerps: true }, "perps"]] as const) expect(h.hubMoveBlock(oracle, { ...ready, ...at })).toContain(want);
    for (const [s, want] of [
      [{ onHub: true }, "already"], [{ exitMode: true }, "exit mode"], [{ flowSeeded: false }, "first epoch"], [{ ordersInEpoch: 1 }, "between epochs"], [{ swapsPending: 1 }, "between epochs"],
      [{ settleSince: 9n }, "between epochs"], [{ closing: true }, "between epochs"], [{ totalShares: 501n }, "hold 1 shares"],
    ] as const) expect(h.hubMoveBlock({ ...oracle, ...s }, ready)).toContain(want);
  });
  it("doesn't count a curve pool's locked shares as a user's", () => {
    const curve = { ...oracle, priceSource: 2, totalShares: 35_600n, protocolShares: 34_600n };
    expect(h.usersShares(curve)).toBe(0n);
    expect(h.hubMoveBlock(curve, ready)).toBeNull();
    expect(h.usersShares({ ...curve, totalShares: 35_601n })).toBe(1n);
    expect(h.usersShares({ ...curve, priceSource: 1 }), "an oracle pool locks none").toBe(1_000n);
  });
  it("asks for the circuits of the pool's own kind", () => {
    expect(h.hubPoolCircuits({ priceSource: 1 })).toEqual(["settle_epoch_v2", "deposit_v5", "withdraw_v5", "swap_v5", "provide_v5"]);
    expect(h.hubPoolCircuits({ priceSource: 2 })).toEqual(["settle_epoch_v2", "deposit_v5", "withdraw_v5", "swap_amm_v5", "provide_amm_v5"]);
  });
});
