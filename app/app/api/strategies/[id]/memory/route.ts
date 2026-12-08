// The browser's long-term memory digest for one strategy, sealed to the enclave. One small blob,
// overwritten on each upload. The server can't open it.
import { SealedEnvelope } from "@shade/shared";
import { z } from "zod";
import { handle, json, readBody } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";
import { forgetStrategyMemory, saveStrategyMemory } from "@/lib/server/store";

const Body = z.object({ envelope: SealedEnvelope });

export const PUT = handle(async (req: Request, ctx: RouteContext<"/api/strategies/[id]/memory">) => {
  const accountId = await requireAccount();
  const { id } = await ctx.params;
  saveStrategyMemory(accountId, id, (await readBody(req, Body, 32_000)).envelope);
  return json({ ok: true });
});

/** The user pressed Forget: drop the long-term digest AND the enclave's short-term checkpoint. */
export const DELETE = handle(async (_req: Request, ctx: RouteContext<"/api/strategies/[id]/memory">) => {
  const accountId = await requireAccount();
  const { id } = await ctx.params;
  forgetStrategyMemory(accountId, id);
  return json({ ok: true });
});
