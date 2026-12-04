// Builds the report the browser verifies before encrypting anything to us.
import { hexToBytes } from "@noble/hashes/utils.js";
import {
  type AttestationReport,
  DEV_MEASUREMENT_HASH,
  expectedReportData,
  measurementHash,
  parseTdxQuote,
  sha256Hex,
  toB64,
} from "@shade/shared";
import type { AgentConfig } from "../config";
import { dstackGetQuote } from "./dstack";
import type { EnclaveKeys } from "./keys";

export async function buildReport(cfg: AgentConfig, keys: EnclaveKeys): Promise<AttestationReport> {
  const reportData = expectedReportData(keys.encPublic, keys.identityPublic);
  const base = {
    v: 1 as const,
    enclavePubKey: toB64(keys.encPublic),
    identityPubKey: toB64(keys.identityPublic),
    kid: keys.kid,
    reportData,
    codeVersion: cfg.codeVersion,
    issuedAt: Date.now(),
  };
  if (cfg.attestation === "dev") {
    return { ...base, mode: "dev", quote: null, measurements: null, measurementHash: DEV_MEASUREMENT_HASH, quoteHash: sha256Hex(`dev:${reportData}`) };
  }
  const quote = await dstackGetQuote(cfg.dstackSocket, reportData);
  const parsed = parseTdxQuote(quote);
  if (!parsed) throw new Error("TEE returned a quote we can't read (expected TDX v4)");
  if (parsed.reportData !== reportData) throw new Error("TEE quote does not carry our report_data");
  return {
    ...base,
    mode: "tee",
    quote,
    measurements: parsed.measurements,
    measurementHash: measurementHash(parsed.measurements),
    quoteHash: sha256Hex(hexToBytes(quote)),
  };
}
