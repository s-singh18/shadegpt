"""Download the Orca SOL/USDC pool's 5-minute candles from GeckoTerminal into bars5m.json (see bt.py)."""
import json, time, urllib.request, sys
POOL = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"
DAYS = 90
def get(url):
    for attempt in range(6):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "lp-research/1.0", "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        except Exception as e:
            print("retry", attempt, e, file=sys.stderr); time.sleep(8 + 6 * attempt)
    raise SystemExit("fetch failed: " + url)
bars = {}
before = None
target = DAYS * 288
while len(bars) < target:
    url = f"https://api.geckoterminal.com/api/v2/networks/solana/pools/{POOL}/ohlcv/minute?aggregate=5&limit=1000&currency=usd"
    if before: url += f"&before_timestamp={before}"
    rows = get(url)["data"]["attributes"]["ohlcv_list"]
    if not rows: break
    n0 = len(bars)
    for r in rows: bars[int(r[0])] = r
    before = min(int(r[0]) for r in rows)
    print(len(bars), before, file=sys.stderr)
    if len(bars) == n0: break
    time.sleep(2.6)
out = [bars[k] for k in sorted(bars)]
json.dump(out, open("bars5m.json", "w"))
print("bars", len(out), "from", out[0][0], "to", out[-1][0])
