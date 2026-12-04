import { handle, json } from "@/lib/server/http";
import { issueChallenge } from "@/lib/server/session";

export const POST = handle(async () => json(issueChallenge()));
