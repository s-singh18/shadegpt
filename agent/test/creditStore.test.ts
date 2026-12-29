import { randomBytes } from "@noble/hashes/utils.js";
import { DAY_MS, DEFAULT_CREDIT_TIERS, type SymEnvelope } from "@shade/shared";
import { ledgerCommitment } from "@shade/shared/shadePool";
import { describe, expect, it } from "vitest";
import { type CreditTransport, CreditStore } from "../src/creditStore";
import { BUDGET_SPENT, CreditMeter, type CreditsConfig, OUT_OF_CREDITS } from "../src/credits";

const CFG: CreditsConfig = { tiers: DEFAULT_CREDIT_TIERS, depositTiers: true, price: { in: 1, out: 1 }, globalDailyUsdMicros: 1_000_000n, fallbackUsage: { promptTokens: 1, completionTokens: 1 } };
const tokens = (n: number) => ({ promptTokens: n, completionTokens: 0 });
const KEY = randomBytes(32);

class MemoryTransport implements CreditTransport {
  blob: SymEnvelope | null = null;
  down = false;
  saves = 0;
  async load() {
    if (this.down) throw new Error("app /credits → 503");
    return this.blob;
  }
  async save(e: SymEnvelope) {
    if (this.down) throw new Error("app /credits → 503");
    this.saves++;
    this.blob = JSON.parse(JSON.stringify(e)) as SymEnvelope;
  }
}
const opening = { quote: 5n, base: 6n, shares: 1_000n, salt: 7n, ok: true };
const ledger = { owner: "alice", commitment: ledgerCommitment(5n, 6n, 1_000n, 7n) };
const pool = { totalShares: 1_000n, reserveValue: 1_200_000_000n };

function boot(t: CreditTransport, now: () => number, key = KEY) {
  const logs: string[] = [];
  const meter = new CreditMeter(CFG, now);
  return { meter, logs, store: new CreditStore(meter, key, t, (m) => logs.push(m)) };
}

describe("credits across a restart", () => {
  it("keeps today's usage, the shared total, the deposit clock and reply keys", async () => {
    let now = 10 * DAY_MS;
    const t = new MemoryTransport();
    const a = boot(t, () => now);
    await a.store.sync();
    a.meter.charge("alice", tokens(20_000));
    a.meter.prove("alice", opening, ledger, pool, "key-1");
    a.meter.firstNotice("s1");
    await a.store.stop();

    const b = boot(t, () => now);
    await b.store.sync();
    expect(b.meter.allowance("alice")).toMatchObject({ allowed: false, usedUsdMicros: 20_000n, notice: OUT_OF_CREDITS });
    expect(b.meter.firstNotice("s1")).toBe(false);
    expect(b.meter.knowsKey("alice", "key-1")).toBe(true);
    now += DAY_MS;
    expect(b.meter.allowance("alice")).toMatchObject({ tier: "Silver", usedUsdMicros: 0n, allowed: true });

    b.meter.charge("bob", tokens(999_999));
    b.meter.charge("bob", tokens(1));
    await b.store.stop();
    const c = boot(t, () => now);
    await c.store.sync();
    expect(c.meter.allowance("alice").notice).toBe(BUDGET_SPENT);
  });

  it("adds what happened before the load worked, and never saves over a state it hasn't read", async () => {
    const t = new MemoryTransport();
    const a = boot(t, () => 0);
    a.meter.charge("alice", tokens(5_000));
    await a.store.sync();
    t.down = true;
    const b = boot(t, () => 0);
    b.meter.charge("alice", tokens(1_000));
    await b.store.sync();
    await b.store.sync();
    expect(b.logs).toHaveLength(1); // the same failure is logged once
    expect(t.saves).toBe(1);
    t.down = false;
    await b.store.sync();
    expect(b.meter.allowance("alice").usedUsdMicros).toBe(6_000n);
    await b.store.sync();
    expect(b.meter.allowance("alice").usedUsdMicros).toBe(6_000n); // loaded once, not again
    expect(t.saves).toBe(2);
  });

  it("starts over when another enclave sealed it, and saves only on change", async () => {
    const t = new MemoryTransport();
    const a = boot(t, () => 0);
    a.meter.charge("alice", tokens(5_000));
    await a.store.sync();
    await a.store.sync();
    expect(t.saves).toBe(1);
    const b = boot(t, () => 0, randomBytes(32));
    await b.store.sync();
    expect(b.meter.allowance("alice").usedUsdMicros).toBe(0n);
    expect(b.logs[0]).toMatch(/can't be opened/);
  });

  it("seals to a length that doesn't move with the amounts", async () => {
    const len = async (n: number) => {
      const t = new MemoryTransport();
      const a = boot(t, () => 0);
      a.meter.charge("alice", tokens(n));
      await a.store.sync();
      return t.blob!.ct.length;
    };
    expect(await len(1)).toBe(await len(900_000));
  });
});
