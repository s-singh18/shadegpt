// Phala Confidential AI field-level E2EE: ACI "E2EE v2" and "v2.1", X25519 suite only.
// Spec: github.com/Dstack-TEE/private-ai-gateway/blob/main/spec/e2ee-v2.md. The pinned vectors in
// test/phalaE2ee.test.ts are its e2ee-v2-test-vectors.md.
//
// Each encrypted JSON field (a message's content, a reply's content, …) becomes the lowercase hex of
//   ephemeral_x25519_pub(32) ‖ aes_gcm_nonce(12) ‖ ciphertext ‖ tag(16)
// under key = HKDF-SHA256(salt, ikm = X25519(ephemeral, recipient), info), with AES-GCM associated
// data = JCS({algo, field, model, nonce, purpose, ts[, id]}). The associated data pins every
// ciphertext to its field path, the model, and this request's nonce and timestamp, so a ciphertext
// cannot be moved to another field, request or model.
//
//   v2:   salt = none, info "aci.e2ee.v2.x25519". Requests go to the gateway's attested key and
//         replies come back to X-Client-Pub-Key. Nothing stops a party in the middle from replacing
//         X-Client-Pub-Key with its own key and adding messages of its own.
//   v2.1: adds a fresh 32-byte request secret, sealed to the gateway together with SHA-256 of the
//         JCS request body (X-E2EE-Request-Key). Every field key uses that secret as its HKDF salt,
//         and every reply carries e2ee_mac = HMAC-SHA256 over its JCS form. Without the secret, a
//         party in the middle can neither read the reply nor change any part of the request or
//         reply. The spec requires v2.1 whenever the attested keyset lists a v2.1 key.
//
// Where this ends: E2EE terminates INSIDE Phala's attested gateway TEE ("client E2EE terminates at
// an aggregator", spec §2), which forwards to the model's TEE over its own attested channel. It
// keeps the prompt out of TLS-terminating proxies, load balancers and the API's request handling,
// but the gateway enclave reads it. NEAR AI E2EE encrypts all the way to the model; this does not.
//
// Readable on the wire, by design of the protocol: the model id, message roles and count, sampling
// parameters, response_format, ciphertext lengths, and usage counts. Never put private data there.
import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, randomBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { jcs } from "./jcs";

export type E2eeVersion = "2" | "2.1";

/** The `algo` of a v2 / v2.1 X25519 entry in the attested keyset's e2ee_public_keys. */
export const E2EE_ALGO = {
  "2": "x25519-aes-256-gcm-hkdf-sha256",
  "2.1": "x25519-aes-256-gcm-hkdf-sha256-v2.1",
} as const satisfies Record<E2eeVersion, string>;

const INFO = { "2": utf8ToBytes("aci.e2ee.v2.x25519"), "2.1": utf8ToBytes("aci.e2ee.v2.1.x25519") } as const;
const INFO_REQUEST_KEY = utf8ToBytes("aci.e2ee.v2.1.x25519.request-key");
const INFO_RESPONSE_MAC = utf8ToBytes("aci.e2ee.v2.1.response-mac");
const PURPOSE = {
  "2": { request: "aci.e2ee.request.v2", response: "aci.e2ee.response.v2" },
  "2.1": { request: "aci.e2ee.request.v2.1", response: "aci.e2ee.response.v2.1" },
} as const;
const PURPOSE_REQUEST_KEY = "aci.e2ee.request-key.v2.1";
const MAC_MEMBER = "e2ee_mac";

const PUB_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;

/** One entry of the attested keyset's e2ee_public_keys, as phalaAci.ts reads it. */
export interface E2eeKey {
  keyId: string;
  algo: string;
  /** 32-byte X25519 public key, 64 lowercase hex, no 0x. */
  publicKey: string;
}

export class E2eeError extends Error {}

const fail = (msg: string): never => {
  throw new E2eeError(msg);
};

/** Normalize a published X25519 key: optional 0x, either case. null if it is not 32 bytes of hex. */
export function normalizeX25519Hex(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const h = v.replace(/^0x/i, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(h) ? h : null;
}

/**
 * The key to encrypt to, from keys taken out of a VERIFIED keyset. A v2.1 key always wins, as the
 * spec requires. A v2 key is used only when `floor` is "2" and the keyset lists no v2.1 key.
 * null when nothing acceptable is listed: the caller must then send nothing.
 */
export function selectE2eeKey(keys: readonly E2eeKey[], floor: E2eeVersion): { version: E2eeVersion; key: E2eeKey } | null {
  const pick = (v: E2eeVersion) => keys.find((k) => k.algo === E2EE_ALGO[v] && normalizeX25519Hex(k.publicKey) !== null);
  const v21 = pick("2.1");
  if (v21) return { version: "2.1", key: v21 };
  const v2 = floor === "2" ? pick("2") : undefined;
  return v2 ? { version: "2", key: v2 } : null;
}

// ── Primitives ─────────────────────────────────────────────────────────────────────────────────

export interface FieldAadInput {
  model: string;
  field: string;
  nonce: string;
  ts: number;
  /** The reply's `id`, or "" when it has none. Response fields only. */
  id?: string;
}

/** JCS associated data for one request or response field (spec §6, §10.5). */
export function fieldAad(version: E2eeVersion, direction: "request" | "response", a: FieldAadInput): Uint8Array {
  const o: Record<string, unknown> = {
    algo: E2EE_ALGO[version],
    field: a.field,
    model: a.model,
    nonce: a.nonce,
    purpose: PURPOSE[version][direction],
    ts: a.ts,
  };
  if (direction === "response") o.id = a.id ?? "";
  return utf8ToBytes(jcs(o));
}

/** JCS associated data for the v2.1 sealed request key (spec §10.3). */
export function requestKeyAad(a: { model: string; clientPubKey: string; nonce: string; ts: number }): Uint8Array {
  return utf8ToBytes(
    jcs({ algo: E2EE_ALGO["2.1"], client_pub_key: a.clientPubKey.toLowerCase(), model: a.model, nonce: a.nonce, purpose: PURPOSE_REQUEST_KEY, ts: a.ts }),
  );
}

/** HKDF for one field. v2: salt none. v2.1: salt = the request secret. */
function fieldKdf(version: E2eeVersion, requestSecret: Uint8Array | null): (shared: Uint8Array) => Uint8Array {
  if (version === "2.1" && !requestSecret) fail("v2.1 needs the request secret");
  return (shared) => hkdf(sha256, shared, version === "2.1" ? requestSecret! : undefined, INFO[version], 32);
}

const requestKeyKdf = (shared: Uint8Array) => hkdf(sha256, shared, undefined, INFO_REQUEST_KEY, 32);

/** The v2.1 response MAC key. */
export function responseMacKey(requestSecret: Uint8Array): Uint8Array {
  return hkdf(sha256, requestSecret, undefined, INFO_RESPONSE_MAC, 32);
}

function ecdh(secret: Uint8Array, pub: Uint8Array): Uint8Array {
  const shared = x25519.getSharedSecret(secret, pub);
  // A low-order public key gives an all-zero secret: the key would be known to anyone.
  if (shared.every((b) => b === 0)) fail("X25519 produced an all-zero shared secret");
  return shared;
}

export interface SealOptions {
  /** Fixed ephemeral private key / nonce. For test vectors only: real calls must leave these unset. */
  ephSecret?: Uint8Array;
  iv?: Uint8Array;
}

/** Encrypt one value to `recipientPub` (spec §4). Returns lowercase hex. */
export function sealField(
  recipientPub: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
  kdf: (shared: Uint8Array) => Uint8Array,
  o: SealOptions = {},
): string {
  const eph = o.ephSecret ?? x25519.utils.randomSecretKey();
  const iv = o.iv ?? randomBytes(IV_LEN);
  const key = kdf(ecdh(eph, recipientPub));
  const ct = gcm(key, iv, aad).encrypt(plaintext);
  return bytesToHex(concatBytes(x25519.getPublicKey(eph), iv, ct));
}

/** Decrypt one hex field sealed to `recipientSecret`. Throws E2eeError on any mismatch. */
export function openField(recipientSecret: Uint8Array, hex: unknown, aad: Uint8Array, kdf: (shared: Uint8Array) => Uint8Array): Uint8Array {
  if (typeof hex !== "string" || !/^[0-9a-f]*$/.test(hex) || hex.length % 2) fail("E2EE field is not lowercase hex");
  const raw = hexToBytes(hex as string);
  if (raw.length < PUB_LEN + IV_LEN + TAG_LEN) fail("E2EE field is too short");
  const key = kdf(ecdh(recipientSecret, raw.subarray(0, PUB_LEN)));
  try {
    return gcm(key, raw.subarray(PUB_LEN, PUB_LEN + IV_LEN), aad).decrypt(raw.subarray(PUB_LEN + IV_LEN));
  } catch {
    return fail("E2EE field did not authenticate");
  }
}

// ── Field locations ────────────────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

/** `index` when it is a non-negative safe integer, else the array position (spec §5, §10.5). */
const indexOf = (entry: unknown, pos: number): number => {
  const i = isObj(entry) ? entry.index : undefined;
  return typeof i === "number" && Number.isSafeInteger(i) && i >= 0 ? i : pos;
};

/** A string-valued location inside the body: where it is and how to read and write it. */
interface Slot {
  path: string;
  get(): unknown;
  set(v: unknown): void;
}

const slot = (o: Json, key: string, path: string): Slot => ({ path, get: () => o[key], set: (v) => (o[key] = v) });

/** Request locations a chat body carries (spec §5; v2.1 adds reasoning and tool-call arguments). */
function requestSlots(body: Json, version: E2eeVersion): Slot[] {
  const out: Slot[] = [];
  const messages = Array.isArray(body.messages) ? body.messages : [];
  messages.forEach((m, mi) => {
    if (!isObj(m)) return;
    out.push(slot(m, "content", `messages.${mi}.content`));
    if (version !== "2.1") return;
    out.push(slot(m, "reasoning", `messages.${mi}.reasoning`), slot(m, "reasoning_content", `messages.${mi}.reasoning_content`));
    (Array.isArray(m.tool_calls) ? m.tool_calls : []).forEach((t, ti) => {
      if (isObj(t) && isObj(t.function)) out.push(slot(t.function, "arguments", `messages.${mi}.tool_calls.${indexOf(t, ti)}.function.arguments`));
    });
  });
  return out;
}

/** Response locations of a buffered chat completion (spec §5; v2.1 §10.5). */
function responseSlots(res: Json, version: E2eeVersion): Slot[] {
  const out: Slot[] = [];
  if (res.choices === undefined) return out;
  if (!Array.isArray(res.choices)) return fail("E2EE response: choices is not an array");
  res.choices.forEach((c, pos) => {
    if (!isObj(c)) return;
    const i = indexOf(c, pos);
    const m = c.message;
    if (isObj(m)) {
      for (const f of ["content", "reasoning", "reasoning_content"]) out.push(slot(m, f, `choices.${i}.message.${f}`));
      if (isObj(m.audio)) out.push(slot(m.audio, "data", `choices.${i}.message.audio.data`));
      if (version === "2.1") {
        out.push(slot(m, "refusal", `choices.${i}.message.refusal`));
        (Array.isArray(m.tool_calls) ? m.tool_calls : []).forEach((t, ti) => {
          if (isObj(t) && isObj(t.function)) out.push(slot(t.function, "arguments", `choices.${i}.message.tool_calls.${indexOf(t, ti)}.function.arguments`));
        });
      }
    }
    if (version === "2.1") out.push(slot(c, "logprobs", `choices.${i}.logprobs`));
  });
  return out;
}

/** How a request location's value becomes plaintext bytes, and back. */
function encodeRequestValue(version: E2eeVersion, path: string, v: unknown): Uint8Array | null {
  const whole = /^messages\.\d+\.content$/.test(path);
  if (typeof v === "string") return utf8ToBytes(version === "2.1" && whole ? JSON.stringify(v) : v);
  if (whole && Array.isArray(v)) return utf8ToBytes(JSON.stringify(v)); // structured content, compact JSON
  return null; // null / absent: nothing to encrypt
}

function decodeRequestValue(version: E2eeVersion, path: string, bytes: Uint8Array): unknown {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (!/^messages\.\d+\.content$/.test(path)) return text;
  if (version === "2.1") {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return fail("E2EE v2.1 content is not JSON");
    }
  }
  // v2 restoration rule (§5): text that parses as a JSON array becomes structured content.
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed : text;
  } catch {
    return text;
  }
}

const deepCopy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const hexNonce = () => bytesToHex(randomBytes(32));

// ── Client ─────────────────────────────────────────────────────────────────────────────────────

/** What a client keeps between sending a request and reading its reply. Holds secrets: never log. */
export interface E2eeRequestContext {
  version: E2eeVersion;
  model: string;
  nonce: string;
  ts: number;
  clientSecret: Uint8Array;
  requestSecret: Uint8Array | null;
  /**
   * The request body as the gateway restores it after decrypting, compact JSON. The receipt's
   * request.received.body_hash covers these bytes, not the encrypted wire body (spec §8).
   */
  restoredBody: string;
}

export interface EncryptedRequest {
  body: string;
  headers: Record<string, string>;
  ctx: E2eeRequestContext;
}

/**
 * Encrypt every content field of a chat-completions body to the gateway's attested key. A fresh
 * client X25519 key per request means a reply cannot be read later even if a client key leaks.
 * Throws E2eeError, sending nothing, if the body has no model or nothing to encrypt.
 */
export function encryptChatRequest(
  body: Json,
  sel: { version: E2eeVersion; key: E2eeKey },
  nowMs: number,
  o: { nonce?: string; clientSecret?: Uint8Array; requestSecret?: Uint8Array } = {},
): EncryptedRequest {
  const { version } = sel;
  if (sel.key.algo !== E2EE_ALGO[version]) fail("E2EE key does not match the version");
  const servicePubHex = normalizeX25519Hex(sel.key.publicKey) ?? fail("E2EE key is not a 32-byte X25519 key");
  if (typeof body.model !== "string") fail("E2EE request needs a string model");
  const model = body.model as string;

  const wire = deepCopy(body);
  const restored = deepCopy(body);
  const nonce = o.nonce ?? hexNonce();
  const ts = Math.floor(nowMs / 1000);
  const clientSecret = o.clientSecret ?? x25519.utils.randomSecretKey();
  const clientPub = bytesToHex(x25519.getPublicKey(clientSecret));
  const requestSecret = version === "2.1" ? (o.requestSecret ?? randomBytes(32)) : null;
  const kdf = fieldKdf(version, requestSecret);
  const servicePub = hexToBytes(servicePubHex);

  const restoredSlots = new Map(requestSlots(restored, version).map((s) => [s.path, s]));
  let sealed = 0;
  for (const s of requestSlots(wire, version)) {
    const pt = encodeRequestValue(version, s.path, s.get());
    if (!pt) continue;
    s.set(sealField(servicePub, pt, fieldAad(version, "request", { model, field: s.path, nonce, ts }), kdf));
    // What the gateway will restore, which is what the receipt's request hash covers.
    restoredSlots.get(s.path)?.set(decodeRequestValue(version, s.path, pt));
    sealed++;
  }
  if (sealed === 0) fail("E2EE request has no content field to encrypt");

  const headers: Record<string, string> = {
    "X-E2EE-Version": version,
    "X-Client-Pub-Key": clientPub,
    "X-Model-Pub-Key": servicePubHex,
    "X-E2EE-Nonce": nonce,
    "X-E2EE-Timestamp": String(ts),
  };
  if (version === "2.1") {
    const digest = sha256(utf8ToBytes(jcs(wire)));
    headers["X-E2EE-Request-Key"] = sealField(
      servicePub,
      concatBytes(requestSecret!, digest),
      requestKeyAad({ model, clientPubKey: clientPub, nonce, ts }),
      requestKeyKdf,
    );
  }
  return {
    body: JSON.stringify(wire),
    headers,
    ctx: { version, model, nonce, ts, clientSecret, requestSecret, restoredBody: JSON.stringify(restored) },
  };
}

const ctEqual = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.reduce((d, x, i) => d | (x ^ b[i]!), 0) === 0;

/**
 * Check and decrypt a buffered chat-completions reply. Fails closed: a reply not marked
 * E2EE-applied, a missing or wrong v2.1 MAC, or any content field that is not a valid ciphertext
 * for this request throws E2eeError. Plaintext content never passes through.
 */
export function decryptChatResponse(json: unknown, ctx: E2eeRequestContext, headers: { get(name: string): string | null }): Json {
  if (!isObj(json)) return fail("E2EE response is not a JSON object");
  // Unauthenticated hints, but a reply that says it is NOT encrypted is a downgrade: refuse it.
  if (headers.get("x-e2ee-applied") !== "true") fail("E2EE was not applied to the response");
  const res = deepCopy(json);

  if (ctx.version === "2.1") {
    const mac = res[MAC_MEMBER];
    if (typeof mac !== "string" || !/^[0-9a-f]{64}$/.test(mac)) fail("E2EE v2.1 response has no MAC");
    delete res[MAC_MEMBER];
    const expected = hmac(sha256, responseMacKey(ctx.requestSecret!), utf8ToBytes(jcs(res)));
    if (!ctEqual(expected, hexToBytes(mac as string))) fail("E2EE v2.1 response MAC does not verify");
  }

  const id = typeof res.id === "string" ? res.id : "";
  const kdf = fieldKdf(ctx.version, ctx.requestSecret);
  for (const s of responseSlots(res, ctx.version)) {
    const v = s.get();
    if (v === undefined || v === null) continue;
    const pt = openField(ctx.clientSecret, v, fieldAad(ctx.version, "response", { model: ctx.model, field: s.path, nonce: ctx.nonce, ts: ctx.ts, id }), kdf);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(pt);
    s.set(s.path.endsWith(".logprobs") ? (JSON.parse(text) as unknown) : text);
  }
  return res;
}

// ── Service (reference) ────────────────────────────────────────────────────────────────────────
// What Phala's gateway does with our request, written from the same spec. Used by tests as a fake
// gateway, so the client is checked against an independent decrypt rather than against itself.

export interface OpenedRequest {
  body: Json;
  version: E2eeVersion;
  clientPub: Uint8Array;
  requestSecret: Uint8Array | null;
  model: string;
  nonce: string;
  ts: number;
}

/** Decrypt a request as the gateway would (spec §10.7 order for v2.1). Throws E2eeError. */
export function openChatRequest(serviceSecret: Uint8Array, wireBody: string, headers: { get(name: string): string | null }): OpenedRequest {
  const version = headers.get("x-e2ee-version");
  if (version !== "2" && version !== "2.1") return fail("e2ee_invalid_version");
  const nonce = headers.get("x-e2ee-nonce") ?? fail("e2ee_header_missing");
  const ts = Number(headers.get("x-e2ee-timestamp"));
  const clientPubHex = normalizeX25519Hex(headers.get("x-client-pub-key")) ?? fail("e2ee_invalid_public_key");
  if (normalizeX25519Hex(headers.get("x-model-pub-key")) !== bytesToHex(x25519.getPublicKey(serviceSecret))) fail("e2ee_model_key_mismatch");
  if (!/^[0-9a-fA-F]{64}$/.test(nonce)) fail("e2ee_invalid_nonce");
  const body = JSON.parse(wireBody) as Json;
  if (typeof body.model !== "string") fail("e2ee_invalid_payload_model");
  const model = body.model as string;

  let requestSecret: Uint8Array | null = null;
  if (version === "2.1") {
    const sealedKey = headers.get("x-e2ee-request-key") ?? fail("e2ee_header_missing");
    const opened = openField(serviceSecret, sealedKey, requestKeyAad({ model, clientPubKey: clientPubHex, nonce, ts }), requestKeyKdf);
    if (opened.length !== 64) fail("e2ee_decryption_failed");
    if (!ctEqual(opened.subarray(32), sha256(utf8ToBytes(jcs(body))))) fail("e2ee_body_mismatch");
    requestSecret = opened.slice(0, 32);
  } else if (headers.get("x-e2ee-request-key") !== null) fail("e2ee_invalid_version");

  const kdf = fieldKdf(version, requestSecret);
  let opened = 0;
  for (const s of requestSlots(body, version)) {
    const v = s.get();
    if (v === undefined || v === null) continue;
    const pt = openField(serviceSecret, v, fieldAad(version, "request", { model, field: s.path, nonce, ts }), kdf);
    s.set(decodeRequestValue(version, s.path, pt));
    opened++;
  }
  if (opened === 0) fail("e2ee_decryption_failed");
  return { body, version, clientPub: hexToBytes(clientPubHex), requestSecret, model, nonce, ts };
}

/** Encrypt a buffered reply to the client, as the gateway would. Returns the wire JSON object. */
export function sealChatResponse(res: Json, req: OpenedRequest, o: { ephSecret?: Uint8Array; iv?: Uint8Array } = {}): Json {
  const out = deepCopy(res);
  const id = typeof out.id === "string" ? out.id : "";
  const kdf = fieldKdf(req.version, req.requestSecret);
  for (const s of responseSlots(out, req.version)) {
    const v = s.get();
    if (v === undefined || v === null) continue;
    const pt = utf8ToBytes(s.path.endsWith(".logprobs") ? JSON.stringify(v) : String(v));
    s.set(sealField(req.clientPub, pt, fieldAad(req.version, "response", { model: req.model, field: s.path, nonce: req.nonce, ts: req.ts, id }), kdf, o));
  }
  if (req.version === "2.1") out[MAC_MEMBER] = bytesToHex(hmac(sha256, responseMacKey(req.requestSecret!), utf8ToBytes(jcs(out))));
  return out;
}
