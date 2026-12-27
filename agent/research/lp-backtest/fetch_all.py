"""Download everything the LP backtests use into data/, once. Standard library only, Python 3.9+.

    python3 fetch_all.py              # screen + every pool (about 75 minutes: GeckoTerminal's public API
                                      # allows 5 calls a minute, ratelimit-limit: 5, on 2026-12-26)
    python3 fetch_all.py --only NAME  # refetch one pool (NAME as in data/index.json, e.g. SOL-USDC)

Resumable: every page is kept in data/.pages/ as it arrives, so a rerun picks up where it stopped.

Writes:
    data/orca_top.json         Orca's top 60 pools by TVL (the API's own objects)
    data/screen.json           30-day fees/LVR for each non-stable top-60 pool, from hourly candles
    data/index.json            the pools the backtests use, with how each was chosen
    data/<NAME>/meta.json      the venue's pool object (Orca API, or Meteora's DLMM API)
    data/<NAME>/bars5m.json    [ts, open, high, low, close, volume] 5-minute bars, as far back as the
                               public API serves (180 days), for the pools that decide (FIVE_MIN).
    data/<NAME>/bars15m.json   the same in 15-minute bars for the other pools (a third of the calls).
                               Price is token B per token A (Orca's own orientation), volume in token B.
    data/<NAME>/tvl.json       DefiLlama's daily TVL history for the pool, [[ts, tvl_usd], ...], or []
    data/SOL-USDC/bars1m.json  1-minute bars for the last 7 days, for the verifier's robustness check

Sub-agents work from data/ and never fetch. Every download is public market data.
"""
import json, math, os, sys, time, urllib.request, urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "data")
UA = {"User-Agent": "lp-research/1.0", "Accept": "application/json"}
GT = "https://api.geckoterminal.com/api/v2/networks/solana/pools"
DAYS = 180
SOL = "So11111111111111111111111111111111111111112"

# The fixed set, chosen in the plan. Each is the highest-TVL Orca pool for its pair on 2026-12-26.
CORE = [
    ("SOL-USDC", "orca", "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"),
    ("SOL-ZEC", "orca", "2TAgfogn8JRwwTnsGKUa6WUT5Xdv1iMEzfEDMor68X9C"),
    ("SOL-whETH", "orca", "HktfL7iwGKT5QHjywQkcDnZXScoh811k7akrMZJkCcEF"),
    ("cbBTC-USDC", "orca", "HxA6SKW5qA4o12fjVgTpXdq2YnZ5Zv1s7SB4FFomsyLM"),
    ("SOL-ORCA", "orca", "Hxw77h9fEx598afiiZunwHaX3vYu9UskDk9EpPNZp1mG"),
    ("SOL-JitoSOL", "orca", "Hp53XEtt4S8SvPCXarsLSdGfZBuUr5mMmZmX2DRNXQKp"),
    ("SOL-USDC-meteora", "meteora", "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6"),
]
# 5-minute bars for the pools the decision rests on; 15-minute for the rest.
FIVE_MIN = {"SOL-USDC", "SOL-ZEC", "SOL-whETH", "SOL-JLP"}
# The screen read 4,684 for KMNO/USDC: a data artifact (near-flat price), not a pool to model.
SKIP = {"KMNO-USDC"}
EXCLUDE_SYMBOLS = {"GALA"}  # an exploit (Sohil, 2026-12-26)
STABLE_HINTS = ("USD", "EUR")
STABLE_SYMBOLS = {"USDT", "PRIME", "AUTO", "CASH", "PYUSD", "USDG", "USX", "USDY", "OUSD"}

_last_gt = [0.0]


def get(url, gt=False, tries=8):
    if gt:  # 5 calls a minute (ratelimit-limit: 5)
        wait = 12.5 - (time.time() - _last_gt[0])
        if wait > 0:
            time.sleep(wait)
    for attempt in range(tries):
        try:
            if gt:
                _last_gt[0] = time.time()
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=40) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code in (400, 401, 404):
                return None
            if e.code == 429:
                reset = e.headers.get("ratelimit-reset")
                time.sleep(max(5.0, float(reset) - time.time() + 1) if reset else 30)
                continue
            time.sleep(15 + 10 * attempt)
        except Exception:
            time.sleep(8 + 6 * attempt)
    raise SystemExit("fetch failed: " + url)


def save(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f)
    os.replace(tmp, path)


def is_stable(sym):
    s = sym.upper()
    return s in STABLE_SYMBOLS or any(h in s for h in STABLE_HINTS)


def gt_bars(address, token_a, timeframe, aggregate, days, limit=1000):
    """Candles oriented as token B per token A (token=token_a, currency=token), oldest first.
    Every page is kept in data/.pages/: a rerun loads them, fetches only what is newer than the
    newest cached bar, then jumps past the cached span and continues backwards."""
    stop = int(time.time()) - days * 86400
    cache_dir = os.path.join(DATA, ".pages", f"{address}-{timeframe}{aggregate}")
    os.makedirs(cache_dir, exist_ok=True)
    bars = {}
    for f in os.listdir(cache_dir):
        if f.endswith(".json"):
            for r in json.load(open(os.path.join(cache_dir, f))):
                bars[int(r[0])] = r
    cmin = min(bars) if bars else None
    cmax = max(bars) if bars else None
    before, jumped = None, False
    while True:
        url = f"{GT}/{address}/ohlcv/{timeframe}?aggregate={aggregate}&limit={limit}&currency=token&token={token_a}"
        if before:
            url += f"&before_timestamp={before}"
        j = get(url, gt=True)
        rows = (j or {}).get("data", {}).get("attributes", {}).get("ohlcv_list") or []
        if not rows:
            break
        page = [[int(r[0])] + [float(x) for x in r[1:6]] for r in rows]
        save(os.path.join(cache_dir, f"{min(r[0] for r in page)}.json"), page)
        n0 = len(bars)
        for r in page:
            bars[r[0]] = r
        before = min(r[0] for r in page)
        if cmax is not None and not jumped and before <= cmax:
            before, jumped = cmin, True  # reached the cached span: continue from its oldest bar
        sys.stderr.write(f"\r  {timeframe}x{aggregate}: {len(bars)} bars back to {time.strftime('%Y-%m-%d', time.gmtime(before))}   ")
        if (len(bars) == n0 and not jumped) or before <= stop:
            break
        if jumped and len(bars) == n0 and before == cmin:
            continue
    sys.stderr.write("\n")
    return [bars[k] for k in sorted(bars) if k >= stop]


def orca_pool(address):
    j = get(f"https://api.orca.so/v2/solana/pools/{address}")
    return j.get("data", j) if j else None


def meteora_pool(address):
    return get(f"https://dlmm.datapi.meteora.ag/pools/{address}")


def mints(meta, venue):
    if venue == "orca":
        return meta["tokenMintA"], meta["tokenMintB"]
    return meta["token_x"]["address"], meta["token_y"]["address"]


def llama_tvl(llama, venue, mint_a, mint_b, tvl_now):
    """DefiLlama's TVL history: the pool on that project with the same two mints and the nearest TVL."""
    project = "orca-dex" if venue == "orca" else "meteora-dlmm"
    cands = [p for p in llama if p.get("chain") == "Solana" and p.get("project", "").startswith(project.split("-")[0])
             and set(p.get("underlyingTokens") or []) == {mint_a, mint_b}]
    if venue == "meteora":
        cands = [p for p in cands if "dlmm" in p.get("project", "")]
    if not cands or not tvl_now:
        return [], None
    best = min(cands, key=lambda p: abs(math.log(max(p["tvlUsd"], 1.0) / tvl_now)))
    if abs(math.log(max(best["tvlUsd"], 1.0) / tvl_now)) > math.log(1.5):  # no pool within 1.5x: not this one
        return [], None
    j = get(f"https://yields.llama.fi/chart/{best['pool']}")
    out = []
    for row in (j or {}).get("data", []):
        ts = int(time.mktime(time.strptime(row["timestamp"][:19], "%Y-%m-%dT%H:%M:%S")) - time.timezone)
        if row.get("tvlUsd") is not None:
            out.append([ts, float(row["tvlUsd"])])
    return out, best["pool"]


def screen(top):
    """30-day fees/LVR from hourly candles for each non-stable top-60 pool. Hourly variance reads
    lower than 5-minute variance (0.85 against 0.62 on SOL/USDC), so the cut-off is 0.8, not 1."""
    rows = []
    for p in top:
        a, b = p["tokenA"]["symbol"], p["tokenB"]["symbol"]
        name = f"{a}-{b}"
        if a in EXCLUDE_SYMBOLS or b in EXCLUDE_SYMBOLS:
            continue
        if is_stable(a) and is_stable(b):
            continue
        if float(p["tvlUsdc"]) < 250_000:
            continue
        print(f"screen {name} {p['address'][:8]}")
        bars = gt_bars(p["address"], p["tokenMintA"], "hour", 1, 30, limit=720)
        if len(bars) < 24 * 20:
            rows.append({"name": name, "address": p["address"], "note": "under 20 days of hourly bars"})
            continue
        dA, dB = p["tokenA"]["decimals"], p["tokenB"]["decimals"]
        L = int(p["liquidity"]) * 10 ** (-(dA + dB) / 2)
        fee, prot = p["feeRate"] / 1e6, p["protocolFeeRate"] / 1e4
        F = Lv = 0.0
        for i in range(1, len(bars)):
            c0, c1 = bars[i - 1][4], bars[i][4]
            if c0 <= 0 or c1 <= 0:
                continue
            F += fee * (1 - prot) * bars[i][5]
            Lv += math.log(c1 / c0) ** 2 / 8 * 2 * L * math.sqrt(c1)
        rows.append({"name": name, "address": p["address"], "tvl": float(p["tvlUsdc"]), "fee": fee,
                     "adaptiveFee": bool(p.get("adaptiveFeeEnabled")), "hasWarning": bool(p.get("hasWarning")),
                     "feesOverLvrHourly": F / Lv if Lv > 0 else None, "days": (bars[-1][0] - bars[0][0]) / 86400})
    return rows


def fetch_pool(name, venue, address, llama, minute=False):
    five = name in FIVE_MIN
    print(f"pool {name} ({venue} {address[:8]})")
    meta = orca_pool(address) if venue == "orca" else meteora_pool(address)
    if not meta:
        print("  no pool metadata; skipped")
        return None
    ma, mb = mints(meta, venue)
    tvl_now = float(meta.get("tvlUsdc") or meta.get("tvl") or meta.get("liquidity") or 0)
    bars = gt_bars(address, ma, "minute", 5 if five else 15, DAYS)
    tvl, llama_id = llama_tvl(llama, venue, ma, mb, tvl_now)
    d = os.path.join(DATA, name)
    save(os.path.join(d, "meta.json"), meta)
    save(os.path.join(d, "bars5m.json" if five else "bars15m.json"), bars)
    save(os.path.join(d, "tvl.json"), tvl)
    if minute:
        save(os.path.join(d, "bars1m.json"), gt_bars(address, ma, "minute", 1, 7))
    print(f"  {len(bars)} bars, {len(tvl)} TVL days (DefiLlama {llama_id or 'none'})")
    return {"name": name, "venue": venue, "address": address, "bars": len(bars), "barMinutes": 5 if five else 15, "tvlDays": len(tvl), "llamaPool": llama_id,
            "fetchedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}


def main():
    os.makedirs(DATA, exist_ok=True)
    only = sys.argv[sys.argv.index("--only") + 1] if "--only" in sys.argv else None
    llama = (get("https://yields.llama.fi/pools") or {}).get("data", [])
    index_path = os.path.join(DATA, "index.json")
    index = json.load(open(index_path)) if os.path.exists(index_path) else {"pools": []}
    if only:
        entry = next(p for p in index["pools"] if p["name"] == only)
        new = fetch_pool(entry["name"], entry["venue"], entry["address"], llama, minute=only == "SOL-USDC")
        index["pools"] = [new if p["name"] == only else p for p in index["pools"]]
        save(index_path, index)
        return
    screen_path = os.path.join(DATA, "screen.json")
    if os.path.exists(screen_path):  # the screen is 60 calls: reuse a finished one
        rows = json.load(open(screen_path))
    else:
        top = get("https://api.orca.so/v2/solana/pools?sortBy=tvl&sortDirection=desc&size=60")["data"]
        save(os.path.join(DATA, "orca_top.json"), top)
        rows = screen(top)
        save(screen_path, rows)
    pools = [(n, v, a, "core") for n, v, a in CORE]
    core_addresses = {a for _, _, a in CORE}
    for r in rows:
        ratio = r.get("feesOverLvrHourly")
        if ratio and ratio >= 0.8 and not r.get("hasWarning") and r["address"] not in core_addresses and r["name"] not in SKIP:
            pools.append((r["name"], "orca", r["address"], f"screen: hourly fees/LVR {ratio:.2f}"))
    pools.sort(key=lambda p: (p[0] not in FIVE_MIN, p[3] != "core"))
    index = {"pools": [], "holdoutDays": 30, "days": DAYS}
    for name, venue, address, why in pools:
        p = fetch_pool(name, venue, address, llama, minute=name == "SOL-USDC")
        if p:
            p["why"] = why
            index["pools"].append(p)
            save(index_path, index)
    print("done:", ", ".join(p["name"] for p in index["pools"]))


if __name__ == "__main__":
    main()
