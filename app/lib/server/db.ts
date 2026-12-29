// SQLite. It holds public account ids, sealed blobs and timestamps. No plaintext strategy,
// balance, trade or decision is ever written here: they arrive already encrypted to the enclave
// or to the user. secure_delete overwrites deleted rows.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { getConfig } from "./config";

const g = globalThis as unknown as { __shadeDb?: DatabaseSync };

// Reset when a hot reload re-evaluates this module. The connection survives the reload on `g`, so
// without this a schema change would not reach it until the server restarted.
let schemaApplied = false;

export function getDb(): DatabaseSync {
  if (g.__shadeDb && schemaApplied) return g.__shadeDb;
  const db = g.__shadeDb ?? open();
  applySchema(db);
  g.__shadeDb = db;
  schemaApplied = true;
  return db;
}

function open(): DatabaseSync {
  const file = getConfig().dbPath;
  if (file !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  return new DatabaseSync(file);
}

/** Idempotent, so it is safe to repeat on an open connection. */
function applySchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA secure_delete = ON;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS auth_nonces (
      nonce      TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS accounts (
      account_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS strategies (
      id            TEXT PRIMARY KEY,
      account_id    TEXT NOT NULL REFERENCES accounts(account_id),
      kid           TEXT NOT NULL,          -- enclave key the envelope is sealed to
      envelope      TEXT NOT NULL,          -- sealed to the enclave
      user_envelope TEXT NOT NULL,          -- the same strategy sealed to the user, so they can read it back
      state         TEXT,                   -- agent state, sealed under the enclave's own key
      memory        TEXT,                   -- browser's long-term memory digest, sealed to the enclave
      status        TEXT NOT NULL CHECK (status IN ('active','paused')),
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS strategies_account ON strategies(account_id);
    CREATE TABLE IF NOT EXISTS approvals (
      id             TEXT PRIMARY KEY,
      strategy_id    TEXT NOT NULL REFERENCES strategies(id) ON DELETE CASCADE,
      account_id     TEXT NOT NULL,
      user_envelope  TEXT NOT NULL,         -- sealed to the user
      agent_envelope TEXT NOT NULL,         -- sealed to the enclave
      signed         TEXT,                  -- the user's NEP-413 signature (public data)
      status         TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','executed','failed','expired')),
      expires_at     INTEGER NOT NULL,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS approvals_account ON approvals(account_id, status);
    CREATE TABLE IF NOT EXISTS receipts (
      id               TEXT PRIMARY KEY,
      strategy_id      TEXT NOT NULL REFERENCES strategies(id) ON DELETE CASCADE,
      account_id       TEXT NOT NULL,
      envelope         TEXT NOT NULL,       -- sealed to the user
      attestation_hash TEXT NOT NULL,       -- hash of the enclave's attestation quote (public)
      created_at       INTEGER NOT NULL,
      acked_at         INTEGER              -- when the user's browser archived it; pruned 7 days later
    );
    CREATE INDEX IF NOT EXISTS receipts_account ON receipts(account_id, created_at);
    CREATE TABLE IF NOT EXISTS snapshots (
      account_id TEXT PRIMARY KEY,
      envelope   TEXT NOT NULL,             -- sealed to the user
      updated_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS agent_keys (
      account_id TEXT PRIMARY KEY,
      statement  TEXT NOT NULL,             -- enclave-signed: "this is the agent key for account X"
      updated_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS agent_function_keys (
      account_id  TEXT NOT NULL,            -- testnet mode: one scoped key per contract, since a
      receiver_id TEXT NOT NULL,            -- NEAR FunctionCall key permits exactly one receiver
      statement   TEXT NOT NULL,            -- enclave-signed over (account, receiver, public key)
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (account_id, receiver_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS agent_trading_keys (
      account_id         TEXT PRIMARY KEY,  -- testnet mode: the agent's FULL-ACCESS key, whose
      trading_account_id TEXT NOT NULL,     -- implicit account (hex of the key) is the user's
      statement          TEXT NOT NULL,     -- funded trading account. Enclave-signed over all
      updated_at         INTEGER NOT NULL   -- three, so the browser can check it before funding.
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS agent_solana_delegates (
      account_id TEXT PRIMARY KEY,          -- Solana: the enclave's delegate key for this
      delegate   TEXT NOT NULL,             -- account's vault, enclave-signed over (account,
      statement  TEXT NOT NULL,             -- delegate) so the browser checks it before the
      updated_at INTEGER NOT NULL           -- owner names it on chain.
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS recovery_auths (
      account_id TEXT PRIMARY KEY,          -- testnet mode: the user's signed authorization of
      kid        TEXT NOT NULL,             -- which key the agent may add to their trading
      envelope   TEXT NOT NULL,             -- account, sealed to the enclave (kid) so we never
      updated_at INTEGER NOT NULL           -- see which key, only that one was authorized.
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS withdraw_requests (
      account_id TEXT PRIMARY KEY,          -- testnet mode: the user's signed request to send
      request_id TEXT NOT NULL,             -- their trading account back to themselves, sealed to
      kid        TEXT NOT NULL,             -- the enclave (kid). We relay it and record the status
      envelope   TEXT NOT NULL,             -- the agent reports; we cannot read or forge it. The
      status     TEXT NOT NULL,             -- row is deleted once the agent reports it done, and
      note       TEXT NOT NULL,             -- the destination is inside the signature, never here.
      updated_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS enclave (
      id         INTEGER PRIMARY KEY CHECK (id = 1),
      report     TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_credits (
      id         INTEGER PRIMARY KEY CHECK (id = 1),
      envelope   TEXT NOT NULL,             -- everyone's AI usage, sealed by the enclave to itself
      updated_at INTEGER NOT NULL
    );
  `);
  migrate(db);
}

/** Columns added after a table first shipped. CREATE TABLE IF NOT EXISTS won't add them. */
function migrate(db: DatabaseSync): void {
  const addColumn = (table: string, column: string, decl: string) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  };
  addColumn("strategies", "memory", "TEXT");
  addColumn("receipts", "acked_at", "INTEGER");
  addColumn("strategies", "state_cleared_at", "INTEGER");
  addColumn("strategies", "rev", "INTEGER NOT NULL DEFAULT 0");
  // When the agent reported a final outcome. 'rejected' is both the user's decision and the
  // agent's final status, so status alone can't take a rejection out of the agent's work.
  addColumn("approvals", "handled_at", "INTEGER");
  // Every change to what the agent is served moves the strategy to a new revision, so the agent's
  // work fetch carries only the strategies changed since its last one (agentWork). The counter
  // only goes up: MAX(rev) would hand a deleted row's number to the next change, and an agent
  // whose cursor was that number would never see it.
  const bump = `
    UPDATE counters SET value = value + 1 WHERE name = 'strategy_rev';
    UPDATE strategies SET rev = (SELECT value FROM counters WHERE name = 'strategy_rev') WHERE id = NEW.id;`;
  db.exec(`
    CREATE TABLE IF NOT EXISTS counters (
      name  TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    ) WITHOUT ROWID;
    INSERT OR IGNORE INTO counters (name, value) VALUES ('strategy_rev', 0);
    CREATE TRIGGER IF NOT EXISTS strategies_rev_insert AFTER INSERT ON strategies BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS strategies_rev_update AFTER UPDATE OF account_id, envelope, state, memory, status ON strategies
      WHEN OLD.account_id IS NOT NEW.account_id OR OLD.envelope IS NOT NEW.envelope OR OLD.state IS NOT NEW.state
        OR OLD.memory IS NOT NEW.memory OR OLD.status IS NOT NEW.status
    BEGIN ${bump} END;
  `);
}

/** Run fn in one write transaction. node:sqlite is synchronous, so no other request interleaves. */
export function tx<T>(fn: (db: DatabaseSync) => T): T {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** Tests only. */
export function closeDbForTests(): void {
  g.__shadeDb?.close();
  g.__shadeDb = undefined;
}
