// GET /api/market/candles?symbol=SOL&tf=15m: recent candles for the Perps chart (lib/server/marketData.ts).
import { z } from "zod";
import { PERP_SYMBOLS, TIMEFRAMES } from "@/lib/perps/markets";
import { HttpError, handle, json } from "@/lib/server/http";
import { marketData } from "@/lib/server/marketData";

const Query = z.object({ symbol: z.enum(PERP_SYMBOLS), tf: z.enum(TIMEFRAMES) });

export const GET = handle(async (req: Request) => {
  const q = Query.safeParse(Object.fromEntries(new URL(req.url).searchParams));
  if (!q.success) throw new HttpError(400, "bad_request", "Unknown market or timeframe.");
  return json({ candles: await marketData().candles(q.data.symbol, q.data.tf) });
});
