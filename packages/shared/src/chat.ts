// Agent chat through the enclave. The browser seals each turn to the enclave; our server only queues
// the blob; the enclave opens it, asks the model over NEAR AI E2EE, and seals the reply to the
// user's receipt key. Our server sees an account id, two envelopes and timestamps, never the text.
//
//   browser ──seal(enclave, chat:<id>:<account>)──▶ server queue ──▶ enclave ──E2EE──▶ NEAR AI model
//   browser ◀──seal(replyPubKey, chat-reply:<id>:<account>)── server queue ◀── enclave
//
// replyPubKey travels inside the sealed request, so the server cannot swap in a key of its own.
import { z } from "zod";
import { SealedEnvelope } from "./envelope";

export const CHAT_MAX_TURNS = 24;
export const CHAT_MAX_CHARS = 4000;

export const chatAad = {
  request: (id: string, accountId: string) => `chat:${id}:${accountId}`,
  reply: (id: string, accountId: string) => `chat-reply:${id}:${accountId}`,
};

export const ChatTurn = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string().min(1).max(CHAT_MAX_CHARS),
});
export type ChatTurn = z.infer<typeof ChatTurn>;

/** What the browser seals to the enclave. */
export const ChatRequestPayload = z.object({
  v: z.literal(1),
  requestId: z.uuid(),
  accountId: z.string().min(2).max(64),
  messages: z.array(ChatTurn).min(1).max(CHAT_MAX_TURNS),
  /** Where the chat was opened. Public page data only. */
  context: z.object({ path: z.string().max(200), pool: z.string().max(40).optional() }),
  /** The user's X25519 receipt key (base64); the reply is sealed to it. */
  replyPubKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/, "32-byte base64 key"),
  createdAt: z.number().int().positive(),
});
export type ChatRequestPayload = z.infer<typeof ChatRequestPayload>;

/** What the enclave seals back to the user. */
export const ChatReplyPayload = z.object({
  v: z.literal(1),
  requestId: z.uuid(),
  /** The model's answer; empty when `error` is set. */
  text: z.string().max(20_000),
  provider: z.enum(["near-ai", "mock"]),
  /** The provider's model id, e.g. Qwen/Qwen3.8-27B. */
  model: z.string().max(120),
  /** The prompt was encrypted to an attested model key (NEAR AI E2EE). */
  encrypted: z.boolean(),
  /** The response's signed receipt verified against the attested key; null when not checked. */
  responseVerified: z.boolean().nullable(),
  /** Short and user-facing. Never echoes the prompt. */
  error: z.string().max(200).optional(),
  /**
   * How many of the user's own strategies the enclave gave the model as context. Missing or 0
   * when none: the reply key matched no strategy's receipt key, or the account has none.
   */
  contextStrategies: z.number().int().min(0).max(50).optional(),
  repliedAt: z.number().int().positive(),
});
export type ChatReplyPayload = z.infer<typeof ChatReplyPayload>;

// ── browser ↔ server ──
export const ChatSubmit = z.object({ id: z.uuid(), envelope: SealedEnvelope });
export type ChatSubmit = z.infer<typeof ChatSubmit>;
export const ChatPoll = z.object({
  status: z.enum(["queued", "working", "done", "expired"]),
  reply: SealedEnvelope.nullable(),
});
export type ChatPoll = z.infer<typeof ChatPoll>;

// ── server ↔ enclave ──
export const ChatWork = z.object({
  requests: z.array(z.object({ id: z.uuid(), accountId: z.string(), envelope: SealedEnvelope })),
});
export type ChatWork = z.infer<typeof ChatWork>;
export const ChatResults = z.object({
  replies: z.array(z.object({ id: z.uuid(), accountId: z.string(), envelope: SealedEnvelope })).max(50),
});
export type ChatResults = z.infer<typeof ChatResults>;
