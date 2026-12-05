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
import { nearRpc } from "./near";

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

export type Action = FunctionCallAction;

/** 1 TGas in gas units. */
export const TGAS = 1_000_000_000_000n;
/** One yoctoNEAR: the standard "proof of intent" deposit NEP-141 transfer methods require. */
export const ONE_YOCTO = 1n;

function writeAction(w: Writer, a: Action): void {
  // Action is a borsh enum; FunctionCall is variant 2.
  if (a.kind !== "functionCall") throw new Error(`unsupported action: ${(a as Action).kind}`);
  w.u8(2)
    .string(a.methodName)
    .byteVec(new TextEncoder().encode(JSON.stringify(a.args)))
    .u64(a.gas)
    .u128(a.deposit);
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
}

interface TxStatus {
  transaction: { hash: string };
  status: { SuccessValue?: string; Failure?: unknown };
  receipts_outcome?: { outcome: { status: { Failure?: unknown } } }[];
}

/**
 * Broadcast and wait for the outcome. Reads the receipts too: a NEP-141 ft_transfer_call whose
 * inner swap fails still reports SuccessValue at the top level (the tokens are refunded), so
 * only checking the outer status would report a silent no-op as a successful trade.
 */
export async function broadcast(rpcUrl: string, signed: Uint8Array): Promise<BroadcastResult> {
  const r = await nearRpc<TxStatus>(rpcUrl, "broadcast_tx_commit", [Buffer.from(signed).toString("base64")]);
  const txHash = r.transaction?.hash ?? "";
  if (r.status?.Failure) return { txHash, failure: describeFailure(r.status.Failure), successValue: null };
  for (const o of r.receipts_outcome ?? []) {
    if (o.outcome?.status?.Failure) return { txHash, failure: describeFailure(o.outcome.status.Failure), successValue: null };
  }
  return { txHash, failure: null, successValue: r.status?.SuccessValue ?? null };
}

/** A short, log-safe description of a NEAR failure. Contract panics carry no user data. */
export function describeFailure(f: unknown): string {
  const s = JSON.stringify(f);
  const panic = s.match(/"([^"]*(?:panicked|Smart contract panicked)[^"]*)"/i);
  return (panic?.[1] ?? s).slice(0, 300);
}
