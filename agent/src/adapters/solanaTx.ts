// What the on-chain LP venues (orca.ts, meteora.ts) share: sending or simulating a set of
// instructions behind EXECUTION_ENABLED, the signer to build with, SPL balances, and signature
// status. No venue SDK is imported here.
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import {
  type Address,
  type Instruction,
  type Rpc,
  type SolanaRpcApi,
  type TransactionSigner,
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromPrivateKeyBytes,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import type { LpPool } from "@shade/shared";
import type { LpBalances, LpSignatureStatus, LpSigner, LpTxResult } from "./lpVenue";

export const NATIVE_MINT = "So11111111111111111111111111111111111111112";

export interface ChainVenueConfig {
  rpcUrl: string;
  executionEnabled: boolean;
  /** Execution off only: read and simulate as this funded address (noop signer, sigVerify off). */
  simulateAs: string | null;
  /** Priority fee, micro-lamports per compute unit. */
  priorityFeeMicroLamports: number;
}

export type SolanaRpc = Rpc<SolanaRpcApi>;

export const bigintSafe = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x));
export const toRaw = (amount: number, decimals: number) => BigInt(Math.max(0, Math.floor(amount * 10 ** decimals)));
export const fromRaw = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals;

/** Whose balances and positions to read: the simulate-as address in a dry run that names one. */
export function readOwner(cfg: ChainVenueConfig, owner: string): Address {
  return address(!cfg.executionEnabled && cfg.simulateAs ? cfg.simulateAs : owner);
}

/** The signer instructions are built for: the real key when live, a noop signer when simulating. */
export async function signerFor(cfg: ChainVenueConfig, s: LpSigner): Promise<TransactionSigner> {
  if (!cfg.executionEnabled) return createNoopSigner(readOwner(cfg, s.publicKey));
  const k = await createKeyPairSignerFromPrivateKeyBytes(s.secretKey);
  if (k.address !== s.publicKey) throw new Error("LP signer key does not match its address");
  return k;
}

/** Token A and B outside any position, plus native SOL (which counts as A or B in a SOL pool). */
export async function splBalances(rpc: SolanaRpc, owner: Address, pool: LpPool): Promise<LpBalances> {
  const sol = fromRaw((await rpc.getBalance(owner, { commitment: "confirmed" }).send()).value, 9);
  const tokenOf = async (mint: string, decimals: number) => {
    const r = await rpc.getTokenAccountsByOwner(owner, { mint: address(mint) }, { encoding: "jsonParsed", commitment: "confirmed" }).send();
    let raw = 0n;
    for (const acc of r.value) {
      const info = (acc.account.data as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info;
      raw += BigInt(info.tokenAmount.amount);
    }
    return fromRaw(raw, decimals);
  };
  const a = (await tokenOf(pool.mintA, pool.decimalsA)) + (pool.mintA === NATIVE_MINT ? sol : 0);
  const b = (await tokenOf(pool.mintB, pool.decimalsB)) + (pool.mintB === NATIVE_MINT ? sol : 0);
  return { a, b, sol };
}

export async function signatureStatus(rpc: SolanaRpc, signature: string): Promise<LpSignatureStatus> {
  const { value } = await rpc.getSignatureStatuses([signature as Parameters<typeof rpc.getSignatureStatuses>[0][number]]).send();
  const s = value[0];
  if (!s) return "unknown";
  if (s.err) return "failed";
  return s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? "confirmed" : "pending";
}

/** Add the compute budget, then simulate (execution off) or sign, send and wait up to ~30 s. */
export async function sendInstructions(rpc: SolanaRpc, cfg: ChainVenueConfig, signer: TransactionSigner, ixs: Instruction[], units: number): Promise<LpTxResult> {
  const budget = [
    getSetComputeUnitLimitInstruction({ units }),
    getSetComputeUnitPriceInstruction({ microLamports: BigInt(cfg.priorityFeeMicroLamports) }),
  ];
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions([...budget, ...ixs], m),
  );
  if (!cfg.executionEnabled) {
    // The noop signer adds no signature; the SDK's own keypairs (position account or mint, temporary wSOL) do.
    const tx = await partiallySignTransactionMessageWithSigners(message);
    const { value } = await rpc
      .simulateTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" })
      .send();
    if (value.err) return { status: "failed", signatures: [], settled: false, note: `Simulation failed: ${bigintSafe(value.err).slice(0, 160)}` };
    return { status: "simulated", signatures: [], settled: false, note: `EXECUTION_ENABLED=0: simulated, not sent (${value.unitsConsumed ?? "?"} CU).` };
  }
  const tx = await signTransactionMessageWithSigners(message);
  const signature = getSignatureFromTransaction(tx);
  await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }).send();
  for (let i = 0; i < 30; i++) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const st = value[0];
    if (st?.err) return { status: "failed", signatures: [signature], settled: false, note: `Failed on chain: ${bigintSafe(st.err).slice(0, 160)}` };
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") return { status: "submitted", signatures: [signature], settled: true, note: null };
    await new Promise((r) => setTimeout(r, 1000));
  }
  // Past ~30 s it may still land: submitted, not failed, and the next ticks wait for it.
  return { status: "submitted", signatures: [signature], settled: false, note: "Sent; not yet confirmed." };
}

export function failed(e: unknown): LpTxResult {
  return { status: "failed", signatures: [], settled: false, note: (e as Error).message.slice(0, 200) };
}
