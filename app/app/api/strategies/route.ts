import { SealedEnvelope } from "@shade/shared";
import { z } from "zod";
import { handle, json, readBody } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";
import { listStrategies, saveStrategy } from "@/lib/server/store";

export const GET = handle(async () => json({ strategies: listStrategies(await requireAccount()) }));

const Body = z.object({ id: z.uuid(), envelope: SealedEnvelope, userEnvelope: SealedEnvelope });

/** Create or replace a strategy. Both copies arrive already sealed: we can read neither. */
export const POST = handle(async (req: Request) => {
  const accountId = await requireAccount();
  const b = await readBody(req, Body, 64_000);
  saveStrategy(accountId, b.id, b.envelope, b.userEnvelope);
  return json({ id: b.id });
});
