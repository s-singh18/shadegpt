import { NearAccountId, SignedMessage } from "@shade/shared";
import { z } from "zod";
import { handle, json, readBody } from "@/lib/server/http";
import { signIn } from "@/lib/server/session";

const Body = SignedMessage.extend({ accountId: NearAccountId, nonce: z.string().max(64) });

export const POST = handle(async (req: Request) => {
  const accountId = await signIn(await readBody(req, Body, 4096));
  return json({ accountId });
});
