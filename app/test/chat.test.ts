// Agent chat through the enclave, in-process: the browser adapter seals a turn, the app's queue
// relays it, the agent's handler opens it and seals a reply, the browser opens that. Also proves
// the queue never holds the text, and its limits.
import { randomBytes } from "@noble/hashes/utils.js";
import { type ChatRequestPayload, chatAad, generateX25519, open, seal, toB64, ChatReplyPayload } from "@shade/shared";
import { afterEach, describe, expect, it } from "vitest";
import { type ChatResponder, chatMessages, handleChatRequest, stripThinking } from "../../agent/src/chat";
import { keysFromRoot } from "../../agent/src/enclave/keys";
import { chatTurns, enclaveChatAdapter, replyVia } from "@/lib/client/enclaveChat";
import { CHAT_MAX_PENDING, CHAT_RECLAIM_MS, CHAT_TTL_MS, claimChatWork, pollChat, saveChatReplies, submitChat } from "@/lib/server/chatStore";
import { closeDbForTests, getDb } from "@/lib/server/db";

const ACCOUNT = "alice.near";
const keys = keysFromRoot(randomBytes(32));
const user = generateX25519();
const receiptKey = {
  publicKeyB64: toB64(user.publicKey),
  open: <T,>(env: Parameters<typeof open>[1], a: string, schema: Parameters<typeof open<T>>[3]) => open(user.secretKey, env, a, schema),
};
const SECRET = "my secret thesis: long SOL under 120";

afterEach(() => closeDbForTests());

const echo: ChatResponder = {
  async answer(req: ChatRequestPayload) {
    return { text: `heard ${req.messages.length} turn(s)`, provider: "near-ai", model: "Qwen/Qwen3.8-27B", encrypted: true, responseVerified: true };
  },
};

/** Runs the agent side once: claim, handle, push. */
async function agentPass(responder: ChatResponder | string = echo) {
  const work = claimChatWork();
  for (const r of work.requests) {
    const envelope = await handleChatRequest(keys, responder, r);
    if (envelope) saveChatReplies({ replies: [{ id: r.id, accountId: r.accountId, envelope }] });
  }
  return work.requests.length;
}

function adapter(responder: ChatResponder | string = echo) {
  return enclaveChatAdapter({
    accountId: ACCOUNT,
    enclavePubKey: keys.encPublic,
    receiptKey,
    submit: async (id, envelope) => submitChat(ACCOUNT, id, envelope),
    poll: async (id) => pollChat(ACCOUNT, id),
    // Each wait lets the "agent" run once.
    sleep: async () => void (await agentPass(responder)),
  });
}

describe("agent chat through the enclave", () => {
  it("round-trips a turn without the server ever holding the text", async () => {
    let seen = "";
    const spy: ChatResponder = {
      async answer(req) {
        seen = JSON.stringify(getDb().prepare("SELECT * FROM chat_requests").all());
        return echo.answer(req);
      },
    };
    const r = await adapter(spy).reply([{ id: "m1", role: "user", text: SECRET }], { path: "/pool/sol-usdc", pool: "sol-usdc" });
    expect(r.text).toBe("heard 1 turn(s)");
    expect(r.via).toBe("Qwen3.8-27B · E2EE");
    expect(seen).toContain("chat:");
    expect(seen).not.toContain("SOL under 120");
    // Delivered replies are deleted.
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM chat_requests").get()).toEqual({ n: 0 });
  });

  it("surfaces the enclave's error when chat isn't configured, never a cleartext path", async () => {
    await expect(adapter("Chat isn't set up on this agent (no NEAR AI key).").reply([{ id: "m1", role: "user", text: "hi" }], { path: "/" })).rejects.toThrow(
      /no NEAR AI key/,
    );
  });

  it("turns a provider failure into a fixed line", async () => {
    const boom: ChatResponder = { answer: async () => Promise.reject(new Error(`500 body echoing ${SECRET}`)) };
    await expect(adapter(boom).reply([{ id: "m1", role: "user", text: "hi" }], { path: "/" })).rejects.toThrow(/didn't answer/);
  });

  it("says the agent is down when no one claims the turn", async () => {
    let t = 0;
    const real = Date.now;
    Date.now = () => real() + t;
    try {
      const a = enclaveChatAdapter({
        accountId: ACCOUNT,
        enclavePubKey: keys.encPublic,
        receiptKey,
        submit: async (id, envelope) => submitChat(ACCOUNT, id, envelope),
        poll: async (id) => pollChat(ACCOUNT, id),
        sleep: async (ms) => void (t += ms), // time passes, no agent runs
        pickupMs: 5000,
      });
      await expect(a.reply([{ id: "m1", role: "user", text: "hi" }], { path: "/" })).rejects.toThrow(/isn't picking up/);
    } finally {
      Date.now = real;
    }
  });

  it("refuses an envelope filed under another account or id", () => {
    const id = crypto.randomUUID();
    const env = seal(keys.encPublic, chatAad.request(id, "mallory.near"), { x: 1 });
    expect(() => submitChat(ACCOUNT, id, env)).toThrow(/different chat turn/);
    expect(() => submitChat(ACCOUNT, crypto.randomUUID(), seal(keys.encPublic, chatAad.request(id, ACCOUNT), { x: 1 }))).toThrow(/different chat turn/);
  });

  it("caps turns in flight per account, reclaims unanswered ones and expires old ones", () => {
    const t0 = Date.now();
    const ids = Array.from({ length: CHAT_MAX_PENDING }, () => crypto.randomUUID());
    for (const id of ids) submitChat(ACCOUNT, id, seal(keys.encPublic, chatAad.request(id, ACCOUNT), {}), t0);
    const extra = crypto.randomUUID();
    expect(() => submitChat(ACCOUNT, extra, seal(keys.encPublic, chatAad.request(extra, ACCOUNT), {}), t0)).toThrow(/Wait/);
    expect(claimChatWork(8, t0).requests).toHaveLength(CHAT_MAX_PENDING);
    expect(claimChatWork(8, t0 + 1000).requests).toHaveLength(0);
    expect(claimChatWork(8, t0 + CHAT_RECLAIM_MS + 1).requests).toHaveLength(CHAT_MAX_PENDING);
    expect(pollChat(ACCOUNT, ids[0]!, t0 + 1).status).toBe("working");
    expect(pollChat("bob.near", ids[0]!, t0 + 1).status).toBe("expired");
    expect(pollChat(ACCOUNT, ids[0]!, t0 + CHAT_TTL_MS + 1).status).toBe("expired");
  });

  it("drops a request whose sealed payload names another account", async () => {
    const id = crypto.randomUUID();
    const payload = { v: 1, requestId: id, accountId: "mallory.near", messages: [{ role: "user", text: "hi" }], context: { path: "/" }, replyPubKey: toB64(user.publicKey), createdAt: Date.now() };
    const env = seal(keys.encPublic, chatAad.request(id, ACCOUNT), payload);
    expect(await handleChatRequest(keys, echo, { id, accountId: ACCOUNT, envelope: env })).toBeNull();
  });

  it("seals the reply to the key inside the request", async () => {
    const id = crypto.randomUUID();
    const payload = { v: 1, requestId: id, accountId: ACCOUNT, messages: [{ role: "user", text: "hi" }], context: { path: "/" }, replyPubKey: toB64(user.publicKey), createdAt: Date.now() };
    const env = await handleChatRequest(keys, echo, { id, accountId: ACCOUNT, envelope: seal(keys.encPublic, chatAad.request(id, ACCOUNT), payload) });
    const reply = open(user.secretKey, env!, chatAad.reply(id, ACCOUNT), ChatReplyPayload);
    expect(reply).toMatchObject({ requestId: id, encrypted: true, responseVerified: true });
  });
});

describe("chat helpers", () => {
  it("sends the newest turns, trimmed", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, role: "user" as const, text: "x".repeat(5000) }));
    const turns = chatTurns(many);
    expect(turns).toHaveLength(24);
    expect(turns[0]!.text).toHaveLength(4000);
  });

  it("puts the system prompt and page first", () => {
    const m = chatMessages({ v: 1, requestId: crypto.randomUUID(), accountId: ACCOUNT, messages: [{ role: "user", text: "hi" }], context: { path: "/models" }, replyPubKey: toB64(user.publicKey), createdAt: 1 });
    expect(m[0]!.role).toBe("system");
    expect(m[0]!.content).toContain("/models");
    expect(m[1]).toEqual({ role: "user", content: "hi" });
  });

  it("labels a reply that read the user's agents", () => {
    const r = { v: 1 as const, requestId: crypto.randomUUID(), text: "x", provider: "near-ai" as const, model: "Qwen/Qwen3.8-27B", encrypted: true, responseVerified: true, repliedAt: 1 };
    expect(replyVia(r)).toBe("Qwen3.8-27B · E2EE");
    expect(replyVia({ ...r, contextStrategies: 1 })).toBe("Qwen3.8-27B · E2EE · read 1 agent");
    expect(replyVia({ ...r, contextStrategies: 3 })).toBe("Qwen3.8-27B · E2EE · read 3 agents");
  });

  it("strips inline reasoning", () => {
    expect(stripThinking("<think>hmm</think>\nAnswer")).toBe("Answer");
    expect(stripThinking("dangling reasoning</think> Answer")).toBe("Answer");
    expect(stripThinking("Plain")).toBe("Plain");
  });
});
