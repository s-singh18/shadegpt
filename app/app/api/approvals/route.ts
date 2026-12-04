import { handle, json } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";
import { listApprovals } from "@/lib/server/store";

export const GET = handle(async () => json({ approvals: listApprovals(await requireAccount()) }));
