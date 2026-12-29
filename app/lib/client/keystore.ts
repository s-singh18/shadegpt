// The user's receipt key: an X25519 key pair made in this browser. Receipts, approvals, snapshots
// and the user's own copy of each strategy are sealed to it, so only this browser can read them.
// The secret is stored in IndexedDB encrypted under a NON-EXTRACTABLE AES-GCM key: script on this
// origin can use it, but nothing can export it. One key per NEAR account.
// Limitation: another device or a cleared browser can't read old receipts.
import { type SealedEnvelope, generateX25519, open, toB64, x25519PublicKey } from "@shade/shared";
import type { z } from "zod";

const DB_NAME = "shade-keys";
const STORE = "keys";
const WRAP_KEY_ID = "wrap-key-v1";

interface WrappedSecret {
  iv: Uint8Array;
  ct: Uint8Array;
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(t: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

let dbP: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  dbP ??= new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined" || !globalThis.crypto?.subtle) {
      reject(new Error("This browser can't store keys (needs IndexedDB and Web Crypto over HTTPS)."));
      return;
    }
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  dbP.catch(() => (dbP = null));
  return dbP;
}

async function getOrCreate<T>(id: string, make: () => Promise<T>): Promise<T> {
  const d = await db();
  const existing = (await req(d.transaction(STORE).objectStore(STORE).get(id))) as T | undefined;
  if (existing) return existing;
  const fresh = await make();
  const t = d.transaction(STORE, "readwrite");
  const store = t.objectStore(STORE);
  const raced = (await req(store.get(id))) as T | undefined; // another tab may have won
  if (!raced) store.add(fresh, id);
  await done(t);
  return raced ?? fresh;
}

/** This origin's non-extractable AES-GCM key. Also encrypts local agent memory at rest. */
export const wrapKey = () => getOrCreate<CryptoKey>(WRAP_KEY_ID, () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]));

export interface ReceiptKey {
  publicKeyB64: string;
  open<T>(env: SealedEnvelope, aad: string, schema: z.ZodType<T>): T;
}

const cache = new Map<string, Promise<ReceiptKey>>();

export function receiptKey(accountId: string): Promise<ReceiptKey> {
  let p = cache.get(accountId);
  if (!p) {
    p = (async () => {
      const id = `receipt-x25519:${accountId}`;
      const k = await wrapKey();
      const wrapped = await getOrCreate<WrappedSecret>(id, async () => {
        const { secretKey } = generateX25519();
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id) }, k, secretKey as BufferSource));
        secretKey.fill(0);
        return { iv, ct };
      });
      const secret = new Uint8Array(
        await crypto.subtle.decrypt({ name: "AES-GCM", iv: wrapped.iv as BufferSource, additionalData: new TextEncoder().encode(id) }, k, wrapped.ct as BufferSource),
      );
      return {
        publicKeyB64: toB64(x25519PublicKey(secret)),
        open: (env, aad, schema) => open(secret, env, aad, schema),
      };
    })();
    p.catch(() => cache.delete(accountId));
    cache.set(accountId, p);
  }
  return p;
}

// ---- ledger keys (shade_pool private balance) ----------------------------------------------------
// Derived from a wallet signature (shadePool.ts), kept here so a reload doesn't ask for it again.
// Wrapped like the receipt key, and deleted on disconnect or when the session has ended.

const LEDGER_PREFIX = "ledger-x25519:";

export async function saveLedgerSecret(accountId: string, secret: Uint8Array): Promise<void> {
  const id = LEDGER_PREFIX + accountId;
  const k = await wrapKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id) }, k, secret as BufferSource));
  const t = (await db()).transaction(STORE, "readwrite");
  t.objectStore(STORE).put({ iv, ct } satisfies WrappedSecret, id);
  await done(t);
}

export async function loadLedgerSecret(accountId: string): Promise<Uint8Array | null> {
  const id = LEDGER_PREFIX + accountId;
  const wrapped = (await req((await db()).transaction(STORE).objectStore(STORE).get(id))) as WrappedSecret | undefined;
  if (!wrapped) return null;
  const k = await wrapKey();
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: wrapped.iv as BufferSource, additionalData: new TextEncoder().encode(id) }, k, wrapped.ct as BufferSource),
  );
}

/** Every account's: a disconnect or an ended session leaves none behind. */
export async function deleteLedgerSecrets(): Promise<void> {
  const t = (await db()).transaction(STORE, "readwrite");
  t.objectStore(STORE).delete(IDBKeyRange.bound(LEDGER_PREFIX, `${LEDGER_PREFIX}\uffff`));
  await done(t);
}
