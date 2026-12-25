// Enclave attestation: what the browser checks before it encrypts anything to the agent.
//
// The enclave has two keys, both derived inside the TEE and never exported:
//   - an X25519 key that strategies are encrypted to
//   - an ed25519 identity key that signs statements (e.g. "this is the agent key for alice.near")
// The TEE's attestation quote commits to both through its 64-byte report_data:
//   report_data = sha256("shade-report-v1" ‖ x25519Pub ‖ identityPub) ‖ 32 zero bytes
// So a valid quote with an allowlisted measurement proves these keys live in that exact code.
//
// What this file checks: the binding of keys to report_data, and that report_data and the
// measurements really are in the quote. It does NOT check Intel's signature chain over the
// quote (DCAP collateral). Do that with a DCAP verifier. The UI offers the raw quote for this.
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { base58 } from "@scure/base";
import { z } from "zod";
import { fromB64, keyId, sha256Hex, toB64 } from "./envelope";
import { implicitAccountId } from "./trading";

const hex = z.string().regex(/^[0-9a-f]*$/);

export const TdxMeasurements = z.object({
  mrtd: hex,
  rtmr0: hex,
  rtmr1: hex,
  rtmr2: hex,
  rtmr3: hex,
});
export type TdxMeasurements = z.infer<typeof TdxMeasurements>;

export const AttestationReport = z.object({
  v: z.literal(1),
  /** "dev" reports are self-made and prove nothing. The UI says so. */
  mode: z.enum(["tee", "dev"]),
  enclavePubKey: z.string(),
  identityPubKey: z.string(),
  kid: z.string(),
  reportData: hex,
  /** Hex TDX quote (tee mode). */
  quote: hex.nullable(),
  measurements: TdxMeasurements.nullable(),
  measurementHash: hex,
  quoteHash: hex,
  codeVersion: z.string(),
  issuedAt: z.number(),
});
export type AttestationReport = z.infer<typeof AttestationReport>;

export const DEV_MEASUREMENT_HASH = sha256Hex("shade-dev-enclave-NOT-ATTESTED");

export function expectedReportData(enclavePub: Uint8Array, identityPub: Uint8Array): string {
  const digest = sha256(concatBytes(utf8ToBytes("shade-report-v1"), enclavePub, identityPub));
  return bytesToHex(concatBytes(digest, new Uint8Array(32)));
}

export function measurementHash(m: TdxMeasurements): string {
  return sha256Hex(m.mrtd + m.rtmr0 + m.rtmr1 + m.rtmr2 + m.rtmr3);
}

/**
 * Pull measurements and report_data out of a TDX v4 quote. Layout: 48-byte header, then the TD
 * report body: tee_tcb_svn(16) mrseam(48) mrsignerseam(48) seam_attributes(8) td_attributes(8)
 * xfam(8) mrtd(48) mrconfigid(48) mrowner(48) mrownerconfig(48) rtmr0..3(4×48) report_data(64).
 */
export function parseTdxQuote(quoteHex: string): { measurements: TdxMeasurements; reportData: string } | null {
  if (!/^[0-9a-f]+$/.test(quoteHex) || quoteHex.length < 632 * 2) return null;
  const q = hexToBytes(quoteHex);
  const version = q[0]! | (q[1]! << 8);
  if (version !== 4) return null;
  const at = (offset: number, len: number) => bytesToHex(q.subarray(offset, offset + len));
  const MRTD = 48 + 16 + 48 + 48 + 8 + 8 + 8; // 184
  const RTMR0 = MRTD + 48 * 4; // after mrtd, mrconfigid, mrowner, mrownerconfig
  return {
    measurements: {
      mrtd: at(MRTD, 48),
      rtmr0: at(RTMR0, 48),
      rtmr1: at(RTMR0 + 48, 48),
      rtmr2: at(RTMR0 + 96, 48),
      rtmr3: at(RTMR0 + 144, 48),
    },
    reportData: at(RTMR0 + 192, 64),
  };
}

export interface AttestationCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface AttestationVerdict {
  ok: boolean;
  mode: "tee" | "dev";
  checks: AttestationCheck[];
}

export interface VerifyOptions {
  /** measurementHash values of builds we trust. */
  allowedMeasurementHashes: string[];
  /** Development only: accept a self-made "dev" report. */
  allowDev: boolean;
}

export function verifyAttestationReport(report: AttestationReport, opts: VerifyOptions): AttestationVerdict {
  const checks: AttestationCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  let enclavePub: Uint8Array | null = null;
  let identityPub: Uint8Array | null = null;
  try {
    enclavePub = fromB64(report.enclavePubKey);
    identityPub = fromB64(report.identityPubKey);
  } catch {
    // reported below
  }
  const keysOk = enclavePub?.length === 32 && identityPub?.length === 32;
  add("keys", keysOk, keysOk ? "X25519 + ed25519 public keys present" : "malformed enclave keys");
  if (!keysOk || !enclavePub || !identityPub) return { ok: false, mode: report.mode, checks };

  add("kid", report.kid === keyId(enclavePub), "key id matches the encryption key");
  const expected = expectedReportData(enclavePub, identityPub);
  add("report_data", report.reportData === expected, "report_data commits to both enclave keys");

  if (report.mode === "dev") {
    add("dev_allowed", opts.allowDev, opts.allowDev ? "development build: NOT a TEE" : "dev reports are refused in this build");
    add("measurement", report.measurementHash === DEV_MEASUREMENT_HASH, "dev marker");
  } else {
    const parsed = report.quote ? parseTdxQuote(report.quote) : null;
    add("quote_format", parsed !== null, parsed ? "TDX v4 quote" : "missing or unreadable TDX quote");
    if (parsed) {
      add("quote_report_data", parsed.reportData === expected, "quote's report_data matches the enclave keys");
      const mh = measurementHash(parsed.measurements);
      add("quote_measurements", mh === report.measurementHash, "measurements read from the quote match the report");
      add("quote_hash", sha256Hex(hexToBytes(report.quote!)) === report.quoteHash, "quote hash matches");
    }
    const allowed = opts.allowedMeasurementHashes.includes(report.measurementHash);
    add("measurement_allowlisted", allowed, allowed ? "this build is on the allowlist" : "unknown build: measurement not on the allowlist");
  }
  return { ok: checks.every((c) => c.ok), mode: report.mode, checks };
}

// ---- NEAR keys and agent-key statements ------------------------------------------------------

export function nearPublicKey(ed25519Pub: Uint8Array): string {
  return `ed25519:${base58.encode(ed25519Pub)}`;
}

export function parseNearPublicKey(s: string): Uint8Array {
  if (!s.startsWith("ed25519:")) throw new Error("only ed25519 NEAR keys are supported");
  const k = base58.decode(s.slice(8));
  if (k.length !== 32) throw new Error("ed25519 key must be 32 bytes");
  return k;
}

/**
 * The enclave's signed statement that `publicKey` is the agent key it derived for `accountId`.
 * The user registers that key on intents.near only after checking this against the attested
 * identity key. So our server can't swap in a key of its own.
 */
export const AgentKeyStatement = z.object({
  accountId: z.string(),
  publicKey: z.string().startsWith("ed25519:"),
  signature: z.string(),
});
export type AgentKeyStatement = z.infer<typeof AgentKeyStatement>;

export function agentKeyMessage(accountId: string, publicKey: string): Uint8Array {
  return utf8ToBytes(`shade-agent-key:v1:${accountId}:${publicKey}`);
}

export function signAgentKeyStatement(identitySecret: Uint8Array, accountId: string, publicKey: string): AgentKeyStatement {
  return { accountId, publicKey, signature: toB64(ed25519.sign(agentKeyMessage(accountId, publicKey), identitySecret)) };
}

/**
 * An enclave-signed claim that `publicKey` is the agent's key for one specific contract on one
 * account, used in testnet mode. Separate from AgentKeyStatement because a NEAR FunctionCall
 * access key is scoped to a single receiver_id, so there is one key per contract and the
 * receiver is part of what the enclave attests to. Signing the receiver in means a key scoped
 * to a harmless contract cannot be presented as the key for a dangerous one.
 */
export const AgentFunctionKeyStatement = z.object({
  accountId: z.string(),
  receiverId: z.string(),
  publicKey: z.string().startsWith("ed25519:"),
  signature: z.string(),
});
export type AgentFunctionKeyStatement = z.infer<typeof AgentFunctionKeyStatement>;

export function agentFunctionKeyMessage(accountId: string, receiverId: string, publicKey: string): Uint8Array {
  return utf8ToBytes(`shade-agent-fnkey:v1:${accountId}:${receiverId}:${publicKey}`);
}

export function signAgentFunctionKeyStatement(
  identitySecret: Uint8Array,
  accountId: string,
  receiverId: string,
  publicKey: string,
): AgentFunctionKeyStatement {
  return { accountId, receiverId, publicKey, signature: toB64(ed25519.sign(agentFunctionKeyMessage(accountId, receiverId, publicKey), identitySecret)) };
}

export function verifyAgentFunctionKeyStatement(stmt: AgentFunctionKeyStatement, identityPubB64: string, accountId: string): boolean {
  if (stmt.accountId !== accountId) return false;
  try {
    return ed25519.verify(fromB64(stmt.signature), agentFunctionKeyMessage(stmt.accountId, stmt.receiverId, stmt.publicKey), fromB64(identityPubB64));
  } catch {
    return false;
  }
}

export function verifyAgentKeyStatement(stmt: AgentKeyStatement, identityPubB64: string, accountId: string): boolean {
  if (stmt.accountId !== accountId) return false;
  try {
    return ed25519.verify(fromB64(stmt.signature), agentKeyMessage(stmt.accountId, stmt.publicKey), fromB64(identityPubB64));
  } catch {
    return false;
  }
}

/**
 * An enclave-signed claim that `publicKey` is the agent's key for `accountId`, and that
 * `tradingAccountId` — the NEAR-implicit account of that key — is where the user funds it.
 * Unlike the two statements above, this key is **full access** on that one account.
 *
 * Since v2 the trading account is implicit, so `tradingAccountId` is determined by `publicKey`
 * and verification checks that. That is a consistency check only, not security by itself: what
 * makes the statement trustworthy is the signature by an identity key the browser has attested
 * (see Providers.tsx, which refuses it without a passing verdict). The id stays inside the signed
 * message so a statement can never be read as naming a different account.
 */
export const AgentTradingKeyStatement = z.object({
  accountId: z.string(),
  tradingAccountId: z.string(),
  publicKey: z.string().startsWith("ed25519:"),
  signature: z.string(),
});
export type AgentTradingKeyStatement = z.infer<typeof AgentTradingKeyStatement>;

export function agentTradingKeyMessage(accountId: string, tradingAccountId: string, publicKey: string): Uint8Array {
  return utf8ToBytes(`shade-agent-trading-key:v2:${accountId}:${tradingAccountId}:${publicKey}`);
}

/** The trading account is always the implicit account of `publicKey`. */
export function signAgentTradingKeyStatement(identitySecret: Uint8Array, accountId: string, publicKey: string): AgentTradingKeyStatement {
  const tradingAccountId = implicitAccountId(publicKey);
  return {
    accountId,
    tradingAccountId,
    publicKey,
    signature: toB64(ed25519.sign(agentTradingKeyMessage(accountId, tradingAccountId, publicKey), identitySecret)),
  };
}

/**
 * The owner must be the one the caller expects, the trading account must be the implicit account
 * of the key, and the identity key must have signed all three.
 */
export function verifyAgentTradingKeyStatement(stmt: AgentTradingKeyStatement, identityPubB64: string, accountId: string): boolean {
  if (stmt.accountId !== accountId) return false;
  try {
    if (stmt.tradingAccountId !== implicitAccountId(stmt.publicKey)) return false;
    return ed25519.verify(
      fromB64(stmt.signature),
      agentTradingKeyMessage(stmt.accountId, stmt.tradingAccountId, stmt.publicKey),
      fromB64(identityPubB64),
    );
  } catch {
    return false;
  }
}

/**
 * Solana: the enclave's delegate key for one account's vault (`solanaDelegateFor` in the agent).
 * The owner names this address as their vault's delegate, so the browser must only offer it when
 * the statement verifies against an attested identity key (see acceptSolanaDelegate in the app),
 * or our own server could name a key of its own and trade the vault within its caps.
 */
export const AgentSolanaDelegateStatement = z.object({
  accountId: z.string(),
  /** base58 address of the delegate's ed25519 key. */
  delegate: z.string(),
  /**
   * The enclave's x25519 key for this account's shade_pool ledger (hex), which the owner names as
   * `delegate_x25519` so the agent can read the ledger's balance and seal orders. Optional: a
   * statement without it is the v1 form, signed over the delegate alone.
   */
  ledgerX25519: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  signature: z.string(),
});
export type AgentSolanaDelegateStatement = z.infer<typeof AgentSolanaDelegateStatement>;

export function agentSolanaDelegateMessage(accountId: string, delegate: string, ledgerX25519?: string): Uint8Array {
  return utf8ToBytes(ledgerX25519 ? `shade-agent-solana-delegate:v2:${accountId}:${delegate}:${ledgerX25519}` : `shade-agent-solana-delegate:v1:${accountId}:${delegate}`);
}

export function signAgentSolanaDelegateStatement(identitySecret: Uint8Array, accountId: string, delegate: string, ledgerX25519?: string): AgentSolanaDelegateStatement {
  const signature = toB64(ed25519.sign(agentSolanaDelegateMessage(accountId, delegate, ledgerX25519), identitySecret));
  return ledgerX25519 ? { accountId, delegate, ledgerX25519, signature } : { accountId, delegate, signature };
}

/** The owner must be the one expected, the delegate a 32-byte key, and the identity key the signer. */
export function verifyAgentSolanaDelegateStatement(stmt: AgentSolanaDelegateStatement, identityPubB64: string, accountId: string): boolean {
  if (stmt.accountId !== accountId) return false;
  try {
    if (base58.decode(stmt.delegate).length !== 32) return false;
    return ed25519.verify(fromB64(stmt.signature), agentSolanaDelegateMessage(stmt.accountId, stmt.delegate, stmt.ledgerX25519), fromB64(identityPubB64));
  } catch {
    return false;
  }
}
