"""Family 1: POOLS AND PAIRS. Which pool should the first live agent use?

Every number here is on the tuning window (h.score(..., window="tune") or windows inside p.tune);
the analysis never reads bars at or after p.holdout_start. The policies are causal and pool-agnostic
(waits are in hours and turned into bars from the pool they run on), so a verifier can run them on
the held-out window of any pool.

Verifier usage:
    import harness as h, family1_pools as f
    for t in f.top3():                       # same list as results/family1_pools.json "top3"
        p = h.load(t["pool"])
        r = h.score(lambda: getattr(f, t["fn"])(**t["kwargs"]), p, "holdout", holdout=True, cap=f.cap_for(p))

    python3 family1_pools.py                 # every Orca pool in data/, writes results/family1_pools.json

Position size: $50 (cap_for(p) = $50 in token B, from the pool's own TVL snapshot). The harness
default cap of 10,000 token B is $600k+ on pools whose token B is not a dollar (SOL/JitoSOL,
SOL/JLP, ...), which dilutes the position's share of a small pool. At $50 the share is negligible
everywhere, so this matches the live position.
"""
import json, math, os, sys, time
import harness as h
import baseline as bl

OUT = os.path.join(h.HERE, "results", "family1_pools.json")
CAP_USD = 50.0
STABLES = {"USDC", "USDT", "USDG", "PYUSD"}
SOL_LIKE = {"SOL", "JitoSOL", "mSOL", "bSOL", "JupSOL", "INF", "PSOL", "hSOL", "jupSOL", "bbSOL", "dSOL"}
N_VARIANTS = [0]  # every (strategy, pool, window size) scored, thirds included


# ---- policies (pool-agnostic: waits in hours) -------------------------------------------------

def recenter_h(w, wait_h=1.0):
    """h.recenter, with the wait in hours (read from the pool the policy runs on)."""
    inner = {}

    def pol(s, p, i, st, first):
        if "f" not in inner:
            inner["f"] = h.recenter(w, h.hours(p, wait_h))
        inner["f"](s, p, i, st, first)
    return pol


def fallback_like(w=0.05, wait_h=1.0, on=1.3, off=1.0, gate=True):
    """The live fallback (gate on trailing 24 h fees/LVR, recentre ±w after wait_h) on any pool.
    gate=False: the recentre alone, always in the market."""
    if not gate:
        return recenter_h(w, wait_h)
    return h.gated(lambda: recenter_h(w, wait_h), on, off)


def volscaled_h(k=2.0, wait_h=1.0):
    """h.volscaled (width k x trailing 24 h sigma), ungated, with the wait in hours."""
    inner = {}

    def pol(s, p, i, st, first):
        if "f" not in inner:
            inner["f"] = h.volscaled(k, 1.0, h.hours(p, wait_h))
        inner["f"](s, p, i, st, first)
    return pol


def with_fee_tally(policy, tally):
    """Wrap a policy to add up the fees it earns (the simulator folds collected fees into the wallet)."""
    tally["fees"] = 0.0
    last = [0.0]

    def pol(s, p, i, st, first):
        if not first:
            tally["fees"] += s.fees - last[0]
        policy(s, p, i, st, first)
        last[0] = s.fees
    return pol


# ---- helpers ------------------------------------------------------------------------------------

def b_usd_now(p):
    """Token B's dollar price from the pool's own TVL snapshot (only used to size the position)."""
    if p.symB in STABLES:
        return 1.0
    m = p.meta
    tvl_b = int(m["tokenBalanceA"]) / 10 ** p.decA * float(m["price"]) + int(m["tokenBalanceB"]) / 10 ** p.decB
    return float(m["tvlUsdc"]) / tvl_b


def cap_for(p):
    return CAP_USD / b_usd_now(p)


def pegged(p):
    return p.symA in SOL_LIKE and p.symB in SOL_LIKE


def score(factory, p, window="tune"):
    N_VARIANTS[0] += 1
    tally = {}
    r = h.score(lambda: with_fee_tally(factory(), tally), p, window, cap=cap_for(p))
    yrs = r["days"] / 365
    r["fee_apr"] = tally["fees"] / cap_for(p) / yrs * 100
    return r


def thirds(factory, p):
    a, b = p.tune
    k = (b - a) // 3
    return [score(factory, p, (a + j * k, a + (j + 1) * k)) for j in range(3)]


def brief(r, keep_daily=False):
    out = {k: (round(v, 4) if isinstance(v, float) else v) for k, v in r.items() if k != "daily_excess"}
    lo, tot, hi = h.bootstrap_ci(r["daily_excess"])
    out["excess_ci"] = [round(lo, 3), round(hi, 3)]
    if keep_daily:
        out["daily_excess"] = r["daily_excess"]
    return out


def tvl_info(p):
    a, b = p.tune
    path = os.path.join(h.DATA, p.name, "tvl.json")
    rows = [r for r in json.load(open(path)) if r[1]] if os.path.exists(path) else []
    t0, t1 = p.ts[a], p.ts[b]
    w = [v for t, v in rows if t0 <= t < t1]
    clamped = 0
    if p.liq_source == "defillama-tvl":
        clamped = sum(1 for i in range(a, b) if abs(p.L[i] / p.L_now - 0.2) < 1e-9 or abs(p.L[i] / p.L_now - 5.0) < 1e-9)
    return {
        "tvl_now_usd": round(float(p.meta.get("tvlUsdc", 0))),
        "tvl_tune_min_usd": round(min(w)) if w else None,
        "tvl_tune_max_usd": round(max(w)) if w else None,
        "liq_clamped_pct_of_tune_bars": round(100 * clamped / (b - a), 1),
        "zero_volume_bars_pct": round(100 * sum(1 for v in p.V[a:b] if v == 0) / (b - a), 1),
    }


def fee_lvr_split(p):
    """bl.pool_stats plus the two sides of the ratio annualised: full-range fee yield and LVR (σ²/8)."""
    a, b = p.tune
    bpd = p.bars_per_day
    fee = lvr = 0.0
    days = 0
    for d0 in range(a, b - bpd + 1, bpd):
        d1 = d0 + bpd
        P = p.C[d1 - 1]
        fee += p.fee * (1 - p.prot) * (p.cum_v[d1] - p.cum_v[d0]) / (2 * p.L[d1 - 1] * P ** 0.5)
        lvr += (p.cum_r2[d1] - p.cum_r2[d0]) / 8
        days += 1
    return {"fullrange_fee_apr": fee / days * 365 * 100, "lvr_apr": lvr / days * 365 * 100}


# ---- pair ratio volatility (15-minute bars, aligned by time, tuning windows only) ----------------

def series(name):
    p = h.load(name, bar_minutes=15)
    a, b = p.tune
    return p, {p.ts[i]: p.C[i] for i in range(a, b)}


def _vol(xs, per_year):
    rs = [math.log(xs[i] / xs[i - 1]) for i in range(1, len(xs))]
    if len(rs) < 2:
        return None, rs
    return math.sqrt(sum(r * r for r in rs) / len(rs) * per_year) * 100, rs


def _corr(x, y):
    n = min(len(x), len(y))
    x, y = x[:n], y[:n]
    mx, my = sum(x) / n, sum(y) / n
    sxy = sum((a - mx) * (b - my) for a, b in zip(x, y))
    sxx = sum((a - mx) ** 2 for a in x)
    syy = sum((b - my) ** 2 for b in y)
    return sxy / math.sqrt(sxx * syy) if sxx and syy else None


def pair_vols(ts, ratio, leg1, leg2):
    """Annualised vol (%) of the ratio and of each leg in USD, at 15 minutes and from daily closes."""
    out = {}
    for label, step in (("15m", 1), ("daily", 96)):
        idx = list(range(0, len(ts), step))
        per_year = 365 * 96 / step
        vr, _ = _vol([ratio[i] for i in idx], per_year)
        v1, r1 = _vol([leg1[i] for i in idx], per_year)
        v2, r2 = _vol([leg2[i] for i in idx], per_year)
        out[label] = {"ratio_vol": vr, "leg1_usd_vol": v1, "leg2_usd_vol": v2, "leg_corr": _corr(r1, r2)}
    return out


def pair_analysis(names):
    _, sol = series("SOL-USDC")
    res = {}
    for name in names:
        if name in ("SOL-USDC", "SOL-USDC-meteora"):
            continue
        try:
            p, s = series(name)
        except FileNotFoundError:
            continue
        if p.symA == "SOL" and p.symB not in STABLES:
            ts = sorted(t for t in s if t in sol)
            ratio = [s[t] for t in ts]                       # B per SOL
            leg1 = [sol[t] for t in ts]                      # SOL in USD
            leg2 = [sol[t] / s[t] for t in ts]               # B in USD, implied
            res[name] = {"legs": ["SOL", p.symB], "bars": len(ts), "source": "pool price vs SOL-USDC", **pair_vols(ts, ratio, leg1, leg2)}
        elif p.symB == "JitoSOL" and p.symA != "SOL":
            try:
                _, sj = series("SOL-JitoSOL")                # JitoSOL per SOL
            except FileNotFoundError:
                continue
            ts = sorted(t for t in s if t in sol and t in sj)
            jito_usd = [sol[t] / sj[t] for t in ts]
            ratio = [s[t] for t in ts]                       # JitoSOL per A
            res[name] = {"legs": [p.symA, "JitoSOL"], "bars": len(ts), "source": "pool price vs SOL-USDC and SOL-JitoSOL",
                         **pair_vols(ts, ratio, [ratio[k] * jito_usd[k] for k in range(len(ts))], jito_usd)}
    try:
        _, btc = series("cbBTC-USDC")
        ts = sorted(t for t in btc if t in sol)
        res["SOL-cbBTC (synthetic)"] = {"legs": ["SOL", "cbBTC"], "bars": len(ts), "source": "SOL-USDC / cbBTC-USDC (no pool downloaded)",
                                        **pair_vols(ts, [sol[t] / btc[t] for t in ts], [sol[t] for t in ts], [btc[t] for t in ts])}
    except FileNotFoundError:
        pass
    return res


# ---- per-pool study -----------------------------------------------------------------------------

def variants():
    """The simple variants of the fallback tried on every pool (besides baseline.py's ten)."""
    return [
        ("fallback 1.3/1.0 ±5% 1h", dict(w=0.05, wait_h=1.0, on=1.3, off=1.0)),
        ("fallback 1.0/0.7 ±5% 1h", dict(w=0.05, wait_h=1.0, on=1.0, off=0.7)),
        ("fallback 1.3/1.0 ±10% 1h", dict(w=0.10, wait_h=1.0, on=1.3, off=1.0)),
        ("ungated ±5% 1h", dict(w=0.05, wait_h=1.0, gate=False)),
        ("ungated ±10% 1h", dict(w=0.10, wait_h=1.0, gate=False)),
    ]


def pegged_variants():
    return [
        ("ungated ±0.1% 1h", dict(w=0.001, wait_h=1.0, gate=False)),
        ("ungated ±0.25% 1h", dict(w=0.0025, wait_h=1.0, gate=False)),
        ("ungated ±0.5% 1h", dict(w=0.005, wait_h=1.0, gate=False)),
        ("ungated ±1% 24h", dict(w=0.01, wait_h=24.0, gate=False)),
    ]


def date_key(t):
    return time.strftime("%Y-%m-%d", time.gmtime(t))


def daily_by_date(r, p):
    """daily_excess keyed by the UTC date each day ends on (pools' windows start at different times)."""
    a = p.tune[0]
    return {date_key(p.ts[a] + (k + 1) * 86400): x for k, x in enumerate(r["daily_excess"])}


def study(name, ref_daily):
    p = h.load(name)
    p15 = h.load(name, bar_minutes=15)
    st15 = bl.pool_stats(p15)
    stn = bl.pool_stats(p)
    row = {
        "summary": h.summary(p), "pair": f"{p.symA}/{p.symB}", "fee_pct": p.fee * 100, "adaptive": p.adaptive,
        "approximate": p.adaptive, "pegged": pegged(p), "liq_source": p.liq_source, "bar_minutes": p.step // 60,
        "cap_token_b": cap_for(p), **tvl_info(p),
        "fees_over_lvr_15m": st15["fees_over_lvr"], "days_fees_ahead_15m": st15["days_fees_ahead"], "days": st15["days"],
        "ann_vol_pct_15m": st15["ann_vol_pct"], **{k + "_15m": v for k, v in fee_lvr_split(p15).items()},
        "fees_over_lvr_native": stn["fees_over_lvr"], "days_fees_ahead_native": stn["days_fees_ahead"], "ann_vol_pct_native": stn["ann_vol_pct"],
    }
    base = []
    for label, f in bl.strategies(p):
        base.append({"strategy": label, **brief(score(f, p))})
    row["baseline_strategies"] = base
    vs = []
    for label, kw in variants() + (pegged_variants() if pegged(p) else []):
        fac = lambda kw=kw: fallback_like(**kw)
        r = score(fac, p)
        th = thirds(fac, p)
        d = brief(r)
        d.update(strategy=label, fn="fallback_like", kwargs=kw,
                 thirds_excess=[round(t["excess"], 3) for t in th],
                 thirds_in_market=[round(t["in_market_days"], 2) for t in th],
                 thirds_hedged_apr=[round(t["hedged_apr"], 2) for t in th])
        if ref_daily is not None and not pegged(p):
            mine = daily_by_date(r, p)
            common = sorted(set(mine) & set(ref_daily))
            lo, tot, hi = h.bootstrap_ci([mine[k] - ref_daily[k] for k in common])
            d["vs_solusdc_fallback_same_dates"] = {"days": len(common), "low": round(lo, 3), "total": round(tot, 3), "high": round(hi, 3)}
        if pegged(p):
            yrs = r["days"] / 365
            a, b = p.tune
            P0, P1 = p.C[a], p.C[b - 1]
            d["vs_all_B_pct"] = r["ret"]                              # LP against holding only token B
            d["vs_all_A_pct"] = ((1 + r["ret"] / 100) * P0 / P1 - 1) * 100  # LP against holding only token A
            d["B_over_A_apr_pct"] = -math.log(P1 / P0) / yrs * 100   # token B's drift against A (staking yield)
        vs.append(d)
    # the fallback on 15-minute bars, so pools are compared at one bar size
    fac = lambda: fallback_like(0.05, 1.0, 1.3, 1.0)
    r15 = score(fac, p15)
    th15 = thirds(fac, p15)
    row["fallback_15m"] = {**brief(r15), "thirds_excess": [round(t["excess"], 3) for t in th15],
                           "thirds_in_market": [round(t["in_market_days"], 2) for t in th15]}
    row["variants"] = vs
    if not pegged(p):
        row["grid"] = grid(p)
    return row


GRID = [dict(w=w, wait_h=1.0, on=on, off=off) for w in (0.03, 0.05, 0.10) for on, off in ((1.2, 0.8), (1.3, 1.0), (1.5, 1.2))]


def grid(p):
    """A plateau check around the fallback: is a pool's result a point or a region?"""
    out = []
    for kw in GRID:
        fac = lambda kw=kw: fallback_like(**kw)
        r = score(fac, p)
        th = thirds(fac, p)
        out.append({"kwargs": kw, "excess": round(r["excess"], 3), "excess_ci": [round(x, 2) for x in h.bootstrap_ci(r["daily_excess"])[::2]],
                    "hedged_apr": round(r["hedged_apr"], 2), "in_market_days": round(r["in_market_days"], 1),
                    "thirds_excess": [round(t["excess"], 2) for t in th]})
    return out


def spearman(x, y):
    def rank(v):
        o = sorted(range(len(v)), key=lambda i: v[i])
        r = [0.0] * len(v)
        for k, i in enumerate(o):
            r[i] = k
        return r
    return _corr(rank(x), rank(y)) if len(x) > 2 else None


def pair_finding(pools, pairs):
    """Across non-pegged pools: ratio vol (daily closes; SOL-USDC and cbBTC-USDC are their own ratio)
    against fees/LVR (15 m), the fallback's excess and the ungated ±5% excess."""
    rows = []
    for n, r in pools.items():
        if r["pegged"]:
            continue
        if n in pairs:
            rv = pairs[n]["daily"]["ratio_vol"]
        else:  # a USD pair: the ratio is the pool price
            p = h.load(n, bar_minutes=15)
            a, b = p.tune
            rv, _ = _vol([p.C[i] for i in range(a, b, 96)], 365)
        v = {x["strategy"]: x for x in r["variants"]}
        rows.append({"pool": n, "ratio_vol_daily": rv, "fees_over_lvr_15m": r["fees_over_lvr_15m"],
                     "fullrange_fee_apr_15m": r["fullrange_fee_apr_15m"], "lvr_apr_15m": r["lvr_apr_15m"],
                     "fallback_excess": v["fallback 1.3/1.0 ±5% 1h"]["excess"], "ungated5_excess": v["ungated ±5% 1h"]["excess"],
                     "fallback_hedged_apr": v["fallback 1.3/1.0 ±5% 1h"]["hedged_apr"]})
    rv = [x["ratio_vol_daily"] for x in rows]
    corr = {k: spearman(rv, [x[k] for x in rows]) for k in ("fees_over_lvr_15m", "fullrange_fee_apr_15m", "fallback_excess", "ungated5_excess", "fallback_hedged_apr")}
    return {"rows": rows, "spearman_vs_ratio_vol": corr}


def main():
    t0 = time.time()
    idx = json.load(open(os.path.join(h.DATA, "index.json")))["pools"]
    names = [x["name"] for x in idx if x["venue"] == "orca" and os.path.exists(os.path.join(h.DATA, x["name"], "meta.json"))]
    why = {x["name"]: x["why"] for x in idx}
    if sys.argv[1:]:
        names = [n for n in names if n in sys.argv[1:]]
    # the reference: the fallback on SOL-USDC, day by day
    ps = h.load("SOL-USDC")
    ref = score(lambda: fallback_like(0.05, 1.0, 1.3, 1.0), ps)
    ref_daily = daily_by_date(ref, ps)
    pools = {}
    for n in names:
        print("...", n, flush=True)
        pools[n] = study(n, ref_daily)
        pools[n]["why"] = why.get(n)
        r = pools[n]
        fb = r["variants"][0]
        print(f"{n:<14} F/LVR15 {r['fees_over_lvr_15m']:.2f} ahead {r['days_fees_ahead_15m']}/{r['days']} vol {r['ann_vol_pct_15m']:.0f}% "
              f"fallback ex {fb['excess']:.2f} hedged {fb['hedged_apr']:.1f} mkt {fb['in_market_days']:.1f} thirds {fb['thirds_excess']}", flush=True)
    pairs = pair_analysis(names)
    finding = pair_finding(pools, pairs)
    out = {"window": "tune", "cap_usd": CAP_USD, "bar_minutes_for_cross_pool": 15, "reference_fallback_SOL_USDC": brief(ref),
           "pools": pools, "pairs": pairs, "pair_finding": finding, "n_variants": N_VARIANTS[0], "seconds": round(time.time() - t0)}
    out["top3"] = top3_metrics()
    out["notes"] = NOTES
    json.dump(out, open(OUT, "w"), indent=1)
    print("variants scored:", N_VARIANTS[0], "seconds", out["seconds"])


NOTES = {
    "answer_q4": "SOL-JLP is the only pool where the unchanged fallback is reliably positive on tuning: excess +5.8% "
                 "[1.1, 10.1], hedged +7.3% APR, 66 days in market, thirds +3.4/+2.7/-0.3 (the last third is ~1 day in market), "
                 "and all 9 grid neighbours (w 3-10%, gates 1.2/0.8-1.5/1.2) positive with positive hedged APR. "
                 "Day by day against the SOL-USDC fallback on the same dates it is +1.1 [-20.7, 25.0]: better in reliability, "
                 "not significantly in size. SOL-USDC stays the safer first live pool for product reasons (deep, the tokens "
                 "the user already holds, no JLP issuer/perp-counterparty risk); SOL-JLP is the best second pool.",
    "pair_finding": "Across 10 non-pegged pools, lower ratio volatility goes with higher fees/LVR (Spearman -0.64) only because "
                    "fee yield falls with it (+0.83: volume scales with volatility); it does not carry over to results "
                    "(fallback excess +0.01, ungated -0.31, fallback hedged APR -0.15). SOL-JLP (24% daily ratio vol, legs 56%/34%, "
                    "corr 0.99) is the one case where it works; SOL-whETH (30%, corr 0.85) and synthetic SOL/cbBTC (32%) do not "
                    "earn more than SOL-USDC. JLP is ~half SOL by construction, so its low ratio vol is structural.",
    "staked_sol": "SOL-JitoSOL: the position's fee APR is 0.0-0.4% at any width (pool fee 0.01%, liquidity stacked at the peg); "
                  "JitoSOL drifted +4.8%/yr against SOL over the tuning window, so LP loses to holding JitoSOL by 1.0-2.6% in "
                  "147 days (half the staking yield given up, plus costs). Never worth it; depeg risk on top. JTO-JitoSOL is "
                  "not low-volatility (81% ratio vol) and loses.",
    "caveats": [
        "Pool selection used the holdout: the screen (data/screen.json) measured hourly fees/LVR over the last 30 days, which is the "
        "held-out window. SOL-JLP (screen 3.28), SOL-PUMP, SOL-PENGU, JTO-JitoSOL and JLP-USDC are in data/ because they scored well "
        "there, so a holdout pass on them is biased upward.",
        "Position size $50 (cap_for(p)); the harness default cap of 10,000 token B is $33k on SOL-JLP and cuts its fallback to "
        "+4.3% / hedged +3.3%. Pass cap=f.cap_for(p).",
        "15-minute-only pools (cbBTC-USDC, SOL-ORCA, SOL-PUMP, SOL-PENGU, JTO-JitoSOL, JLP-USDC, SOL-JitoSOL) run the gate on "
        "15-minute variance, which is looser than SOL-USDC's 5-minute gate (SOL-USDC fallback on 15-minute bars: +0.5%, 63 days in market).",
        "cbBTC-USDC's 15-minute vol (53%) is well above its daily-close vol (41%): bar noise; its fees/LVR is understated.",
        "Liquidity clamp (0.2x-5x of today) binds on 52% of SOL-ZEC's and 20% of SOL-PUMP's tuning bars (TVL grew from $74k and "
        "$534k): fees understated early there. SOL-JLP's TVL fell from $1.0-2.6M (tuning) to $0.46M now.",
        "No pool in data/ is adaptive-fee, so no number here is approximate for that reason. Meteora SOL-USDC skipped (family 5).",
        "Excess includes the path of the ratio (re-centring rebalances to 50/50): SOL-PUMP's +41-50% is mostly that, from a "
        "129%-vol memecoin pair, and swings from -12% to +50% across the grid.",
    ],
}


# The three pool+strategy combos for the verifier. Run: h.score(lambda: getattr(f, t["fn"])(**t["kwargs"]),
# h.load(t["pool"]), "holdout", holdout=True, cap=f.cap_for(p)). cap matters on SOL-JLP (token B is JLP).
TOP3 = [
    {"rank": 1, "pool": "SOL-JLP", "fn": "fallback_like", "kwargs": dict(w=0.05, wait_h=1.0, on=1.3, off=1.0),
     "why": "the live fallback unchanged, moved to SOL-JLP: CI above zero, hedged APR positive, all 9 grid neighbours positive"},
    {"rank": 2, "pool": "SOL-JLP", "fn": "volscaled_h", "kwargs": dict(k=2.0, wait_h=1.0),
     "why": "ungated control: the pool, not the gate, carries the result (but hedged APR ~0: the excess is the ratio's path)"},
    {"rank": 3, "pool": "SOL-PUMP", "fn": "fallback_like", "kwargs": dict(w=0.10, wait_h=1.0, on=1.3, off=1.0),
     "why": "the largest tuning excess with its CI above zero and every third positive; NOT a first live pool (memecoin, 129% vol, 15-minute bars only)"},
]


def top3():
    return TOP3


def top3_metrics():
    out = []
    for t in TOP3:
        p = h.load(t["pool"])
        fac = lambda t=t: globals()[t["fn"]](**t["kwargs"])
        r = score(fac, p)
        th = thirds(fac, p)
        out.append({**t, "cap_token_b": cap_for(p), "tuning": brief(r),
                    "thirds_excess": [round(x["excess"], 3) for x in th],
                    "thirds_in_market": [round(x["in_market_days"], 2) for x in th],
                    "thirds_hedged_apr": [round(x["hedged_apr"], 2) for x in th]})
    return out


if __name__ == "__main__":
    main()
