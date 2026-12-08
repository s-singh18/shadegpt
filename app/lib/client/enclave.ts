// Before anything is encrypted to the agent, the browser checks the enclave's attestation:
// report_data binds the agent's keys to the TEE quote, and the measured code is on our allowlist.
// The allowlist and the dev switch are baked in at build time, so our server can't change them.
import { type AgentTradingKeyStatement, type AttestationReport, type AttestationVerdict, verifyAgentTradingKeyStatement, verifyAttestationReport } from "@shade/shared";

export const ALLOWED_MEASUREMENTS = (process.env.NEXT_PUBLIC_ENCLAVE_MEASUREMENTS ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
export const ALLOW_DEV_ENCLAVE = process.env.NEXT_PUBLIC_ALLOW_DEV_ENCLAVE === "1";

export function verifyEnclave(report: AttestationReport): AttestationVerdict {
  return verifyAttestationReport(report, { allowedMeasurementHashes: ALLOWED_MEASUREMENTS, allowDev: ALLOW_DEV_ENCLAVE });
}

/**
 * Testnet mode: the agent's trading-key statement, if the user may act on it, else null.
 *
 * Null is load-bearing. The statement names the account the user is about to fund, and its key
 * holds full access there. A valid signature alone proves nothing: the identity key it is checked
 * against comes from the same server-relayed report, so a server that made up both could offer
 * an account of its own. Only a report that passed attestation (`verdict.ok`: TEE quote and
 * measurement allowlist, or an explicitly allowed dev build) makes its identity key worth
 * trusting. The owner must also be the connected wallet's account, not just the server session's.
 */
export function acceptTradingKey(
  stmt: AgentTradingKeyStatement | null | undefined,
  report: AttestationReport,
  verdict: AttestationVerdict,
  sessionAccountId: string | null,
  walletAccountId: string | null,
): AgentTradingKeyStatement | null {
  if (!stmt || !verdict.ok || !sessionAccountId) return null;
  if (walletAccountId && walletAccountId !== sessionAccountId) return null;
  return verifyAgentTradingKeyStatement(stmt, report.identityPubKey, sessionAccountId) ? stmt : null;
}
