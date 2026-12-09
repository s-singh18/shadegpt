// Building, signing and broadcasting a real NEAR transaction.
//
// Everything else the agent signs is a NEP-413 message, which never touches the chain. Testnet
// execution needs actual transactions, because NEAR Intents is not deployed on testnet.
//
// Borsh is written out by hand rather than pulling in near-api-js / @near-js/transactions. Two
// reasons: the Docker image digest IS the enclave measurement users verify, so every dependency
// enlarges the trusted surface and makes a reproducible build harder; and the secret key stays
// in our own code instead of being handed to a third-party KeyStore. The format is fixed and
// pinned by a test vector in nearTx.test.ts.
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base58 } from "@scure/base";
import { parseNearPublicKey } from "@shade/shared";
import { nearRpc, mayBeInFlight, rpcErrorCode } from "./near";

// ---- borsh ------------------------------------------------------------------------------------

class Writer {
  private parts: Uint8Array[] = [];
  private len = 0;

  bytes(b: Uint8Array): this {
    this.parts.push(b);
    this.len += b.length;
    return this;
  }
  u8(n: number): this {
    return this.bytes(Uint8Array.of(n));
  }
  u32(n: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n, true);
    return this.bytes(b);
  }
  u64(n: bigint): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, n, true);
    return this.bytes(b);
  }
  /** u128, little-endian. NEAR amounts are yoctoNEAR and routinely exceed 2^64. */
  u128(n: bigint): this {
    if (n < 0n) throw new Error("u128 cannot be negative");
    const b = new Uint8Array(16);
    for (let i = 0; i < 16; i++) b[i] = Number((n >> BigInt(8 * i)) & 0xffn);
    return this.bytes(b);
  }
  string(s: string): this {
    const u = new TextEncoder().encode(s);
    return this.u32(u.length).bytes(u);
  }
  /** Vec<u8>: length-prefixed raw bytes. */
  byteVec(b: Uint8Array): this {
    return this.u32(b.length).bytes(b);
  }
  finish(): Uint8Array {
    const out = new Uint8Array(this.len);
    let o = 0;
    for (const p of this.parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
}

// ---- actions ----------------------------------------------------------------------------------

export interface FunctionCallAction {
  kind: "functionCall";
  methodName: string;
  args: unknown;
  /** Gas in gas units (not TGas). */
  gas: bigint;
  /** Attached deposit in yoctoNEAR. */
  deposit: bigint;
}

/**
 * AddKey with FullAccess permission. Used for exactly one thing: the agent adding the user's
 * recovery key to the implicit trading account, signing as that account (signer == receiver).
 */
export interface AddFullAccessKeyAction {
  kind: "addFullAccessKey";
  /** NEAR-format ed25519 key, e.g. "ed25519:…". */
  publicKey: string;
}

/**
 * A plain native-NEAR Transfer. Used for exactly one thing: sweeping the trading account's native
 * balance back to the owner on the user's signed withdrawal request. It is the only action that
 * moves value without calling a contract, which is why it is deliberately not reachable from the
 * trade path — the executor builds function calls only.
 */
export interface TransferAction {
  kind: "transfer";
  /** yoctoNEAR to send to the transaction's receiverId. */
  deposit: bigint;
}

export type Action = FunctionCallAction | AddFullAccessKeyAction | TransferAction;

/** 1 TGas in gas units. */
export const TGAS = 1_000_000_000_000n;
/** One yoctoNEAR: the standard "proof of intent" deposit NEP-141 transfer methods require. */
export const ONE_YOCTO = 1n;

function writeAction(w: Writer, a: Action): void {
  // Action is a borsh enum: CreateAccount 0, DeployContract 1, FunctionCall 2, Transfer 3,
  // Stake 4, AddKey 5, DeleteKey 6, DeleteAccount 7.
  switch (a.kind) {
    case "functionCall":
      w.u8(2)
        .string(a.methodName)
        .byteVec(new TextEncoder().encode(JSON.stringify(a.args)))
        .u64(a.gas)
        .u128(a.deposit);
      return;
    case "transfer":
      // Transfer { deposit: u128 } — variant 3, and the amount is the whole payload.
      w.u8(3).u128(a.deposit);
      return;
    case "addFullAccessKey": {
      const pk = parseNearPublicKey(a.publicKey);
      if (pk.length !== 32) throw new Error("public key must be 32 bytes");
      // AddKey { public_key: KeyType ED25519 (0) + 32 bytes, access_key: { nonce: u64, permission } }.
      // The runtime ignores the nonce given here and sets its own; FullAccess is permission variant 1.
      w.u8(5).u8(0).bytes(pk).u64(0n).u8(1);
      return;
    }
    default:
      throw new Error(`unsupported action: ${(a as { kind: string }).kind}`);
  }
}

export interface TxParams {
  signerId: string;
  receiverId: string;
  /** NEAR-format key, e.g. "ed25519:…". Must be an access key of signerId. */
  publicKey: string;
  nonce: bigint;
  blockHash: Uint8Array;
  actions: Action[];
}

/** Borsh-serialized Transaction. This is what gets hashed and signed. */
export function serializeTransaction(tx: TxParams): Uint8Array {
  const pk = parseNearPublicKey(tx.publicKey);
  if (pk.length !== 32) throw new Error("public key must be 32 bytes");
  if (tx.blockHash.length !== 32) throw new Error("block hash must be 32 bytes");
  if (tx.actions.length === 0) throw new Error("transaction needs at least one action");
  const w = new Writer();
  w.string(tx.signerId)
    .u8(0) // KeyType::ED25519
    .bytes(pk)
    .u64(tx.nonce)
    .string(tx.receiverId)
    .bytes(tx.blockHash)
    .u32(tx.actions.length);
  for (const a of tx.actions) writeAction(w, a);
  return w.finish();
}

/** Borsh-serialized SignedTransaction, ready for broadcast. */
export function signTransaction(tx: TxParams, secretKey: Uint8Array): { signed: Uint8Array; hash: Uint8Array } {
  const body = serializeTransaction(tx);
  const hash = sha256(body);
  const signature = ed25519.sign(hash, secretKey);
  const w = new Writer().bytes(body).u8(0).bytes(signature); // KeyType::ED25519
  return { signed: w.finish(), hash };
}

// ---- rpc --------------------------------------------------------------------------------------

interface AccessKeyView {
  nonce: number;
  permission: unknown;
}

/** The access key's current nonce. Throws if the key is not on the account. */
export async function accessKeyNonce(rpcUrl: string, accountId: string, publicKey: string): Promise<bigint> {
  const r = await nearRpc<AccessKeyView>(rpcUrl, "query", {
    request_type: "view_access_key",
    finality: "final",
    account_id: accountId,
    public_key: publicKey,
  });
  // Nonces are u64 on chain but JSON numbers here; they stay well inside Number.MAX_SAFE_INTEGER.
  return BigInt(r.nonce);
}

export async function latestBlockHash(rpcUrl: string): Promise<Uint8Array> {
  const r = await nearRpc<{ header: { hash: string } }>(rpcUrl, "block", { finality: "final" });
  return base58.decode(r.header.hash);
}

export interface BroadcastResult {
  txHash: string;
  /** null when the transaction succeeded. */
  failure: string | null;
  /** Values returned by each receipt, for reading swap output amounts. */
  successValue: string | null;
  /**
   * The RPC timed out and polling never saw an outcome: the transaction may still land. Never
   * resend it blindly (same nonce, so a resend is at best rejected, at worst a second trade).
   */
  pending: boolean;
}

interface TxStatus {
  transaction: { hash: string };
  status: { SuccessValue?: string; Failure?: unknown };
  receipts_outcome?: { outcome: { status: { Failure?: unknown } } }[];
}

/** How the RPC waits: until the transaction and all its receipts executed (not yet final). */
const WAIT_UNTIL = "EXECUTED_OPTIMISTIC";
/** Status polls after a TIMEOUT_ERROR, and the pause between them. */
const POLLS = 3;
const POLL_MS = 3000;
const RPC_WAIT_MS = 30_000;

/**
 * Broadcast with `send_tx` and wait for the outcome (`broadcast_tx_commit` is deprecated). When
 * the send fails in a way that doesn't prove the node rejected it, the transaction may still be
 * in flight, so poll its status by hash instead of resending or calling it failed. Reads the receipts too: a NEP-141 ft_transfer_call whose inner swap fails still
 * reports SuccessValue at the top level (the tokens are refunded), so only checking the outer
 * status would report a silent no-op as a successful trade.
 */
export async function broadcast(
  rpcUrl: string,
  signed: { signed: Uint8Array; hash: Uint8Array },
  signerId: string,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<BroadcastResult> {
  const txHash = base58.encode(signed.hash);
  let r: TxStatus | null = null;
  try {
    r = await nearRpc<TxStatus>(rpcUrl, "send_tx", { signed_tx_base64: Buffer.from(signed.signed).toString("base64"), wait_until: WAIT_UNTIL }, RPC_WAIT_MS);
  } catch (e) {
    if (!mayBeInFlight(e)) throw e;
    for (let i = 0; i < POLLS && !r; i++) {
      await sleep(POLL_MS);
      try {
        r = await nearRpc<TxStatus>(rpcUrl, "tx", { tx_hash: txHash, sender_account_id: signerId, wait_until: WAIT_UNTIL }, RPC_WAIT_MS);
      } catch (pe) {
        // UNKNOWN_TRANSACTION just means it hasn't been indexed yet: keep polling.
        if (!mayBeInFlight(pe) && rpcErrorCode(pe) !== "UNKNOWN_TRANSACTION") throw pe;
      }
    }
    if (!r) return { txHash, failure: null, successValue: null, pending: true };
  }
  if (r.status?.Failure) return { txHash, failure: describeFailure(r.status.Failure), successValue: null, pending: false };
  for (const o of r.receipts_outcome ?? []) {
    if (o.outcome?.status?.Failure) return { txHash, failure: describeFailure(o.outcome.status.Failure), successValue: null, pending: false };
  }
  return { txHash, failure: null, successValue: r.status?.SuccessValue ?? null, pending: false };
}

// ---- per-account signing ----------------------------------------------------------------------

/**
 * Serializes signing per account and remembers the last nonce it broadcast.
 *
 * Every transaction from one access key needs a strictly larger nonce. `accessKeyNonce` reads at
 * `finality: "final"`, which trails a just-broadcast transaction by a block or two, so two
 * transactions from the same key in quick succession (two approvals in one tick, or a swap and
 * the recovery-key AddKey) would both read the old nonce and the second would be rejected. Taking
 * max(last broadcast, chain) + 1 under a per-account lock removes that race. The executor and the
 * activator share one instance.
 */
export class TxSigner {
  private readonly lastNonce = new Map<string, bigint>();
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly rpcUrl: string) {}

  /**
   * Run `fn` holding the lock for `signerId`, with the next nonce for `publicKey`. `fn` reports
   * whether it broadcast; only then is the nonce recorded as used (a dry run consumes nothing).
   * Rejects with NearRpcError code UNKNOWN_ACCESS_KEY / UNKNOWN_ACCOUNT when the key is not on
   * the account.
   */
  async withNonce<T>(signerId: string, publicKey: string, fn: (nonce: bigint, blockHash: Uint8Array) => Promise<{ value: T; broadcast: boolean }>): Promise<T> {
    const prev = this.locks.get(signerId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const chained = prev.then(() => mine);
    this.locks.set(signerId, chained);
    await prev.catch(() => {});
    try {
      const k = `${signerId}:${publicKey}`;
      const [chainNonce, blockHash] = await Promise.all([accessKeyNonce(this.rpcUrl, signerId, publicKey), latestBlockHash(this.rpcUrl)]);
      const local = this.lastNonce.get(k) ?? 0n;
      const nonce = (chainNonce > local ? chainNonce : local) + 1n;
      const { value, broadcast: sent } = await fn(nonce, blockHash);
      if (sent) this.lastNonce.set(k, nonce);
      return value;
    } finally {
      release();
      if (this.locks.get(signerId) === chained) this.locks.delete(signerId);
    }
  }
}

/** A short, log-safe description of a NEAR failure. Contract panics carry no user data. */
export function describeFailure(f: unknown): string {
  const s = JSON.stringify(f);
  const panic = s.match(/"([^"]*(?:panicked|Smart contract panicked)[^"]*)"/i);
  return (panic?.[1] ?? s).slice(0, 300);
}
