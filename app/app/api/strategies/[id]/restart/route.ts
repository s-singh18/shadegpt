// Restart an agent: wipe its memory, checkpoint, approvals and receipts; keep its brief, levers and name.
import { handle, json } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";
import { restartStrategy } from "@/lib/server/store";

export const POST = handle(async (_req: Request, ctx: RouteContext<"/api/strategies/[id]/restart">) => {
  const accountId = await requireAccount();
  const { id } = await ctx.params;
  restartStrategy(accountId, id);
  return json({ ok: true });
});
