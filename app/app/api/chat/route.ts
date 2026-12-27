// Agent chat: queue one turn, sealed to the enclave in the browser. We can't read it.
import { ChatSubmit } from "@shade/shared";
import { submitChat } from "@/lib/server/chatStore";
import { handle, json, readBody } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";

export const POST = handle(async (req: Request) => {
  const accountId = await requireAccount();
  const b = await readBody(req, ChatSubmit, 200_000);
  submitChat(accountId, b.id, b.envelope);
  return json({ id: b.id });
});
