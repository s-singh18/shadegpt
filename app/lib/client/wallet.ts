// Wallet access behind one small interface. The app is Solana only since 2026-12-23; the NEAR
// Wallet Selector was removed (the agent keeps a deprecated NEAR backend behind CHAIN=near, and
// NEAR can come back here later through this same interface).
//   - Solana Wallet Standard (solanaWallet.ts): Phantom, Solflare, Backpack and any other wallet
//     that registers itself on the page, chosen in WalletPicker.
//   - Dev wallet (NEXT_PUBLIC_DEV_WALLET=1 only): a local ed25519 key, listed in the picker next to
//     the real wallets, so the whole flow also runs without an extension. Never enable it in production.
import type { Transaction } from "@solana/kit";
import type { Chain } from "@shade/shared";
import { connectSolana, restoreSolana } from "./solanaWallet";

export interface SignedMsg {
  accountId: string;
  publicKey: string;
  signature: string;
}

export interface Wallet {
  chain: Chain;
  kind: "standard" | "dev";
  /** The wallet's name, e.g. "Phantom". */
  name: string;
  /** The base58 address. */
  accountId: string;
  /**
   * Proves the account approves `message`: a signed text (packages/shared/src/solanaSign.ts). The
   * server and the enclave check it with verifyWalletSignature.
   */
  signMessage(p: { message: string; recipient: string; nonce: Uint8Array }): Promise<SignedMsg>;
  /**
   * Sign a compiled transaction whose fee payer is this account, and send it. Resolves with its
   * base58 signature once sent (sendInstructions in solana.ts waits for confirmation).
   */
  sendTransaction(tx: Transaction): Promise<string>;
  /**
   * Sign without sending, when the wallet can (`solana:signTransaction`). The private swap signs
   * first, then posts a fresh Pyth price, then sends, so a slow approval can't age the price.
   */
  signTransaction?(tx: Transaction): Promise<Transaction>;
  signOut(): Promise<void>;
}

/** The chain this deployment trades on. */
export const CHAIN: Chain = "solana";

/** Opens the wallet picker; resolves once the user connects. */
export async function connectWallet(): Promise<Wallet> {
  return connectSolana();
}

/** The already-connected wallet after a reload, if any, without prompting. */
export async function restoreWallet(): Promise<Wallet | null> {
  return restoreSolana();
}
