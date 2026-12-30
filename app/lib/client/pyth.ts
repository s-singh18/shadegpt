// Ask our server to post fresh Pyth prices (POST /api/pyth/post) just before a transaction that needs
// them: SOL's for a swap, every market's for a perps order. No order data goes with it. Resolves false when
// posting is off on this deployment, so the transaction still refreshes from whatever account is freshest.
export type PriceSet = "sol" | "perps";
export async function postFreshPrice(prices: PriceSet): Promise<boolean> {
  const res = await fetch("/api/pyth/post", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prices }) });
  if (res.status === 503 || res.status === 404) return false;
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(`Couldn't post a fresh price: ${body?.error?.message ?? res.status}. Nothing was sent; try again.`);
  }
  return true;
}
