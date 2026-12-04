import { handle, json } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";
import { listReceipts } from "@/lib/server/store";

export const GET = handle(async () => json({ receipts: listReceipts(await requireAccount(), 100) }));
