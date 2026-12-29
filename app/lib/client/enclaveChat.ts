// Agent chat through the enclave (see packages/shared/src/chat.ts). Each turn is sealed to the
// attested enclave in this tab; our server only queues the blob; the enclave asks NEAR AI over E2EE
// and seals the reply to this browser's receipt key. Only call this with a key from a verified
// enclave (Providers' enclavePubKey is null otherwise).
import {
  CHAT_MAX_CHARS,
  CHAT_MAX_TURNS,
  ChatPoll,
  ChatReplyPayload,
  ChatRequestPayload,
  type SealedEnvelope,
  chatAad,
  seal,
} from "@shade/shared";
import type { z } from "zod";
import type { ReceiptKey } from "./keystore";
import type { ChatAdapter, ChatContext, ChatMessage } from "./agentChat";

export interface EnclaveChatDeps {
  accountId: string;
  enclavePubKey: Uint8Array;
  receiptKey: Pick<ReceiptKey, "publicKeyB64" | "open">;
  submit?: (id: string, envelope: SealedEnvelope) => Promise<void>;
  poll?: (id: string) => Promise<ChatPoll>;
  sleep?: (ms: number) => Promise<void>;
  /** Give up after this long. The enclave answers between its own polls, so allow for a model call. */
  timeoutMs?: number;
  /** Give up sooner if no agent has claimed the turn by then. */
  pickupMs?: number;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json" }, cache: "no-store" });
  const body = (await res.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!res.ok) throw new Error(body.error?.message ?? `Request failed (${res.status})`);
  return body;
}

const defaultSubmit = async (id: string, envelope: SealedEnvelope) => {
  await call("/api/chat", { method: "POST", body: JSON.stringify({ id, envelope }) });
};
const defaultPoll = async (id: string) => ChatPoll.parse(await call(`/api/chat/${id}`));

/** The turns sent: the newest CHAT_MAX_TURNS, each cut to CHAT_MAX_CHARS. Exported for tests. */
export function chatTurns(history: ChatMessage[]) {
  return history
    .filter((m) => m.text.trim())
    .slice(-CHAT_MAX_TURNS)
    .map((m) => ({ role: m.role, text: m.text.slice(0, CHAT_MAX_CHARS) }));
}

/** Short label for where a reply came from, e.g. "Qwen3.8-27B · E2EE". */
export function replyVia(r: ChatReplyPayload): string {
  const name = r.model.split("/").pop() ?? r.model;
  const base = r.encrypted ? `${name} · E2EE` : `${name} · not encrypted`;
  const n = r.contextStrategies ?? 0;
  return n > 0 ? `${base} · read ${n} agent${n === 1 ? "" : "s"}` : base;
}

/**
 * Seal one request to the enclave, wait for its reply on the queue, and open it with this browser's
 * receipt key. Chat turns and AI allowance requests (aiCredits.ts) both travel this way.
 */
export async function askEnclave<T extends { requestId: string }>(d: EnclaveChatDeps, build: (id: string) => object, schema: z.ZodType<T>): Promise<T> {
  const submit = d.submit ?? defaultSubmit;
  const poll = d.poll ?? defaultPoll;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = d.timeoutMs ?? 120_000;
  const pickupMs = d.pickupMs ?? 15_000;
  const id = crypto.randomUUID();
  await submit(id, seal(d.enclavePubKey, chatAad.request(id, d.accountId), build(id)));
  const started = Date.now();
  for (let wait = 700; Date.now() - started < timeoutMs; wait = Math.min(wait * 1.3, 2500)) {
    await sleep(wait);
    const r = await poll(id);
    if (r.status === "expired") throw new Error("the agent didn't pick this up in time; is it running?");
    // A running agent claims a turn within a couple of seconds; still queued means it's down.
    if (r.status === "queued" && Date.now() - started > pickupMs) throw new Error("the agent isn't picking up messages. Is it running? Check the pnpm dev output.");
    if (r.status !== "done" || !r.reply) continue;
    const out = d.receiptKey.open(r.reply, chatAad.reply(id, d.accountId), schema);
    if (out.requestId !== id) throw new Error("reply was for a different message");
    return out;
  }
  throw new Error("no reply from the agent yet; try again");
}

export function enclaveChatAdapter(d: EnclaveChatDeps): ChatAdapter {
  return {
    live: true,
    async reply(history: ChatMessage[], context: ChatContext) {
      const out = await askEnclave(
        d,
        (id) =>
          ChatRequestPayload.parse({
            v: 1,
            requestId: id,
            accountId: d.accountId,
            messages: chatTurns(history),
            context: { path: context.path.slice(0, 200), ...(context.pool ? { pool: context.pool } : {}) },
            replyPubKey: d.receiptKey.publicKeyB64,
            createdAt: Date.now(),
          }),
        ChatReplyPayload,
      );
      if (out.error) throw new Error(out.error);
      return { text: out.text.trim() || "(empty reply)", actions: [], via: replyVia(out) };
    },
  };
}
