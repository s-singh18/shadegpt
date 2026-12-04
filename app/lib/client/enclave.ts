// Before anything is encrypted to the agent, the browser checks the enclave's attestation:
// report_data binds the agent's keys to the TEE quote, and the measured code is on our allowlist.
// The allowlist and the dev switch are baked in at build time, so our server can't change them.
import { type AttestationReport, type AttestationVerdict, verifyAttestationReport } from "@shade/shared";

export const ALLOWED_MEASUREMENTS = (process.env.NEXT_PUBLIC_ENCLAVE_MEASUREMENTS ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
export const ALLOW_DEV_ENCLAVE = process.env.NEXT_PUBLIC_ALLOW_DEV_ENCLAVE === "1";

export function verifyEnclave(report: AttestationReport): AttestationVerdict {
  return verifyAttestationReport(report, { allowedMeasurementHashes: ALLOWED_MEASUREMENTS, allowDev: ALLOW_DEV_ENCLAVE });
}
