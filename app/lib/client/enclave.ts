// Before anything is encrypted to the agent, the browser checks the enclave's attestation:
// report_data binds the agent's keys to the TEE quote, and the measured code is on our allowlist.
// The allowlist and the dev switch are baked in at build time, so our server can't change them.
import {
  type AgentSolanaDelegateStatement,
  type AttestationReport,
  type AttestationVerdict,
  verifyAgentSolanaDelegateStatement,
  verifyAttestationReport,
} from "@shade/shared";

export const ALLOWED_MEASUREMENTS = (process.env.NEXT_PUBLIC_ENCLAVE_MEASUREMENTS ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
export const ALLOW_DEV_ENCLAVE = process.env.NEXT_PUBLIC_ALLOW_DEV_ENCLAVE === "1";

export function verifyEnclave(report: AttestationReport): AttestationVerdict {
  return verifyAttestationReport(report, { allowedMeasurementHashes: ALLOWED_MEASUREMENTS, allowDev: ALLOW_DEV_ENCLAVE });
}

/**
 * The enclave's vault delegate for this account, if the user may name it on chain, else null.
 *
 * Null is load-bearing. The owner is about to let this key trade their vault within its caps. A
 * valid signature alone proves nothing: the identity key it is checked against comes from the same
 * server-relayed report, so a server that made up both could offer a key of its own. Only a report
 * that passed attestation (`verdict.ok`: TEE quote and measurement allowlist, or an explicitly
 * allowed dev build) makes its identity key worth trusting. The owner must also be the connected
 * wallet's address, not just the server session's.
 */
export function acceptSolanaDelegate(
  stmt: AgentSolanaDelegateStatement | null | undefined,
  report: AttestationReport,
  verdict: AttestationVerdict,
  sessionAccountId: string | null,
  walletAccountId: string | null,
): AgentSolanaDelegateStatement | null {
  if (!stmt || !verdict.ok || !sessionAccountId) return null;
  if (walletAccountId && walletAccountId !== sessionAccountId) return null;
  return verifyAgentSolanaDelegateStatement(stmt, report.identityPubKey, sessionAccountId) ? stmt : null;
}
