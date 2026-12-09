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

  it("rejects a signature kind it does not know", () => {
    expect(() => LlmAttestation.parse({ ...legacy, signatureKind: "self_signed" })).toThrow();
  });
});
