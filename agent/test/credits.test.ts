import { randomBytes } from "@noble/hashes/utils.js";
import { type ChatRequestPayload, ChatReplyPayload, DEFAULT_CREDIT_TIERS, chatAad, generateX25519, open, seal, toB64 } from "@shade/shared";
import { ledgerCommitment } from "@shade/shared/shadePool";
import { describe, expect, it } from "vitest";
import { type ChatResponder, handleChatRequest } from "../src/chat";
import { readConfig } from "../src/config";
import { CreditMeter, type CreditsConfig, CreditsState, OUT_OF_CREDITS, usageOf } from "../src/credits";
import { keysFromRoot } from "../src/enclave/keys";

const DAY = 86_400_000;
const CFG: CreditsConfig = {
  tiers: DEFAULT_CREDIT_TIERS, depositTiers: true, // Free is $0.02 a day
  price: { in: 1, out: 1 },
  globalDailyUsdMicros: 1_000_000n,
  fallbackUsage: { promptTokens: 4_000, completionTokens: 1_000 },
};
const tokens = (n: number) => ({ promptTokens: n, completionTokens: 0 });

describe("credit meter", () => {
  it("allows until the day's allowance is used, then again after midnight UTC", () => {
    let now = 5 * DAY + 1_000;
    const m = new CreditMeter(CFG, () => now);
    m.charge("a", tokens(19_999));
    expect(m.allowance("a").allowed).toBe(true);
    m.charge("a", tokens(1));
    expect(m.allowance("a")).toMatchObject({ allowed: false, usedUsdMicros: 20_000n, tier: "Free" });
    expect(m.allowance("b").allowed).toBe(true);
    now = 6 * DAY;
    expect(m.allowance("a")).toMatchObject({ allowed: true, usedUsdMicros: 0n });
  });

  it("stops everyone at the global budget", () => {
    const m = new CreditMeter({ ...CFG, globalDailyUsdMicros: 30_000n }, () => 0);
    m.charge("a", tokens(15_000));
    m.charge("b", tokens(15_000));
    expect(m.allowance("c").allowed).toBe(false);
  });

  it("charges the fallback when the provider reports no usage", () => {
    const m = new CreditMeter(CFG, () => 0);
    m.charge("a", usageOf({}));
    expect(m.allowance("a").usedUsdMicros).toBe(5_000n);
    expect(usageOf({ usage: { prompt_tokens: 3, completion_tokens: 4 } })).toEqual({ promptTokens: 3, completionTokens: 4 });
  });

  it("counts a deposit only from an opening that opens the owner's own ledger", () => {
    let now = 0;
    const m = new CreditMeter(CFG, () => now);
    const o = { quote: 5n, base: 6n, shares: 1_000n, salt: 7n, ok: true };
    const ledger = { owner: "a", commitment: ledgerCommitment(o.quote, o.base, o.shares, o.salt) };
    const pool = { totalShares: 2_000n, reserveValue: 2_400_000_000n }; // $2,400, so the shares are $1,200
    expect(m.prove("a", { ...o, shares: 2_000n }, ledger, pool)).toBe(false);
    expect(m.prove("b", o, ledger, pool)).toBe(false);
    expect(m.prove("a", o, ledger, pool)).toBe(true);
    expect(m.allowance("a").tier).toBe("Free"); // not a day old yet
    now = DAY;
    expect(m.allowance("a").tier).toBe("Silver");
    m.observe("a", ledger.commitment);
    now = 3 * DAY;
    expect(m.allowance("a").tier).toBe("Silver"); // unchanged ledger, no lapse
    m.observe("a", new Uint8Array(32));
    now = 4 * DAY;
    expect(m.allowance("a").tier).toBe("Free");
  });

  it("is off unless AI_CREDITS=1", () => {
    expect(readConfig({ NODE_ENV: "test" }).credits).toBeNull();
    expect(readConfig({ NODE_ENV: "test", AI_CREDITS: "1" }).credits?.globalDailyUsdMicros).toBe(5_000_000n);
  });

  it("offers deposit tiers on mainnet only, unless testing", () => {
    const names = (env: object) => readConfig({ NODE_ENV: "test", AI_CREDITS: "1", ...env }).credits?.tiers.map((t) => t.name);
    for (const env of [{}, { SOLANA_CLUSTER: "devnet" }, { SOLANA_CLUSTER: "localnet" }, { AI_CREDITS_TEST_TIERS: "0" }]) expect(names(env)).toEqual(["Free"]);
    expect(names({ SOLANA_CLUSTER: "devnet", AI_CREDITS_TEST_TIERS: "1" })).toHaveLength(4);
    expect(names({ SOLANA_CLUSTER: "mainnet-beta" })).toHaveLength(4);
  });

  it("a deposit proved while testing stops counting once the tiers are off", () => {
    let now = 0;
    const o = { quote: 5n, base: 6n, shares: 1_000n, salt: 7n, ok: true };
    const a = new CreditMeter(CFG, () => now);
    a.prove("a", o, { owner: "a", commitment: ledgerCommitment(5n, 6n, 1_000n, 7n) }, { totalShares: 1_000n, reserveValue: 20_000_000_000n });
    const b = new CreditMeter({ ...CFG, tiers: DEFAULT_CREDIT_TIERS.slice(0, 1), depositTiers: false }, () => now);
    b.restore(CreditsState.parse(a.snapshot()));
    now = DAY;
    expect(a.allowance("a").tier).toBe("Gold");
    expect(b.allowance("a")).toMatchObject({ tier: "Free", dailyUsdMicros: 20_000n });
  });

  it("prices calls from the model catalog, and an unlisted model at the top of the range", () => {
    const price = (env: object) => readConfig({ NODE_ENV: "test", AI_CREDITS: "1", ...env }).credits?.price;
    expect(price({})).toEqual({ in: 0.08, out: 0.5 });
    expect(price({ NEARAI_MODEL: "some/new-model" })).toEqual({ in: 2, out: 10 });
    expect(price({ AI_CREDITS_PRICE_IN: "0.3", AI_CREDITS_PRICE_OUT: "1.2" })).toEqual({ in: 0.3, out: 1.2 });
  });
});

describe("chat under an allowance", () => {
  it("charges each answer, then answers with a sealed notice without calling the model", async () => {
    const keys = keysFromRoot(randomBytes(32));
    const user = generateX25519();
    let calls = 0;
    const responder: ChatResponder = {
      async answer() {
        calls++;
        return { text: "hi", provider: "near-ai", model: "m", encrypted: true, responseVerified: true, usage: tokens(20_000) };
      },
    };
    const m = new CreditMeter(CFG, () => 0);
    const ask = async () => {
      const id = crypto.randomUUID();
      const payload: ChatRequestPayload = { v: 1, requestId: id, accountId: "alice.near", messages: [{ role: "user", text: "hello" }], context: { path: "/" }, replyPubKey: toB64(user.publicKey), createdAt: 1 };
      const env = await handleChatRequest(keys, responder, { id, accountId: "alice.near", envelope: seal(keys.encPublic, chatAad.request(id, "alice.near"), payload) }, () => 5, null, m);
      return open(user.secretKey, env!, chatAad.reply(id, "alice.near"), ChatReplyPayload);
    };
    const first = await ask();
    expect(first.text).toBe("hi");
    expect(first).not.toHaveProperty("usage");
    expect(await ask()).toMatchObject({ text: "", error: OUT_OF_CREDITS });
    expect(calls).toBe(1);
  });
});
