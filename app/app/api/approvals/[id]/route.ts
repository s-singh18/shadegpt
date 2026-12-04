// Approve or reject a copilot proposal. An approval carries the wallet's NEP-413 signature over
// the proposal hash. We can't read the proposal, so the enclave verifies the signature before it
// acts. Here we only check the shape and record the decision.
import { ApprovalSignature } from "@shade/shared";
import { z } from "zod";
import { HttpError, handle, json, readBody } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";
import { decideApproval } from "@/lib/server/store";

const Body = z.object({ decision: z.enum(["approve", "reject"]), signed: ApprovalSignature.nullable() });

export const POST = handle(async (req: Request, ctx: RouteContext<"/api/approvals/[id]">) => {
  const accountId = await requireAccount();
  const { id } = await ctx.params;
  const b = await readBody(req, Body, 4096);
  if (b.decision === "approve" && !b.signed) throw new HttpError(400, "bad_request", "Approval needs a wallet signature.");
  decideApproval(accountId, id, b.decision, b.decision === "approve" ? b.signed : null);
  return json({ ok: true });
});
