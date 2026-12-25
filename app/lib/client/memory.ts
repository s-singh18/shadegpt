// Long-term agent memory, kept only in this browser. Every receipt the browser decrypts is
// archived here (IndexedDB), so history outlives the server's copy: the server prunes receipts
// RECEIPT_RETENTION_MS after this browser acknowledges them. From the archive the browser builds
// a small digest per agent (packages/shared/src/memory.ts), seals it to the enclave, and uploads
// it as one blob that each upload overwrites. That blob is all the agent sees of long-term memory.
//
// The API copies the shape of LangGraph's BaseStore (namespaced put/get/search/delete), so a real
// store (Orama, LangGraph) could replace the internals later without changing callers.
// Values are encrypted at rest under this origin's non-extractable AES-GCM key (keystore.ts).
// Limitation: clearing site data, or another browser, loses everything older than the server's
// retention window.
import { ExecutionReceipt, MemoryDigest, aad, buildDigest, canonicalJson, seal, sha256Hex } from "@shade/shared";
import { z } from "zod";
import { api } from "./api";
import { Revision } from "../revisions";
import { wrapKey } from "./keystore";

const DB_NAME = "shade-memory";
const STORE = "items";
const SEP = "\u0000";

export type Namespace = readonly string[];

interface Sealed {
  iv: Uint8Array;
  ct: Uint8Array;
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

let dbP: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  dbP ??= new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("This browser can't keep agent memory (needs IndexedDB)."));
      return;
    }
    // Ask the browser not to evict this origin's storage under pressure. Best effort.
    void navigator.storage?.persist?.().catch(() => {});
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  dbP.catch(() => (dbP = null));
  return dbP;
}

const keyOf = (ns: Namespace, key: string) => [...ns, key].join(SEP);
const enc = new TextEncoder();

async function encrypt(k: string, value: unknown): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(k) }, await wrapKey(), enc.encode(JSON.stringify(value))),
  );
  return { iv, ct };
}

async function decrypt<T>(k: string, s: Sealed, schema: z.ZodType<T>): Promise<T> {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: s.iv as BufferSource, additionalData: enc.encode(k) }, await wrapKey(), s.ct as BufferSource);
  return schema.parse(JSON.parse(new TextDecoder().decode(plain)));
}

// ---- store primitives ------------------------------------------------------------------------

export async function put(ns: Namespace, key: string, value: unknown): Promise<void> {
  const k = keyOf(ns, key);
  const sealed = await encrypt(k, value); // before the transaction: it would auto-commit on await
  const d = await db();
  await req(d.transaction(STORE, "readwrite").objectStore(STORE).put(sealed, k));
}

export async function get<T>(ns: Namespace, key: string, schema: z.ZodType<T>): Promise<T | null> {
  const k = keyOf(ns, key);
  const d = await db();
  const s = (await req(d.transaction(STORE).objectStore(STORE).get(k))) as Sealed | undefined;
  if (!s) return null;
  try {
    return await decrypt(k, s, schema);
  } catch {
    return null; // written under a lost key, or by an older schema
  }
}

const range = (ns: Namespace) => {
  const prefix = ns.join(SEP) + SEP;
  return IDBKeyRange.bound(prefix, prefix + "￿");
};

/** Every value under a namespace prefix that parses with the schema. */
export async function search<T>(ns: Namespace, schema: z.ZodType<T>, opts: { limit?: number } = {}): Promise<{ key: string; value: T }[]> {
  const d = await db();
  const store = d.transaction(STORE).objectStore(STORE);
  const r = range(ns);
  const [keys, vals] = await Promise.all([req(store.getAllKeys(r, opts.limit)), req(store.getAll(r, opts.limit))]);
  const out: { key: string; value: T }[] = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as string;
    try {
      out.push({ key: k.split(SEP).at(-1)!, value: await decrypt(k, vals[i] as Sealed, schema) });
    } catch {
      // skip unreadable items
    }
  }
  return out;
}

/** Existing keys under a namespace, without decrypting anything. */
async function keysUnder(ns: Namespace): Promise<Set<string>> {
  const d = await db();
  const keys = await req(d.transaction(STORE).objectStore(STORE).getAllKeys(range(ns)));
  return new Set(keys.map((k) => (k as string).split(SEP).at(-1)!));
}

/** Delete everything under a namespace prefix. */
export async function deleteNamespace(ns: Namespace): Promise<void> {
  const d = await db();
  await req(d.transaction(STORE, "readwrite").objectStore(STORE).delete(range(ns)));
}

// ---- agent memory ----------------------------------------------------------------------------

export const ArchivedReceipt = ExecutionReceipt.extend({ attestationHash: z.string() });
export type ArchivedReceipt = z.infer<typeof ArchivedReceipt>;

const receiptsNs = (accountId: string) => [accountId, "receipts"] as const;
const metaNs = (accountId: string, strategyId: string) => [accountId, "meta", strategyId] as const;
const Num = z.number();
const Str = z.string();

/** Every archived receipt for this account, newest first. */
export async function archivedReceipts(accountId: string): Promise<ArchivedReceipt[]> {
  const items = await search(receiptsNs(accountId), ArchivedReceipt);
  return items.map((i) => i.value).sort((a, b) => b.at - a.at);
}

/**
 * Forget everything this agent remembers, in both places: the browser's archived receipts and
 * digest, and — via the server — the enclave's short-term checkpoint, so its trade log, counters
 * and self-written notes start empty. Nothing here is recoverable.
 *
 * `deleted` skips the server call: the strategy is already gone, so there is nothing to clear.
 */
export async function forgetStrategy(accountId: string, strategyId: string, opts: { deleted?: boolean; restart?: boolean } = {}): Promise<void> {
  const meta = metaNs(accountId, strategyId);
  const at = Date.now();
  if (!opts.deleted) {
    // The server goes first, so a failed request leaves the archive intact. The cutoff is set
    // before it so a sync running meanwhile can't re-upload the old digest.
    const previous = (await get(meta, "forgetBefore", Num)) ?? 0;
    await put(meta, "forgetBefore", at);
    try {
      // A restart also drops the agent's approvals and server-side receipts, in the same request.
      await (opts.restart ? api.restartStrategy(strategyId) : api.forgetStrategyMemory(strategyId));
    } catch (e) {
      await put(meta, "forgetBefore", previous);
      throw e;
    }
  }
  const mine = (await archivedReceipts(accountId)).filter((r) => r.strategyId === strategyId);
  const d = await db();
  const store = d.transaction(STORE, "readwrite").objectStore(STORE);
  await Promise.all(mine.map((r) => req(store.delete(keyOf(receiptsNs(accountId), r.id)))));
  await deleteNamespace(meta);
  if (!opts.deleted) await put(meta, "forgetBefore", at);
  forgetCutoffs.set(cutoffKey(accountId, strategyId), at);
}

// ---- strategy revisions ----------------------------------------------------------------------
// Every brief and lever set this browser has sealed for an agent. Deliberately outside the meta
// namespace: Forget wipes what the agent remembers, not what the user told it. Only deleting the
// agent removes the history.

const revisionsNs = (accountId: string, strategyId: string) => [accountId, "revisions", strategyId] as const;

export async function recordRevision(accountId: string, strategyId: string, rev: Revision): Promise<void> {
  // Zero-padded so the key order is chronological.
  await put(revisionsNs(accountId, strategyId), String(rev.at).padStart(15, "0"), rev);
  // The Memory card sits on the same page as the strategy form: tell it to re-read.
  if (typeof window !== "undefined") window.dispatchEvent(new Event(REVISIONS_EVENT));
}

export const REVISIONS_EVENT = "shade:revisions";

/** Newest first. */
export async function listRevisions(accountId: string, strategyId: string): Promise<Revision[]> {
  const all = await search(revisionsNs(accountId, strategyId), Revision);
  return all.map((r) => r.value).sort((a, b) => b.at - a.at);
}

export async function deleteRevisions(accountId: string, strategyId: string): Promise<void> {
  await deleteNamespace(revisionsNs(accountId, strategyId));
}

/**
 * The newest Forget cutoff seen this session, per strategy. The cutoff itself lives in IndexedDB, so
 * a caller whose read just failed has no way to reach it — and filtering by nothing would show
 * receipts the user asked to forget. Callers use this instead when their own read throws.
 */
const forgetCutoffs = new Map<string, number>();
const cutoffKey = (accountId: string, strategyId: string) => `${accountId}\u0000${strategyId}`;

/** The last Forget cutoff this session knows about, or 0. Never throws. */
export function knownForgetBefore(accountId: string, strategyId: string): number {
  return forgetCutoffs.get(cutoffKey(accountId, strategyId)) ?? 0;
}

/** The receipts this agent's long-term memory is built from (respecting Forget). */
export async function memoryReceipts(accountId: string, strategyId: string, all?: ArchivedReceipt[]): Promise<ArchivedReceipt[]> {
  const before = (await get(metaNs(accountId, strategyId), "forgetBefore", Num)) ?? 0;
  if (before > knownForgetBefore(accountId, strategyId)) forgetCutoffs.set(cutoffKey(accountId, strategyId), before);
  return (all ?? (await archivedReceipts(accountId))).filter((r) => r.strategyId === strategyId && r.at > before);
}

/** Hash of what the agent would see: the digest minus its timestamp, plus the enclave key it's sealed to. */
const digestHash = (d: MemoryDigest, kid: string) => sha256Hex(canonicalJson({ ...d, asOf: 0, kid }));

let syncing: Promise<void> | null = null;
/** Receipt ids acknowledged this session, so each poll doesn't re-send the whole list. */
const acked = new Set<string>();

/**
 * One sync pass, run after each receipts poll:
 * archive new receipts → acknowledge them → rebuild and upload changed digests.
 * Concurrent callers share the pass in flight.
 */
export function syncMemory(opts: {
  accountId: string;
  fresh: ArchivedReceipt[];
  enclave: { pubKey: Uint8Array; kid: string } | null;
}): Promise<void> {
  syncing ??= run(opts).finally(() => (syncing = null));
  return syncing;
}

async function run({ accountId, fresh, enclave }: Parameters<typeof syncMemory>[0]): Promise<void> {
  const have = await keysUnder(receiptsNs(accountId));
  const added = fresh.filter((r) => !have.has(r.id));
  for (const r of added) await put(receiptsNs(accountId), r.id, r);
  // Acknowledge everything archived that the server still lists, including receipts archived on
  // an earlier pass whose ack failed. The server ignores repeats.
  const toAck = fresh.map((r) => r.id).filter((id) => !acked.has(id));
  for (let i = 0; i < toAck.length; i += 500) {
    const batch = toAck.slice(i, i + 500);
    await api.ackReceipts(batch);
    for (const id of batch) acked.add(id);
  }

  if (!enclave) return; // never seal to an enclave that didn't verify
  const all = await archivedReceipts(accountId);
  const strategies = new Set(all.map((r) => r.strategyId));
  const now = Date.now();
  for (const sid of strategies) {
    const digest = buildDigest(sid, await memoryReceipts(accountId, sid, all), now);
    const hash = digestHash(digest, enclave.kid);
    if ((await get(metaNs(accountId, sid), "uploaded", Str)) === hash) continue;
    try {
      await api.saveStrategyMemory(sid, seal(enclave.pubKey, aad.memory(sid, accountId), digest));
      await put(metaNs(accountId, sid), "uploaded", hash);
    } catch {
      // strategy deleted, or the enclave rotated keys: retried on the next pass
    }
  }
}

// ---- activity log cutoff ---------------------------------------------------------------------
// "Clear" on the activity log hides everything up to now. It is a display cutoff kept in this browser.

export const LOG_CLEARED_EVENT = "shade:log-cleared";
export const logClearedKey = (accountId: string | null, strategyId: string) => `shade:log-cleared:${accountId}:${strategyId}`;

export function readLogCleared(key: string): number {
  try {
    return Number(localStorage.getItem(key)) || 0;
  } catch {
    return 0;
  }
}

/** Hides the log up to now and tells any mounted ActivityLog to re-read. */
export function clearLog(key: string, at = Date.now()): number {
  try {
    localStorage.setItem(key, String(at));
  } catch {
    // Storage blocked: the clear still holds for the mounted view via the event.
  }
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(LOG_CLEARED_EVENT, { detail: { key, at } }));
  return at;
}
