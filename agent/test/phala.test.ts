// The Phala engine must never act on a response it cannot verify. These tests drive PhalaModel
// against a fake attested gateway: a pinned fetch that answers chat completions and serves the
// receipts for them, with knobs to break each check the receipt must pass.
import { x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { E2EE_ALGO, type E2eeKey, openChatRequest, sealChatResponse } from "@shade/shared";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";
import { PhalaModel } from "../src/llm/phala";
import type { AciConnectOptions, AciReceipt, AciSession } from "../src/llm/phalaAci";
import type { PromptInput } from "../src/llm/prompt";
import { freshState } from "../src/state";

const MODEL = "qwen/qwen4-35b-a3b";
const DIGEST = `sha256:${"ab".repeat(32)}`;
const hash = (s: string) => `sha256:${bytesToHex(sha256(utf8ToBytes(s)))}`;

const cfg = (extra: Record<string, string> = {}) => readConfig({ INTERNAL_TOKEN: "t", ENGINE: "phala", PHALA_AI_API_KEY: "k", ...extra });

// The gateway's E2EE key, as its attested keyset would list it (v2 and v2.1 entries, same key).
const SERVICE_SECRET = new Uint8Array(32).fill(7);
const SERVICE_PUB = bytesToHex(x25519.getPublicKey(SERVICE_SECRET));
const KEYS: E2eeKey[] = [
  { keyId: "dstack-kms-e2ee-x25519-v1", algo: E2EE_ALGO["2"], publicKey: SERVICE_PUB },
  { keyId: "dstack-kms-e2ee-x25519-v1", algo: E2EE_ALGO["2.1"], publicKey: SERVICE_PUB },
];

const input = {
  thesis: "t",
  levers: { allowedAssets: ["USDC", "SOL"], reserveFloorUsdc: 0 },
  balances: { USDC: 100, NEAR: 0, ETH: 0, SOL: 0 },
  prices: {},
  signals: [],
  state: freshState(),
  memory: null,
  now: 0,
} as unknown as PromptInput;

const DECISION = { action: "HOLD", fromAsset: null, toAsset: null, amountUsd: null, confidence: 0.6, thesisConditionsMet: [], reasoning: "wait" };

interface Knobs {
  content?: string;
  signatureOk?: boolean;
  /** Mutate the receipt the gateway serves, after it is built from the real bytes. */
  tamper?: (r: AciReceipt) => void;
  /** Status for the first chat request (e.g. 400 to exercise the json_object fallback). */
  firstStatus?: number;
  receiptStatus?: number;
  /** Throw from fetch, as a TLS pin mismatch would. */
  channelError?: boolean;
  /** The attested keyset's E2EE keys. */
  e2eeKeys?: E2eeKey[];
  /** Answer an E2EE request in plaintext, as a gateway ignoring (or a proxy stripping) E2EE would. */
  plainReply?: boolean;
}

function gateway(k: Knobs = {}) {
  const bodies: Record<string, unknown>[] = [];
  /** What the gateway decrypted, for E2EE requests. */
  const opened: Record<string, unknown>[] = [];
  const e2eeHeaders: (string | null)[] = [];
  const receipts = new Map<string, AciReceipt>();
  let n = 0;
  let closed = 0;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (k.channelError) throw new TypeError("fetch failed");
    const u = String(url);
    if (u.includes("/aci/receipts/")) {
      const r = receipts.get(decodeURIComponent(u.split("/").pop()!));
      return new Response(JSON.stringify(r ?? {}), { status: k.receiptStatus ?? (r ? 200 : 404) });
    }
    const wireText = String(init?.body);
    bodies.push(JSON.parse(wireText));
    const headers = new Headers(init?.headers);
    e2eeHeaders.push(headers.get("x-e2ee-version"));
    // As Phala's gateway does: decrypt, and hash the restored body for the receipt (E2EE spec §8).
    const req = headers.get("x-e2ee-version") ? openChatRequest(SERVICE_SECRET, wireText, headers) : null;
    if (req) opened.push(req.body);
    const reqText = req ? JSON.stringify(req.body) : wireText;
    if (n++ === 0 && k.firstStatus) {
      return new Response(JSON.stringify({ error: { message: "no structured output", type: "invalid_request_error" } }), { status: k.firstStatus, headers: { "content-type": "application/json" } });
    }
    const id = `chatcmpl-${n}`;
    const plain = {
      id, object: "chat.completion", created: 0, model: MODEL,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: k.content ?? JSON.stringify(DECISION) } }],
    };
    const encrypt = req && !k.plainReply;
    const resText = JSON.stringify(encrypt ? sealChatResponse(plain, req) : plain);
    const receipt: AciReceipt = {
      api_version: "aci/1", receipt_id: `rcpt-${n}`, chat_id: id, workload_keyset_digest: DIGEST, model: MODEL,
      endpoint: "/v1/chat/completions", method: "POST", served_at: 0, key_id: "dstack-kms-receipt-ed25519-v1", signature: "sig",
      event_log: [
        { type: "request.received", body_hash: hash(reqText) },
        { type: "upstream.verified", model_id: MODEL, result: "verified", required: true, session_id: "sess-1" },
        { type: "response.returned", body_hash: hash(resText) },
      ],
    };
    k.tamper?.(receipt);
    receipts.set(receipt.receipt_id, receipt);
    return new Response(resText, {
      status: 200,
      headers: { "content-type": "application/json", "x-receipt-id": receipt.receipt_id, ...(encrypt ? { "x-e2ee-applied": "true", "x-e2ee-version": req.version } : {}) },
    });
  };
  const connects: AciConnectOptions[] = [];
  const connect = async (o: AciConnectOptions): Promise<AciSession> => {
    connects.push(o);
    return {
      baseURL: "https://gw.test/v1", fetch, keysetDigest: DIGEST, composeHash: `sha256:${"cd".repeat(32)}`,
      tcbStatus: "UpToDate", notAfter: null, e2eeKeys: k.e2eeKeys ?? KEYS,
      verifyReceiptSignature: async () => k.signatureOk ?? true,
      close: async () => {
        closed++;
      },
    };
  };
  return { connect, bodies, opened, e2eeHeaders, connects, closed: () => closed };
}

describe("PhalaModel", () => {
  it("acts on a response whose receipt verifies, and records the evidence", async () => {
    const g = gateway();
    const r = await new PhalaModel(cfg(), g.connect).decide(input);
    expect(r.decision?.action).toBe("HOLD");
    expect(r.invalid).toBeUndefined();
    expect(r.attestation).toMatchObject({
      provider: "phala", modelId: MODEL, chatId: "chatcmpl-1", receiptId: "rcpt-1", keysetDigest: DIGEST,
      signatureKind: "gateway", signingAddress: "dstack-kms-receipt-ed25519-v1", tcbStatus: "UpToDate",
      upstreamSessionId: "sess-1", upstreamVerified: true, responseVerified: true, encrypted: false,
    });
    // The request asks for zero data retention and the stock model.
    expect(g.bodies[0]).toMatchObject({ model: MODEL, provider: { zdr: true }, temperature: 0 });
  });

  it.each<[string, Knobs]>([
    ["a bad signature", { signatureOk: false }],
    ["an unverified upstream", { tamper: (r) => { r.event_log[1] = { ...r.event_log[1]!, result: "failed" }; } }],
    ["an optional upstream check", { tamper: (r) => { r.event_log[1] = { ...r.event_log[1]!, required: false }; } }],
    ["no upstream event at all", { tamper: (r) => { r.event_log.splice(1, 1); } }],
    ["a different keyset", { tamper: (r) => { r.workload_keyset_digest = `sha256:${"00".repeat(32)}`; } }],
    ["a request hash that isn't ours", { tamper: (r) => { r.event_log[0] = { type: "request.received", body_hash: hash("other") }; } }],
    ["a response hash that isn't ours", { tamper: (r) => { r.event_log[2] = { type: "response.returned", body_hash: hash("other") }; } }],
    ["a different model", { tamper: (r) => { r.model = "phala/qwen4-35b-a3b-uncensored"; } }],
    ["a wrong protocol version", { tamper: (r) => { r.api_version = "aci/0"; } }],
    ["a receipt that can't be fetched", { receiptStatus: 404 }],
  ])("holds on %s, even though the output parsed", async (_, k) => {
    const r = await new PhalaModel(cfg(), gateway(k).connect).decide(input);
    expect(r.decision).toBeNull();
    expect(r.invalid).toBe("unverified");
    expect(r.attestation.responseVerified).toBe(false);
  });

  it("marks verified-but-unparseable output as unparseable, not unverified", async () => {
    const r = await new PhalaModel(cfg(), gateway({ content: "not json" }).connect).decide(input);
    expect(r.decision).toBeNull();
    expect(r.invalid).toBe("unparseable");
    expect(r.attestation.responseVerified).toBe(true);
  });

  it("falls back to json_object on a 400 and verifies the request actually answered", async () => {
    const g = gateway({ firstStatus: 400 });
    const r = await new PhalaModel(cfg(), g.connect).decide(input);
    expect(g.bodies.map((b) => (b.response_format as { type: string }).type)).toEqual(["json_schema", "json_object"]);
    expect(r.decision?.action).toBe("HOLD");
    expect(r.attestation.responseVerified).toBe(true);
  });

  it("throws, sending nothing, when the gateway does not attest", async () => {
    const model = new PhalaModel(cfg(), async () => {
      throw new Error("Phala gateway attestation did not verify");
    });
    await expect(model.decide(input)).rejects.toThrow(/did not verify/);
  });

  it("drops the session after a channel failure so the next call re-attests", async () => {
    const g = gateway({ channelError: true });
    const model = new PhalaModel(cfg(), g.connect);
    await expect(model.decide(input)).rejects.toThrow();
    expect(g.closed()).toBe(1);
    await expect(model.decide(input)).rejects.toThrow();
    expect(g.connects).toHaveLength(2);
  });

  it("reuses a session, and re-attests once it ages out or its keyset nears expiry", async () => {
    let now = 0;
    const g = gateway();
    const model = new PhalaModel(cfg(), g.connect, () => now);
    await model.decide(input);
    await model.decide(input);
    expect(g.connects).toHaveLength(1);
    now = 61 * 60_000;
    await model.decide(input);
    expect(g.connects).toHaveLength(2);
  });

  it("passes the compose-hash allowlist to the verifier", async () => {
    const h = `sha256:${"ef".repeat(32)}`;
    const g = gateway();
    await new PhalaModel(readConfig({ INTERNAL_TOKEN: "t", ENGINE: "phala", PHALA_AI_API_KEY: "k", PHALA_COMPOSE_HASHES: ` ${h} ` }), g.connect).decide(input);
    expect(g.connects[0]?.acceptedComposeHashes).toEqual([h]);
  });
});

describe("PhalaModel with PHALA_E2EE", () => {
  const SECRET = "SECRET-THESIS: accumulate SOL below 120";
  const secretInput = { ...input, thesis: SECRET } as PromptInput;

  it("is off by default: no E2EE headers, even when the gateway offers keys", async () => {
    const g = gateway();
    await new PhalaModel(cfg(), g.connect).decide(input);
    expect(g.e2eeHeaders).toEqual([null]);
  });

  it("v2.1: sends only ciphertext, verifies the receipt over the restored body, and records it", async () => {
    const g = gateway();
    const r = await new PhalaModel(cfg({ PHALA_E2EE: "2.1" }), g.connect).decide(secretInput);
    expect(JSON.stringify(g.bodies[0])).not.toContain("SECRET-THESIS");
    expect(JSON.stringify(g.opened[0])).toContain("SECRET-THESIS");
    expect(g.e2eeHeaders).toEqual(["2.1"]);
    expect(r.decision?.action).toBe("HOLD");
    expect(r.attestation).toMatchObject({ encrypted: true, e2eeVersion: "2.1", modelPubKey: SERVICE_PUB, responseVerified: true });
  });

  it("uses v2.1 even when v2 is allowed, and v2 only when it is all the keyset lists", async () => {
    const both = gateway();
    await new PhalaModel(cfg({ PHALA_E2EE: "2" }), both.connect).decide(input);
    expect(both.e2eeHeaders).toEqual(["2.1"]);
    const v2only = gateway({ e2eeKeys: [KEYS[0]!] });
    const r = await new PhalaModel(cfg({ PHALA_E2EE: "2" }), v2only.connect).decide(input);
    expect(v2only.e2eeHeaders).toEqual(["2"]);
    expect(r.attestation).toMatchObject({ e2eeVersion: "2", responseVerified: true });
  });

  it.each<[string, E2eeKey[]]>([
    ["no keys at all", []],
    ["only a v2 key when 2.1 is required", [KEYS[0]!]],
  ])("throws, sending nothing, when the attested keyset has %s", async (_, keys) => {
    const g = gateway({ e2eeKeys: keys });
    await expect(new PhalaModel(cfg({ PHALA_E2EE: "2.1" }), g.connect).decide(secretInput)).rejects.toThrow(/no usable E2EE key/);
    expect(g.bodies).toHaveLength(0);
  });

  it("refuses a plaintext reply rather than acting on it", async () => {
    const g = gateway({ plainReply: true });
    await expect(new PhalaModel(cfg({ PHALA_E2EE: "2.1" }), g.connect).decide(secretInput)).rejects.toThrow();
  });

  it("re-encrypts the json_object fallback as its own request", async () => {
    const g = gateway({ firstStatus: 400 });
    const r = await new PhalaModel(cfg({ PHALA_E2EE: "2.1" }), g.connect).decide(input);
    expect(g.e2eeHeaders).toEqual(["2.1", "2.1"]);
    expect(g.bodies.map((b) => (b.response_format as { type: string }).type)).toEqual(["json_schema", "json_object"]);
    expect(r.attestation.responseVerified).toBe(true);
  });
});
