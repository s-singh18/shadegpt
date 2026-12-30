// One view of an owner's private money, whether the pool keeps its own ledgers or has moved to the hub.
import { x25519 } from "@noble/curves/ed25519.js";
import { createNoopSigner, address, type Instruction } from "@solana/kit";
import { describe, expect, it } from "vitest";
import * as pa from "../src/privateAccount";
import * as h from "../src/shadeHub";
import { DEVNET_SHADE_POOL_PROGRAM_ID as id, encryptAmmOrder, encryptOrder, ledgerAddress, ledgerCipher, ledgerCommitment, type LedgerState } from "../src/shadePool";
import { WSOL_MINT } from "../src/vault";
import idl from "./fixtures/shade_pool.idl.json";

const [OWNER, POOL, OTHER, USDC, RB, RQ, AGENT] = [
  "11111111111111111111111111111112",
  "Arcj82pX7HxYKLR92qvgZUAd7vGS1k4hQvAFcPATFdEQ",
  "G2sRWJvi3xoyh5k2gY49eG9L8YhAEWQPtNb1zb1GXTtC",
  "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  "7EbMUTLo5DjdzbN7s8BXeZwXzEwNQb1hScfRvWg8a6ot",
  "9jq8yjLzeEJVsPUJZ3PQNoA9Ncz16F5JCu8w7K5fLcan",
  "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
] as [string, string, string, string, string, string, string];
const cfg = { programId: id, clusterOffset: 456, baseMint: WSOL_MINT, quoteMint: USDC };
const poolRef = (onHub: boolean, priceSource = 1): pa.PoolRef => ({ address: POOL, state: { onHub, epoch: 5n, baseMint: WSOL_MINT, quoteMint: USDC, reserveBase: RB, reserveQuote: RQ, custodyBase: RB, custodyQuote: RQ, priceSource } as pa.PoolRef["state"] });
const [mxeSk, ownerSk, agentSk] = [1, 2, 3].map((n) => new Uint8Array(32).fill(n)) as [Uint8Array, Uint8Array, Uint8Array];
const mxe = x25519.getPublicKey(mxeSk);
const pub = (sk: Uint8Array) => x25519.getPublicKey(sk);

/** What a circuit stores: `fields` sealed by the cluster to `to`. */
function seal(to: Uint8Array, fields: bigint[]) {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return { nonce: BigInt(`0x${Buffer.from(nonce).reverse().toString("hex")}`), ciphertexts: ledgerCipher(mxeSk, pub(to)).encrypt(fields, nonce).map((c) => Uint8Array.from(c)) };
}
function balance(mint: string, amount: bigint, over: Partial<h.BalanceState> & { ok?: boolean; viewer?: Uint8Array } = {}): h.BalanceState {
  const { ok = true, viewer = ownerSk, ...rest } = over;
  const [salt, flag] = [77n, ok ? 1n : 0n];
  return {
    opening: seal(ownerSk, [salt | (amount << 128n) | (flag << 192n), 0n]),
    agentView: seal(viewer, [amount | (flag << 64n)]),
    commitment: h.balanceCommitment({ amount, owedIn: 0n, owedOut: 0n, salt }),
    mint, owner: OWNER, unsettledPool: null, unsettledEpoch: 0n, pendingDeposit: 0n, pendingWithdraw: 0n, claimable: 0n, funded: true, exited: false, ...rest,
  };
}
function position(shares: bigint, viewer = ownerSk): h.LpPositionState {
  return { opening: seal(ownerSk, [99n | (shares << 128n) | (1n << 192n)]), agentView: seal(viewer, [shares | (1n << 64n)]), commitment: h.sharesCommitment({ shares, salt: 99n }), pool: POOL, owner: OWNER, funded: true, exited: false };
}
const holder = (over: Partial<h.HolderState> = {}): h.HolderState => ({
  owner: OWNER, x25519: pub(ownerSk), delegate: null, delegateX25519: new Uint8Array(32), limits: { caps: [], pools: [], maxTradesPerDay: 0, canProvide: false }, day: 0n, tradesToday: 0, pendingSince: 0n, pendingPool: null, ...over,
});
const hub = (o: Partial<pa.HubAccounts> = {}, epochs = new Map<string, bigint>()) => pa.hubAccount({ holder: holder(), base: null, quote: null, position: null, ...o }, poolRef(true), epochs);
const named = holder({ delegate: AGENT, delegateX25519: pub(agentSk), limits: { caps: [{ mint: USDC, maxIn: 9n }], pools: [POOL], maxTradesPerDay: 3, canProvide: false } });
const LEDGER: LedgerState = {
  opening: seal(ownerSk, [10n, 20n, 30n, 40n, 1n]), agentOpening: seal(ownerSk, [10n, 20n, 30n, 40n, 1n]), commitment: ledgerCommitment(10n, 20n, 30n, 40n), pool: POOL, owner: OWNER, x25519: pub(ownerSk),
  delegate: null, delegateX25519: new Uint8Array(32), maxInQuote: 0n, maxInBase: 0n, maxTradesPerDay: 0, delegateCanProvide: false, day: 0n, tradesToday: 0, swapEpoch: 6n, funded: true, pendingSince: 0n, exited: false, exitShares: 0n,
};
const nameOf = (ix: Instruction) => idl.instructions.find((i) => i.discriminator.every((b, n) => b === ix.data![n]))?.name ?? "other";

describe("settling", () => {
  it("frees each asset by the epoch of the pool it last traded in", () => {
    const quote = balance(USDC, 5n, { unsettledPool: OTHER, unsettledEpoch: 8n });
    const base = balance(WSOL_MINT, 5n, { unsettledPool: POOL, unsettledEpoch: 6n });
    const waiting = hub({ quote, base }, new Map([[OTHER, 7n]]));
    expect(waiting.settled).toEqual({ base: false, quote: false });
    // This pool nets its own unsettled orders; another pool's have to settle first.
    expect(waiting.waitsFor).toEqual({ base: null, quote: OTHER });
    expect(waiting.swapEpoch).toBe(6n);
    expect(hub({ quote, base }, new Map([[OTHER, 8n]]))).toMatchObject({ settled: { base: false, quote: true }, waitsFor: { base: null, quote: null } });
    expect(hub({ quote }).waitsFor.quote).toBe(OTHER); // its epoch couldn't be read
  });
  it("holds a legacy ledger's whole balance until its epoch settles", () => {
    expect(pa.ledgerAccount(LEDGER, poolRef(false))).toMatchObject({ settled: { base: false, quote: false }, waitsFor: { base: null, quote: null }, hub: null });
  });
});

describe("opening", () => {
  it("reads the owner's amounts and checks them against the commitments", () => {
    const a = hub({ base: balance(WSOL_MINT, 7n), quote: balance(USDC, 8n), position: position(9n) });
    expect(pa.openAccount(a, ownerSk, mxe)).toEqual({ base: 7n, quote: 8n, shares: 9n, salt: 99n, ok: true, verified: true });
    expect(pa.openAccount(a, agentSk, mxe)?.verified ?? false).toBe(false);
    expect(pa.openAccount(hub({ quote: { ...balance(USDC, 8n), commitment: new Uint8Array(32) } }), ownerSk, mxe)!.verified).toBe(false);
    expect(pa.openAccount(pa.ledgerAccount(LEDGER, poolRef(false)), ownerSk, mxe)).toMatchObject({ quote: 10n, base: 20n, shares: 30n, verified: true });
    expect(pa.openAccount(hub(), ownerSk, mxe)).toMatchObject({ base: 0n, quote: 0n, ok: true, verified: true });
  });
  it("says which asset's last request was refused", () => {
    const a = hub({ base: balance(WSOL_MINT, 7n), quote: balance(USDC, 8n, { ok: false }) });
    expect([pa.lastRequestOk(a, "base", ownerSk, mxe), pa.lastRequestOk(a, "quote", ownerSk, mxe)]).toEqual([true, false]);
  });
  it("proves shares without revealing the balances", () => {
    const a = hub({ quote: balance(USDC, 8n), position: position(9n) });
    const proof = pa.sharesProof(a, pa.openAccount(a, ownerSk, mxe)!);
    expect(proof).toMatchObject({ quote: 0n, base: 0n, shares: 9n });
    expect(pa.sharesProofMatches(a, proof)).toBe(true);
    expect(pa.sharesProofMatches(a, { ...proof, shares: 10n })).toBe(false);
    expect(pa.sharesProofMatches(hub({ quote: balance(USDC, 8n) }), proof)).toBe(false); // no position, nothing to prove
  });
});

describe("the agent's copy", () => {
  it("is readable only once every part is sealed to it", () => {
    const [mixed, sealed] = [ownerSk, agentSk].map((viewer) => hub({ holder: named, base: balance(WSOL_MINT, 7n, { viewer }), quote: balance(USDC, 8n, { viewer: agentSk }) }));
    expect(pa.openAgentCopy(mixed!, agentSk, mxe)).toBeNull();
    expect(pa.agentCopyPending(mixed!, ownerSk, mxe)).toBe(true);
    expect(pa.openAgentCopy(sealed!, agentSk, mxe)).toMatchObject({ base: 7n, quote: 8n, ok: true });
    expect(pa.agentCopyPending(sealed!, ownerSk, mxe)).toBe(false);
  });
  it("names the delegate only for pools it may trade in", () => {
    expect(hub({ holder: named })).toMatchObject({ delegate: AGENT, maxInQuote: 9n, maxInBase: 0n });
    expect(hub({ holder: { ...named, limits: { ...named.limits, pools: [OTHER] } } }).delegate).toBeNull();
  });
});

describe("accountStamp", () => {
  it("changes when any part is rewritten, and not when nothing ran", () => {
    const quote = balance(USDC, 8n);
    const stamp = pa.accountStamp(hub({ quote }));
    expect(pa.accountStamp(hub({ quote, holder: holder({ pendingSince: 5n }) }))).toBe(stamp);
    expect(pa.accountStamp(hub({ quote: { ...quote, commitment: new Uint8Array(32).fill(1) } }))).not.toBe(stamp);
    expect(pa.accountStamp(hub({ quote, base: balance(WSOL_MINT, 1n) }))).not.toBe(stamp);
    // Opened but never used is the same as not there: a first deposit that fails leaves it so.
    expect(pa.accountStamp(hub({ quote: { ...quote, funded: false } }))).toBe(pa.accountStamp(null).padEnd(2, "/"));
  });
});

describe("instructions follow the pool", () => {
  const owner = createNoopSigner(address(OWNER));
  const move = { cfg, owner, side: "quote" as const, offset: 1n, amount: 5n, x25519: pub(ownerSk) };
  const names = async (ixs: Promise<Instruction[]>) => (await ixs).map(nameOf).filter((n) => n !== "other");
  const legacy = pa.ledgerAccount(LEDGER, poolRef(false));

  it("to shield and unshield", async () => {
    expect(await names(pa.shieldIxs({ ...move, pool: poolRef(false), account: null }))).toEqual(["init_ledger", "deposit"]);
    expect(await names(pa.shieldIxs({ ...move, pool: poolRef(false), account: legacy }))).toEqual(["deposit"]);
    expect(await names(pa.shieldIxs({ ...move, pool: poolRef(true), account: null }))).toEqual(["init_holder", "init_balance", "hub_deposit"]);
    expect(await names(pa.shieldIxs({ ...move, pool: poolRef(true), account: hub({ quote: balance(USDC, 1n) }) }))).toEqual(["hub_deposit"]);
    expect(await names(pa.unshieldIxs({ ...move, pool: poolRef(false), account: legacy }))).toEqual(["withdraw"]);
    expect(await names(pa.unshieldIxs({ ...move, pool: poolRef(true), account: hub({ quote: balance(USDC, 1n) }) }))).toEqual(["hub_withdraw"]);
  });
  it("to trade, opening what an order needs only when the owner signs", async () => {
    const swap = { cfg, kind: "swap" as const, payer: OWNER, offset: 1n };
    const [oracle, curve] = [encryptOrder(ownerSk, mxe, true, 5n), encryptAmmOrder(ownerSk, mxe, { buyBase: true, amount: 5n, minOut: 1n })];
    expect(await names(pa.orderIxs({ ...swap, pool: poolRef(false), account: legacy, order: oracle }))).toEqual(["swap"]);
    expect(await names(pa.orderIxs({ ...swap, pool: poolRef(false, 2), account: legacy, order: curve }))).toEqual(["swap_amm"]);
    const account = hub({ quote: balance(USDC, 9n) });
    expect(await names(pa.orderIxs({ ...swap, pool: poolRef(true), account, order: oracle }))).toEqual(["init_balance", "hub_swap"]);
    expect(await names(pa.orderIxs({ ...swap, pool: poolRef(true, 2), account, order: curve }))).toEqual(["init_balance", "hub_swap_amm"]);
    await expect(pa.orderIxs({ ...swap, payer: AGENT, pool: poolRef(true), account, order: oracle })).rejects.toThrow(/owner/);
  });
  it("to name and revoke the agent", async () => {
    const d = { programId: id, owner, delegate: AGENT, delegateX25519: pub(agentSk), maxInQuote: 1n, maxInBase: 1n, maxTradesPerDay: 1 };
    expect(await names(pa.nameDelegateIxs({ ...d, pool: poolRef(false), account: legacy }))).toEqual(["set_delegate"]);
    expect(await names(pa.nameDelegateIxs({ ...d, pool: poolRef(true), account: hub({ quote: balance(USDC, 1n) }) }))).toEqual(["init_balance", "set_holder_delegate"]);
    expect(nameOf(await pa.revokeDelegateIx({ programId: id, owner: OWNER, pool: poolRef(true) }))).toBe("revoke_holder_delegate");
  });
});

describe("reading", () => {
  it("asks for the ledger, or the hub's four accounts, by the pool's flag", async () => {
    const asked: string[][] = [];
    const none = async (a: string[]) => (asked.push(a), a.map(() => null));
    expect(await pa.readPrivateAccount(id, poolRef(false), OWNER, none)).toBeNull();
    expect(await pa.readPrivateAccount(id, poolRef(true), OWNER, none)).toBeNull();
    expect(asked).toEqual([
      [await ledgerAddress(id, POOL, OWNER)],
      [await h.holderAddress(id, OWNER), await h.balanceAddress(id, WSOL_MINT, OWNER), await h.balanceAddress(id, USDC, OWNER), await h.lpPositionAddress(id, POOL, OWNER)],
    ]);
    // Only a pool that has moved can have left a ledger behind.
    expect(await pa.readOldLedger(id, poolRef(false), OWNER, none)).toBeNull();
    expect(asked).toHaveLength(2);
  });
});
