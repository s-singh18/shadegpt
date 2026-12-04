import { getConfig } from "@/lib/server/config";
import { handle, json } from "@/lib/server/http";
import { currentAccount } from "@/lib/server/session";

export const GET = handle(async () => json({ accountId: await currentAccount(), deposits: getConfig().deposits }));
