import { describe, expect, it } from "vitest";
import { z } from "zod";
import { EnvelopeError, aad, generateX25519, open, openSym, seal, sealSym } from "../src";

const Msg = z.object({ hello: z.string() });

describe("sealed envelopes", () => {
  const recipient = generateX25519();

  it("round-trips to the recipient", () => {
    const env = seal(recipient.publicKey, aad.strategy("s1", "alice.near"), { hello: "world" });
    expect(env.ct).not.toContain("world");
    expect(open(recipient.secretKey, env, aad.strategy("s1", "alice.near"), Msg)).toEqual({ hello: "world" });
  });

  it("refuses the wrong aad, the wrong key, and tampering", () => {
    const env = seal(recipient.publicKey, aad.strategy("s1", "alice.near"), { hello: "world" });
    expect(() => open(recipient.secretKey, env, aad.strategy("s1", "mallory.near"), Msg)).toThrow(EnvelopeError);
    expect(() => open(generateX25519().secretKey, env, env.aad, Msg)).toThrow(EnvelopeError);
    // Re-labelling the aad inside the envelope breaks authentication.
    const relabeled = { ...env, aad: aad.strategy("s1", "mallory.near") };
    expect(() => open(recipient.secretKey, relabeled, relabeled.aad, Msg)).toThrow(EnvelopeError);
    const flipped = { ...env, ct: env.ct.slice(0, -4) + (env.ct.endsWith("AAAA") ? "BBBB" : "AAAA") };
    expect(() => open(recipient.secretKey, flipped, env.aad, Msg)).toThrow(EnvelopeError);
  });

  it("symmetric envelopes round-trip and bind the aad", () => {
    const key = new Uint8Array(32).fill(7);
    const env = sealSym(key, aad.state("s1"), { hello: "state" });
    expect(openSym(key, env, aad.state("s1"), Msg)).toEqual({ hello: "state" });
    expect(() => openSym(key, env, aad.state("s2"), Msg)).toThrow(EnvelopeError);
    expect(() => openSym(new Uint8Array(32).fill(8), env, aad.state("s1"), Msg)).toThrow(EnvelopeError);
  });
});
