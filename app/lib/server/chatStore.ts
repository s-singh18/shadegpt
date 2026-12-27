// Agent chat's relay queue. Each row is one sealed turn on its way to the enclave and, later, the
// enclave's sealed reply on its way back. We can open neither: the request is sealed to the enclave
// and the reply to the user's receipt key (packages/shared/src/chat.ts). Rows live for minutes:
// a reply is deleted when the browser collects it, and anything older than CHAT_TTL_MS is dropped.
import type { DatabaseSync } from "node:sqlite";
import { type ChatPoll, type ChatResults, type ChatWork, SealedEnvelope, chatAad } from "@shade/shared";
import { getDb } from "./db";
import { HttpError } from "./http";

export const CHAT_TTL_MS = 3 * 60_000;
/** A claimed request the enclave hasn't answered in this long is handed out again. */
export const CHAT_RECLAIM_MS = 90_000;
/** Turns one account may have in flight at once. */
export const CHAT_MAX_PENDING = 3;

type Row = Record<string, unknown>;
const schemaFor = new WeakSet<DatabaseSync>();

function db(): DatabaseSync {
  const d = getDb();
  if (!schemaFor.has(d)) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS chat_requests (
        id         TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        envelope   TEXT NOT NULL,          -- sealed to the enclave
        reply      TEXT,                   -- sealed to the user's receipt key
        status     TEXT NOT NULL CHECK (status IN ('queued','working','done')),
        claimed_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_requests_status ON chat_requests(status, created_at);
      CREATE INDEX IF NOT EXISTS chat_requests_account ON chat_requests(account_id);
    `);
    schemaFor.add(d);
  }
  return d;
}

function prune(d: DatabaseSync, now: number): void {
  d.prepare("DELETE FROM chat_requests WHERE created_at < ?").run(now - CHAT_TTL_MS);
}

/** Queue a sealed turn. The aad names this id and account, so a blob can't be filed under another. */
export function submitChat(accountId: string, id: string, envelope: SealedEnvelope, now = Date.now()): void {
  const env = SealedEnvelope.parse(envelope);
  if (env.aad !== chatAad.request(id, accountId)) throw new HttpError(400, "bad_request", "Envelope is for a different chat turn.");
  const d = db();
  prune(d, now);
  const pending = d.prepare("SELECT COUNT(*) AS n FROM chat_requests WHERE account_id = ? AND status != 'done'").get(accountId) as Row;
  if ((pending.n as number) >= CHAT_MAX_PENDING) throw new HttpError(429, "rate_limited", "Wait for the last reply first.");
  const r = d
    .prepare("INSERT OR IGNORE INTO chat_requests (id, account_id, envelope, status, created_at) VALUES (?, ?, ?, 'queued', ?)")
    .run(id, accountId, JSON.stringify(env), now);
  if (r.changes === 0) throw new HttpError(409, "conflict", "That chat turn was already sent.");
}

/** The browser's poll. A delivered reply is deleted in the same step. */
export function pollChat(accountId: string, id: string, now = Date.now()): ChatPoll {
  const d = db();
  prune(d, now);
  const r = d.prepare("SELECT status, reply FROM chat_requests WHERE id = ? AND account_id = ?").get(id, accountId) as Row | undefined;
  if (!r) return { status: "expired", reply: null };
  if (r.status === "done") {
    d.prepare("DELETE FROM chat_requests WHERE id = ?").run(id);
    return { status: "done", reply: SealedEnvelope.parse(JSON.parse(r.reply as string)) };
  }
  return { status: r.status === "working" ? "working" : "queued", reply: null };
}

/** The enclave's pull: queued turns, plus claimed ones it never answered. */
export function claimChatWork(limit = 8, now = Date.now()): ChatWork {
  const d = db();
  prune(d, now);
  const rows = d
    .prepare(
      `SELECT id, account_id, envelope FROM chat_requests
       WHERE status = 'queued' OR (status = 'working' AND claimed_at < ?)
       ORDER BY created_at LIMIT ?`,
    )
    .all(now - CHAT_RECLAIM_MS, limit) as Row[];
  const claim = d.prepare("UPDATE chat_requests SET status = 'working', claimed_at = ? WHERE id = ?");
  for (const r of rows) claim.run(now, r.id as string);
  return {
    requests: rows.map((r) => ({ id: r.id as string, accountId: r.account_id as string, envelope: SealedEnvelope.parse(JSON.parse(r.envelope as string)) })),
  };
}

/** The enclave's replies. One for a turn that expired or isn't this account's is ignored. */
export function saveChatReplies(b: ChatResults): number {
  const d = db();
  const put = d.prepare("UPDATE chat_requests SET reply = ?, status = 'done' WHERE id = ? AND account_id = ? AND status != 'done'");
  let n = 0;
  for (const r of b.replies) {
    if (r.envelope.aad !== chatAad.reply(r.id, r.accountId)) continue;
    n += Number(put.run(JSON.stringify(r.envelope), r.id, r.accountId).changes);
  }
  return n;
}
