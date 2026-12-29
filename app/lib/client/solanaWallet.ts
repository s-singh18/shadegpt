// Solana wallets, through Wallet Standard (Phantom, Solflare, Backpack and others register
// themselves on the page). Lighter than the React wallet-adapter: we need `standard:connect`,
// `solana:signMessage` for sign-in and approvals, and `solana:signAndSendTransaction` or
// `solana:signTransaction` for the vault (create, deposit, withdraw, delegate).
//
//   - Wallet Standard: the real thing. When several wallets are installed, WalletPicker asks.
//   - Dev wallet (NEXT_PUBLIC_DEV_WALLET=1 only): a local ed25519 key, offered in WalletPicker next to
//     the real wallets, so the whole flow also runs without an extension. Never enable it in production.
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { type SignatureBytes, type Transaction, getBase58Decoder, getTransactionDecoder, getTransactionEncoder } from "@solana/kit";
import {
  type SolanaSignAndSendTransactionFeature,
  type SolanaSignMessageFeature,
  type SolanaSignTransactionFeature,
  SolanaSignAndSendTransaction,
  SolanaSignMessage,
  SolanaSignTransaction,
} from "@solana/wallet-standard-features";
import { getWallets } from "@wallet-standard/app";
import { type StandardConnectFeature, type StandardDisconnectFeature, StandardConnect, StandardDisconnect } from "@wallet-standard/features";
import { signSolanaMessage, solanaAddress, solanaSignText, toB64 } from "@shade/shared";
import { SOLANA_CLUSTER, WALLET_CHAIN, sendSigned } from "./solana";
import type { Wallet } from "./wallet";
import { chooseWallet } from "./walletPicker";

// ---- dev wallet --------------------------------------------------------------------------------

export const DEV_WALLET = process.env.NEXT_PUBLIC_DEV_WALLET === "1";
export const DEV_WALLET_NAME = "Dev wallet";
const DEV_KEY = "shade-dev-wallet-solana";

export function solanaDevWallet(): Wallet {
  let stored = localStorage.getItem(DEV_KEY);
  if (!stored) {
    stored = bytesToHex(ed25519.utils.randomSecretKey());
    localStorage.setItem(DEV_KEY, stored);
  }
  const secret = hexToBytes(stored);
  const addr = solanaAddress(ed25519.getPublicKey(secret));
  const signDev = (tx: Transaction): Transaction => ({ ...tx, signatures: { ...tx.signatures, [addr]: ed25519.sign(tx.messageBytes as unknown as Uint8Array, secret) as SignatureBytes } });
  return {
    chain: "solana",
    kind: "dev",
    name: DEV_WALLET_NAME,
    accountId: addr,
    async signMessage({ message, recipient, nonce }) {
      return { accountId: addr, publicKey: addr, signature: signSolanaMessage({ message, recipient, nonce, address: addr }, secret) };
    },
    async sendTransaction(tx) {
      return sendSigned(signDev(tx));
    },
    async signTransaction(tx) {
      return signDev(tx);
    },
    // Keeps the key: it is the only copy, and the account may hold devnet funds. Switching to another
    // wallet and back gives the same account.
    async signOut() {
      localStorage.removeItem(LAST_WALLET);
    },
  };
}

// ---- Wallet Standard ---------------------------------------------------------------------------

export type StdWallet = ReturnType<ReturnType<typeof getWallets>["get"]>[number];
type StdAccount = StdWallet["accounts"][number];

/** localStorage: the name of the wallet to restore after a reload. */
export const LAST_WALLET = "shade-solana-wallet";

/** Every installed wallet that can connect, sign messages and sign transactions on Solana. */
export function solanaWallets(): StdWallet[] {
  return getWallets()
    .get()
    .filter(
      (w) =>
        StandardConnect in w.features &&
        SolanaSignMessage in w.features &&
        (SolanaSignAndSendTransaction in w.features || SolanaSignTransaction in w.features) &&
        w.chains.some((c) => c.startsWith("solana:")),
    );
}

/** Calls `onChange` whenever a wallet registers or unregisters (extensions load after the page). */
export function onWalletsChanged(onChange: () => void): () => void {
  const w = getWallets();
  const off1 = w.on("register", onChange);
  const off2 = w.on("unregister", onChange);
  return () => {
    off1();
    off2();
  };
}

const enc = getTransactionEncoder();
const dec = getTransactionDecoder();
const b58 = getBase58Decoder();

function wrap(w: StdWallet, account: StdAccount): Wallet {
  const addr = account.address;
  const sign = (w.features as SolanaSignMessageFeature)[SolanaSignMessage].signMessage;
  const signAndSend = (w.features as Partial<SolanaSignAndSendTransactionFeature>)[SolanaSignAndSendTransaction];
  const signOnly = (w.features as Partial<SolanaSignTransactionFeature>)[SolanaSignTransaction];
  return {
    chain: "solana",
    kind: "standard",
    name: w.name,
    accountId: addr,
    async signMessage({ message, recipient, nonce }) {
      const text = solanaSignText({ message, recipient, nonce, address: addr });
      const [out] = await sign({ account, message: utf8ToBytes(text) });
      if (!out) throw new Error("The wallet didn't return a signature.");
      return { accountId: addr, publicKey: addr, signature: toB64(out.signature) };
    },
    async sendTransaction(tx) {
      const transaction = enc.encode(tx) as Uint8Array;
      // On localnet the wallet's own RPC is almost never this validator, so only ask it to sign and
      // send through ours. Elsewhere let the wallet send, which is what wallets prefer.
      if (signAndSend && (SOLANA_CLUSTER !== "localnet" || !signOnly)) {
        const [out] = await signAndSend.signAndSendTransaction({ account, chain: WALLET_CHAIN, transaction });
        if (!out) throw new Error("The wallet didn't return a signature.");
        return b58.decode(out.signature);
      }
      if (!signOnly) throw new Error(`${w.name} can't sign Solana transactions.`);
      const [out] = await signOnly.signTransaction({ account, chain: WALLET_CHAIN, transaction });
      if (!out) throw new Error("The wallet didn't return a signed transaction.");
      return sendSigned(dec.decode(out.signedTransaction));
    },
    ...(signOnly && {
      async signTransaction(tx: Transaction) {
        const [out] = await signOnly.signTransaction({ account, chain: WALLET_CHAIN, transaction: enc.encode(tx) as Uint8Array });
        if (!out) throw new Error("The wallet didn't return a signed transaction.");
        return dec.decode(out.signedTransaction) as Transaction;
      },
    }),
    async signOut() {
      localStorage.removeItem(LAST_WALLET);
      const disconnect = (w.features as Partial<StandardDisconnectFeature>)[StandardDisconnect];
      await disconnect?.disconnect();
    },
  };
}

async function connectTo(w: StdWallet, silent: boolean): Promise<Wallet | null> {
  const { accounts } = await (w.features as StandardConnectFeature)[StandardConnect].connect(silent ? { silent: true } : undefined);
  const account = accounts.find((a) => a.chains.some((c) => c.startsWith("solana:"))) ?? accounts[0];
  if (!account) {
    if (silent) return null;
    throw new Error("The wallet didn't share an account.");
  }
  localStorage.setItem(LAST_WALLET, w.name);
  return wrap(w, account);
}

/**
 * Asks the user to pick a wallet (WalletPicker), then to connect it. Always shows the picker, even
 * with one wallet installed, so the user sees which wallet is about to open and can cancel.
 */
export async function connectSolana(): Promise<Wallet> {
  const w = await chooseWallet();
  if (w === "dev") {
    localStorage.setItem(LAST_WALLET, DEV_WALLET_NAME);
    return solanaDevWallet();
  }
  return (await connectTo(w, false))!;
}

/** The already-authorized account after a reload, without prompting; null if there is none. */
export async function restoreSolana(): Promise<Wallet | null> {
  const last = localStorage.getItem(LAST_WALLET);
  // No name but a dev key: a dev sign-in from before the picker listed the dev wallet.
  if (DEV_WALLET && (last === DEV_WALLET_NAME || (!last && localStorage.getItem(DEV_KEY)))) return solanaDevWallet();
  if (!last) return null;
  const w = solanaWallets().find((x) => x.name === last);
  if (!w) return null;
  return connectTo(w, true).catch(() => null);
}
