// Testnet mode: the user's signed authorization of which key the agent may add to their trading
// account, sealed to the enclave. The server stores and relays it; it cannot read or forge it.
import { SealedEnvelope } from "@shade/shared";
import { z } from "zod";
import { handle, json, readBody } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";
import { saveRecoveryAuth } from "@/lib/server/store";

const Body = z.object({ envelope: SealedEnvelope });

export const PUT = handle(async (req: Request) => {
  const accountId = await requireAccount();
  saveRecoveryAuth(accountId, (await readBody(req, Body, 8_000)).envelope);
  return json({ ok: true });
});
