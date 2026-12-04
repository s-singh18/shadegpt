// Agent only: everything it needs this tick, all sealed.
import { handle, json } from "@/lib/server/http";
import { requireInternal } from "@/lib/server/session";
import { agentWork } from "@/lib/server/store";

export const GET = handle(async (req: Request) => {
  requireInternal(req);
  return json(agentWork());
});
