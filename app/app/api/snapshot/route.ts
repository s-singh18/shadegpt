import { handle, json } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";
import { getSnapshot } from "@/lib/server/store";

export const GET = handle(async () => json({ snapshot: getSnapshot(await requireAccount()) }));
