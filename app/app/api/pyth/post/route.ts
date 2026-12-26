// POST /api/pyth/post: post a fresh Pyth SOL/USD price before a private swap (lib/server/pythPost.ts).
// No body: the request carries no order data, only "post now".
import { HttpError, handle, json } from "@/lib/server/http";
import { getPricePost } from "@/lib/server/pythPost";
import { requireAccount } from "@/lib/server/session";

export const POST = handle(async () => {
  const accountId = await requireAccount();
  const service = getPricePost();
  if (!service) throw new HttpError(503, "unavailable", "Price posting is off on this deployment.");
  return json(await service.request(accountId));
});
