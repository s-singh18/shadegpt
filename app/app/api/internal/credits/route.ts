// Agent only: the enclave's sealed AI usage record, kept here across its restarts. We can't open it.
import { SymEnvelope } from "@shade/shared";
import { z } from "zod";
import { handle, json, readBody } from "@/lib/server/http";
import { requireInternal } from "@/lib/server/session";
import { getCreditsState, saveCreditsState } from "@/lib/server/store";

export const GET = handle(async (req: Request) => {
  requireInternal(req);
  return json({ envelope: getCreditsState() });
});

export const POST = handle(async (req: Request) => {
  requireInternal(req);
  saveCreditsState((await readBody(req, z.object({ envelope: SymEnvelope }), 16_000_000)).envelope);
  return json({ ok: true });
});
