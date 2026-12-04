import { StrategyStatus } from "@shade/shared";
import { z } from "zod";
import { handle, json, readBody } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";
import { deleteStrategy, setStrategyStatus } from "@/lib/server/store";

const Body = z.object({ status: StrategyStatus });

export const PATCH = handle(async (req: Request, ctx: RouteContext<"/api/strategies/[id]">) => {
  const accountId = await requireAccount();
  const { id } = await ctx.params;
  setStrategyStatus(accountId, id, (await readBody(req, Body, 1024)).status);
  return json({ ok: true });
});

export const DELETE = handle(async (_req: Request, ctx: RouteContext<"/api/strategies/[id]">) => {
  const accountId = await requireAccount();
  const { id } = await ctx.params;
  deleteStrategy(accountId, id);
  return json({ ok: true });
});
