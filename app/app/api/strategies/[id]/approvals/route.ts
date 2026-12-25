// Clear one agent's approval history. Proposals still waiting on the user, or approved and not yet executed, stay.
import { handle, json } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";
import { clearApprovalHistory } from "@/lib/server/store";

export const DELETE = handle(async (_req: Request, ctx: RouteContext<"/api/strategies/[id]/approvals">) => {
  const accountId = await requireAccount();
  const { id } = await ctx.params;
  return json({ ok: true, cleared: clearApprovalHistory(accountId, id) });
});
