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
import { keyId, nearPublicKey } from "@shade/shared";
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
  return {
    encSecret,
    encPublic,
    kid: keyId(encPublic),
    identitySecret,
    identityPublic: ed25519.getPublicKey(identitySecret),
    stateKey: derive(root, "state-aes256"),
    agentKeyFor(accountId) {
      let k = cache.get(accountId);
      if (!k) {
        const secretKey = derive(root, `agent-ed25519:${accountId}`);
        k = { secretKey, publicKey: nearPublicKey(ed25519.getPublicKey(secretKey)) };
        cache.set(accountId, k);
      }
      return k;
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
