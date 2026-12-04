// Wallet access behind one small interface:
//   - NEAR Wallet Selector (MyNearWallet, Meteor): the real thing
//   - Dev wallet (NEXT_PUBLIC_DEV_WALLET=1 only): a local ed25519 key and a made-up testnet
//     account, so the whole flow runs without a funded wallet. Never enable it in production.
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { Buffer } from "buffer";
import { nearPublicKey, signNep413 } from "@shade/shared";

export interface SignedMsg {
  accountId: string;
  publicKey: string;
  signature: string;
}

export interface Wallet {
  kind: "selector" | "dev";
  accountId: string;
  signMessage(p: { message: string; recipient: string; nonce: Uint8Array }): Promise<SignedMsg>;
  /** Call a contract method with 1 yoctoNEAR attached (as intents.near key management requires). */
  callMethod(contractId: string, methodName: string, args: object): Promise<void>;
  signOut(): Promise<void>;
}

export const DEV_WALLET = process.env.NEXT_PUBLIC_DEV_WALLET === "1";
export const NEAR_NETWORK = (process.env.NEXT_PUBLIC_NEAR_NETWORK ?? "mainnet") as "mainnet" | "testnet";
export const INTENTS_CONTRACT = process.env.NEXT_PUBLIC_INTENTS_CONTRACT ?? "intents.near";

// ---- dev wallet --------------------------------------------------------------------------------

const DEV_KEY = "shade-dev-wallet";

export function devWallet(): Wallet {
  let stored = localStorage.getItem(DEV_KEY);
  if (!stored) {
    const sk = ed25519.utils.randomSecretKey();
    stored = JSON.stringify({ sk: bytesToHex(sk), accountId: `dev-${bytesToHex(sk.slice(0, 4))}.testnet` });
    localStorage.setItem(DEV_KEY, stored);
  }
  const { sk, accountId } = JSON.parse(stored) as { sk: string; accountId: string };
  const secret = hexToBytes(sk);
  return {
    kind: "dev",
    accountId,
    async signMessage({ message, recipient, nonce }) {
      return { accountId, publicKey: nearPublicKey(ed25519.getPublicKey(secret)), signature: signNep413({ message, recipient, nonce }, secret) };
    },
    async callMethod() {
      // Nothing on-chain for a dev account: the mock market doesn't need the key registered.
    },
    async signOut() {
      localStorage.removeItem(DEV_KEY);
    },
  };
}

// ---- NEAR Wallet Selector --------------------------------------------------------------------

type Selector = Awaited<ReturnType<typeof import("@near-wallet-selector/core").setupWalletSelector>>;
let selectorP: Promise<Selector> | null = null;

async function selector(): Promise<Selector> {
  selectorP ??= (async () => {
    const [{ setupWalletSelector }, { setupMyNearWallet }, { setupMeteorWallet }] = await Promise.all([
      import("@near-wallet-selector/core"),
      import("@near-wallet-selector/my-near-wallet"),
      import("@near-wallet-selector/meteor-wallet"),
    ]);
    return setupWalletSelector({ network: NEAR_NETWORK, modules: [setupMyNearWallet(), setupMeteorWallet()] });
  })();
  return selectorP;
}

/** Opens the wallet picker; resolves with the account once the user connects. */
export async function connectSelector(): Promise<Wallet> {
  const s = await selector();
  if (!s.isSignedIn()) {
    const { setupModal } = await import("@near-wallet-selector/modal-ui");
    const modal = setupModal(s, { description: "Connect a NEAR wallet. You'll sign a message to prove the account is yours; no transaction is sent." });
    await new Promise<void>((resolve, reject) => {
      const sub = s.store.observable.subscribe((state) => {
        if (state.accounts.length) {
          sub.unsubscribe();
          resolve();
        }
      });
      modal.on("onHide", ({ hideReason }) => {
        if (hideReason === "user-triggered" && !s.isSignedIn()) {
          sub.unsubscribe();
          reject(new Error("Wallet connection cancelled."));
        }
      });
      modal.show();
    });
  }
  return selectorWallet(s);
}

/** The already-connected selector wallet, if any (after a page reload). */
export async function restoreSelector(): Promise<Wallet | null> {
  const s = await selector();
  return s.isSignedIn() ? selectorWallet(s) : null;
}

async function selectorWallet(s: Selector): Promise<Wallet> {
  const w = await s.wallet();
  const accountId = s.store.getState().accounts.find((a) => a.active)?.accountId ?? s.store.getState().accounts[0]!.accountId;
  return {
    kind: "selector",
    accountId,
    async signMessage({ message, recipient, nonce }) {
      if (!w.signMessage) throw new Error("This wallet can't sign messages (NEP-413). Try Meteor or MyNearWallet.");
      const r = await w.signMessage({ message, recipient, nonce: Buffer.from(nonce) });
      if (!r) throw new Error("The wallet didn't return a signature.");
      return { accountId: r.accountId, publicKey: r.publicKey, signature: r.signature };
    },
    async callMethod(contractId, methodName, args) {
      const { actionCreators } = await import("@near-wallet-selector/core");
      await w.signAndSendTransaction({
        receiverId: contractId,
        actions: [actionCreators.functionCall(methodName, args, 30_000_000_000_000n, 1n)],
      });
    },
    async signOut() {
      await w.signOut();
    },
  };
}
