import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { solanaAddress } from "@shade/shared";
import { WSOL_MINT } from "@shade/shared";
import { MockPythPoster } from "@shade/shared/pythPost";
import { beforeEach, describe, expect, it } from "vitest";
import type { PoolPriceSource } from "../src/adapters/priceSource";
import { ConfidentialSwapExecutor, PoolKeeper, ShadePoolMarket } from "../src/adapters/shadePool";
import { MockShadePoolVenue } from "../src/adapters/shadePoolMock";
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
  it("sees nothing until the owner names this enclave's key, then the private balance", async () => {
    expect((await market().balances(OWNER)).USDC).toBe(0);
    nameAgent();
    expect(await market().balances(OWNER)).toMatchObject({ USDC: 500, SOL: 0 });
    expect(market().balanceSource).toBe("ledger-private");
  });

  it("named but not re-sealed yet: says it can't read the balance instead of reporting zero", async () => {
    venue.setDelegate(OWNER, delegate().publicKey, keys.solanaLedgerX25519For(OWNER).publicKey, { maxInQuote: 1n, maxInBase: 1n, maxTradesPerDay: 1 });
    await expect(market().balances(OWNER)).rejects.toBeInstanceOf(BalanceUnreadableError);
    await expect(market().balances(OWNER)).rejects.toThrow(/next deposit, swap or withdrawal/);
    venue.deposit(OWNER, x25519.getPublicKey(ownerX), {}); // the owner's next MPC step
    expect(await market().balances(OWNER)).toMatchObject({ USDC: 500, SOL: 0 });
  });

  it("another key named: sees nothing, without the re-seal message", async () => {
    venue.setDelegate(OWNER, delegate().publicKey, x25519.getPublicKey(x25519.utils.randomSecretKey()), { maxInQuote: 1n, maxInBase: 1n, maxTradesPerDay: 1 });
    venue.deposit(OWNER, x25519.getPublicKey(ownerX), {});
    expect((await market().balances(OWNER)).USDC).toBe(0);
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
    expect((await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).note).toMatch(/delegate/);
    venue.setDelegate(OWNER, delegate().publicKey, x25519.getPublicKey(x25519.utils.randomSecretKey()), { maxInQuote: 10n ** 12n, maxInBase: 10n ** 12n, maxTradesPerDay: 5 });
    expect((await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).note).toMatch(/delegate/);
    expect(venue.swaps).toEqual([]);
  });

  it("rejects an order over the owner's on-chain cap instead of shrinking it", async () => {
    nameAgent({ maxInQuote: 50_000_000n, maxInBase: 0n, maxTradesPerDay: 5 });
    const { q, proposal } = await buy(100);
    const r = await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q });
    expect(r).toMatchObject({ status: "failed", note: "Over the per-trade cap you set on your private balance." });
    expect(venue.swaps).toEqual([]);
  });

  it("refuses once the daily trade limit is used up", async () => {
    nameAgent({ maxInQuote: 10n ** 12n, maxInBase: 10n ** 12n, maxTradesPerDay: 1 });
    const first = await buy(10);
    expect((await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal: first.proposal, quote: first.q })).status).toBe("submitted");
    const second = await buy(10);
    expect((await executor().execute({ accountId: OWNER, agentKey: delegate(), proposal: second.proposal, quote: second.q })).note).toMatch(/daily trade limit/);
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
      expect((await ex().execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).note).toMatch(/delegate/); // not named yet
      nameAgent();
      expect((await ex(false).execute({ accountId: OWNER, agentKey: delegate(), proposal, quote: q })).status).toBe("simulated");
      expect(poster.calls).toEqual([]);
    });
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

  it("does nothing in exit mode", async () => {
    venue.state.exitMode = true;
    expect(await new PoolKeeper(venue, keeperSecret).tick()).toBe("exit-mode");
  });
});
