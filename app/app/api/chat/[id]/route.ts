// Agent chat: the browser polls for the enclave's reply, sealed to its receipt key.
import { pollChat } from "@/lib/server/chatStore";
import { HttpError, handle, json } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const GET = handle(async (_req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const accountId = await requireAccount();
  const { id } = await ctx.params;
  if (!UUID.test(id)) throw new HttpError(400, "bad_request", "Bad chat id.");
  return json(pollChat(accountId, id));
});
