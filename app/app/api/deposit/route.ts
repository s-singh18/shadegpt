// Funding: a 1Click deposit address that delivers an asset into the user's NEAR Intents balance.
// The call goes out from our server, not the browser, so 1Click sees our IP rather than the user's.
import { ASSET_INFO, Asset, toBaseUnits } from "@shade/shared";
import { z } from "zod";
import { getConfig } from "@/lib/server/config";
import { HttpError, handle, json, readBody } from "@/lib/server/http";
import { requireAccount } from "@/lib/server/session";

const Body = z.object({ asset: Asset, amount: z.number().positive().max(1e9), refundAddress: z.string().min(10).max(128) });

export const POST = handle(async (req: Request) => {
  const accountId = await requireAccount();
  const b = await readBody(req, Body, 2048);
  const cfg = getConfig();
  if (cfg.deposits === "mock") {
    return json({ mode: "mock", note: "Mock market: every new account starts with 10,000 USDC in the agent's mock ledger. No deposit needed." });
  }
  const assetId = ASSET_INFO[b.asset].assetId;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cfg.oneClick.jwt) headers.Authorization = `Bearer ${cfg.oneClick.jwt}`;
  const res = await fetch(`${cfg.oneClick.baseUrl}/v0/quote`, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      dry: false,
      swapType: "EXACT_INPUT",
      slippageTolerance: 50,
      originAsset: assetId,
      depositType: "ORIGIN_CHAIN",
      destinationAsset: assetId,
      amount: toBaseUnits(b.asset, b.amount),
      refundTo: b.refundAddress,
      refundType: "ORIGIN_CHAIN",
      recipient: accountId,
      recipientType: "INTENTS",
      deadline: new Date(Date.now() + 60 * 60_000).toISOString(),
    }),
  });
  if (!res.ok) throw new HttpError(502, "unavailable", `1Click refused the deposit quote (${res.status}).`);
  const q = (await res.json()) as { quote?: { depositAddress?: string; amountInFormatted?: string; amountOutFormatted?: string; deadline?: string } };
  if (!q.quote?.depositAddress) throw new HttpError(502, "unavailable", "1Click returned no deposit address.");
  return json({
    mode: "live",
    chain: ASSET_INFO[b.asset].chain,
    depositAddress: q.quote.depositAddress,
    amountIn: q.quote.amountInFormatted ?? null,
    amountOut: q.quote.amountOutFormatted ?? null,
    deadline: q.quote.deadline ?? null,
  });
});
