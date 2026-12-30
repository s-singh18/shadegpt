// POST /api/pyth/post: post fresh Pyth prices before a private swap or a perps order
// (lib/server/pythPost.ts). The body says only which: {"prices": "sol"} or {"prices": "perps"}.
import { z } from "zod";
import { HttpError, handle, json, readBody } from "@/lib/server/http";
import { getPricePost } from "@/lib/server/pythPost";
import { requireAccount } from "@/lib/server/session";

const Body = z.object({ prices: z.enum(["sol", "perps"]) }).strict();

export const POST = handle(async (req: Request) => {
  const accountId = await requireAccount();
  const service = getPricePost();
  if (!service) throw new HttpError(503, "unavailable", "Price posting is off on this deployment.");
  return json(await service.request(accountId, (await readBody(req, Body, 200)).prices));
});
