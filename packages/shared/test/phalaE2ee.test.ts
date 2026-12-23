// Phala ACI E2EE v2 / v2.1. The "spec vectors" block pins the published test vectors
// (Dstack-TEE/private-ai-gateway spec/e2ee-v2-test-vectors.md) byte for byte; the key derivations in
// it are rebuilt here from the spec's constants, not imported, so they check the module rather than
// repeat it. The rest drives the client against the reference service in both directions.
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";
import {
  E2EE_ALGO,
  E2eeError,
  type E2eeKey,
  decryptChatResponse,
  encryptChatRequest,
  fieldAad,
  jcs,
  openChatRequest,
  openField,
  requestKeyAad,
  responseMacKey,
  sealChatResponse,
  sealField,
  selectE2eeKey,
} from "../src";

const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

const SERVICE_SECRET = fill(32, 0x03);
const SERVICE_PUB = "5dfedd3b6bd47f6fa28ee15d969d5bb0ea53774d488bdaf9df1c6e0124b3ef22";
const CLIENT_SECRET = fill(32, 0x04);
const CLIENT_PUB = "ac01b2209e86354fb853237b5de0f4fab13c7fcbf433a61c019369617fecf10b";
const REQUEST_SECRET = fill(32, 0x0a);
const MODEL = "demo-model";
const NONCE = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const TS = 1750000000;
const ID = "chatcmpl-123";

const V21_REQ_CT =
  "50a61409b1ddd0325e9b16b700e719e9772c07000b1bd7786e907c653d20495d0606060606060606060606067c3f905a1e58cb237be461eb622de6935599cbae71e1e1";
const V21_REQUEST_KEY =
  "13be4feaeaf204c7fd3358fc9c00721881d174278128227ec674f37f7fe97b6d080808080808080808080808d4c43624763b8e0079b38271adfa9fae2e78243bb0fa918cd95421605c3b82b5bd7ac017cda0e8ac1c9836d409013e2369dd90e254dbbe44006ff09d098c5f212ff666088c3724c5c51b43e51576c633";
const V21_RES_CT =
  "57db4b359f23ae5e146e4e2512056704722506348c150c14753d0c933d04d4210b0b0b0b0b0b0b0b0b0b0b0b7faa9fc1dab7d51b7151db2c848775112941ae28ccdc25655e089f8e";
const V21_MAC = "139caafa035982d63cbdcce428a560af4752fcfc31bf91fb3b633ffd193e1d7e";

// Key derivations straight from spec §4 and §10.4.
const v21Field = (shared: Uint8Array) => hkdf(sha256, shared, REQUEST_SECRET, utf8ToBytes("aci.e2ee.v2.1.x25519"), 32);
const v21RequestKey = (shared: Uint8Array) => hkdf(sha256, shared, undefined, utf8ToBytes("aci.e2ee.v2.1.x25519.request-key"), 32);

describe("Phala E2EE spec vectors", () => {
  it("derives the published keys", () => {
    expect(bytesToHex(x25519.getPublicKey(SERVICE_SECRET))).toBe(SERVICE_PUB);
    expect(bytesToHex(x25519.getPublicKey(CLIENT_SECRET))).toBe(CLIENT_PUB);
  });

  it("builds the v2 request and response AAD byte for byte", () => {
    expect(text(fieldAad("2", "request", { model: MODEL, field: "messages.0.content", nonce: NONCE, ts: TS }))).toBe(
      `{"algo":"x25519-aes-256-gcm-hkdf-sha256","field":"messages.0.content","model":"demo-model","nonce":"${NONCE}","purpose":"aci.e2ee.request.v2","ts":1750000000}`,
    );
    expect(text(fieldAad("2", "response", { model: MODEL, field: "choices.0.message.content", nonce: NONCE, ts: TS, id: ID }))).toBe(
      `{"algo":"x25519-aes-256-gcm-hkdf-sha256","field":"choices.0.message.content","id":"chatcmpl-123","model":"demo-model","nonce":"${NONCE}","purpose":"aci.e2ee.response.v2","ts":1750000000}`,
    );
  });

  it("reproduces the v2.1 request field ciphertext", () => {
    const aad = fieldAad("2.1", "request", { model: MODEL, field: "messages.0.content", nonce: NONCE, ts: TS });
    expect(text(aad)).toBe(
      `{"algo":"x25519-aes-256-gcm-hkdf-sha256-v2.1","field":"messages.0.content","model":"demo-model","nonce":"${NONCE}","purpose":"aci.e2ee.request.v2.1","ts":1750000000}`,
    );
    const ct = sealField(hexToBytes(SERVICE_PUB), utf8ToBytes('"hello"'), aad, v21Field, { ephSecret: fill(32, 0x05), iv: fill(12, 0x06) });
    expect(ct).toBe(V21_REQ_CT);
    expect(text(openField(SERVICE_SECRET, ct, aad, v21Field))).toBe('"hello"');
  });

  it("reproduces the v2.1 body digest and sealed request key", () => {
    const body = { model: MODEL, temperature: 0.7, messages: [{ role: "user", content: V21_REQ_CT }] };
    expect(jcs(body)).toBe(`{"messages":[{"content":"${V21_REQ_CT}","role":"user"}],"model":"demo-model","temperature":0.7}`);
    const digest = sha256(utf8ToBytes(jcs(body)));
    expect(bytesToHex(digest)).toBe("dc75693896a5b40b45592667704f41ff057a5063c92e3117d930b98049032da5");

    const aad = requestKeyAad({ model: MODEL, clientPubKey: CLIENT_PUB, nonce: NONCE, ts: TS });
    expect(text(aad)).toBe(
      `{"algo":"x25519-aes-256-gcm-hkdf-sha256-v2.1","client_pub_key":"${CLIENT_PUB}","model":"demo-model","nonce":"${NONCE}","purpose":"aci.e2ee.request-key.v2.1","ts":1750000000}`,
    );
    const sealed = sealField(hexToBytes(SERVICE_PUB), concatBytes(REQUEST_SECRET, digest), aad, v21RequestKey, { ephSecret: fill(32, 0x07), iv: fill(12, 0x08) });
    expect(sealed).toBe(V21_REQUEST_KEY);
  });

  it("reproduces the v2.1 response field and MAC, and the client opens them", () => {
    const opened = { body: {}, version: "2.1" as const, clientPub: hexToBytes(CLIENT_PUB), requestSecret: REQUEST_SECRET, model: MODEL, nonce: NONCE, ts: TS };
    const wire = sealChatResponse({ choices: [{ index: 0, message: { content: "plain-answer", role: "assistant" } }], id: ID }, opened, {
      ephSecret: fill(32, 0x09),
      iv: fill(12, 0x0b),
    });
    expect(wire).toEqual({ choices: [{ index: 0, message: { content: V21_RES_CT, role: "assistant" } }], id: ID, e2ee_mac: V21_MAC });

    const ctx = { version: "2.1" as const, model: MODEL, nonce: NONCE, ts: TS, clientSecret: CLIENT_SECRET, requestSecret: REQUEST_SECRET, restoredBody: "" };
    const plain = decryptChatResponse(wire, ctx, new Headers({ "X-E2EE-Applied": "true" }));
    expect(plain).toEqual({ choices: [{ index: 0, message: { content: "plain-answer", role: "assistant" } }], id: ID });
  });
});

describe("Phala E2EE client against the reference service", () => {
  const serviceKeys: E2eeKey[] = [
    { keyId: "dstack-kms-e2ee-x25519-v1", algo: E2EE_ALGO["2"], publicKey: SERVICE_PUB },
    { keyId: "dstack-kms-e2ee-x25519-v1", algo: E2EE_ALGO["2.1"], publicKey: `0x${SERVICE_PUB.toUpperCase()}` },
  ];
  const v21 = selectE2eeKey(serviceKeys, "2.1")!;
  const v2 = selectE2eeKey([serviceKeys[0]!], "2")!;
  const SECRET = "<thesis>buy SOL when fear is extreme</thesis>";
  const body = () => ({
    model: "qwen/qwen4-35b-a3b",
    temperature: 0,
    messages: [
      { role: "system", content: "You are a trading agent." },
      { role: "user", content: SECRET },
    ],
  });
  const reply = { id: "chatcmpl-9", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '{"action":"HOLD"}' } }] };
  const applied = new Headers({ "x-e2ee-applied": "true" });

  it.each([["2.1", v21] as const, ["2", v2] as const])("round-trips a chat under v%s with no plaintext on the wire", (version, sel) => {
    expect(sel.version).toBe(version);
    const req = encryptChatRequest(body(), sel, TS * 1000);
    expect(req.body).not.toContain("fear");
    expect(req.body).not.toContain("trading agent");
    expect(req.headers["X-E2EE-Version"]).toBe(version);
    expect(req.headers["X-Model-Pub-Key"]).toBe(SERVICE_PUB);
    expect(req.headers["X-E2EE-Nonce"]).toMatch(/^[0-9a-f]{64}$/);
    expect("X-E2EE-Request-Key" in req.headers).toBe(version === "2.1");
    expect("X-Signing-Algo" in req.headers).toBe(false);

    const opened = openChatRequest(SERVICE_SECRET, req.body, new Headers(req.headers));
    expect(opened.body).toEqual(body());
    // What the receipt's request hash covers: the restored body, compact.
    expect(req.ctx.restoredBody).toBe(JSON.stringify(opened.body));

    const wire = sealChatResponse(reply, opened);
    expect(JSON.stringify(wire)).not.toContain("HOLD");
    expect(decryptChatResponse(wire, req.ctx, applied)).toEqual(reply);
  });

  it("uses a fresh client key and nonce for every request", () => {
    const a = encryptChatRequest(body(), v21, 0);
    const b = encryptChatRequest(body(), v21, 0);
    expect(a.headers["X-Client-Pub-Key"]).not.toBe(b.headers["X-Client-Pub-Key"]);
    expect(a.headers["X-E2EE-Nonce"]).not.toBe(b.headers["X-E2EE-Nonce"]);
  });

  it("always prefers a v2.1 key, and never picks v2 unless allowed", () => {
    expect(selectE2eeKey(serviceKeys, "2")?.version).toBe("2.1");
    expect(selectE2eeKey([serviceKeys[0]!], "2.1")).toBeNull();
    expect(selectE2eeKey([], "2")).toBeNull();
    expect(selectE2eeKey([{ keyId: "k", algo: E2EE_ALGO["2.1"], publicKey: "zz" }], "2.1")).toBeNull();
    expect(selectE2eeKey([{ keyId: "k", algo: "secp256k1-aes-256-gcm-hkdf-sha256", publicKey: SERVICE_PUB }], "2")).toBeNull();
  });

  it("refuses a request with nothing to encrypt or no model", () => {
    expect(() => encryptChatRequest({ model: "m", messages: [{ role: "user", content: null }] }, v21, 0)).toThrow(E2eeError);
    expect(() => encryptChatRequest({ messages: [{ role: "user", content: "x" }] }, v21, 0)).toThrow(E2eeError);
  });

  it("v2.1: the service rejects a changed body or a swapped client key", () => {
    const req = encryptChatRequest(body(), v21, 0);
    const changed = JSON.stringify({ ...JSON.parse(req.body), temperature: 1 });
    expect(() => openChatRequest(SERVICE_SECRET, changed, new Headers(req.headers))).toThrow(/body_mismatch/);
    const other = bytesToHex(x25519.getPublicKey(fill(32, 0x42)));
    expect(() => openChatRequest(SERVICE_SECRET, req.body, new Headers({ ...req.headers, "X-Client-Pub-Key": other }))).toThrow(E2eeError);
  });

  describe("fails closed on the reply", () => {
    const exchange = (version: "2" | "2.1") => {
      const req = encryptChatRequest(body(), version === "2.1" ? v21 : v2, 0);
      const wire = sealChatResponse(reply, openChatRequest(SERVICE_SECRET, req.body, new Headers(req.headers)));
      return { ctx: req.ctx, wire: wire as Record<string, any> };
    };

    it.each(["2", "2.1"] as const)("v%s: plaintext content, or no E2EE-applied header", (version) => {
      const { ctx, wire } = exchange(version);
      expect(() => decryptChatResponse(wire, ctx, new Headers())).toThrow(/not applied/);
      const plain = structuredClone(wire);
      plain.choices[0].message.content = '{"action":"SWAP"}';
      if (version === "2.1") delete plain.e2ee_mac; // a downgrading proxy would strip it too
      expect(() => decryptChatResponse(plain, ctx, applied)).toThrow(E2eeError);
    });

    it.each(["2", "2.1"] as const)("v%s: a ciphertext replayed from another request or field", (version) => {
      const a = exchange(version);
      const b = exchange(version);
      const moved = structuredClone(a.wire);
      moved.choices[0].message.content = b.wire.choices[0].message.content;
      if (version === "2.1") {
        // Re-MAC with the real key, so it is the field's own AEAD binding that must refuse it.
        delete moved.e2ee_mac;
        moved.e2ee_mac = bytesToHex(hmac(sha256, responseMacKey(a.ctx.requestSecret!), utf8ToBytes(jcs(moved))));
      }
      expect(() => decryptChatResponse(moved, a.ctx, applied)).toThrow(/authenticate/);
      // Same request, but the AAD names a different model.
      expect(() => decryptChatResponse(a.wire, { ...a.ctx, model: "other" }, applied)).toThrow(E2eeError);
    });

    it("v2.1: a readable member changed under the MAC, or the MAC missing", () => {
      const { ctx, wire } = exchange("2.1");
      expect(() => decryptChatResponse({ ...wire, choices: [{ ...wire.choices[0], finish_reason: "length" }] }, ctx, applied)).toThrow(/MAC/);
      const { e2ee_mac: _, ...noMac } = wire;
      expect(() => decryptChatResponse(noMac, ctx, applied)).toThrow(/MAC/);
    });
  });
});

describe("jcs", () => {
  it("sorts members at every depth, drops whitespace, and uses ES number form", () => {
    expect(jcs({ b: [3, { z: 1, a: null }], a: "é\n", c: 1e21, d: 0.1, e: -0, f: true })).toBe('{"a":"é\\n","b":[3,{"a":null,"z":1}],"c":1e+21,"d":0.1,"e":0,"f":true}');
  });

  it("refuses values JSON cannot carry", () => {
    expect(() => jcs({ a: Number.NaN })).toThrow();
    expect(() => jcs([undefined])).toThrow();
    expect(() => jcs({ a: 1n })).toThrow();
  });
});
