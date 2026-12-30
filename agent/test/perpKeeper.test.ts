import { beforeEach, describe, expect, it, vi } from "vitest";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { type PerpKeeperReport, LiquidationKeeper, type LiquidationKeeperOptions, startPerpKeeper } from "../src/adapters/perpKeeper";
import { MockPerpKeeperVenue } from "../src/adapters/perpKeeperMock";

const U = 1_000_000n;
const E9 = 1_000_000_000n;
const signer = ed25519.utils.randomSecretKey();
const x = x25519.utils.randomSecretKey();

let venue: MockPerpKeeperVenue;
let ms: number;
/** What Hermes says, by market. */
let feed: bigint[];

beforeEach(() => {
  venue = new MockPerpKeeperVenue({ signer, x25519: x });
  ms = 1_000_000;
  feed = [...venue.oracle];
});

const keeper = (o: Partial<LiquidationKeeperOptions> = {}) =>
  new LiquidationKeeper(venue, { signer, x25519: x }, {
    executionEnabled: true,
    feed: async () => feed.map((price) => ({ price, confBps: 5, publishTime: Number(venue.time), postedSlot: 0n, account: null })),
    slot: () => venue.slot(),
    clock: () => ms,
    ...o,
  });
/** Time passes; the market moves to `sol`. */
const pass = (secs: number, sol?: bigint) => {
  ms += secs * 1000;
  venue.time += BigInt(secs);
  if (sol !== undefined) feed[0] = venue.oracle[0] = sol * U;
};
const report = (r: Partial<PerpKeeperReport>): PerpKeeperReport => ({ status: "ok", sent: 0, waiting: 0, resealed: 0, collected: 0, failed: 0, ...r });
/** A 3x SOL long of `sol` coins opened at $100: under water below about $74.1. */
const long3x = (sol: bigint) => ({ size: sol * E9, collateral: (sol * 100n * U * 10n) / 30n + 1n });

describe("LiquidationKeeper", () => {
  it("leaves healthy positions alone and posts nothing", async () => {
    venue.open("a", long3x(10n));
    const k = keeper();
    expect(await k.tick()).toEqual(report({}));
    pass(12, 75n);
    expect(await k.tick()).toEqual(report({}));
    expect([venue.queued.length, venue.posts, k.busy()]).toEqual([0, 0, false]);
  });

  it("posts the price that shows a position under water, then closes it and claims the rent", async () => {
    venue.open("a", long3x(10n));
    const k = keeper();
    await k.tick();
    pass(12, 69n);
    expect(await k.tick()).toEqual(report({ sent: 1 }));
    expect([venue.posts, venue.queued]).toEqual([1, ["a"]]);
    expect(k.busy()).toBe(true);
    pass(2);
    expect((await k.tick()).sent).toBe(0); // in flight: not sent twice
    venue.land();
    pass(2);
    expect(await k.tick()).toEqual(report({}));
    expect([venue.liquidated, k.busy(), venue.claimed]).toEqual([["a"], false, 1]);
  });

  it("closes the largest first, a few at a time, past a flood of tiny ones", async () => {
    for (let i = 0; i < 8; i++) venue.open(`dust${i}`, long3x(1n));
    venue.open("mid", long3x(50n));
    venue.open("big", long3x(500n));
    const k = keeper({ maxInFlight: 2 });
    await k.tick();
    pass(12, 69n);
    expect(await k.tick()).toEqual(report({ sent: 2, waiting: 8 }));
    expect(venue.queued).toEqual(["big", "mid"]);
    for (let i = 0; i < 40 && venue.liquidated.length < 10; i++) {
      venue.land();
      pass(3);
      await k.tick();
      expect(venue.queue.length).toBeLessThanOrEqual(2);
    }
    expect(venue.liquidated.length).toBe(10);
    expect(venue.queued.length).toBe(10);
  });

  it("closes one owner's positions together, since a liquidation doesn't touch their balances", async () => {
    venue.open("a0", long3x(10n), { owner: "O" });
    venue.open("a1", long3x(20n), { owner: "O" });
    venue.open("b", long3x(5n));
    const k = keeper();
    await k.tick();
    pass(12, 69n);
    await k.tick();
    expect(venue.queued).toEqual(["a1", "a0", "b"]);
  });

  it("moves payouts to the balances once the epoch settles, one per owner at a time", async () => {
    venue.open("a0", long3x(10n), { owner: "O" });
    venue.open("a1", long3x(20n), { owner: "O" });
    venue.open("b", long3x(5n), { owner: "P" });
    const k = keeper();
    await k.tick();
    pass(12, 69n);
    await k.tick();
    for (let i = 0; i < 3; i++) venue.land();
    pass(12);
    expect(await k.tick()).toEqual(report({}));
    expect(venue.collected, "not before the settle").toEqual([]);
    venue.settle();
    venue.busyOwners.add("P");
    pass(12);
    expect(await k.tick()).toEqual(report({ collected: 1 }));
    venue.busyOwners.clear();
    // The pool stopping doesn't strand what settled before it.
    venue.pool.state.exitMode = true;
    pass(12);
    expect(await k.tick()).toEqual(report({ status: "exit-mode", collected: 2 }));
    expect([...venue.collected].sort()).toEqual(["a0", "a1", "b"]);
    expect(k.busy()).toBe(false);
  });

  it("doesn't collect a payout again from a list read before the first collect landed", async () => {
    venue.open("a", long3x(10n));
    Object.assign(venue.accounts.get("a")!.state, { payoutPending: true, payoutEpoch: 2n });
    const k = keeper();
    expect(await k.tick()).toEqual(report({})); // reads positions, now and every 10 s
    venue.settle();
    const stale = await venue.positions();
    pass(8);
    expect(await k.tick()).toEqual(report({ collected: 1 }));
    // Landing takes about 3 s: the read 2 s later still shows the payout.
    const positions = vi.spyOn(venue, "positions").mockResolvedValueOnce(stale);
    pass(2);
    expect(await k.tick()).toEqual(report({}));
    expect(positions).toHaveBeenCalledTimes(1);
    pass(8);
    expect(await k.tick()).toEqual(report({}));
    pass(2);
    expect(await k.tick()).toEqual(report({}));
    expect(venue.collected).toEqual(["a"]);
  });

  it("collects nothing with execution off, and doesn't recheck an account holding a payout", async () => {
    venue.open("a", long3x(10n), { sealTo: x25519.getPublicKey(x25519.utils.randomSecretKey()) });
    Object.assign(venue.accounts.get("a")!.state, { payoutPending: true, payoutEpoch: 1n });
    expect(await keeper({ executionEnabled: false }).tick()).toEqual(report({ collected: 1 }));
    expect([venue.collected, venue.queued]).toEqual([[], []]);
  });

  it("asks for copies sealed to an old keeper, and then acts on them", async () => {
    venue.open("old", long3x(10n), { sealTo: x25519.getPublicKey(x25519.utils.randomSecretKey()) });
    venue.open("mine", long3x(10n));
    const k = keeper();
    expect(await k.tick()).toEqual(report({ resealed: 1 }));
    expect(venue.queued).toEqual(["old"]);
    venue.land();
    pass(12, 69n);
    await k.tick();
    expect([...venue.queued].sort()).toEqual(["mine", "old", "old"]);
  });

  it("keeps going past a failed send, and tries that position again later", async () => {
    venue.open("a", long3x(10n));
    venue.open("b", long3x(5n));
    const k = keeper();
    await k.tick();
    venue.failNext = 1;
    pass(12, 69n);
    expect(await k.tick()).toEqual(report({ sent: 1, waiting: 1, failed: 1 }));
    pass(2);
    await k.tick();
    expect(venue.queued.length).toBe(1); // not straight away
    pass(5);
    await k.tick();
    expect([...venue.queued].sort()).toEqual(["a", "b"]);
  });

  it("doesn't let a liquidation that never lands hold up the rest", async () => {
    for (const a of ["a", "b"]) venue.open(a, long3x(10n));
    const k = keeper({ maxInFlight: 1 });
    await k.tick();
    pass(12, 69n);
    await k.tick();
    pass(6);
    await k.tick();
    expect(venue.queued.length).toBe(1);
    venue.currentSlot += 151n;
    pass(6);
    await k.tick();
    expect(venue.queued.length).toBe(2);
  });

  it("holds back the pool's settle for ten minutes at most", async () => {
    venue.open("a", long3x(10n));
    const k = keeper();
    await k.tick();
    pass(12, 69n);
    await k.tick(); // queued, and never lands
    expect(k.busy()).toBe(true);
    pass(599);
    await k.tick();
    expect(k.busy()).toBe(true);
    pass(1);
    expect(k.busy()).toBe(false);
  });

  it("claims rent back during a long run of liquidations", async () => {
    for (let i = 0; i < 14; i++) venue.open(`p${i}`, long3x(1n));
    const k = keeper();
    await k.tick();
    pass(12, 69n);
    for (let i = 0; i < 13; i++) {
      await k.tick();
      venue.land();
      pass(3);
    }
    expect(k.busy()).toBe(true);
    expect(venue.claimed).toBeGreaterThan(0);
  });

  it("waits for a settle, and stops in exit mode or when another keeper is named", async () => {
    venue.open("a", long3x(10n));
    const k = keeper();
    await k.tick();
    pass(12, 69n);
    venue.pool.state.settleSince = 5n;
    expect((await k.tick()).status).toBe("settling");
    expect([venue.queued.length, k.busy()]).toEqual([0, true]);
    venue.pool.state.settleSince = 0n;
    venue.pool.state.exitMode = true;
    expect((await k.tick()).status).toBe("exit-mode");
    venue.pool.state.exitMode = false;
    venue.book.keeper = "someone-else";
    expect((await k.tick()).status).toBe("not-keeper");
    expect(venue.queued.length).toBe(0);
  });

  it("applies an announced change once its day is up, and only with execution on", async () => {
    const next = { params: { ...venue.book.params, borrowSlopeBpsPerHour: 9n }, maxPriceAgeSecs: 30n, liqCooldownSlots: 25n, at: venue.time + 60n };
    venue.book.next = next;
    const k = keeper();
    await k.tick();
    expect(venue.book.next, "not yet").toBe(next);
    pass(60);
    await keeper({ executionEnabled: false }).tick();
    expect(venue.book.next).toBe(next);
    expect(await k.tick()).toEqual(report({}));
    expect([venue.book.next, venue.book.params.borrowSlopeBpsPerHour, venue.book.maxPriceAgeSecs]).toEqual([null, 9n, 30n]);
  });

  it("reports prices too old or too uncertain to liquidate on", async () => {
    venue.open("a", long3x(10n));
    const k = keeper();
    await k.tick();
    venue.oracleConfBps = 201; // the ceiling is 4 × 50 bps
    pass(12, 69n);
    expect((await k.tick()).status).toBe("stale-prices");
    venue.oracleConfBps = 150;
    pass(6);
    expect((await k.tick()).sent).toBe(1);
  });

  it("falls back to the chain's prices when Hermes is down", async () => {
    venue.open("a", long3x(10n));
    const k = keeper({ feed: async () => Promise.reject(new Error("down")) });
    await k.tick();
    pass(12);
    venue.book.prices[0] = { price: 69n * U, confBps: 5, publishTime: venue.time };
    expect((await k.tick()).sent).toBe(1);
  });

  it("sends nothing with execution off", async () => {
    venue.open("a", long3x(10n));
    const k = keeper({ executionEnabled: false });
    await k.tick();
    pass(12, 69n);
    venue.book.prices[0] = { price: 69n * U, confBps: 5, publishTime: venue.time };
    expect((await k.tick()).sent).toBe(1);
    expect([venue.queued.length, venue.posts]).toEqual([0, 0]);
  });

  it("logs counts, and only when they change", async () => {
    venue.open("secret-address", long3x(10n));
    venue.failNext = 1;
    pass(0, 69n);
    const lines: string[] = [];
    const stop = startPerpKeeper(keeper(), (m) => lines.push(m), 1);
    await new Promise((r) => setTimeout(r, 60));
    stop();
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(3);
    for (const l of lines) expect(l).toMatch(/^perp keeper: [a-z-]+, \d+ liquidations sent, \d+ waiting, \d+ resealed, \d+ collected, \d+ failed$/);
  });
});
