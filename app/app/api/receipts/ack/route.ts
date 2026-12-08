// The user's browser has archived these receipts into its local long-term memory. The server
// keeps them for RECEIPT_RETENTION_MS more, so other devices can still catch up, then prunes them.
import { z } from "zod";
import { handle, json, readBody } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";
import { ackReceipts } from "@/lib/server/store";

const Body = z.object({ ids: z.array(z.uuid()).max(500) });

export const POST = handle(async (req: Request) => {
  const accountId = await requireAccount();
  const { ids } = await readBody(req, Body, 32_000);
  return json({ acked: ackReceipts(accountId, ids) });
});
