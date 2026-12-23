// Sign-in with the deployment's chain: NEAR (NEP-413) or Solana (solanaSign.ts). The server hands out a single-use nonce. The wallet signs
// "Sign in to ShadeGPT.AI" with it. We check the signature and that the key belongs to the
// account. Then we set an HMAC-signed, httpOnly session cookie carrying only the public account id.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { NEP413_RECIPIENT, NearAccountId, type SignedMessage, SolanaAccountId, fromB64, needsAccessKeyCheck, verifyWalletSignature } from "@shade/shared";
import { getConfig } from "./config";
import { getDb, tx } from "./db";
import { HttpError } from "./http";
import { hasAccessKey } from "./near";

export const SIGN_IN_MESSAGE = "Sign in to ShadeGPT.AI";
const COOKIE = "shade_session";
const SESSION_TTL_MS = 7 * 24 * 3600_000;
const NONCE_TTL_MS = 5 * 60_000;

function hmac(data: string): string {
  return createHmac("sha256", getConfig().sessionSecret).update(data).digest("base64url");
}

export function issueChallenge(): { nonce: string; message: string; recipient: string; chain: "near" | "solana" } {
  const nonce = randomBytes(32).toString("base64");
  const now = Date.now();
  tx((db) => {
    db.prepare("DELETE FROM auth_nonces WHERE expires_at < ?").run(now);
    db.prepare("INSERT INTO auth_nonces (nonce, expires_at) VALUES (?, ?)").run(nonce, now + NONCE_TTL_MS);
  });
  return { nonce, message: SIGN_IN_MESSAGE, recipient: NEP413_RECIPIENT, chain: getConfig().chain };
}

/** Verify a signed challenge and start a session. Throws HttpError on failure. */
export async function signIn(signed: SignedMessage & { nonce: string }): Promise<string> {
  const consumed = tx((db) => db.prepare("DELETE FROM auth_nonces WHERE nonce = ? AND expires_at >= ?").run(signed.nonce, Date.now()).changes);
  if (consumed !== 1) throw new HttpError(401, "unauthorized", "Sign-in challenge expired. Try again.");
  const { chain, accountKeyCheck } = getConfig();
  // The account id must be the deployment chain's form: a NEAR id on a Solana deployment (or the
  // reverse) is refused before any signature is looked at.
  if (!(chain === "solana" ? SolanaAccountId : NearAccountId).safeParse(signed.accountId).success) {
    throw new HttpError(401, "unauthorized", `That is not a ${chain === "solana" ? "Solana" : "NEAR"} account.`);
  }
  const ok = verifyWalletSignature(chain, { message: SIGN_IN_MESSAGE, nonce: fromB64(signed.nonce), recipient: NEP413_RECIPIENT, accountId: signed.accountId }, signed);
  if (!ok) throw new HttpError(401, "unauthorized", "Signature did not verify.");
  if (needsAccessKeyCheck(chain) && accountKeyCheck === "rpc" && !(await hasAccessKey(signed.accountId, signed.publicKey))) {
    throw new HttpError(401, "unauthorized", "That key is not an access key of this account.");
  }
  getDb().prepare("INSERT OR IGNORE INTO accounts (account_id, created_at) VALUES (?, ?)").run(signed.accountId, Date.now());
  const payload = Buffer.from(JSON.stringify({ a: signed.accountId, e: Date.now() + SESSION_TTL_MS })).toString("base64url");
  const jar = await cookies();
  jar.set(COOKIE, `${payload}.${hmac(payload)}`, {
    httpOnly: true,
    secure: getConfig().secureCookies,
    sameSite: "strict",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
  return signed.accountId;
}

export async function signOut(): Promise<void> {
  (await cookies()).delete(COOKIE);
}

export async function currentAccount(): Promise<string | null> {
  const raw = (await cookies()).get(COOKIE)?.value;
  if (!raw) return null;
  const [payload, mac] = raw.split(".");
  if (!payload || !mac) return null;
  const expected = Buffer.from(hmac(payload));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const { a, e } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { a: string; e: number };
    return typeof a === "string" && e > Date.now() ? a : null;
  } catch {
    return null;
  }
}

export async function requireAccount(): Promise<string> {
  const a = await currentAccount();
  if (!a) throw new HttpError(401, "unauthorized", "Sign in first.");
  return a;
}

/** Agent-only endpoints: constant-time bearer check. */
export function requireInternal(req: Request): void {
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${getConfig().internalToken}`);
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new HttpError(401, "unauthorized", "Agent only.");
}
