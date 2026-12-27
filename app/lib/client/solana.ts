// The browser's side of Solana: which cluster, its RPC, the vault program, and sending a
// transaction the connected wallet signs. Every chain read here goes straight to the RPC, not to
// our own API, so the account drawer reflects the chain rather than our records.
import {
  type Address,
  type Instruction,
  type Transaction,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import {
  type Amounts,
  ASSETS,
  type Asset,
  defaultVaultProgramId,
  type SolanaCluster,
  ataAddress,
  decodeVault,
  solanaAssets,
  vaultAddress,
  type VaultState,
  zeroAmounts,
} from "@shade/shared";
import { resolveSolanaCluster, resolveSolanaRpcUrl } from "../solanaEndpoint";
import type { Wallet } from "./wallet";

export const SOLANA_CLUSTER: SolanaCluster = resolveSolanaCluster(process.env.NEXT_PUBLIC_SOLANA_CLUSTER);
/** The RPC every browser read and send goes to. next.config.ts allows exactly its origin in the CSP. */
export const SOLANA_RPC_URL = resolveSolanaRpcUrl(process.env.NEXT_PUBLIC_SOLANA_RPC_URL, SOLANA_CLUSTER);

/** The vault program on this cluster (NEXT_PUBLIC_VAULT_PROGRAM_ID, else the deployed default), or null where none is deployed (mainnet today). */
export const VAULT_PROGRAM_ID: string | null = process.env.NEXT_PUBLIC_VAULT_PROGRAM_ID || defaultVaultProgramId(SOLANA_CLUSTER);

/** The mints this deployment uses. USDC can be overridden on localnet only. */
export const SPL = solanaAssets(SOLANA_CLUSTER, process.env.NEXT_PUBLIC_SOLANA_USDC_MINT || null);
/** Assets with a mint here, in registry order. */
export const SOLANA_ASSET_LIST: Asset[] = ASSETS.filter((a) => SPL[a].mint !== null);

/** The asset the account screens always show. */
export const PRIMARY_ASSET: Asset = "SOL";

/**
 * The balances worth showing: SOL always, any other asset this cluster has a mint for only while
 * it is held. Assets with no Solana mint (NEAR, from a mock ledger) are never shown. Only for
 * display: deposits, withdrawals and delegate caps still cover every asset in SOLANA_ASSET_LIST.
 */
export function shownAssets(amounts: Partial<Amounts>): Asset[] {
  return SOLANA_ASSET_LIST.filter((a) => a === PRIMARY_ASSET || (amounts[a] ?? 0) > 0);
}

/** Wallet Standard chain id for the cluster. */
export const WALLET_CHAIN = `solana:${SOLANA_CLUSTER === "mainnet-beta" ? "mainnet" : SOLANA_CLUSTER}` as const;

export const rpc = createSolanaRpc(SOLANA_RPC_URL);

export function explorerUrl(kind: "tx" | "address", id: string): string {
  const q = SOLANA_CLUSTER === "mainnet-beta" ? "" : SOLANA_CLUSTER === "localnet" ? `?cluster=custom&customUrl=${encodeURIComponent(SOLANA_RPC_URL)}` : `?cluster=${SOLANA_CLUSTER}`;
  return `https://explorer.solana.com/${kind}/${id}${q}`;
}

// ---- reads ------------------------------------------------------------------------------------

/** Base-unit balance of a token account; 0 when the account doesn't exist yet. Other errors throw. */
async function tokenBalance(account: Address): Promise<bigint> {
  const info = await rpc.getAccountInfo(account, { encoding: "base64", commitment: "confirmed" }).send();
  if (!info.value) return 0n;
  // SPL token account: amount is the u64 at offset 64.
  const data = Uint8Array.from(atob(info.value.data[0]), (c) => c.charCodeAt(0));
  return new DataView(data.buffer).getBigUint64(64, true);
}

function human(asset: Asset, base: bigint): number {
  return Number(base) / 10 ** SPL[asset].decimals;
}

/** Base units for a human amount of `asset`, rounded down so a Max never asks for more than exists. */
export function toBase(asset: Asset, amount: number): bigint {
  if (!Number.isFinite(amount) || amount < 0) throw new Error("amount must be a non-negative number");
  const d = SPL[asset].decimals;
  const [w = "0", f = ""] = amount.toFixed(Math.min(d, 12)).split(".");
  return BigInt(w + (f + "0".repeat(d)).slice(0, d));
}

export interface WalletHoldings {
  /** Human units. SOL is the native balance (lamports), not wSOL. */
  amounts: Amounts;
  lamports: bigint;
}

/** What the connected wallet itself holds: native SOL, and each SPL asset's associated account. */
export async function readWalletHoldings(owner: string): Promise<WalletHoldings> {
  const amounts = zeroAmounts();
  const { value: lamports } = await rpc.getBalance(address(owner), { commitment: "confirmed" }).send();
  amounts.SOL = Number(lamports) / 1e9;
  for (const a of SOLANA_ASSET_LIST) {
    if (a === "SOL") continue;
    amounts[a] = human(a, await tokenBalance(await ataAddress(owner, SPL[a].mint!)));
  }
  return { amounts, lamports };
}

/** Native SOL balance (lamports) of any address. Used to size a delegate fee top-up. */
export async function lamportsOf(account: string): Promise<bigint> {
  const { value } = await rpc.getBalance(address(account), { commitment: "confirmed" }).send();
  return BigInt(value);
}

export interface VaultView {
  address: string;
  /** null until the owner creates it. */
  state: VaultState | null;
  /** Human units held in the vault's own token accounts (SOL as wSOL). */
  amounts: Amounts;
  /** Base units, for an exact Max withdrawal. */
  base: Record<Asset, bigint>;
}

export async function readVault(owner: string): Promise<VaultView> {
  if (!VAULT_PROGRAM_ID) throw new Error(`The vault program isn't deployed on ${SOLANA_CLUSTER} yet.`);
  const vault = await vaultAddress(VAULT_PROGRAM_ID, owner);
  const info = await rpc.getAccountInfo(vault, { encoding: "base64", commitment: "confirmed" }).send();
  const amounts = zeroAmounts();
  const base = { USDC: 0n, NEAR: 0n, ETH: 0n, SOL: 0n } as Record<Asset, bigint>;
  if (!info.value) return { address: vault, state: null, amounts, base };
  const state = decodeVault(Uint8Array.from(atob(info.value.data[0]), (c) => c.charCodeAt(0)));
  for (const a of SOLANA_ASSET_LIST) {
    base[a] = await tokenBalance(await ataAddress(vault, SPL[a].mint!));
    amounts[a] = human(a, base[a]);
  }
  return { address: vault, state, amounts, base };
}

// ---- writes -----------------------------------------------------------------------------------

/** Compile `ixs` with the wallet as fee payer, have it sign and send, and wait for confirmation. */
export async function sendInstructions(wallet: Wallet, ixs: Instruction[]): Promise<string> {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(wallet.accountId), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const signature = await wallet.sendTransaction(compileTransaction(message));
  await confirm(signature, blockhash.lastValidBlockHeight);
  return signature;
}

/**
 * Have the wallet sign `ixs` (without sending), run `between` (e.g. post a fresh price), then send
 * and confirm. Needs `wallet.signTransaction`. Mind the blockhash: `between` must take well under a
 * minute.
 */
export async function signThenSend(wallet: Wallet, ixs: Instruction[], between: () => Promise<unknown>): Promise<string> {
  if (!wallet.signTransaction) throw new Error(`${wallet.name} can't sign without sending.`);
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(wallet.accountId), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const signed = await wallet.signTransaction(compileTransaction(message));
  await between();
  const signature = await sendSigned(signed);
  await confirm(signature, blockhash.lastValidBlockHeight);
  return signature;
}

/** Send an already-signed transaction through our RPC. Used when the wallet only signs. */
export async function sendSigned(tx: Transaction): Promise<string> {
  return rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }).send();
}

async function confirm(signature: string, lastValidBlockHeight: bigint): Promise<void> {
  for (;;) {
    const { value } = await rpc.getSignatureStatuses([signature as Parameters<typeof rpc.getSignatureStatuses>[0][number]]).send();
    const s = value[0];
    if (s?.err) throw new Error(`Transaction failed on chain: ${JSON.stringify(s.err, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return;
    const height = await rpc.getBlockHeight({ commitment: "confirmed" }).send();
    if (height > lastValidBlockHeight) throw new Error("The transaction expired before it landed. Nothing was spent; try again.");
    await new Promise((r) => setTimeout(r, 800));
  }
}
