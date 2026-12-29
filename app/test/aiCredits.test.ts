// The AI allowance end to end in-process: browser, the real server queue and storage, and the agent's
// handler against the mock pool. Also what our server can see of it.
import { randomBytes } from "@noble/hashes/utils.js";
import { DEFAULT_CREDIT_TIERS, aad, encodeOpening, generateX25519, open, sealSym, toB64 } from "@shade/shared";
import { afterEach, describe, expect, it } from "vitest";
import { MockShadePoolVenue } from "../../agent/src/adapters/shadePoolMock";
import { handleChatRequest } from "../../agent/src/chat";
import { CreditMeter } from "../../agent/src/credits";
import { CreditsDesk } from "../../agent/src/creditsDesk";
import { keysFromRoot } from "../../agent/src/enclave/keys";
import { askCredits, pollCredits } from "@/lib/client/aiCredits";
import type { EnclaveChatDeps } from "@/lib/client/enclaveChat";
import { claimChatWork, pollChat, saveChatReplies, submitChat } from "@/lib/server/chatStore";
import { closeDbForTests, getDb } from "@/lib/server/db";
import { getCreditsState, saveCreditsState } from "@/lib/server/store";

afterEach(() => closeDbForTests());

function setup(accountId: string) {
  const keys = keysFromRoot(randomBytes(32));
  const user = generateX25519();
  const venue = new MockShadePoolVenue({} as never, { price: 150_000_000n });
  venue.deposit(accountId, user.publicKey, { quote: 3n });
  venue.ledgers.get(accountId)!.shares = 2_000_000_000n;
  const meter = new CreditMeter({ tiers: DEFAULT_CREDIT_TIERS, depositTiers: true, price: { in: 1, out: 1 }, globalDailyUsdMicros: 10_000_000n, fallbackUsage: { promptTokens: 1, completionTokens: 1 } });
  const desk = new CreditsDesk(meter, { venue, ledgerKeyFor: (a) => keys.solanaLedgerX25519For(a).secretKey }, () => false);
  const rows: string[] = [];
  let sent = 0;
  const deps: EnclaveChatDeps = {
    accountId,
    enclavePubKey: keys.encPublic,
    receiptKey: { publicKeyB64: toB64(user.publicKey), open: (env, a, schema) => open(user.secretKey, env, a, schema) },
    submit: async (id, envelope) => {
      sent++;
      submitChat(accountId, id, envelope);
    },
    poll: async (id) => pollChat(accountId, id),
    sleep: async () => {
      for (const r of claimChatWork().requests) {
        const envelope = await handleChatRequest(keys, "no model", r, Date.now, null, meter, desk);
        saveChatReplies({ replies: [{ id: r.id, accountId, envelope: envelope! }] });
      }
      rows.push(JSON.stringify(getDb().prepare("SELECT envelope, reply FROM chat_requests").all()));
    },
  };
  return { deps, venue, meter, rows, sent: () => sent, opening: () => encodeOpening(venue.ledgers.get(accountId)!) };
}

describe("AI allowance through the server queue", () => {
  it("proves once, then only asks, and proves again when the balance or the enclave changes", async () => {
    const s = setup("alice.near");
    const first = await pollCredits(s.deps, s.opening());
    expect(first).toMatchObject({ proved: true, account: { deposit: "waiting" } });
    expect((await pollCredits(s.deps, s.opening())).proved).toBeNull();
    s.venue.deposit("alice.near", new Uint8Array(32), { quote: 1n });
    expect((await pollCredits(s.deps, s.opening())).proved).toBe(true);
    s.meter.forget("alice.near"); // as after an enclave that lost its state
    expect((await pollCredits(s.deps, s.opening())).account).toBeNull();
    expect((await pollCredits(s.deps, s.opening())).proved).toBe(true);
  });

  it("never sends the opening unless given one, and every blob is the same size", async () => {
    const s = setup("carol.near");
    expect((await pollCredits(s.deps, null)).account).toBeNull();
    await pollCredits(s.deps, s.opening());
    await askCredits(s.deps, { action: "forget" });
    expect(s.rows).toHaveLength(3);
    for (const r of s.rows) expect(r).not.toMatch(/Silver|opening|usedUsd/);
    expect(new Set(s.rows.map((r) => r.length)).size).toBe(1);
  });

  it("keeps the enclave's sealed record, and refuses any other", () => {
    expect(getCreditsState()).toBeNull();
    const key = randomBytes(32);
    const env = sealSym(key, aad.credits(), { a: 1 });
    saveCreditsState(env);
    expect(getCreditsState()).toEqual(env);
    expect(() => saveCreditsState(sealSym(key, aad.state("x"), {}))).toThrow(/different record/);
  });
});
