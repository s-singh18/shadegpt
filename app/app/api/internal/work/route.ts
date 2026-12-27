// Agent only: everything it needs this tick, all sealed.
import { handle, json } from "@/lib/server/http";
import { requireInternal } from "@/lib/server/session";
import { agentWork } from "@/lib/server/store";

export const GET = handle(async (req: Request) => {
  requireInternal(req);
  // ?since=<cursor> from the agent's last fetch: only strategies changed since are sent in full.
  const since = new URL(req.url).searchParams.get("since");
  return json(agentWork(since !== null && /^\d+$/.test(since) ? Number(since) : undefined));
});
