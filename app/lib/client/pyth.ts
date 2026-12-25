// Ask our server to post a fresh Pyth SOL/USD price (POST /api/pyth/post) just before a private swap
// is sent. No order data goes with it. Resolves false when posting is off on this deployment, so the
// swap still goes out and refreshes from whatever Pyth account is freshest.
export async function postFreshPrice(): Promise<boolean> {
  const res = await fetch("/api/pyth/post", { method: "POST", credentials: "same-origin" });
  if (res.status === 503 || res.status === 404) return false;
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(`Couldn't post a fresh price: ${body?.error?.message ?? res.status}. Nothing was sent; try again.`);
  }
  return true;
}
