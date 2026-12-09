// Testnet mode: the user's signed request to send their trading account back to them, sealed to
// the enclave. The server stores and relays it, and records the status the agent reports; it
// cannot read or forge one. The destination is inside the signature, so there is no field here
// that could point the funds anywhere but the owner.
import { SealedEnvelope } from "@shade/shared";
import { z } from "zod";
import { handle, json, readBody } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";
import { getWithdrawStatus, saveWithdrawRequest } from "@/lib/server/store";

const Body = z.object({ requestId: z.uuid(), envelope: SealedEnvelope });

export const PUT = handle(async (req: Request) => {
  const accountId = await requireAccount();
  const b = await readBody(req, Body, 8_000);
  saveWithdrawRequest(accountId, b.requestId, b.envelope);
  return json({ ok: true });
});

export const GET = handle(async () => {
  const accountId = await requireAccount();
  return json({ withdrawal: getWithdrawStatus(accountId) });
});
