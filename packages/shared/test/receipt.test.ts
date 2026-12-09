// Receipts are sealed to the user's key and stored as ciphertext, so a schema change has to stay
// readable for records written before it. These tests pin that.
import { describe, expect, it } from "vitest";
import { LlmAttestation } from "../src/receipt";

describe("LlmAttestation back-compat", () => {
  // Exactly the shape the agent sealed before E2EE existed.
  const legacy = {
    provider: "near-ai",
    modelId: "z-ai/glm-5.3-flash",
    chatId: "chatcmpl-1",
    signature: "deadbeef",
    signingAddress: "0xabc",
    signedText: "text",
  };

  it("parses a receipt sealed before the E2EE fields existed", () => {
    const got = LlmAttestation.parse(legacy);
    expect(got.signature).toBe("deadbeef");
    expect(got.encrypted).toBe(false);
    expect(got.modelPubKey).toBeNull();
    expect(got.signatureKind).toBeNull();
    expect(got.tcbStatus).toBeNull();
    // null, not false: nothing was attempted, which is different from having failed.
    expect(got.responseVerified).toBeNull();
  });

  it("keeps a full E2EE record intact", () => {
    const got = LlmAttestation.parse({
      ...legacy,
      encrypted: true,
      modelPubKey: "5a0210f2442c79355784f9de",
      signatureKind: "provider_tee",
      tcbStatus: "UpToDate",
      responseVerified: true,
    });
    expect(got.encrypted).toBe(true);
    expect(got.signatureKind).toBe("provider_tee");
    expect(got.tcbStatus).toBe("UpToDate");
    expect(got.responseVerified).toBe(true);
  });

  it("defaults the Phala fields to null on a receipt sealed before they existed", () => {
    const got = LlmAttestation.parse(legacy);
    expect(got.receiptId).toBeNull();
    expect(got.keysetDigest).toBeNull();
    expect(got.composeHash).toBeNull();
    expect(got.upstreamSessionId).toBeNull();
    expect(got.upstreamVerified).toBeNull();
  });

  it("keeps a full Phala record intact", () => {
    const phala = {
      provider: "phala",
      modelId: "qwen/qwen4-35b-a3b",
      chatId: "chatcmpl-1",
      signature: "sig",
      signingAddress: "dstack-kms-receipt-ed25519-v1",
      signedText: null,
      signatureKind: "gateway",
      tcbStatus: "UpToDate",
      responseVerified: true,
      receiptId: "rcpt-1",
      keysetDigest: `sha256:${"ab".repeat(32)}`,
      composeHash: `sha256:${"cd".repeat(32)}`,
      upstreamSessionId: "sess-1",
      upstreamVerified: true,
    };
    expect(LlmAttestation.parse(phala)).toEqual({ ...phala, encrypted: false, modelPubKey: null, e2eeVersion: null });
  });

  it("keeps a Phala E2EE record intact, and defaults its version to null before it existed", () => {
    expect(LlmAttestation.parse(legacy).e2eeVersion).toBeNull();
    const got = LlmAttestation.parse({ ...legacy, provider: "phala", encrypted: true, modelPubKey: "5d".repeat(32), e2eeVersion: "2.1" });
    expect(got).toMatchObject({ encrypted: true, e2eeVersion: "2.1" });
  });

  it("rejects a signature kind it does not know", () => {
    expect(() => LlmAttestation.parse({ ...legacy, signatureKind: "self_signed" })).toThrow();
  });
});
