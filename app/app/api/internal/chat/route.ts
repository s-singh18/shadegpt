// Agent only: pull sealed chat turns, push sealed replies. Logs carry counts only.
import { ChatResults } from "@shade/shared";
import { claimChatWork, saveChatReplies } from "@/lib/server/chatStore";
import { handle, json, readBody } from "@/lib/server/http";
import { requireInternal } from "@/lib/server/session";

export const GET = handle(async (req: Request) => {
  requireInternal(req);
  return json(claimChatWork());
});

export const POST = handle(async (req: Request) => {
  requireInternal(req);
  const saved = saveChatReplies(await readBody(req, ChatResults, 2_000_000));
  return json({ saved });
});
