import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { solanaAddress } from "@shade/shared";
import { WSOL_MINT } from "@shade/shared";
import { MockPythPoster } from "@shade/shared/pythPost";
import { encryptLpOrder } from "@shade/shared/shadePool";
import { beforeEach, describe, expect, it } from "vitest";
import type { PoolPriceSource } from "../src/adapters/priceSource";
import { ConfidentialSwapExecutor, NO_AGENT_ACCESS, PoolKeeper, ShadePoolMarket } from "../src/adapters/shadePool";
import { MockShadePoolVenue } from "../src/adapters/shadePoolMock";
import { MockPerpKeeperVenue } from "../src/adapters/perpKeeperMock";
import { BalanceUnreadableError } from "../src/adapters/market";
import { type EnclaveKeys, keysFromRoot } from "../src/enclave/keys";

const cfg = { programId: "FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo", clusterOffset: 456, baseMint: WSOL_MINT, quoteMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" };
const owner = ed25519.utils.randomSecretKey();
const OWNER = solanaAddress(ed25519.getPublicKey(owner));
const ownerX = x25519.utils.randomSecretKey();
const PX = 150_000_000n; // $150

let keys: EnclaveKeys;
let venue: MockShadePoolVenue;
let nowSecs: number;
/** A price source the pool would accept, backed by the mock venue's oracle. */
let price: PoolPriceSource;

function setOracle(p: bigint, at = nowSecs) {
  venue.oracle = { price: p, confBps: 0, publishTime: at };
}

const market = () => new ShadePoolMarket(venue, price, (a) => keys.solanaLedgerX25519For(a).secretKey);
const executor = (executionEnabled = true) =>
  new ConfidentialSwapExecutor(venue, price, (a) => keys.solanaLedgerX25519For(a), { executionEnabled, now: () => nowSecs * 1000, sleep: async () => {}, finalizeTimeoutMs: 0 });
const delegate = () => keys.solanaDelegateFor(OWNER);
/** Name this enclave's key, then the owner's next MPC step (a zero deposit) re-seals the agent's copy. */
function nameAgent(caps = { maxInQuote: 1_000_000_000n, maxInBase: 10_000_000_000n, maxTradesPerDay: 5 }) {
  venue.setDelegate(OWNER, delegate().publicKey, keys.solanaLedgerX25519For(OWNER).publicKey, caps);
  venue.deposit(OWNER, x25519.getPublicKey(ownerX), {});
}

async function buy(usdc: number, slippageBps = 50) {
  const q = await market().quote({ accountId: OWNER, fromAsset: "USDC", toAsset: "SOL", amountIn: usdc, slippageBps, execution: "best_price", dry: true });
  const proposal = { fromAsset: "USDC" as const, toAsset: "SOL" as const, amountUsd: usdc, amountIn: usdc, source: "llm" as const, reasoning: "test" };
  return { q, proposal };
}

beforeEach(() => {
  keys = keysFromRoot(randomBytes(32));
  nowSecs = 1_766_600_000;
  venue = new MockShadePoolVenue(cfg, { price: PX, now: () => nowSecs });
  setOracle(PX);
  price = { kind: "pyth-pull", latest: async () => ({ ...venue.oracle, postedSlot: 0n, account: "HB9yUZ6mchjhWLU7EYxYNPH2Yox4uiJuSYN2KxtZ5i9T" }) };
  venue.deposit(OWNER, x25519.getPublicKey(ownerX), { quote: 500_000_000n }); // 500 USDC
});

describe("ShadePoolMarket", () => {
  it("a funded balance not yet shared: says it has no access instead of reporting zero, then the balance", async () => {
    await expect(market().balances(OWNER)).rejects.toThrow(/doesn't have access.*account drawer/);
    nameAgent();
    expect(await market().balances(OWNER)).toMatchObject({ USDC: 500, SOL: 0 });
    expect(market().balanceSource).toBe("ledger-private");
  });

  it("named but not re-sealed yet: says it can't read the balance instead of reporting zero", async () => {
    venue.setDelegate(OWNER, delegate().publicKey, keys.solanaLedgerX25519For(OWNER).publicKey, { maxInQuote: 1n, maxInBase: 1n, maxTradesPerDay: 1 });
    await expect(market().balances(OWNER)).rejects.toBeInstanceOf(BalanceUnreadableError);
    await expect(market().balances(OWNER)).rejects.toThrow(/sealed to it by your next swap/);
    venue.deposit(OWNER, x25519.getPublicKey(ownerX), {}); // the owner's next MPC step
    expect(await market().balances(OWNER)).toMatchObject({ USDC: 500, SOL: 0 });
  });

  it("balancesMany: one batched ledger read when the venue has one, each owner as balances() reads it", async () => {
    const STRANGER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
    venue.setDelegate(OWNER, delegate().publicKey, keys.solanaLedgerX25519For(OWNER).publicKey, { maxInQuote: 1n, maxInBase: 1n, maxTradesPerDay: 1 });
    let batched: string[] | null = null;
    const batching = Object.assign(Object.create(Object.getPrototypeOf(venue)), venue, {
      ledgerMany: async (owners: string[]) => {
        batched = owners;
        return Promise.all(owners.map((o) => venue.ledger(o)));
      },
    }) as MockShadePoolVenue;
    const m = new ShadePoolMarket(batching, price, (a) => keys.solanaLedgerX25519For(a).secretKey);
    let got = await m.balancesMany([OWNER, STRANGER, OWNER]);
    expect(batched).toEqual([OWNER, STRANGER]);
    expect(got.get(OWNER)).toBeInstanceOf(BalanceUnreadableError); // named, not re-sealed yet
    expect(got.get(STRANGER)).toMatchObject({ USDC: 0, SOL: 0 }); // no ledger
    venue.deposit(OWNER, x25519.getPublicKey(ownerX), {});
    got = await market().balancesMany([OWNER]); // the mock venue has no batch: one ledger() each
    expect(got.get(OWNER)).toMatchObject({ USDC: 500, SOL: 0 });
  });

  it("another key named: no access, without the re-seal message", async () => {
    venue.setDelegate(OWNER, delegate().publicKey, x25519.getPublicKey(x25519.utils.randomSecretKey()), { maxInQuote: 1n, maxInBase: 1n, maxTradesPerDay: 1 });
    venue.deposit(OWNER, x25519.getPublicKey(ownerX), {});
    await expect(market().balances(OWNER)).rejects.toThrow(NO_AGENT_ACCESS);
  });

  it("revoked: no access, although the agent's last copy still opens", async () => {
    nameAgent();
    expect(await market().balances(OWNER)).toMatchObject({ USDC: 500 });
    venue.revokeDelegate(OWNER);
    await expect(market().balances(OWNER)).rejects.toBeInstanceOf(BalanceUnreadableError);
    await expect(market().balances(OWNER)).rejects.toThrow(NO_AGENT_ACCESS);
    const got = await market().balancesMany([OWNER]);
    expect(got.get(OWNER)).toBeInstanceOf(BalanceUnreadableError);
  });

  it("sees nothing for an account with no ledger", async () => {
    expect((await market().balances(solanaAddress(ed25519.getPublicKey(ed25519.utils.randomSecretKey())))).USDC).toBe(0);
  });

  it("quotes what the circuit will fill: the pool's ask, the fee and its rounding", async () => {
    const { q } = await buy(150);
    const ask = (PX * 10_020n + 9_999n) / 10_000n;
    expect(q.provider).toBe("shade-pool");
    expect(q.amountIn).toBe("150000000");
    expect(q.amountOut).toBe(((150_000_000n * 1_000_000_000n) / ask).toString());
    expect(BigInt(q.minAmountOut)).toBe((BigInt(q.amountOut) * 9_950n) / 10_000n);
    expect(q.priceImpactBps).toBeGreaterThan(19); // the 20 bps fee shows as impact
    expect(q.priceImpactBps).toBeLessThan(21);
  });

  it("refuses pairs the pool doesn't trade", async () => {
    await expect(market().quote({ accountId: OWNER, fromAsset: "USDC", toAsset: "ETH", amountIn: 1, slippageBps: 50, execution: "best_price", dry: true })).rejects.toThrow(/SOL\/USDC/);
  });

  it("prices SOL from the oracle", async () => {
    expect((await market().prices()).SOL).toBe(150);
  });
});

describe("ConfidentialSwapExecutor", () => {
  it("sends a sealed order signed by the ledger delegate, and the private balance moves", async () => {
    nameAgent();
    const { q, proposal } = await buy(100);
    const r = await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q });
    expect(r).toMatchObject({ status: "submitted", settled: true, note: null });
    expect(venue.swaps).toEqual([{ owner: OWNER, signer: delegate().publicKey, buyBase: true, amount: 100_000_000n, ok: true }]);
    const bal = await market().balances(OWNER);
    expect(bal.USDC).toBe(400);
    expect(bal.SOL).toBeCloseTo(Number(q.amountOut) / 1e9, 9);
  });

  it("with EXECUTION_ENABLED=0, seals the order and sends nothing", async () => {
    nameAgent();
    const { q, proposal } = await buy(100);
    expect(await executor(false).execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).toMatchObject({ status: "simulated" });
    expect(venue.swaps).toEqual([]);
  });

  it("refuses when the fill got worse than the approved quote", async () => {
    nameAgent();
    const { q, proposal } = await buy(100);
    nowSecs += 5;
    setOracle(PX + PX / 100n); // SOL up 1%: 100 USDC buys less than the 0.5% slippage allows
    const r = await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q });
    expect(r).toMatchObject({ status: "failed", note: "Execution quote was worse than the approved quote." });
    expect(venue.swaps).toEqual([]);
  });

  it("refuses until the owner names the agent, and refuses a different delegate", async () => {
    const { q, proposal } = await buy(100);
    expect((await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).note).toMatch(/account drawer/);
    venue.setDelegate(OWNER, delegate().publicKey, x25519.getPublicKey(x25519.utils.randomSecretKey()), { maxInQuote: 10n ** 12n, maxInBase: 10n ** 12n, maxTradesPerDay: 5 });
    expect((await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).note).toMatch(/account drawer/);
    expect(venue.swaps).toEqual([]);
  });

  it("rejects an order over the owner's on-chain cap instead of shrinking it", async () => {
    nameAgent({ maxInQuote: 50_000_000n, maxInBase: 0n, maxTradesPerDay: 5 });
    const { q, proposal } = await buy(100);
    const r = await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q });
    expect(r).toMatchObject({ status: "failed", note: "Over the per-trade cap you set on your private balance.", reason: "onchain_cap" });
    expect(venue.swaps).toEqual([]);
  });

  it("refuses once the daily trade limit is used up", async () => {
    nameAgent({ maxInQuote: 10n ** 12n, maxInBase: 10n ** 12n, maxTradesPerDay: 1 });
    const first = await buy(10);
    expect((await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal: first.proposal, quote: first.q })).status).toBe("submitted");
    const second = await buy(10);
    const r = await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal: second.proposal, quote: second.q });
    expect(r.note).toMatch(/daily trade limit/);
    expect(r.reason).toBe("onchain_daily_limit");
    expect(venue.swaps).toHaveLength(1);
  });

  it("refuses a trade bigger than the private balance", async () => {
    nameAgent();
    venue.reserves.base = 10n ** 15n;
    const { q, proposal } = await buy(600);
    expect((await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).note).toMatch(/short/);
  });

  it("reports a swap whose callback hasn't landed as submitted without a fill, never failed", async () => {
    nameAgent();
    venue.stallNext = true;
    const { q, proposal } = await buy(100);
    expect(await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).toMatchObject({ status: "submitted", settled: false });
  });

  it("refreshes the pool's price in the same transaction only when the update is newer", async () => {
    nameAgent();
    venue.state.pricePublishTime = BigInt(nowSecs - 100); // stale on chain
    venue.oracle.publishTime = nowSecs;
    const { q, proposal } = await buy(10);
    expect((await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).status).toBe("submitted");
    expect(venue.state.pricePublishTime).toBe(BigInt(nowSecs));
  });

  describe("posting a fresh Pyth price first", () => {
    /** A poster whose post moves the venue's oracle to `next` (what Hermes would return). */
    function posting(next: bigint = PX) {
      const order: string[] = [];
      const poster = new MockPythPoster(
        () => nowSecs,
        (at) => {
          order.push("post");
          setOracle(next, at);
        },
      );
      const queue = venue.queueSwap.bind(venue);
      venue.queueSwap = async (p) => {
        order.push("swap");
        return queue(p);
      };
      const ex = (executionEnabled = true) =>
        new ConfidentialSwapExecutor(venue, price, (a) => keys.solanaLedgerX25519For(a), { executionEnabled, poster, now: () => nowSecs * 1000, sleep: async () => {}, finalizeTimeoutMs: 0 });
      return { poster, order, ex };
    }

    it("posts, paid by the delegate, before the swap, and refreshes from the posted price", async () => {
      nameAgent();
      const { q, proposal } = await buy(10);
      nowSecs += 30; // the quote's price is now too old for the pool on its own
      venue.state.pricePublishTime = BigInt(nowSecs - 30);
      const { poster, order, ex } = posting();
      expect((await ex().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).status).toBe("submitted");
      expect(order).toEqual(["post", "swap"]);
      expect(poster.calls).toEqual([delegate().secretKey]);
      expect(venue.state.pricePublishTime).toBe(BigInt(nowSecs));
    });

    it("re-prices from the posted update and refuses below the approved minimum", async () => {
      nameAgent();
      const { q, proposal } = await buy(100);
      nowSecs += 5;
      const { order, ex } = posting(PX + PX / 100n); // the fresh price is 1% worse
      expect(await ex().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).toMatchObject({ status: "failed", note: "Execution quote was worse than the approved quote." });
      expect(order).toEqual(["post"]);
      expect(venue.swaps).toEqual([]);
    });

    it("fails the order, with nothing queued, when the post fails", async () => {
      nameAgent();
      const { q, proposal } = await buy(10);
      const { poster, ex } = posting();
      poster.failWith = "Hermes answered 503";
      expect(await ex().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).toMatchObject({ status: "failed", note: "Couldn't post a fresh Pyth price: Hermes answered 503" });
      expect(venue.swaps).toEqual([]);
    });

    it("doesn't post with EXECUTION_ENABLED=0, or when the chain would refuse the order anyway", async () => {
      const { q, proposal } = await buy(10);
      const { poster, ex } = posting();
      expect((await ex().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).note).toMatch(/account drawer/); // not named yet
      nameAgent();
      expect((await ex(false).execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).status).toBe("simulated");
      expect(poster.calls).toEqual([]);
    });
  });
});

describe("reserve positions (custody ↔ reserve)", () => {
  const ownerSigner = { signerSecret: owner, owner: OWNER, priceAccount: null };
  const lp = (add: boolean, isBase: boolean, amount: bigint, secret: Uint8Array = ownerX) => encryptLpOrder(secret, x25519.getPublicKey(venue.mxeSecret), { add, isBase, amount });

  it("moves custody into the reserve for shares, and back, never counting shares as tradable", async () => {
    nameAgent();
    const total = venue.state.totalShares;
    await venue.queueProvide({ ...ownerSigner, order: lp(true, false, 200_000_000n) }); // 200 USDC in
    // The reserve was seeded at one share per quote unit, so 200 USDC mints 200M shares.
    expect(venue.provides.at(-1)).toMatchObject({ ok: true, out: 200_000_000n });
    expect(await market().balances(OWNER)).toMatchObject({ USDC: 300, SOL: 0 });
    expect(await market().reservePosition(OWNER)).toMatchObject({ shares: 200_000_000n, valueUsdc: 200 });
    // Settle reveals the net share change; the epoch's total follows it.
    venue.currentSlot += venue.state.epochSlots;
    await venue.settle(owner);
    expect(venue.state.totalShares).toBe(total + 200_000_000n);
    // Half back to custody as SOL, paid at the ask.
    await venue.queueProvide({ ...ownerSigner, order: lp(false, true, 100_000_000n) });
    const back = venue.provides.at(-1)!;
    expect(back.ok).toBe(true);
    expect(back.out).toBeGreaterThan(0n);
    expect(back.out).toBeLessThan(666_666_666n); // under 100 USDC of SOL at the $150 mid: paid at the ask
    expect((await market().balances(OWNER)).SOL).toBeCloseTo(Number(back.out) / 1e9, 9);
    expect((await market().reservePosition(OWNER))!.shares).toBe(100_000_000n);
  });

  it("refuses, never reduces: more than the balance, or more shares than held", async () => {
    await venue.queueProvide({ ...ownerSigner, order: lp(true, false, 600_000_000n) });
    expect(venue.provides.at(-1)).toMatchObject({ ok: false, out: 0n });
    await venue.queueProvide({ ...ownerSigner, order: lp(false, false, 1n) });
    expect(venue.provides.at(-1)!.ok).toBe(false);
    nameAgent();
    expect(await market().balances(OWNER)).toMatchObject({ USDC: 500 });
  });

  it("lets the delegate provide only when the owner allowed it, within its caps", async () => {
    nameAgent();
    const d = { signerSecret: delegate().secretKey, owner: OWNER, priceAccount: null };
    const agentX = keys.solanaLedgerX25519For(OWNER).secretKey;
    await expect(venue.queueProvide({ ...d, order: lp(true, false, 10_000_000n, agentX) })).rejects.toThrow(/ProvideNotAllowed/);
    venue.setDelegate(OWNER, delegate().publicKey, keys.solanaLedgerX25519For(OWNER).publicKey, { maxInQuote: 50_000_000n, maxInBase: 1n, maxTradesPerDay: 5, canProvide: true });
    await venue.queueProvide({ ...d, order: lp(true, false, 60_000_000n, agentX) }); // over the 50 USDC cap
    expect(venue.provides.at(-1)!.ok).toBe(false);
    await venue.queueProvide({ ...d, order: lp(true, false, 40_000_000n, agentX) });
    expect(venue.provides.at(-1)!.ok).toBe(true);
  });
});

describe("a pool that also backs perps", () => {
  /** Holds back all but 1 SOL, and owes traders `owed` USDC of collateral. */
  function backPerps(owed = 0n) {
    const { book } = new MockPerpKeeperVenue({ signer: owner, x25519: ownerX }, BigInt(nowSecs), [PX, 100_000_000_000n, 4_000_000_000n]);
    const revealed = book.revealed.map((oi, i) => (i === 1 ? { ...oi, longCollateral: owed } : oi));
    venue.perps = { ...book, holdBase: venue.reserves.base - 1_000_000_000n, holdQuote: 0n, revealed };
  }

  it("quotes at the same price, and refuses what only the held-back part could pay", async () => {
    nameAgent();
    const small = (await buy(100)).q.amountOut;
    const { q, proposal } = await buy(300); // 2 SOL
    backPerps();
    expect((await buy(100)).q.amountOut).toBe(small);
    await expect(buy(300)).rejects.toThrow(/would refuse/);
    // Quoted before the pool held it back: the executor asks again and sends nothing.
    const r = await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q });
    expect(r.status).toBe("failed");
    expect(venue.swaps).toEqual([]);
  });

  it("values reserve shares net of what traders are owed", async () => {
    nameAgent();
    await venue.queueProvide({ signerSecret: owner, owner: OWNER, priceAccount: null, order: encryptLpOrder(ownerX, x25519.getPublicKey(venue.mxeSecret), { add: true, isBase: false, amount: 200_000_000n }) });
    venue.currentSlot += venue.state.epochSlots;
    await venue.settle(owner);
    const before = (await market().reservePosition(OWNER))!.valueUsdc;
    const reserve = venue.reserves.quote + (venue.reserves.base * PX) / venue.state.baseScale;
    backPerps(reserve / 4n);
    expect((await market().reservePosition(OWNER))!.valueUsdc).toBeCloseTo(before * 0.75, 4);
  });
});

describe("PoolKeeper", () => {
  const keeperSecret = ed25519.utils.randomSecretKey();

  it("seeds the first epoch, waits while it isn't due, then settles", async () => {
    venue.state.flowSeeded = false;
    const k = new PoolKeeper(venue, keeperSecret);
    expect(await k.tick()).toBe("first-epoch");
    expect(await k.tick()).toBe("not-due"); // no orders
    venue.state.ordersInEpoch = 2;
    expect(await k.tick()).toBe("not-due"); // not old enough
    venue.currentSlot += venue.state.epochSlots;
    expect(await k.tick()).toBe("settled");
    expect(venue.state.epoch).toBe(1n);
    expect(venue.state.ordersInEpoch).toBe(0);
  });

  it("closes an epoch with swaps in flight, then waits for them", async () => {
    const k = new PoolKeeper(venue, keeperSecret);
    venue.state.ordersInEpoch = 1;
    venue.state.swapsPending = 1;
    venue.currentSlot += venue.state.epochSlots;
    expect(await k.tick()).toBe("closed");
    expect(venue.state.closing).toBe(true);
    expect(await k.tick()).toBe("in-flight");
    venue.state.swapsPending = 0;
    expect(await k.tick()).toBe("settled");
  });

  it("holds a due settle while positions are being liquidated", async () => {
    let busy = true;
    const k = new PoolKeeper(venue, keeperSecret, { hold: () => busy });
    venue.state.ordersInEpoch = 1;
    venue.currentSlot += venue.state.epochSlots;
    expect(await k.tick()).toBe("held");
    expect([venue.state.epoch, venue.state.closing]).toEqual([0n, false]);
    busy = false;
    expect(await k.tick()).toBe("settled");
  });

  it("does nothing in exit mode", async () => {
    venue.state.exitMode = true;
    expect(await new PoolKeeper(venue, keeperSecret).tick()).toBe("exit-mode");
  });

  it("settles due curve pools up to its cap, and leaves their first epoch to the creator", async () => {
    const curve = (address: string, over: Partial<typeof venue.state>) => ({ address, state: { ...venue.state, ...over }, reserves: { base: 1n, quote: 1n }, perps: null });
    const due = { flowSeeded: true, ordersInEpoch: 1, epochStartSlot: 0n, swapsPending: 0, closing: false, settleSince: 0n, exitMode: false };
    const pools = [curve("A", due), curve("B", { ...due, flowSeeded: false }), curve("C", due), curve("D", due)];
    const settledAt: (string | undefined)[] = [];
    const stub = {
      cfg: venue.cfg,
      pool: async () => null,
      slot: async () => 10_000n,
      settle: async (_s: Uint8Array, at?: string) => (settledAt.push(at), { signature: "sig", offset: null }),
      claimRent: async () => true,
      curvePools: async () => pools,
    } as unknown as ConstructorParameters<typeof PoolKeeper>[0];
    const k = new PoolKeeper(stub, keeperSecret, { maxCurvePools: 2 });
    expect(await k.tick()).toBe("no-pool");
    expect(settledAt).toEqual(["A", "C"]);
    expect(Object.fromEntries(k.curveOutcomes)).toEqual({ A: "settled", B: "not-due", C: "settled" });
    // Off by default: no curve pool is touched.
    settledAt.length = 0;
    await new PoolKeeper(stub, keeperSecret).tick();
    expect(settledAt).toEqual([]);
  });
});
