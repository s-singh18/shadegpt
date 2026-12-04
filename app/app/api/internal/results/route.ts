// Agent only: one batch of sealed results per tick.
import { ResultsBatch } from "@shade/shared";
import { handle, json, readBody } from "@/lib/server/http";
import { requireInternal } from "@/lib/server/session";
import { applyResults } from "@/lib/server/store";

export const POST = handle(async (req: Request) => {
  requireInternal(req);
  applyResults(await readBody(req, ResultsBatch, 20_000_000));
  return json({ ok: true });
});
