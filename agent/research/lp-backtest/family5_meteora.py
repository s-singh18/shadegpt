"""Family 5: Meteora DLMM SOL/USDC, a first look at a second venue, against Orca SOL/USDC.

    python3 family5_meteora.py          # writes results/family5_meteora.json

The harness refuses Meteora (no active-liquidity series), so this file builds one and then reuses
harness.run unchanged on a copy of the pool:

LIQUIDITY. A DLMM "spot" position (equal value per 4 bp bin) is, to first order, a CLMM position of
constant L over the same range, so a position is simulated with harness.Sim's CLMM maths and the
pool's active-bin liquidity is written as an equivalent CLMM L. Meteora publishes no bin
distribution, only TVL ($2.31 M: 27,133 SOL + 680 k USDC on the snapshot) and no TVL history for the
tuning window (DefiLlama's 32 days are almost all held out). Every model is therefore
L_met(t) = m * L_orca(t): Orca's own TVL-scaled liquidity path, times a constant m set by an
assumption about how Meteora's TVL is spread (LIQ below). The snapshot's 70/30 SOL/USDC skew says a
good part of the SOL sits above price, out of range, so "sym" models count only 2 x the USDC side
($1.36 M) as near price.

FEES. Volume is GeckoTerminal's (it matches Meteora's own 24 h figure on the snapshot). The protocol
share is 9.75 %, not the 5 % in pool_config: the snapshot's protocol_fees / (fees + protocol_fees) is
9.7-9.8 % in every window from 30 min to 24 h, and (fees + protocol_fees) / volume is 4.0-4.2 bp,
which a 5 % share cannot produce. The dynamic fee is base * (1 + u_i), u_i = min(CAP, kappa * x_i^q),
x_i = bins crossed in bar i (log(high/low) over log(1.0004), the bar's range including the previous
close: a proxy for Meteora's volatility accumulator, which is quadratic, q = 2, in bins crossed).
kappa is calibrated on the tuning window so the volume-weighted uplift is 10 % or 20 %; the
snapshot's lifetime fees / volume (4.84 bp gross) is 21 % over base, the last 24 h 2-5 %. The dynamic
fee is folded into the volume series (V_eff = V * fee_i / base), so harness.run pays it to the
position and the gate sees it, while the position's own swaps pay the base fee (a router takes the
cheaper venue).

DLMM COSTS ("dlmm_tx"). A DLMM position held 70 bins (±1.4 % at 4 bp) before position extension:
with dlmm_tx=True each open and close pays ceil(bins / 70) - 1 extra transactions. Position and bin
array rent are taken as refunded or existing, as the harness does for Orca.

SPLIT. Everything is scored on the common tuning window (both pools' tuning windows, by timestamp,
so day i is the same day on both). Nothing reads a bar at or after either pool's holdout_start;
kappa is fitted on tuning bars only.
"""
import json, math, os
import harness as h

OUT = os.path.join(h.HERE, "results", "family5_meteora.json")
BIN = 0.0004
PROT_EFF = 0.0975
MAX_BINS = 70
VARIANTS = []


# ---- pools --------------------------------------------------------------------------------

def _orca():
    return h.load("SOL-USDC", bar_minutes=15)


def _m_for(liq, o, met_meta):
    """m = L_met / L_orca at the snapshot for a liquidity assumption."""
    tvl_o = float(o.meta["tvlUsdc"])
    tvl_m = float(met_meta["tvl"])
    usdc = float(met_meta["token_y_amount"])
    P = o.price_now
    sym = 2 * usdc  # the symmetric part near price
    def uniform(tvl, X):
        return tvl / (2 * math.sqrt(P) * (1 - (1 + X) ** -0.5)) / o.L_now
    table = {
        "orca": tvl_m / tvl_o,                 # spread like Orca's (Orca ≈ uniform ±15.7 %)
        "orca-sym": sym / tvl_o,               # like Orca, counting only the symmetric $1.36 M
        "u30": uniform(tvl_m, 0.30),
        "u10": uniform(tvl_m, 0.10),
        "u5": uniform(tvl_m, 0.05),
        "u5-sym": uniform(sym, 0.05),
        "u2-sym": uniform(sym, 0.02),
        "u2": uniform(tvl_m, 0.02),            # all of it within ±2 % (the 69-bin UI default is ±1.4 %)
    }
    if liq.startswith("m="):
        return float(liq[2:])
    return table[liq]


LIQ = ["vol", "vol7d", "orca", "orca-sym", "u30", "u10", "u5", "u5-sym", "u2-sym", "u2"]
DYN = {"base": None, "q10": (2, 0.10), "q20": (2, 0.20), "lin10": (1, 0.10)}
CAP = 3.0


def _bins(p, i):
    hi = max(p.H[i], p.C[i - 1]) if i else p.H[i]
    lo = min(p.Lo[i], p.C[i - 1]) if i else p.Lo[i]
    return math.log(hi / lo) / math.log(1 + BIN) if lo > 0 else 0.0


def _calibrate(p, q, target):
    """kappa so that the volume-weighted uplift over the tuning window equals target."""
    a, b = p.tune
    xs = [_bins(p, i) for i in range(a, b)]
    vs = p.V[a:b]
    vt = sum(vs)
    def up(k):
        return sum(v * min(CAP, k * x ** q) for v, x in zip(vs, xs)) / vt
    lo, hi = 0.0, 1.0
    while up(hi) < target:
        hi *= 2
    for _ in range(80):
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if up(mid) < target else (lo, mid)
    return (lo + hi) / 2


def meteora_pool(liq="vol", dyn="base", constant_L=False, o=None):
    """The Meteora pool with an equivalent active liquidity (liq: a LIQ key or "m=<float>") and a fee
    model (dyn: a DYN key). "vol" (central): m = Meteora/Orca volume over the tuning window, since
    arbitrage volume on a CL pool is L * |d sqrt P| and routers equalize marginal depth, so with equal
    fees a venue's volume share is its active-liquidity share. "vol7d": the same, trailing 7 days. constant_L holds L at its snapshot value instead of Orca's TVL path."""
    o = o or _orca()
    p = h.load("SOL-USDC-meteora")
    vo_by_ts = dict(zip(o.ts, o.V))
    vo = [vo_by_ts.get(t, 0.0) for t in p.ts]
    if liq in ("vol", "vol7d"):
        # routing equalizes depth: volume share = active-liquidity share (tuning bars only)
        a, b = p.tune
        m = sum(p.V[a:b]) / sum(vo[a:b])
    else:
        m = _m_for(liq, o, p.meta)
    if liq == "vol7d":
        # time-varying: m(i) = Meteora/Orca volume over the 7 days before bar i (bars < i)
        o_by_ts = dict(zip(o.ts, o.L))
        cm, co = h._cum(p.V), h._cum(vo)
        n7 = 7 * p.bars_per_day
        L, last = [], o.L[0]
        for i, t in enumerate(p.ts):
            last = o_by_ts.get(t, last)
            j = max(0, i - n7)
            mi = (cm[i] - cm[j]) / (co[i] - co[j]) if i - j >= p.bars_per_day and co[i] > co[j] else m
            L.append(mi * last)
        p.L = L
    elif constant_L:
        p.L = [m * o.L_now] * p.n
    else:
        o_by_ts = dict(zip(o.ts, o.L))
        L, last = [], o.L[0]
        for t in p.ts:
            last = o_by_ts.get(t, last)
            L.append(m * last)
        p.L = L
    p.liq_source = f"model {liq} (m={m:.3f} x Orca L{', constant' if constant_L else ''})"
    p.prot = PROT_EFF
    p.V_raw = list(p.V)
    p.uplift = [0.0] * p.n
    if DYN[dyn]:
        q, target = DYN[dyn]
        k = _calibrate(p, q, target)
        p.uplift = [min(CAP, k * _bins(p, i) ** q) for i in range(p.n)]
        p.kappa = k
        p.V = [v * (1 + u) for v, u in zip(p.V_raw, p.uplift)]
        p.cum_v = h._cum(p.V)
    p.m, p.liq, p.dyn = m, liq, dyn
    return p


def common_window(o, m):
    """Bar ranges [a, b) on each pool covering the same timestamps, inside both tuning windows."""
    t0 = max(o.ts[o.tune[0]], m.ts[m.tune[0]])
    t1 = min(o.ts[o.holdout_start], m.ts[m.holdout_start])
    def idx(p, t):
        return next(i for i in range(p.n) if p.ts[i] >= t)
    wo, wm = (idx(o, t0), idx(o, t1)), (idx(m, t0), idx(m, t1))
    assert wo[1] <= o.holdout_start and wm[1] <= m.holdout_start
    assert wo[1] - wo[0] == wm[1] - wm[0] and o.ts[wo[0]] == m.ts[wm[0]]
    return wo, wm


# ---- pool-wide measures -----------------------------------------------------------------------

def pool_stats(p, a, b):
    """Fees/LVR for liquidity at the price (as baseline.pool_stats), day by day over [a, b)."""
    bpd = p.bars_per_day
    fee = lvr = 0.0
    ahead = days = 0
    for d0 in range(a, b - bpd + 1, bpd):
        d1 = d0 + bpd
        P = p.C[d1 - 1]
        f = p.fee * (1 - p.prot) * (p.cum_v[d1] - p.cum_v[d0]) / (2 * p.L[d1 - 1] * P ** 0.5)
        l = (p.cum_r2[d1] - p.cum_r2[d0]) / 8
        fee += f; lvr += l; days += 1; ahead += f > l
    return dict(fees_over_lvr=fee / lvr, days_fees_ahead=ahead, days=days,
                ann_vol_pct=(sum(p.r2[a:b]) / ((b - a) / bpd) * 365) ** 0.5 * 100)


def volume_share(o, m, wo, wm):
    bpd = o.bars_per_day
    vo = [sum(o.V[d:d + bpd]) for d in range(wo[0], wo[1] - bpd + 1, bpd)]
    vm = [sum(m.V_raw[d:d + bpd]) for d in range(wm[0], wm[1] - bpd + 1, bpd)]
    r = sorted(x / y for x, y in zip(vm, vo))
    k = len(vo) // 3
    thirds = [sum(vm[j * k:(j + 1) * k]) / sum(vo[j * k:(j + 1) * k]) for j in range(3)]
    return dict(days=len(vo), orca_mean_usd=sum(vo) / len(vo), meteora_mean_usd=sum(vm) / len(vm),
                share_of_orca=sum(vm) / sum(vo), daily_ratio_median=r[len(r) // 2],
                daily_ratio_p10=r[len(r) // 10], daily_ratio_p90=r[9 * len(r) // 10],
                ratio_by_third=thirds,
                tvl_ratio_snapshot=float(m.meta["tvl"]) / float(o.meta["tvlUsdc"]))


def breakeven_m(o, m_base, wo, wm):
    """The m at which Meteora's pool-wide fees/LVR equals Orca's (fees/LVR scales as 1/m)."""
    ro = pool_stats(o, *wo)["fees_over_lvr"]
    rm = pool_stats(m_base, *wm)["fees_over_lvr"]
    return m_base.m * rm / ro


def uniform_X_for_m(m, tvl, o):
    """The ±X a uniform spread of tvl would need to give liquidity m * L_orca_now."""
    c = tvl / (2 * math.sqrt(o.price_now) * m * o.L_now)
    return (1 - c) ** -2 - 1 if c < 1 else float("inf")


# ---- strategies ---------------------------------------------------------------------------

def dlmm_costs(inner):
    """Charge ceil(bins/70)-1 extra transactions per open and per close (pre-extension DLMM)."""
    def pol(s, p, i, st, first):
        opens, had = s.rebals, s.pos
        inner(s, p, i, st, first)
        P = p.C[i]
        closed = had is not None and (s.pos is None or s.pos is not had)
        for pos, n in ((had, closed), (s.pos, s.rebals - opens)):
            if pos and n:
                bins = math.log(pos[2] / pos[1]) / math.log(1 + BIN)
                extra = math.ceil(bins / MAX_BINS) - 1
                if extra > 0:
                    s._tx(P, extra * n)
    return pol


def strategy(p, name):
    """The base strategies, by name, with waits in hours converted to this pool's bars."""
    hr = lambda x: h.hours(p, x)
    S = {
        "static5": lambda: h.static(0.05),
        "static20": lambda: h.static(0.20),
        "rc2_1h": lambda: h.recenter(0.02, hr(1)),
        "rc2_4h": lambda: h.recenter(0.02, hr(4)),
        "rc5_1h": lambda: h.recenter(0.05, hr(1)),
        "rc5_4h": lambda: h.recenter(0.05, hr(4)),
        "rc5_24h": lambda: h.recenter(0.05, hr(24)),
        "gate13_rc5_1h": lambda: h.gated(lambda: h.recenter(0.05, hr(1)), 1.3, 1.0),
        "gate10_rc5_1h": lambda: h.gated(lambda: h.recenter(0.05, hr(1)), 1.0, 0.7),
        "gate13_rc2_1h": lambda: h.gated(lambda: h.recenter(0.02, hr(1)), 1.3, 1.0),
    }
    return S[name]


STRATS = ["static5", "static20", "rc2_1h", "rc2_4h", "rc5_1h", "rc5_4h", "rc5_24h",
          "gate13_rc5_1h", "gate10_rc5_1h", "gate13_rc2_1h"]


def run_variant(strategy_name, liq="vol", dyn="base", dlmm_tx=False, constant_L=False,
                window="common", holdout=False):
    """One Meteora variant, rerunnable by a verifier: window="common" (the common tuning window),
    "tune", or "holdout" (needs holdout=True)."""
    o = _orca()
    p = meteora_pool(liq, dyn, constant_L, o)
    f = strategy(p, strategy_name)
    fac = (lambda: dlmm_costs(f())) if dlmm_tx else f
    if window == "common":
        window = common_window(o, p)[1]
    return h.score(fac, p, window, holdout=holdout)


def _row(r):
    return {k: v for k, v in r.items() if k != "daily_excess"}


# ---- main ---------------------------------------------------------------------------------

def main():
    o = _orca()
    m0 = meteora_pool("vol", "base", o=o)
    wo, wm = common_window(o, m0)
    bpd = o.bars_per_day
    out = {"window": dict(start=o.ts[wo[0]], end=o.ts[wo[1] - 1], days=(wo[1] - wo[0]) / bpd,
                          orca_bars=wo, meteora_bars=wm),
           "assumptions": dict(prot_eff=PROT_EFF, cap=CAP, max_bins=MAX_BINS, bin=BIN,
                               orca_equiv_uniform_X=uniform_X_for_m(1.0, float(o.meta["tvlUsdc"]), o))}
    print(f"common tuning window: {out['window']['days']:.1f} d")

    # Q1: volume share and pool-wide fees/LVR
    out["volume"] = volume_share(o, m0, wo, wm)
    v = out["volume"]
    print(f"volume: Meteora ${v['meteora_mean_usd']/1e6:.1f} M/d vs Orca ${v['orca_mean_usd']/1e6:.1f} M/d "
          f"= {v['share_of_orca']:.3f} (median day {v['daily_ratio_median']:.3f}, thirds "
          f"{', '.join(f'{x:.3f}' for x in v['ratio_by_third'])}); TVL ratio {v['tvl_ratio_snapshot']:.3f}")
    so = pool_stats(o, *wo)
    out["orca_pool"] = so
    print(f"Orca fees/LVR {so['fees_over_lvr']:.3f} ({so['days_fees_ahead']}/{so['days']} d ahead), vol {so['ann_vol_pct']:.0f}%")
    pools = {}
    out["meteora_pool"] = {}
    for liq in LIQ:
        for dyn in DYN:
            p = meteora_pool(liq, dyn, o=o)
            pools[(liq, dyn)] = p
            st = pool_stats(p, *wm)
            st.update(m=p.m, kappa=getattr(p, "kappa", None))
            out["meteora_pool"][f"{liq}/{dyn}"] = st
            VARIANTS.append(("pool", liq, dyn))
        print(f"  Meteora {liq:<9} m={pools[(liq,'base')].m:.3f}: fees/LVR " +
              "  ".join(f"{d} {out['meteora_pool'][f'{liq}/{d}']['fees_over_lvr']:.3f}" for d in DYN))
    p = meteora_pool("orca", "base", constant_L=True, o=o)
    out["meteora_pool"]["orca/base/constant_L"] = pool_stats(p, *wm)
    VARIANTS.append(("pool", "orca", "base", "constL"))
    be = {d: breakeven_m(o, pools[("vol", d)], wo, wm) for d in DYN}
    out["breakeven"] = {d: dict(m=x, uniform_X_full_tvl=uniform_X_for_m(x, float(m0.meta["tvl"]), o),
                                uniform_X_sym=uniform_X_for_m(x, 2 * float(m0.meta["token_y_amount"]), o))
                        for d, x in be.items()}
    for d, x in out["breakeven"].items():
        print(f"  breakeven ({d}): m = {x['m']:.3f}, i.e. all $2.31 M uniform within ±{x['uniform_X_full_tvl']*100:.1f}% "
              f"or the symmetric $1.36 M within ±{x['uniform_X_sym']*100:.1f}%")

    # Q2: strategies, Meteora vs Orca, paired day by day
    orca_runs = {}
    out["orca_strategies"] = {}
    for sname in STRATS:
        r = h.score(strategy(o, sname), o, wo)
        orca_runs[sname] = r
        lo, tot, hi = h.bootstrap_ci(r["daily_excess"])
        out["orca_strategies"][sname] = dict(_row(r), excess_ci=[lo, hi])
        VARIANTS.append(("orca", sname))
    rows = []
    for (liq, dyn), p in pools.items():
        for dlmm_tx in (False, True):
            if dlmm_tx and dyn not in ("base", "q10"):
                continue
            for sname in STRATS:
                f = strategy(p, sname)
                fac = (lambda f=f: dlmm_costs(f())) if dlmm_tx else f
                r = h.score(fac, p, wm)
                ro = orca_runs[sname]
                lo, tot, hi = h.bootstrap_ci(r["daily_excess"])
                plo, ptot, phi = h.paired_ci(r["daily_excess"], ro["daily_excess"])
                rows.append(dict(strategy=sname, liq=liq, m=p.m, dyn=dyn, dlmm_tx=dlmm_tx, **_row(r),
                                 excess_ci=[lo, hi], orca_excess=ro["excess"],
                                 minus_orca=ptot, minus_orca_ci=[plo, phi]))
                VARIANTS.append(("meteora", sname, liq, dyn, dlmm_tx))
    out["meteora_strategies"] = rows

    print(f"\n{'strategy':<15}{'Orca':>8}" + "".join(f"{l+'/'+d:>14}" for l, d in
          [("vol", "base"), ("vol", "q10"), ("vol7d", "q10"), ("orca", "q10"), ("u2", "q10")]) + "   paired M-O (vol/q10) [95%]")
    for sname in STRATS:
        ro = orca_runs[sname]
        line = f"{sname:<15}{ro['excess']:>8.2f}"
        for l, d in [("vol", "base"), ("vol", "q10"), ("vol7d", "q10"), ("orca", "q10"), ("u2", "q10")]:
            r = next(x for x in rows if x["strategy"] == sname and x["liq"] == l and x["dyn"] == d and not x["dlmm_tx"])
            line += f"{r['excess']:>14.2f}"
        r = next(x for x in rows if x["strategy"] == sname and x["liq"] == "vol" and x["dyn"] == "q10" and not x["dlmm_tx"])
        line += f"   {r['minus_orca']:>6.2f} [{r['minus_orca_ci'][0]:.1f}, {r['minus_orca_ci'][1]:.1f}]"
        print(line)

    # top 3: best excess under the central model (vol/q10, with DLMM tx costs), reported with the
    # pessimistic u2 and optimistic orca models and thirds beside it
    # rule: rank by vol/q10 excess with DLMM tx costs, keeping only strategies that are also ahead
    # of holding at the base fee alone (vol/base, DLMM tx), so the pick does not rest on the fee model
    def base_ex(sn):
        return next(y for y in rows if y["strategy"] == sn and y["liq"] == "vol" and y["dyn"] == "base" and y["dlmm_tx"])["excess"]
    central = [x for x in rows if x["liq"] == "vol" and x["dyn"] == "q10" and x["dlmm_tx"] and base_ex(x["strategy"]) > 0]
    central.sort(key=lambda x: -x["excess"])
    out["top3_rule"] = "max excess under liq=vol, dyn=q10, dlmm_tx=True, among strategies with excess > 0 under liq=vol, dyn=base, dlmm_tx=True"
    top = []
    for x in central[:3]:
        kw = dict(strategy_name=x["strategy"], liq="vol", dyn="q10", dlmm_tx=True)
        pess = next(y for y in rows if y["strategy"] == x["strategy"] and y["liq"] == "u2" and y["dyn"] == "q10" and y["dlmm_tx"])
        opt = next(y for y in rows if y["strategy"] == x["strategy"] and y["liq"] == "orca" and y["dyn"] == "q10" and y["dlmm_tx"])
        base = next(y for y in rows if y["strategy"] == x["strategy"] and y["liq"] == "vol" and y["dyn"] == "base" and y["dlmm_tx"])
        p = pools[("vol", "q10")]
        a, b = wm
        k = (b - a) // 3
        f = strategy(p, x["strategy"])
        th = [h.score(lambda: dlmm_costs(f()), p, (a + j * k, a + (j + 1) * k))["excess"] for j in range(3)]
        top.append(dict(rank=len(top) + 1, module="family5_meteora", fn="run_variant", kwargs=kw,
                        excess=x["excess"], excess_ci=x["excess_ci"], hedged_apr=x["hedged_apr"],
                        minus_orca=x["minus_orca"], minus_orca_ci=x["minus_orca_ci"],
                        orca_excess=x["orca_excess"], excess_if_u2=pess["excess"], excess_if_orca_shape=opt["excess"],
                        excess_base_fee=base["excess"], thirds_excess=th,
                        rebals=x["rebals"], in_market_days=x["in_market_days"]))
        print(f"top {len(top)}: {x['strategy']} excess {x['excess']:.2f} [{x['excess_ci'][0]:.1f}, {x['excess_ci'][1]:.1f}] "
              f"hedged {x['hedged_apr']:.1f}% vs Orca {x['orca_excess']:.2f}; M-O {x['minus_orca']:.2f} "
              f"[{x['minus_orca_ci'][0]:.1f}, {x['minus_orca_ci'][1]:.1f}]; base fee {base['excess']:.2f}; if u2 {pess['excess']:.2f}; if orca-shape {opt['excess']:.2f}; thirds {[round(t,2) for t in th]}")
    out["top3"] = top
    out["variant_count"] = len(VARIANTS)
    print(f"variants: {len(VARIANTS)}")
    json.dump(out, open(OUT, "w"), indent=1)


if __name__ == "__main__":
    main()
