import { randomBytes } from "@noble/hashes/utils.js";
import { CREDITS_ACTION, type CreditsRequestPayload, DAY_MS, DEFAULT_CREDIT_TIERS, NO_OPENING, encodeOpening, generateX25519 } from "@shade/shared";
import { describe, expect, it } from "vitest";
import { MockShadePoolVenue } from "../src/adapters/shadePoolMock";
import { CreditMeter } from "../src/credits";
import { CreditsDesk } from "../src/creditsDesk";
import { keysFromRoot } from "../src/enclave/keys";

const H = 3_600_000;
const ALICE = "alice-address";
const MINE = "A".repeat(43) + "=";
const FORGED = "B".repeat(43) + "=";
const keys = keysFromRoot(randomBytes(32));

/** A pool worth $30,000 at one share per micro-dollar; Alice holds $2,000 of it. */
function setup({ delegate = false } = {}) {
  const clock = { now: 100 * DAY_MS };
  const venue = new MockShadePoolVenue({} as never, { price: 150_000_000n });
  const user = generateX25519();
  const agent = keys.solanaLedgerX25519For(ALICE);
  const move = (shares: bigint) => {
    venue.deposit(ALICE, user.publicKey, {}); // a new salt, so a new commitment
    venue.ledgers.get(ALICE)!.shares = shares;
  };
  move(2_000_000_000n);
  if (delegate) {
    venue.setDelegate(ALICE, keys.solanaDelegateFor(ALICE).publicKey, agent.publicKey, { maxInQuote: 1n, maxInBase: 1n, maxTradesPerDay: 1 });
    move(2_000_000_000n); // the next step seals the agent its copy
  }
  const meter = new CreditMeter({ tiers: DEFAULT_CREDIT_TIERS, depositTiers: true, price: { in: 1, out: 1 }, globalDailyUsdMicros: 10_000_000n, fallbackUsage: { promptTokens: 1, completionTokens: 1 } }, () => clock.now);
  const owned = new Set<string>();
  const desk = new CreditsDesk(meter, { venue, ledgerKeyFor: (a) => keys.solanaLedgerX25519For(a).secretKey }, (_a, k) => owned.has(k), () => clock.now);
  const opening = () => encodeOpening(venue.ledgers.get(ALICE)!);
  const ask = (action: keyof typeof CREDITS_ACTION, replyPubKey = MINE, o = NO_OPENING) =>
    desk.answer({ v: 1, kind: "credits", requestId: crypto.randomUUID(), accountId: ALICE, action: CREDITS_ACTION[action], opening: o, replyPubKey, createdAt: 1 } as CreditsRequestPayload);
  return { clock, venue, meter, desk, owned, move, opening, ask };
}

describe("credits desk", () => {
  it("proves a deposit from the browser's opening; the tier starts a day later", async () => {
    const s = setup();
    const r = await s.ask("prove", MINE, s.opening());
    expect(r).toMatchObject({ enabled: true, canProve: true, proved: true, account: { tier: "Free", deposit: "waiting", next: { tier: "Silver", at: s.clock.now + DAY_MS } } });
    s.clock.now += DAY_MS;
    expect((await s.ask("status")).account).toMatchObject({ tier: "Silver", dailyUsdMicros: "150000", deposit: "counted", next: null });
  });

  it("gives usage to no one but the owner: a forged key gets the public table only", async () => {
    const s = setup();
    await s.ask("prove", MINE, s.opening());
    s.meter.charge(ALICE, { promptTokens: 7, completionTokens: 0 });
    for (const r of [await s.ask("status", FORGED), await s.ask("prove", FORGED, encodeOpening({ quote: 0n, base: 0n, shares: 10n ** 12n, salt: 0n }))]) {
      expect(r.account).toBeNull();
      expect(r.tiers).toHaveLength(4);
    }
    await s.ask("forget", FORGED);
    expect((await s.ask("status")).account).toMatchObject({ usedUsdMicros: "7", deposit: "waiting" });
    s.owned.add(FORGED); // now the receipt key of one of Alice's own strategies
    expect((await s.ask("status", FORGED)).account?.usedUsdMicros).toBe("7");
  });

  it("refuses an old opening, an exited ledger, and a deposit when the chain can't be read", async () => {
    const s = setup();
    const old = s.opening();
    s.move(1n);
    expect((await s.ask("prove", MINE, old)).proved).toBe(false);
    s.venue.ledger = async () => {
      throw new Error("rpc down");
    };
    expect((await s.ask("prove", MINE, s.opening())).proved).toBe(false);
    const t = setup();
    const ledger = await t.venue.ledger(ALICE);
    t.venue.ledger = async () => ({ ...ledger!, exited: true });
    expect((await t.ask("prove", MINE, t.opening())).proved).toBe(false);
  });

  it("notices a withdrawal by itself, and lapses the tier after a day", async () => {
    const s = setup();
    await s.ask("prove", MINE, s.opening());
    s.clock.now += DAY_MS;
    expect(await s.desk.sweep()).toEqual({ checked: 1, changed: 0 });
    s.move(0n);
    expect(await s.desk.sweep()).toEqual({ checked: 1, changed: 1 });
    expect((await s.ask("status")).account).toMatchObject({ tier: "Silver", deposit: "changed" });
    s.clock.now += DAY_MS;
    expect((await s.ask("status")).account?.tier).toBe("Free");
  });

  it("follows the value of unchanged shares, and a failed read changes nothing", async () => {
    const s = setup();
    await s.ask("prove", MINE, s.opening());
    s.clock.now += DAY_MS;
    s.venue.pool = async () => {
      throw new Error("rpc down");
    };
    await expect(s.desk.sweep()).rejects.toThrow();
    expect(s.meter.allowance(ALICE).tier).toBe("Silver");
    const t = setup();
    await t.ask("prove", MINE, t.opening());
    t.clock.now += DAY_MS;
    t.venue.reserves = { base: 0n, quote: 9_000_000_000n }; // the pool lost 70%, so $2,000 is now $600
    await t.desk.sweep();
    expect(t.meter.allowance(ALICE).tier).toBe("Bronze");
  });

  it("uses its own copy when it is the ledger's delegate, through trades, until it is revoked", async () => {
    const s = setup({ delegate: true });
    s.owned.add(MINE);
    expect((await s.ask("status")).account?.deposit).toBe("waiting"); // the browser sent nothing
    for (let i = 0; i < 24; i++) {
      s.clock.now += H;
      s.move(2_000_000_000n);
      await s.desk.sweep();
    }
    expect((await s.ask("status")).account).toMatchObject({ tier: "Silver", deposit: "counted" });
    s.venue.revokeDelegate(ALICE);
    s.move(2_000_000_000n);
    expect(await s.desk.sweep()).toEqual({ checked: 1, changed: 1 });
  });

  it("forgets a deposit when asked, but not the day's usage", async () => {
    const s = setup();
    s.owned.add(MINE);
    await s.ask("prove", MINE, s.opening());
    s.meter.charge(ALICE, { promptTokens: 7, completionTokens: 0 });
    expect((await s.ask("forget")).account).toMatchObject({ deposit: "none", usedUsdMicros: "7" });
    expect(s.meter.depositors()).toEqual([]);
  });

  it("says so when credits are off, or this market has no pool", async () => {
    const off = new CreditsDesk(null, null, () => true);
    const req = { v: 1, kind: "credits", requestId: crypto.randomUUID(), accountId: ALICE, action: 0, opening: NO_OPENING, replyPubKey: MINE, createdAt: 1 } as const;
    expect(await off.answer(req)).toMatchObject({ enabled: false, account: null });
    const s = setup();
    expect(await new CreditsDesk(s.meter, null, () => true).answer({ ...req, action: 1 })).toMatchObject({ enabled: true, canProve: false, proved: false });
  });
});
