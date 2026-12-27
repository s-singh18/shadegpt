"""Fees against estimated arbitrage loss (LVR) for large Orca pools, from 30 days of 5-minute candles.
Not meaningful for pegged pairs: their 5-minute price only bounces between ticks, which reads as variance."""
import json, math, time, urllib.request, sys
def orca_top():
    req = urllib.request.Request("https://api.orca.so/v2/solana/pools?sortBy=tvl&sortDirection=desc&size=60", headers={"User-Agent": "lp-research/1.0"})
    with urllib.request.urlopen(req, timeout=40) as r: return json.load(r)["data"]
top = orca_top()
want = ["Czfq3x", "HxA6SK", "GTHKH8", "2TAgfo", "CeaZcx", "HktfL7", "31KrYU", "Hp53XE", "4v8ufj", "BofA2V", "9tXiuR", "B5EwJV"]
def get(url):
    for attempt in range(7):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "lp-research/1.0", "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=30) as r: return json.load(r)
        except Exception as e:
            time.sleep(10 + 8*attempt)
    return None
print(f"{'pool':<16}{'fee%':>6}{'TVL $M':>8}{'vol%/yr':>9}{'feeAPR%':>9}{'fees/LVR':>10}{'days>1':>8}")
for p in top:
    if not any(p["address"].startswith(w) for w in want): continue
    bars = {}; before = None; meta = None
    for _ in range(9):
        url = f"https://api.geckoterminal.com/api/v2/networks/solana/pools/{p['address']}/ohlcv/minute?aggregate=5&limit=1000&currency=token"
        if before: url += f"&before_timestamp={before}"
        j = get(url)
        if not j: break
        rows = j["data"]["attributes"]["ohlcv_list"]; meta = j["meta"]
        if not rows: break
        for r in rows: bars[int(r[0])] = r
        before = min(int(r[0]) for r in rows); time.sleep(2.6)
    if len(bars) < 2000: print(p["address"][:6], "no data"); continue
    ks = sorted(bars); c = [bars[k][4] for k in ks]; v = [bars[k][5] for k in ks]
    span_days = (ks[-1]-ks[0])/86400
    dA, dB = p["tokenA"]["decimals"], p["tokenB"]["decimals"]
    L = int(p["liquidity"]) * 10 ** (-(dA+dB)/2)
    fee, prot = p["feeRate"]/1e6, p["protocolFeeRate"]/1e4
    # per-day fees (quote token) against LVR (quote token)
    byday = {}
    for i in range(1, len(ks)):
        d = ks[i]//86400; f, l = byday.get(d, (0.0, 0.0))
        r = math.log(c[i]/c[i-1]) if c[i] > 0 and c[i-1] > 0 else 0.0
        byday[d] = (f + fee*(1-prot)*v[i], l + r*r/8*2*L*math.sqrt(c[i]))
    F = sum(x[0] for x in byday.values()); Lv = sum(x[1] for x in byday.values())
    var = sum(math.log(c[i]/c[i-1])**2 for i in range(1, len(c)) if c[i] > 0 and c[i-1] > 0)
    wins = sum(1 for x in byday.values() if x[0] > x[1])
    s30 = p["stats"]["30d"]; apr = float(s30["fees"] or 0)*(1-prot)/float(p["tvlUsdc"])*12*100
    name = p["tokenA"]["symbol"] + "/" + p["tokenB"]["symbol"]
    print(f"{name:<16}{fee*100:>6.2f}{float(p['tvlUsdc'])/1e6:>8.2f}{math.sqrt(var/span_days*365)*100:>9.0f}{apr:>9.1f}{(F/Lv if Lv > 0 else float('inf')):>10.2f}{wins:>5}/{len(byday)}  [{span_days:.0f}d, gt base={meta['base']['symbol']}]", flush=True)
