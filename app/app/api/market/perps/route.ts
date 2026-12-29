// GET /api/market/perps: the last price and 24 h range of every perps market (lib/server/marketData.ts).
import { connection } from "next/server";
import { handle, json } from "@/lib/server/http";
import { marketData } from "@/lib/server/marketData";

export const GET = handle(async () => {
  await connection();
  return json({ markets: await marketData().tickers() });
});
