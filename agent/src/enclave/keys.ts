// Every key the agent uses derives from one 32-byte root:
//   TEE:  root comes from dstack GetKey, which only this exact code can obtain
//   dev:  root comes from AGENT_ROOT_KEY or a local file (and the UI flags it NOT ATTESTED)
// Derived with HKDF-SHA256 under distinct labels, so no key can be used in another role.
import fs from "node:fs";
import path from "node:path";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { keyId, nearPublicKey, solanaAddress } from "@shade/shared";
import type { AgentConfig } from "../config";
import { dstackGetKey } from "./dstack";

export interface EnclaveKeys {
  /** X25519: strategies are sealed to this. */
  encSecret: Uint8Array;
  encPublic: Uint8Array;
  kid: string;
  /** ed25519: signs agent-key statements. Bound into the attestation report. */
  identitySecret: Uint8Array;
  identityPublic: Uint8Array;
  /** AES-256: seals the agent's own state. */
  stateKey: Uint8Array;
  /** Per-account ed25519 key the user registers on intents.near. */
  agentKeyFor(accountId: string): { secretKey: Uint8Array; publicKey: string };
  /**
   * Per-account, per-receiver ed25519 key for direct NEAR function calls (testnet mode).
   *
   * A NEAR FunctionCall access key permits exactly one receiver_id, and a public key can appear
   * only once on an account, so one key cannot cover the three contracts a swap touches. Each
   * receiver therefore gets its own derived key, each added to the user's account with its
   * permission locked to that one contract and zero allowance.
   */
  agentKeyForReceiver(accountId: string, receiverId: string): { secretKey: Uint8Array; publicKey: string };
  /**
   * Per-account ed25519 key whose NEAR-implicit account (hex of the public key) IS the user's
   * trading account. A Transfer to that id creates the account with this as its full-access key;
   * the key is on nothing else.
   *
   * Full access is unavoidable: a FunctionCall key cannot attach a deposit, and every action in a
   * swap needs one. The risk is bounded by the account being one the user funds separately,
   * never the account holding their own balance. The agent adds the user's recovery key there
   * too, so they can always withdraw — and so a change to this enclave's measurement, which
   * changes the dstack root and therefore this key and this account, strands no funds.
   */
  tradingKeyFor(accountId: string): { secretKey: Uint8Array; publicKey: string };
  /**
   * Per-account ed25519 key the agent signs Solana transactions with. `publicKey` is a base58
   * Solana address. It is meant to be set as the *delegate* on the user's vault PDA (phase 4), with
   * on-chain caps: it is never an owner and never holds the user's funds itself.
   */
  solanaDelegateFor(accountId: string): { secretKey: Uint8Array; publicKey: string };
  /**
   * Per-account x25519 key for the user's shade_pool ledger. The owner names its public key as the
   * ledger's `delegate_x25519` (beside `solanaDelegateFor` as the delegate), so the circuits seal a
   * copy of the balance to it and the delegate's orders are encrypted under it.
   */
  solanaLedgerX25519For(accountId: string): { secretKey: Uint8Array; publicKey: Uint8Array };
  /**
   * One Solana key for the shade_pool keeper (settle_epoch is permissionless). It holds only the
   * SOL it needs for fees and computation rent, and has no authority over any user's funds.
   */
  solanaKeeper(): { secretKey: Uint8Array; publicKey: string };
  /**
   * The x25519 key every perps position on shade_pool is sealed to for the liquidation keeper
   * (`PerpBook.keeper_x25519`). It reads positions and signs nothing.
   */
  solanaKeeperX25519(): { secretKey: Uint8Array; publicKey: Uint8Array };
  /**
   * Per-account ed25519 key for an LP strategy's own wallet (dev custody only: config refuses
   * LP_VENUE=orca outside ATTESTATION=dev). It owns the LP position and holds the small balance the
   * user sends it. Never the vault delegate: the delegate's token accounts carry vault swaps in
   * transit, and LP funds there could be spent by one.
   */
  solanaLpWalletFor(accountId: string): { secretKey: Uint8Array; publicKey: string };
  /**
   * Per-account ed25519 key for a perp strategy's own wallet (dev custody only: config refuses
   * PERP_VENUE=jupiter outside ATTESTATION=dev). It owns the Jupiter position and holds what the
   * user sends it. Never the LP wallet or the vault delegate.
   */
  solanaPerpWalletFor(accountId: string): { secretKey: Uint8Array; publicKey: string };
}

function derive(root: Uint8Array, label: string): Uint8Array {
  return hkdf(sha256, root, utf8ToBytes("shade-agent-v1"), utf8ToBytes(label), 32);
}

export function keysFromRoot(root: Uint8Array): EnclaveKeys {
  if (root.length !== 32) throw new Error("root key must be 32 bytes");
  const encSecret = derive(root, "enclave-x25519");
  const encPublic = x25519.getPublicKey(encSecret);
  const identitySecret = derive(root, "identity-ed25519");
  const cache = new Map<string, { secretKey: Uint8Array; publicKey: string }>();
  const solanaCache = new Map<string, { secretKey: Uint8Array; publicKey: string }>();
  const ledgerCache = new Map<string, { secretKey: Uint8Array; publicKey: Uint8Array }>();
  const cached = (label: string) => {
    let k = cache.get(label);
    if (!k) {
      const secretKey = derive(root, label);
      k = { secretKey, publicKey: nearPublicKey(ed25519.getPublicKey(secretKey)) };
      cache.set(label, k);
    }
    return k;
  };
  return {
    encSecret,
    encPublic,
    kid: keyId(encPublic),
    identitySecret,
    identityPublic: ed25519.getPublicKey(identitySecret),
    stateKey: derive(root, "state-aes256"),
    agentKeyFor(accountId) {
      return cached(`agent-ed25519:${accountId}`);
    },
    agentKeyForReceiver(accountId, receiverId) {
      // Distinct label namespace from agentKeyFor, so the intents key and the per-contract
      // function-call keys can never collide or be substituted for one another.
      return cached(`agent-ed25519:${accountId}:${receiverId}`);
    },
    solanaDelegateFor(accountId) {
      // Its own label namespace and its own cache: a NEAR-formatted key must never be handed out
      // where a Solana address is expected, or the other way round.
      let k = solanaCache.get(accountId);
      if (!k) {
        const secretKey = derive(root, `agent-solana-delegate-ed25519:${accountId}`);
        k = { secretKey, publicKey: solanaAddress(ed25519.getPublicKey(secretKey)) };
        solanaCache.set(accountId, k);
      }
      return k;
    },
    solanaKeeper() {
      let k = solanaCache.get("\u0000keeper");
      if (!k) {
        const secretKey = derive(root, "agent-solana-keeper-ed25519");
        k = { secretKey, publicKey: solanaAddress(ed25519.getPublicKey(secretKey)) };
        solanaCache.set("\u0000keeper", k);
      }
      return k;
    },
    solanaKeeperX25519() {
      // Its own label namespace: an x25519 key must never double as a signing key.
      const secretKey = derive(root, "agent-solana-keeper-x25519");
      return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
    },
    solanaLpWalletFor(accountId) {
      // Its own label namespace and cache key: never the same key as the vault delegate.
      const id = `\u0000lp:${accountId}`;
      let k = solanaCache.get(id);
      if (!k) {
        const secretKey = derive(root, `agent-solana-lp-wallet-ed25519:${accountId}`);
        k = { secretKey, publicKey: solanaAddress(ed25519.getPublicKey(secretKey)) };
        solanaCache.set(id, k);
      }
      return k;
    },
    solanaPerpWalletFor(accountId) {
      // Its own label namespace and cache key: never the LP wallet's or the vault delegate's key.
      const id = `\u0000perp:${accountId}`;
      let k = solanaCache.get(id);
      if (!k) {
        const secretKey = derive(root, `agent-solana-perp-wallet-ed25519:${accountId}`);
        k = { secretKey, publicKey: solanaAddress(ed25519.getPublicKey(secretKey)) };
        solanaCache.set(id, k);
      }
      return k;
    },
    solanaLedgerX25519For(accountId) {
      // Its own label namespace: an x25519 key must never double as a signing key.
      let k = ledgerCache.get(accountId);
      if (!k) {
        const secretKey = derive(root, `agent-solana-ledger-x25519:${accountId}`);
        k = { secretKey, publicKey: x25519.getPublicKey(secretKey) };
        ledgerCache.set(accountId, k);
      }
      return k;
    },
    tradingKeyFor(accountId) {
      // Its own label namespace again: this key carries far more authority than the other two,
      // and the three must never be substitutable for one another.
      return cached(`agent-trading-ed25519:${accountId}`);
    },
  };
}

export async function loadKeys(cfg: AgentConfig): Promise<EnclaveKeys> {
  if (cfg.attestation === "tee") {
    const k = await dstackGetKey(cfg.dstackSocket, "shade/root/v1");
    return keysFromRoot(sha256(hexToBytes(k)));
  }
  if (cfg.rootKeyHex) return keysFromRoot(hexToBytes(cfg.rootKeyHex));
  const file = path.join(cfg.dataDir, "dev-root.key");
  if (!fs.existsSync(file)) {
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    fs.writeFileSync(file, bytesToHex(randomBytes(32)), { mode: 0o600 });
  }
  return keysFromRoot(hexToBytes(fs.readFileSync(file, "utf8").trim()));
}
