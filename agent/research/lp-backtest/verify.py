"""Independent verification: the only file that scores the held-out last 30 days.

    python3 verify.py            # writes results/verify.json

1. The default (h.FALLBACK) and every family's top 3 on the hold-out, plus a rerun on the tuning
   window checked against each family's reported numbers.
2. Two variants of the default: exit to the deposit mix (family 3's exit_mix="hodl") and SOL-JLP.
3. Robustness: 1-minute vs 5-minute on the last 7 days; 5-minute vs 1-hour variance on tuning.
4. A look-ahead probe: every finalist is rerun with all bars at or after bar m corrupted; a window
   that ends at m must give the same numbers if no signal reads past bar i.

Decision rule (fixed beforehand): a challenger replaces the default only if its day-by-day excess over
the default (paired by calendar day) has a block-bootstrap 95% interval entirely above zero AND it
spent >= 7 days in the market on the hold-out.

Calendar pairing: each daily_excess value k covers the 24 h ending at ts[start] + (k+1) days. Pools'
hold-outs start at different minutes (SOL-USDC 23:35 UTC, SOL-JLP 00:10, Meteora 00:30, SOL-PUMP 00:45),
so a UTC date key would pair days ~23 h apart; here each challenger day is paired with the default day
whose end is nearest (always within 70 minutes).
"""
import copy, json, math, os, random, time
import harness as h
import family1_pools as f1
import family2_gate as f2
import family3_range as f3
import family4_overlay as f4
import family5_meteora as f5

OUT = os.path.join(h.HERE, "results", "verify.json")
RES = os.path.join(h.HERE, "results")


def load_json(name):
    return json.load(open(os.path.join(RES, name)))


def day_ends(r):
    n = len(r["daily_excess"])
    return [r["start"] + (k + 1) * 86400 for k in range(n)]


def pair_by_day(r, ref):
    """Challenger minus default, day by day, matched on the nearest day end (<= 12 h apart)."""
    ce, re_ = day_ends(r), day_ends(ref)
    diffs, gaps = [], []
    for k, t in enumerate(ce):
        j = min(range(len(re_)), key=lambda j: abs(re_[j] - t))
        if abs(re_[j] - t) <= 12 * 3600:
            diffs.append(r["daily_excess"][k] - ref["daily_excess"][j])
            gaps.append(abs(re_[j] - t))
    return diffs, (max(gaps) if gaps else None)


def summarize(r, ref=None):
    lo, tot, hi = h.bootstrap_ci(r["daily_excess"])
    out = dict(excess=r["excess"], excess_ci=[lo, hi], hedged_apr=r["hedged_apr"],
               in_market_days=r["in_market_days"], rebals=r["rebals"], actions=r["actions"],
               costs=r["costs"], mdd_ex=r["mdd_ex"], days=r["days"], n_daily=len(r["daily_excess"]),
               start=r["start"], pool=r["pool"])
    if ref is not None:
        diffs, gap = pair_by_day(r, ref)
        plo, ptot, phi = h.bootstrap_ci(diffs)
        out["paired_vs_default"] = dict(low=plo, total=ptot, high=phi, days=len(diffs), max_offset_min=gap / 60 if gap is not None else None)
        out["passes_rule"] = plo > 0 and r["in_market_days"] >= 7
    return out


def close(a, b, tol=1e-6):
    return a is not None and b is not None and abs(a - b) <= tol * max(1.0, abs(b))


# ---- look-ahead probe ---------------------------------------------------------------------------

def corrupt(p, m, seed=1):
    """A copy of pool p with every bar at index >= m replaced by nonsense (prices x random 0.5-2,
    volume x 10, liquidity x 0.3). Prefix sums before m are unchanged."""
    q = copy.copy(p)
    rnd = random.Random(seed)
    q.C, q.H, q.Lo, q.O, q.V = list(p.C), list(p.H), list(p.Lo), list(p.O), list(p.V)
    q.L = list(p.L)
    for i in range(m, p.n):
        f = math.exp(rnd.uniform(-0.7, 0.7))
        q.C[i] *= f; q.O[i] *= f; q.H[i] *= f * 1.05; q.Lo[i] *= f / 1.05
        q.V[i] *= 10
        if q.L[i] is not None:
            q.L[i] *= 0.3
    q.r2 = [0.0] + [math.log(q.C[i] / q.C[i - 1]) ** 2 for i in range(1, q.n)]
    q.cum_r2 = h._cum(q.r2)
    q.cum_v = h._cum(q.V)
    return q


def probe(fac_for_pool, p, cap=10000.0):
    a = p.holdout[0]
    m = a + 15 * p.bars_per_day
    r1 = h.run(fac_for_pool(p)(), p, a, m, cap)
    q = corrupt(p, m)
    r2 = h.run(fac_for_pool(q)(), q, a, m, cap)
    same = abs(r1["excess"] - r2["excess"]) < 1e-12 and r1["daily_excess"] == r2["daily_excess"] and r1["rebals"] == r2["rebals"]
    return dict(identical=same, excess_clean=r1["excess"], excess_corrupted_future=r2["excess"])


# ---- main ---------------------------------------------------------------------------------------

def main():
    t0 = time.time()
    out = {"rule": "challenger replaces default only if paired (by day) block-bootstrap 95% CI of daily excess over the default is entirely > 0 AND >= 7 days in market on the hold-out"}
    ps = h.load("SOL-USDC")
    fb_fac = h.FALLBACK["factory"]
    ref = h.score(fb_fac, ps, "holdout", holdout=True)
    ref_tune = h.score(fb_fac, ps, "tune")
    hold, tune, repro, look = {}, {}, {}, {}
    hold["default"] = summarize(ref)
    hold["default"]["name"] = h.FALLBACK["name"]
    hold["default_cap50"] = summarize(h.score(fb_fac, ps, "holdout", holdout=True, cap=50.0), ref)
    tune["default"] = summarize(ref_tune)
    fb2 = load_json("family2_gate.json")["fallback"]
    repro["default"] = dict(mine=ref_tune["excess"], reported_family2=fb2["excess"], match=close(ref_tune["excess"], fb2["excess"]),
                            in_mkt_mine=ref_tune["in_market_days"], in_mkt_reported=fb2["in_market_days"])
    look["default"] = probe(lambda p: fb_fac, ps)

    # family 1 (pools), $50 cap
    j1 = {t["rank"]: t for t in load_json("family1_pools.json")["top3"]}
    for t in f1.TOP3:
        k = f"f1#{t['rank']} {t['pool']} {t['fn']}{t['kwargs']}"
        p = h.load(t["pool"])
        cap = f1.cap_for(p)
        fac = lambda t=t: getattr(f1, t["fn"])(**t["kwargs"])
        r = h.score(fac, p, "holdout", holdout=True, cap=cap)
        rt = h.score(fac, p, "tune", cap=cap)
        hold[k] = summarize(r, ref)
        hold[k]["cap_token_b"] = cap
        tune[k] = summarize(rt, ref_tune)
        rep = j1[t["rank"]]["tuning"]
        repro[k] = dict(mine=rt["excess"], reported=rep["excess"], match=close(rt["excess"], rep["excess"], 1e-4),
                        hedged_mine=rt["hedged_apr"], hedged_reported=rep["hedged_apr"],
                        in_mkt_mine=rt["in_market_days"], in_mkt_reported=rep["in_market_days"])
        # the same at the harness default cap (10,000 token B): the cap's effect on fee share
        r10 = h.score(fac, p, "holdout", holdout=True)
        rt10 = h.score(fac, p, "tune")
        hold[k]["at_cap_10000_token_b"] = dict(holdout_excess=r10["excess"], tune_excess=rt10["excess"], tune_hedged_apr=rt10["hedged_apr"])
        look[k] = probe(lambda q, fac=fac: fac, p, cap)

    # family 2 (gate)
    j2 = load_json("family2_gate.json")["top3"]
    for idx, t in enumerate(f2.TOP3):
        k = f"f2#{idx + 1} {t['fn']}{t['kwargs']}"
        r = h.score(t["factory"], ps, "holdout", holdout=True)
        rt = h.score(t["factory"], ps, "tune")
        hold[k] = summarize(r, ref)
        tune[k] = summarize(rt, ref_tune)
        rep = j2[idx]["tuning"]
        lo, tot, hi = h.paired_ci(rt["daily_excess"], ref_tune["daily_excess"])
        repro[k] = dict(mine=rt["excess"], reported=rep["excess"], match=close(rt["excess"], rep["excess"]),
                        paired_mine=[lo, tot, hi], paired_reported=rep["paired_vs_fallback"],
                        in_mkt_mine=rt["in_market_days"], in_mkt_reported=rep["in_market_days"])
        look[k] = probe(lambda q, t=t: t["factory"], ps)

    # family 3 (range)
    j3 = load_json("family3_range.json")["top3"]
    for idx, t in enumerate(f3.TOP3):
        k = f"f3#{idx + 1} {t['name']}"
        fac = f3.factory(t["spec"])
        r = h.score(fac, ps, "holdout", holdout=True)
        rt = h.score(fac, ps, "tune")
        hold[k] = summarize(r, ref)
        hold[k]["spec"] = f3.spec_json(t["spec"])
        tune[k] = summarize(rt, ref_tune)
        rep = j3[idx]["metrics"]
        repro[k] = dict(mine=rt["excess"], reported=rep["excess"], match=close(rt["excess"], rep["excess"]),
                        in_mkt_mine=rt["in_market_days"], in_mkt_reported=rep["in_market_days"])
        look[k] = probe(lambda q, fac=fac: fac, ps)

    # family 5 (Meteora)
    j5 = load_json("family5_meteora.json")["top3"]
    for idx, t in enumerate(j5):
        kw = t["kwargs"]
        k = f"f5#{idx + 1} meteora {kw['strategy_name']} liq={kw['liq']} dyn={kw['dyn']} dlmm_tx={kw['dlmm_tx']}"
        r = f5.run_variant(**kw, window="holdout", holdout=True)
        rt = f5.run_variant(**kw)  # the common tuning window, as reported
        hold[k] = summarize(r, ref)
        tune[k] = summarize(rt)
        repro[k] = dict(mine=rt["excess"], reported=t["excess"], match=close(rt["excess"], t["excess"]),
                        in_mkt_mine=rt["in_market_days"], in_mkt_reported=t["in_market_days"])
        # model sensitivity on the hold-out: pessimistic (u2) and optimistic (orca-shape) liquidity, base fee
        sens = {}
        for liq, dyn in (("u2", "q10"), ("orca", "q10"), ("vol", "base")):
            sens[f"{liq}/{dyn}"] = f5.run_variant(kw["strategy_name"], liq, dyn, kw["dlmm_tx"], window="holdout", holdout=True)["excess"]
        hold[k]["holdout_model_sensitivity_excess"] = sens
        # same strategy on Orca 15-minute bars over the hold-out (family 5's own comparison)
        o = f5._orca()
        ro = h.score(f5.strategy(o, kw["strategy_name"]), o, "holdout", holdout=True)
        hold[k]["orca15m_same_strategy_holdout_excess"] = ro["excess"]
        mp = f5.meteora_pool(kw["liq"], kw["dyn"], o=o)
        look[k] = probe(lambda q, kw=kw: (lambda: f5.dlmm_costs(f5.strategy(q, kw["strategy_name"])())), mp)

    # family 4 (hedged overlays): report only; run_ov refuses the hold-out, so a copy of the pool
    # with holdout_start moved to the end is passed (the family file itself is not edited)
    j4 = load_json("family4_overlay.json")["top3"]
    f4hold = []
    p4 = copy.copy(ps)
    p4.holdout_start = ps.n
    for idx, t in enumerate(j4):
        args = t["args"]
        r = f4.hedged_lp(p4, window=ps.holdout, **args)
        rt = f4.hedged_lp(ps, **args)
        f4hold.append(dict(rank=idx + 1, lp=t["lp"], hedge=t["hedge"], args=args,
                           holdout=dict(net_apr=r["net_apr"], net_total_pct=r["net_total_pct"], net_ci_0=r["net_ci_0"],
                                        unhedged_excess=r["excess"], frictionless_hedged_apr=r["hedged_apr"],
                                        hedge_cost_apr=r["hedge_cost_apr"], unhedged_direction_apr=r["unhedged_direction_apr"],
                                        beta_daily=r["beta_daily"], in_market_days=r["in_market_days"], rebals=r["rebals"]),
                           tune_repro=dict(mine=rt["net_apr"]["+0%"], reported=t["net_apr"]["+0%"],
                                           match=close(rt["net_apr"]["+0%"], t["net_apr"]["+0%"]))))
    out["family4_report_only"] = f4hold

    # variants of the default
    var = {}
    spec_a = dict(width=("fix", 0.05), wait=h.hours(ps, 1), gate=(1.3, 1.0), exit_mix="hodl")
    ra = h.score(f3.factory(spec_a), ps, "holdout", holdout=True)
    var["a: default + exit to deposit mix (SOL-USDC)"] = summarize(ra, ref)
    var["a: default + exit to deposit mix (SOL-USDC)"]["same_as"] = "f3#3 (identical spec)"
    pj = h.load("SOL-JLP")
    capj = f1.cap_for(pj)
    rb = h.score(lambda: h.gated(lambda: h.recenter(0.05, h.hours(pj, 1)), 1.3, 1.0), pj, "holdout", holdout=True, cap=capj)
    var["b: default on SOL-JLP ($50 cap)"] = summarize(rb, ref)
    var["b: default on SOL-JLP ($50 cap)"]["same_as"] = "f1#1 (identical policy and cap)"
    var["b: default on SOL-JLP ($50 cap)"]["selection_bias"] = "SOL-JLP was added because a screen over the hold-out's 30 days ranked it top (hourly fees/LVR 3.28)"
    out["variants"] = var

    # ---- robustness ----------------------------------------------------------------------------
    rob = {}
    p1 = h.load("SOL-USDC", minute=True)
    p1to5 = h.load("SOL-USDC", minute=True, bar_minutes=5)
    t_a, t_b = p1.ts[0], p1.ts[-1]
    i5 = [i for i in range(ps.n) if t_a <= ps.ts[i] <= t_b]
    a5, b5 = i5[0], i5[-1] + 1

    def pooled(p, a, b):
        fee = sum(p.fee * (1 - p.prot) * p.V[i] / (2 * p.L[i] * math.sqrt(p.C[i])) for i in range(a, b))
        lvr = sum(p.r2[i] for i in range(a + 1, b)) / 8
        return dict(fee_yield_pct=fee * 100, lvr_pct=lvr * 100, fees_over_lvr=fee / lvr,
                    ann_vol_pct=math.sqrt(sum(p.r2[i] for i in range(a + 1, b)) / ((b - a) / p.bars_per_day) * 365) * 100,
                    volume_usd=sum(p.V[a:b]))
    m1 = pooled(p1, 0, p1.n)
    m5 = pooled(ps, a5, b5)
    m15 = pooled(p1to5, 0, p1to5.n)
    rob["last7d_window"] = [time.strftime("%Y-%m-%d %H:%M", time.gmtime(t_a)), time.strftime("%Y-%m-%d %H:%M", time.gmtime(t_b))]
    rob["last7d_pooled_1m"] = m1
    rob["last7d_pooled_5m_file"] = m5
    rob["last7d_pooled_1m_aggregated_to_5m"] = m15
    # fees from the 5-minute file's volume, LVR from each return frequency (same numerator)
    rob["last7d_fees_over_lvr_same_fees"] = dict(var_1m=m5["fee_yield_pct"] / m1["lvr_pct"], var_5m=m5["fee_yield_pct"] / m5["lvr_pct"],
                                                 var_1m_over_var_5m=m1["lvr_pct"] / m5["lvr_pct"])
    # per-day fees/LVR at both frequencies
    perday = []
    for d in range(7):
        a1, b1 = d * 1440, min((d + 1) * 1440, p1.n)
        aa, bb = a5 + d * 288, min(a5 + (d + 1) * 288, b5)
        if b1 - a1 < 600:
            continue
        x1, x5 = pooled(p1, a1, b1), pooled(ps, aa, bb)
        perday.append(dict(day=d, fl_1m=x1["fees_over_lvr"], fl_5m=x5["fees_over_lvr"], var_ratio_1m_5m=x1["lvr_pct"] / x5["lvr_pct"]))
    rob["last7d_per_day"] = perday
    # gate signal (trailing 24 h fees/LVR) at each frequency, sampled hourly after the first day
    sig1, sig5 = [], []
    for i in range(1440, p1.n, 60):
        sig1.append(h.fees_over_lvr(p1, i))
        j = min(range(a5, b5), key=lambda j: abs(ps.ts[j] - p1.ts[i]))
        sig5.append(h.fees_over_lvr(ps, j))
    rob["gate_signal_hourly_last6d"] = dict(frac_ge_1p3_1m=sum(x >= 1.3 for x in sig1) / len(sig1), frac_ge_1p3_5m=sum(x >= 1.3 for x in sig5) / len(sig5),
                                            mean_1m=sum(sig1) / len(sig1), mean_5m=sum(sig5) / len(sig5), max_1m=max(sig1), max_5m=max(sig5))
    # the default on 1-minute bars vs 5-minute bars over the same days (starts after a 24 h warm-up)
    s1 = 1440
    r1 = h.run(h.gated(lambda: h.recenter(0.05, h.hours(p1, 1)), 1.3, 1.0), p1, s1, p1.n)
    s5 = min(range(a5, b5), key=lambda j: abs(ps.ts[j] - p1.ts[s1]))
    r5 = h.run(fb_fac(), ps, s5, b5)
    keep = ("excess", "hedged_apr", "in_market_days", "rebals", "costs", "days")
    rob["default_last6d_1m_bars"] = {x: r1[x] for x in keep}
    rob["default_last6d_5m_bars"] = {x: r5[x] for x in keep}
    # variance at 5 m vs 15 m vs 1 h vs 1 d over the tuning window
    vr = {}
    ta, tb = ps.ts[ps.tune[0]], ps.ts[ps.tune[1] - 1]
    for mins in (5, 15, 60, 1440):
        q = ps if mins == 5 else h.load("SOL-USDC", bar_minutes=mins)
        idx = [i for i in range(1, q.n) if ta <= q.ts[i] <= tb]
        s = sum(q.r2[i] for i in idx)
        vr[f"{mins}m"] = dict(sum_r2=s, ann_vol_pct=math.sqrt(s / ((tb - ta) / 86400) * 365) * 100)
    for k in vr:
        vr[k]["ratio_to_5m"] = vr[k]["sum_r2"] / vr["5m"]["sum_r2"]
    rob["tune_variance_by_bar"] = vr
    # the default run on 15-minute and 1-hour bars over the tuning window (gate measured at that frequency)
    alt = {}
    for mins in (15, 60):
        q = h.load("SOL-USDC", bar_minutes=mins)
        r = h.score(lambda q=q: h.gated(lambda: h.recenter(0.05, h.hours(q, 1)), 1.3, 1.0), q, "tune")
        rh = h.score(lambda q=q: h.gated(lambda: h.recenter(0.05, h.hours(q, 1)), 1.3, 1.0), q, "holdout", holdout=True)
        alt[f"{mins}m"] = dict(tune={x: r[x] for x in keep}, holdout={x: rh[x] for x in keep})
    rob["default_on_coarser_bars"] = alt
    out["robustness"] = rob

    out["holdout"] = hold
    out["tune"] = tune
    out["reproduction"] = repro
    out["lookahead_probe"] = look

    # family 1's own date pairing check (its daily_by_date keys a day by the UTC date it ends on)
    pj_t = h.score(lambda: f1.fallback_like(), pj, "tune", cap=capj)
    ps_t = h.score(lambda: f1.fallback_like(), ps, "tune", cap=50.0)
    mine = f1.daily_by_date(pj_t, pj)
    refd = f1.daily_by_date(ps_t, ps)
    common = sorted(set(mine) & set(refd))
    lo, tot, hi = h.bootstrap_ci([mine[c] - refd[c] for c in common])
    diffs, gap = pair_by_day(pj_t, ps_t)
    lo2, tot2, hi2 = h.bootstrap_ci(diffs)
    out["family1_date_pairing_check"] = dict(utc_date_keys=[lo, tot, hi], nearest_day_end=[lo2, tot2, hi2],
                                             note="SOL-USDC days end 23:35 UTC, SOL-JLP 00:10: UTC date keys pair days ~23 h apart")

    # ---- SOL-JLP diagnostics (its hold-out pass is selection-biased) -------------------------------
    diag = {}
    screen = {x["name"]: x.get("feesOverLvrHourly") for x in json.load(open(os.path.join(h.DATA, "screen.json")))}
    idx = json.load(open(os.path.join(h.DATA, "index.json")))["pools"]
    allp = []
    for x in idx:
        if x["venue"] != "orca":
            continue
        q = h.load(x["name"])
        r = h.score(lambda: f1.fallback_like(), q, "holdout", holdout=True, cap=f1.cap_for(q))
        lo, _, hi = h.bootstrap_ci(r["daily_excess"])
        allp.append(dict(pool=x["name"], why=x["why"], screen_fees_over_lvr_holdout=screen.get(x["name"]), excess=r["excess"],
                         ci=[lo, hi], hedged_apr=r["hedged_apr"], in_market_days=r["in_market_days"], pegged=f1.pegged(q)))
    diag["default_rule_on_every_orca_pool_holdout"] = allp
    diag["screen_rank_of_SOL_JLP"] = 1 + sum(1 for v in screen.values() if v and v > screen["SOL-JLP"]) if screen.get("SOL-JLP") else None
    diag["screen_pools"] = len(screen)
    grid = []
    for kw in f1.GRID:
        r = h.score(lambda kw=kw: f1.fallback_like(**kw), pj, "holdout", holdout=True, cap=capj)
        lo, _, hi = h.bootstrap_ci(r["daily_excess"])
        grid.append(dict(kwargs=kw, excess=r["excess"], ci=[lo, hi], in_market_days=r["in_market_days"], hedged_apr=r["hedged_apr"]))
    diag["SOL_JLP_grid_holdout"] = grid
    rx = h.score(f3.factory(dict(width=("fix", 0.05), wait=h.hours(pj, 1), gate=(1.3, 1.0), exit_mix="hodl")), pj, "holdout", holdout=True, cap=capj)
    diag["SOL_JLP_exit_mix_holdout"] = summarize(rx, ref)
    pj15 = h.load("SOL-JLP", bar_minutes=15)
    r15 = h.score(lambda: f1.fallback_like(), pj15, "holdout", holdout=True, cap=f1.cap_for(pj15))
    diag["SOL_JLP_15m_bars_holdout"] = {x: r15[x] for x in keep}

    # same-day TVL look-ahead: DefiLlama's value for day D is stamped ~23:01 UTC on D but used from 00:00
    def lagged(p):
        q = copy.copy(p)
        tv = [row for row in json.load(open(os.path.join(h.DATA, p.name, "tvl.json"))) if row[1] and row[1] > 0]
        days_ = {int(t // 86400): v for t, v in tv}
        tvl_now = tv[-1][1]
        L, last = [], None
        for i in range(p.n):
            v = days_.get(int(p.ts[i] // 86400) - 1)
            if v is None:
                v = last if last is not None else days_[min(days_)]
            last = v
            L.append(p.L_now * min(5.0, max(0.2, (v / tvl_now) * math.sqrt(p.price_now / p.C[i]))))
        q.L = L
        return q
    lag = {}
    for name, q, fac, cap in (("default SOL-USDC", ps, fb_fac, 10000.0), ("default SOL-JLP", pj, lambda: f1.fallback_like(), capj)):
        ql = lagged(q)
        rl = h.score(fac, ql, "holdout", holdout=True, cap=cap)
        rlt = h.score(fac, ql, "tune", cap=cap)
        lag[name] = dict(holdout_excess=rl["excess"], holdout_in_mkt=rl["in_market_days"], holdout_ci=list(h.bootstrap_ci(rl["daily_excess"])),
                         tune_excess=rlt["excess"], tune_in_mkt=rlt["in_market_days"])
    diag["tvl_lagged_one_day"] = lag
    # Meteora's equivalent-liquidity multiplier (cap check)
    mp = f5.meteora_pool("vol", "q10")
    diag["meteora_vol_model_m"] = mp.m
    out["diagnostics"] = diag
    print("diagnostics:", json.dumps(diag, indent=1))

    # ---- decision ------------------------------------------------------------------------------
    cands = {k: v for k, v in hold.items() if k not in ("default", "default_cap50")}
    cands.update(var)
    passing = [k for k, v in cands.items() if v.get("passes_rule")]
    out["decision"] = dict(passing=passing,
                           live=("default (" + h.FALLBACK["name"] + ")" if not passing else passing),
                           label=("no evidence of an edge" if not passing else "challenger passes"))
    out["seconds"] = time.time() - t0
    json.dump(out, open(OUT, "w"), indent=1)

    # ---- print ---------------------------------------------------------------------------------
    print(f"{'strategy':<78}{'excess':>8} {'CI':>16} {'hedAPR':>7} {'mkt d':>6} {'reb':>4}  paired vs default      pass")
    def line(k, v):
        pv = v.get("paired_vs_default")
        ps_ = f"{pv['total']:>6.2f} [{pv['low']:>6.2f},{pv['high']:>6.2f}]" if pv else ""
        print(f"{k[:78]:<78}{v['excess']:>8.2f} [{v['excess_ci'][0]:>6.2f},{v['excess_ci'][1]:>6.2f}] {v['hedged_apr']:>7.1f} {v['in_market_days']:>6.1f} {v['rebals']:>4}  {ps_:<22} {v.get('passes_rule', '')}")
    for k, v in hold.items():
        line(k, v)
    for k, v in var.items():
        line(k, v)
    print("\nreproduction (tuning):")
    for k, v in repro.items():
        print(f"  {k[:70]:<70} mine {v['mine']:.4f} reported {v['reported'] if 'reported' in v else v.get('reported_family2'):.4f} match {v['match']}")
    print("family 4 hold-out (report only):")
    for x in f4hold:
        print(f"  {x['lp']} / {x['hedge']} / {x['args']['when']}: net APR f0 {x['holdout']['net_apr']['+0%']:.1f} (f-10 {x['holdout']['net_apr']['-10%']:.1f}, f+10 {x['holdout']['net_apr']['+10%']:.1f}) "
              f"CI {[round(c, 2) for c in x['holdout']['net_ci_0']]} unhedged ex {x['holdout']['unhedged_excess']:.2f} mkt {x['holdout']['in_market_days']:.1f}  tune repro {x['tune_repro']['match']}")
    print("look-ahead probe:", {k[:30]: v["identical"] for k, v in look.items()})
    print("robustness:", json.dumps(rob, indent=1))
    print("family1 pairing:", out["family1_date_pairing_check"])
    print("decision:", out["decision"])


if __name__ == "__main__":
    main()
