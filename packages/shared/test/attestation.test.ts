import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";
import {
  type AttestationReport,
  DEV_MEASUREMENT_HASH,
  expectedReportData,
  generateX25519,
  keyId,
  measurementHash,
  nearPublicKey,
  parseTdxQuote,
  sha256Hex,
  signAgentKeyStatement,
  signNep413,
  toB64,
  verifyAgentKeyStatement,
  verifyAttestationReport,
  verifyNep413,
} from "../src";

function keys() {
  const enc = generateX25519();
  const idSecret = ed25519.utils.randomSecretKey();
  return { enc, idSecret, idPub: ed25519.getPublicKey(idSecret) };
}

/** A synthetic TDX v4 quote with chosen report_data and measurements (no valid Intel signature). */
function fakeQuote(reportData: string, fill = 0xab): string {
  const q = new Uint8Array(1000).fill(fill);
  q[0] = 4;
  q[1] = 0;
  q.set(hexToBytes(reportData), 568);
  return bytesToHex(q);
}

describe("attestation", () => {
  it("accepts a dev report only when dev is allowed", () => {
    const k = keys();
    const report: AttestationReport = {
      v: 1,
      mode: "dev",
      enclavePubKey: toB64(k.enc.publicKey),
      identityPubKey: toB64(k.idPub),
      kid: keyId(k.enc.publicKey),
      reportData: expectedReportData(k.enc.publicKey, k.idPub),
      quote: null,
      measurements: null,
      measurementHash: DEV_MEASUREMENT_HASH,
      quoteHash: sha256Hex("dev"),
      codeVersion: "test",
      issuedAt: 1,
    };
    expect(verifyAttestationReport(report, { allowedMeasurementHashes: [], allowDev: true }).ok).toBe(true);
    expect(verifyAttestationReport(report, { allowedMeasurementHashes: [], allowDev: false }).ok).toBe(false);
  });

  it("checks a TDX quote binds the keys and its measurement is allowlisted", () => {
    const k = keys();
    const rd = expectedReportData(k.enc.publicKey, k.idPub);
    const quote = fakeQuote(rd);
    const parsed = parseTdxQuote(quote)!;
    expect(parsed.reportData).toBe(rd);
    const mh = measurementHash(parsed.measurements);
    const report: AttestationReport = {
      v: 1,
      mode: "tee",
      enclavePubKey: toB64(k.enc.publicKey),
      identityPubKey: toB64(k.idPub),
      kid: keyId(k.enc.publicKey),
      reportData: rd,
      quote,
      measurements: parsed.measurements,
      measurementHash: mh,
      quoteHash: sha256Hex(hexToBytes(quote)),
      codeVersion: "test",
      issuedAt: 1,
    };
    expect(verifyAttestationReport(report, { allowedMeasurementHashes: [mh], allowDev: false }).ok).toBe(true);
    expect(verifyAttestationReport(report, { allowedMeasurementHashes: [], allowDev: false }).ok).toBe(false);

    // Server swaps in its own encryption key: report_data no longer matches.
    const swapped = { ...report, enclavePubKey: toB64(generateX25519().publicKey) };
    expect(verifyAttestationReport(swapped, { allowedMeasurementHashes: [mh], allowDev: false }).ok).toBe(false);
  });

  it("agent key statements verify only against the enclave identity and the right account", () => {
    const k = keys();
    const agentKey = nearPublicKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
    const stmt = signAgentKeyStatement(k.idSecret, "alice.near", agentKey);
    expect(verifyAgentKeyStatement(stmt, toB64(k.idPub), "alice.near")).toBe(true);
    expect(verifyAgentKeyStatement(stmt, toB64(k.idPub), "bob.near")).toBe(false);
    expect(verifyAgentKeyStatement({ ...stmt, publicKey: nearPublicKey(k.idPub) }, toB64(k.idPub), "alice.near")).toBe(false);
  });

  it("NEP-413 signatures verify", () => {
    const sk = ed25519.utils.randomSecretKey();
    const p = { message: "Sign in", nonce: new Uint8Array(32).fill(1), recipient: "shade.app" };
    const signature = signNep413(p, sk);
    const publicKey = nearPublicKey(ed25519.getPublicKey(sk));
    expect(verifyNep413(p, { publicKey, signature })).toBe(true);
    expect(verifyNep413({ ...p, recipient: "evil.app" }, { publicKey, signature })).toBe(false);
  });
});
