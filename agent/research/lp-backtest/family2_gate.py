"""Family 2: GATE DESIGN on SOL-USDC. When to be in the market at all.

The inner range policy is fixed (recenter +-5% after 1 h, as in the fallback); only the gate varies.
Every signal reads bars up to and including i. The analysis code below never indexes at or after
p.holdout_start (the verifier's window); the policies themselves are causal and may be run there.

Verifier usage:
    import harness as h, family2_gate as g
    p = h.load("SOL-USDC")
    for t in g.TOP3:
        r = h.score(t["factory"], p, "holdout", holdout=True)

    python3 family2_gate.py            # run every variant on the tuning window, write results/family2_gate.json
"""
import json, math, os, sys, time
import harness as h

BPH = 12  # bars per hour on SOL-USDC's 5-minute bars


def _inner():
    return h.recenter(0.05, 12)


# ---- signals: sig(p, i) -> float, reading bars <= i only ---------------------------------------

def sig_fl(lookback_h=24):
    """Trailing fees/LVR over lookback_h hours (harness.fees_over_lvr)."""
    n = lookback_h * BPH
    return lambda p, i: h.fees_over_lvr(p, i, n)


def sig_volspike(n_h=24, base_days=7):
    """Mean bar volume over the trailing n_h hours over the mean bar volume of the trailing base_days.
    Early in the series the base window is truncated to the bars available (still causal)."""
    n, nb = n_h * BPH, base_days * 288

    def f(p, i):
        a = min(n, i + 1)
        b = min(nb, i + 1)
        base = h.vol_sum(p, i, nb) / b
        return (h.vol_sum(p, i, n) / a) / base if base > 0 else 0.0
    return f


def sig_calm(short_h=6, long_h=72):
    """Long-window realized sigma over short-window realized sigma: > 1 means calmer than usual."""
    ns, nl = short_h * BPH, long_h * BPH

    def f(p, i):
        vs = max(h.var_sum(p, i, ns), 1e-14) / min(ns, i + 1)
        vl = max(h.var_sum(p, i, nl), 1e-14) / min(nl, i + 1)
        return math.sqrt(vl / vs)
    return f


def sig_hot(short_h=6, long_h=72):
    """Inverse of sig_calm: > 1 means more volatile than usual."""
    c = sig_calm(short_h, long_h)
    return lambda p, i: 1.0 / c(p, i)


def utc_hour(p, i):
    return int(p.ts[i] // 3600) % 24


# ---- the gate --------------------------------------------------------------------------------

def multi_gate(conds, hours=None, hours_exit=False):
    """conds: list of (sig, on, off). Enter when every sig >= its on (and, with hours, the UTC hour is
    in the set); leave when any sig < its off (or, with hours_exit, the hour leaves the set). Between
    the thresholds the state is kept (hysteresis). Inside the market: recenter +-5% after 1 h."""
    hours = set(hours) if hours is not None else None

    def pol(s, p, i, st, first):
        vals = [sig(p, i) for sig, _, _ in conds]
        ok_h = hours is None or utc_hour(p, i) in hours
        if s.pos is None:
            if ok_h and all(v >= on for v, (_, on, _) in zip(vals, conds)):
                st["out"] = 0
                st["inner"] = _inner()
                st["inner"](s, p, i, st, True)
            return
        if any(v < off for v, (_, _, off) in zip(vals, conds)) or (hours_exit and not ok_h):
            s.close(p.C[i])
            return
        st["inner"](s, p, i, st, False)
    return pol


# Named factories (each returns a fresh policy): the verifier calls these with the listed kwargs.

def gate_fl(lookback_h=24, on=1.3, off=1.0, hours=None, hours_exit=False):
    return multi_gate([(sig_fl(lookback_h), on, off)], hours, hours_exit)


def gate_volspike(n_h=24, on=1.25, off=1.0, base_days=7):
    return multi_gate([(sig_volspike(n_h, base_days), on, off)])


def gate_calm(short_h=6, long_h=72, on=1.0, off=0.8):
    return multi_gate([(sig_calm(short_h, long_h), on, off)])


def gate_hot(short_h=6, long_h=72, on=1.0, off=0.8):
    return multi_gate([(sig_hot(short_h, long_h), on, off)])


def gate_fl_volspike(lookback_h=24, on=1.3, off=1.0, n_h=24, v_on=1.0, v_off=0.0, base_days=7):
    return multi_gate([(sig_fl(lookback_h), on, off), (sig_volspike(n_h, base_days), v_on, v_off)])


def gate_fl_calm(lookback_h=24, on=1.3, off=1.0, short_h=6, long_h=72, c_on=1.0, c_off=0.0):
    return multi_gate([(sig_fl(lookback_h), on, off), (sig_calm(short_h, long_h), c_on, c_off)])


def gate_fl_fl(lookback_h=24, on=1.3, off=1.0, lookback2_h=6, on2=1.0, off2=0.0):
    """Two fees/LVR lookbacks: both must clear their entry level; either can trigger exit."""
    return multi_gate([(sig_fl(lookback_h), on, off), (sig_fl(lookback2_h), on2, off2)])


def gate_fl_mean(lookbacks=(6, 24, 72), on=1.3, off=1.0):
    """Mean of the fees/LVR ratio over several lookbacks."""
    sigs = [sig_fl(L) for L in lookbacks]
    return multi_gate([(lambda p, i: sum(f(p, i) for f in sigs) / len(sigs), on, off)])


NEVER = -1e18


def gate_split(enter_h=72, on=1.1, exit_h=24, off=0.8):
    """Enter on one fees/LVR lookback, leave on another."""
    return multi_gate([(sig_fl(enter_h), on, NEVER), (sig_fl(exit_h), NEVER, off)])


def gate_fl_dwell(lookback_h=72, on=1.1, off=0.8, min_hold_h=24):
    """gate_fl, but once in, stay at least min_hold_h hours before the exit rule applies."""
    sig = sig_fl(lookback_h)
    n = min_hold_h * BPH

    def pol(s, p, i, st, first):
        R = sig(p, i)
        if s.pos is None:
            if R >= on:
                st["out"] = 0
                st["since"] = i
                st["inner"] = _inner()
                st["inner"](s, p, i, st, True)
            return
        if R < off and i - st["since"] >= n:
            s.close(p.C[i])
            return
        st["inner"](s, p, i, st, False)
    return pol


def sig_fl_rel(short_h=24, long_d=14):
    """Relative fees/LVR: the short-lookback ratio over the long-lookback ratio (regime-relative)."""
    a, b = sig_fl(short_h), sig_fl(long_d * 24)
    return lambda p, i: a(p, i) / max(b(p, i), 1e-9)


def gate_fl_rel(short_h=24, long_d=14, on=1.2, off=0.9, floor=0.0):
    """Regime-relative gate; with floor > 0 the absolute 72 h ratio must also be >= floor to enter."""
    conds = [(sig_fl_rel(short_h, long_d), on, off)]
    if floor > 0:
        conds.append((sig_fl(72), floor, NEVER))
    return multi_gate(conds)


FUNCS = {f.__name__: f for f in (gate_fl, gate_volspike, gate_calm, gate_hot, gate_fl_volspike,
                                 gate_fl_calm, gate_fl_fl, gate_fl_mean, gate_split, gate_fl_dwell,
                                 gate_fl_rel)}

# Chosen after the tuning run (see results/family2_gate.json "top3" for the numbers and the reasons).
TOP3_DEFS = [
    ("gate_fl", dict(lookback_h=72, on=1.2, off=0.8),
     "longer lookback, wider hysteresis: centre of the 48-120 h plateau where 1.2/0.8 is positive at every lookback"),
    ("gate_fl_dwell", dict(lookback_h=24, on=1.3, off=1.0, min_hold_h=48),
     "the fallback plus a 48 h minimum hold: never worse than the fallback for holds of 6-72 h"),
    ("gate_fl_rel", dict(short_h=24, long_d=14, on=1.0, off=0.8),
     "regime-relative gate: the only design in the market in all three thirds; hedged APR is negative"),
]


def _mk(fn, kw):
    return lambda: FUNCS[fn](**kw)


TOP3 = [dict(fn=fn, kwargs=kw, why=why, factory=_mk(fn, kw)) for fn, kw, why in TOP3_DEFS]


# ---- analysis (tuning window only) -------------------------------------------------------------

def predictive_table(p, sigfn, edges, step_h=6):
    """Trailing signal at bar i (sampled every step_h hours) vs the realized fees/LVR of the next 24 h
    (bars i+1 .. i+288). The next-24h window stays inside the tuning window."""
    a, b = p.tune
    rows = {k: [0, 0.0, 0.0, 0.0, 0] for k in range(len(edges) + 1)}  # n, sum ratio, sum fee, sum lvr, n(next>1)
    pairs = []
    for i in range(a, b - 288 - 1, step_h * BPH):
        x = sigfn(p, i)
        j = i + 288
        assert j < p.holdout_start
        nxt = h.fees_over_lvr(p, j, 288)
        P = p.C[j]
        fee = p.fee * (1 - p.prot) * h.vol_sum(p, j, 288) / (2 * p.L[j] * math.sqrt(P))
        lvr = max(h.var_sum(p, j, 288), 1e-14) / 8
        k = sum(1 for e in edges if x >= e)
        r = rows[k]
        r[0] += 1; r[1] += nxt; r[2] += fee; r[3] += lvr; r[4] += nxt > 1
        pairs.append((x, nxt))
    out = []
    for k in range(len(edges) + 1):
        lo = edges[k - 1] if k else None
        hi = edges[k] if k < len(edges) else None
        n, sr, sf, sl, n1 = rows[k]
        out.append(dict(bucket=f"{'' if lo is None else lo}..{'' if hi is None else hi}", n=n,
                        mean_next=sr / n if n else None, pooled_next=sf / sl if sl else None,
                        frac_next_gt1=n1 / n if n else None))
    return out, spearman(pairs)


def spearman(pairs):
    n = len(pairs)
    if n < 3:
        return None

    def ranks(v):
        o = sorted(range(n), key=lambda k: v[k])
        r = [0.0] * n
        for pos, k in enumerate(o):
            r[k] = pos
        return r
    rx, ry = ranks([x for x, _ in pairs]), ranks([y for _, y in pairs])
    mx, my = sum(rx) / n, sum(ry) / n
    cov = sum((a - mx) * (b - my) for a, b in zip(rx, ry))
    vx = sum((a - mx) ** 2 for a in rx)
    vy = sum((b - my) ** 2 for b in ry)
    return cov / math.sqrt(vx * vy)


def hour_profile(p, a, b, bucket_h=4):
    """Pooled fees/LVR per UTC hour bucket over bars [a, b) (per unit of value at each bar's price)."""
    fee = [0.0] * (24 // bucket_h)
    lvr = [0.0] * (24 // bucket_h)
    for i in range(max(a, 1), b):
        k = utc_hour(p, i) // bucket_h
        fee[k] += p.fee * (1 - p.prot) * p.V[i] / (2 * p.L[i] * math.sqrt(p.C[i]))
        lvr[k] += p.r2[i] / 8
    return [dict(hours=f"{k*bucket_h:02d}-{(k+1)*bucket_h:02d}", fees_over_lvr=fee[k] / lvr[k] if lvr[k] else None)
            for k in range(len(fee))]


# ---- the run ---------------------------------------------------------------------------------

def variants():
    V = []
    # Q2/Q3: fees/LVR, lookback x enter x leave
    for L in (6, 24, 72):
        for on in (1.0, 1.1, 1.2, 1.3, 1.5, 2.0):
            for off in (0.6, 0.7, 0.8, 0.9, 1.0, 1.1, 1.2, 1.3, 1.5, 2.0):
                if off <= on:
                    V.append(("gate_fl", dict(lookback_h=L, on=on, off=off)))
    # lookback smoothness around the fallback thresholds
    for L in (12, 36, 48):
        for on, off in ((1.3, 1.0), (1.2, 0.9), (1.5, 1.0), (1.1, 0.8), (1.3, 0.8)):
            V.append(("gate_fl", dict(lookback_h=L, on=on, off=off)))
    # Q1: volume spike alone
    for n in (1, 6, 24):
        for on in (1.0, 1.25, 1.5, 2.0):
            for off in (0.6, 0.8, 1.0):
                if off <= on:
                    V.append(("gate_volspike", dict(n_h=n, on=on, off=off)))
    # Q1: volatility regime alone, both directions
    for sh, lg in ((1, 24), (6, 72), (24, 168)):
        for on, off in ((1.0, 0.8), (1.0, 0.9), (1.2, 1.0), (1.5, 1.0), (0.8, 0.6)):
            V.append(("gate_calm", dict(short_h=sh, long_h=lg, on=on, off=off)))
            V.append(("gate_hot", dict(short_h=sh, long_h=lg, on=on, off=off)))
    # Q1: combinations
    for on, off in ((1.3, 1.0), (1.1, 0.8), (1.0, 0.7)):
        for v_on in (1.0, 1.25):
            V.append(("gate_fl_volspike", dict(lookback_h=24, on=on, off=off, n_h=24, v_on=v_on, v_off=0.0)))
            V.append(("gate_fl_volspike", dict(lookback_h=24, on=on, off=off, n_h=6, v_on=v_on, v_off=0.0)))
        for c_on in (1.0, 1.2):
            V.append(("gate_fl_calm", dict(lookback_h=24, on=on, off=off, short_h=6, long_h=72, c_on=c_on, c_off=0.0)))
        V.append(("gate_fl_calm", dict(lookback_h=24, on=on, off=off, short_h=6, long_h=72, c_on=1.0, c_off=0.8)))
        for on2 in (1.0, 1.3):
            V.append(("gate_fl_fl", dict(lookback_h=24, on=on, off=off, lookback2_h=6, on2=on2, off2=0.0)))
            V.append(("gate_fl_fl", dict(lookback_h=24, on=on, off=off, lookback2_h=72, on2=on2, off2=0.0)))
        V.append(("gate_fl_mean", dict(lookbacks=(6, 24, 72), on=on, off=off)))
        V.append(("gate_fl_mean", dict(lookbacks=(24, 72), on=on, off=off)))
    # round 2 (after looking at round 1): finer 72 h grid, split lookbacks, dwell, relative gates
    for on in (1.05, 1.1, 1.15, 1.2):
        for off in (0.75, 0.85):
            V.append(("gate_fl", dict(lookback_h=72, on=on, off=off)))
    for L in (48, 96):
        for on, off in ((1.1, 0.7), (1.1, 0.8), (1.2, 0.8), (1.2, 0.9)):
            V.append(("gate_fl", dict(lookback_h=L, on=on, off=off)))
    for eh, xh in ((72, 24), (24, 72), (72, 6)):
        for on, off in ((1.1, 0.8), (1.2, 0.8), (1.3, 1.0), (1.1, 0.6)):
            V.append(("gate_split", dict(enter_h=eh, on=on, exit_h=xh, off=off)))
    for L, on, off in ((24, 1.3, 1.0), (24, 1.1, 0.8), (72, 1.1, 0.8), (72, 1.1, 0.9)):
        for mh in (24, 72):
            V.append(("gate_fl_dwell", dict(lookback_h=L, on=on, off=off, min_hold_h=mh)))
    for on, off in ((1.2, 0.9), (1.5, 1.0), (1.0, 0.8)):
        V.append(("gate_fl_rel", dict(short_h=24, long_d=14, on=on, off=off)))
        V.append(("gate_fl_rel", dict(short_h=24, long_d=14, on=on, off=off, floor=0.9)))
    # round 3: smoothness checks for the candidates (lookback for 1.2/0.8; dwell length on the fallback)
    for L in (36, 60, 84, 120):
        V.append(("gate_fl", dict(lookback_h=L, on=1.2, off=0.8)))
    for mh in (6, 12, 36, 48):
        V.append(("gate_fl_dwell", dict(lookback_h=24, on=1.3, off=1.0, min_hold_h=mh)))
    for mh in (12, 24, 48):
        V.append(("gate_fl_dwell", dict(lookback_h=72, on=1.2, off=0.8, min_hold_h=mh)))
    for on, off, ld in ((1.0, 0.7, 14), (1.0, 0.9, 14), (1.1, 0.8, 14), (0.9, 0.7, 14), (1.0, 0.8, 7), (1.0, 0.8, 28)):
        V.append(("gate_fl_rel", dict(short_h=24, long_d=ld, on=on, off=off)))
    return V


def hour_variants(good):
    """Q4: hour filters on the fallback gate. `good` = hour set chosen on the first half of tuning."""
    V = []
    for on, off in ((1.3, 1.0), (1.1, 0.8)):
        V.append(("gate_fl", dict(lookback_h=24, on=on, off=off, hours=sorted(good), hours_exit=False)))
        V.append(("gate_fl", dict(lookback_h=24, on=on, off=off, hours=sorted(good), hours_exit=True)))
    # the US session vs the Asia session as a priori splits
    for hs in (list(range(13, 21)), list(range(0, 8))):
        V.append(("gate_fl", dict(lookback_h=24, on=1.3, off=1.0, hours=hs, hours_exit=False)))
    return V


def key(fn, kw):
    return fn + "(" + ", ".join(f"{k}={v}" for k, v in kw.items()) + ")"


def evaluate(p, fn, kw, fb, fb_thirds):
    f = _mk(fn, kw)
    r = h.score(f, p)
    lo, tot, hi = h.paired_ci(r["daily_excess"], fb["daily_excess"])
    th = h.thirds(f, p)
    return dict(name=key(fn, kw), fn=fn, kwargs=kw,
                excess=r["excess"], hedged_apr=r["hedged_apr"], in_market_days=r["in_market_days"],
                rebals=r["rebals"], costs=r["costs"], mdd_ex=r["mdd_ex"],
                paired_vs_fallback=[lo, tot, hi],
                thirds_excess=[t["excess"] for t in th],
                thirds_minus_fallback=[t["excess"] - b for t, b in zip(th, fb_thirds)],
                thirds_in_market=[t["in_market_days"] for t in th])


def main():
    p = h.load("SOL-USDC")
    t0 = time.time()
    fbf = h.FALLBACK["factory"]
    fb = h.score(fbf, p)
    fb_th = [t["excess"] for t in h.thirds(fbf, p)]
    out = dict(pool=p.name, window="tune", tune_days=(p.tune[1] - p.tune[0]) / 288,
               fallback=dict(excess=fb["excess"], hedged_apr=fb["hedged_apr"], in_market_days=fb["in_market_days"],
                             rebals=fb["rebals"], thirds_excess=fb_th))

    # Q5: predictive tables
    pred = {}
    edges = [0.5, 0.8, 1.0, 1.3, 2.0]
    for L in (6, 24, 72):
        tab, rho = predictive_table(p, sig_fl(L), edges)
        pred[f"fees_over_lvr_{L}h"] = dict(spearman=rho, table=tab)
    tab, rho = predictive_table(p, sig_volspike(24), [0.6, 0.8, 1.0, 1.25, 1.5])
    pred["volspike_24h_vs_7d"] = dict(spearman=rho, table=tab)
    tab, rho = predictive_table(p, sig_calm(6, 72), [0.6, 0.8, 1.0, 1.2, 1.5])
    pred["calm_sigma72_over_sigma6"] = dict(spearman=rho, table=tab)
    out["predictive"] = pred

    # Q4: hour profile; choose hours on the first half, check on the second
    a, b = p.tune
    mid = a + (b - a) // 2
    prof1 = hour_profile(p, a, mid, 4)
    prof2 = hour_profile(p, mid, b, 4)
    profall = hour_profile(p, a, b, 4)
    ranked = sorted(range(6), key=lambda k: -prof1[k]["fees_over_lvr"])
    good = [hh for k in ranked[:3] for hh in range(4 * k, 4 * k + 4)]
    out["hours"] = dict(first_half=prof1, second_half=prof2, all=profall, chosen_on_first_half=sorted(good),
                        hourly_all=hour_profile(p, a, b, 1))

    res = []
    V = variants() + hour_variants(good)
    for fn, kw in V:
        res.append(evaluate(p, fn, kw, fb, fb_th))
    out["n_variants"] = len(res)
    out["variants"] = res

    # out-of-sample check of the hour filter: chosen on first half, scored on second half only
    half2 = (mid, b)
    hf = {}
    for label, fn, kw in (("fallback", "gate_fl", dict(lookback_h=24, on=1.3, off=1.0)),
                          ("hours_entry", "gate_fl", dict(lookback_h=24, on=1.3, off=1.0, hours=sorted(good))),
                          ("hours_exit", "gate_fl", dict(lookback_h=24, on=1.3, off=1.0, hours=sorted(good), hours_exit=True))):
        r = h.score(_mk(fn, kw), p, half2)
        hf[label] = dict(excess=r["excess"], hedged_apr=r["hedged_apr"], in_market_days=r["in_market_days"], rebals=r["rebals"])
    out["hours_second_half_check"] = hf
    by_name = {v["name"]: v for v in res}
    out["top3"] = [dict(rank=k + 1, module="family2_gate", fn=fn, kwargs=kw, why=why,
                        call=f"family2_gate.{key(fn, kw)}", tuning=by_name[key(fn, kw)])
                   for k, (fn, kw, why) in enumerate(TOP3_DEFS)]
    out["notes"] = [
        "No variant beats the fallback with a paired 95% interval above zero; the excess surface is dominated by price-path noise (adjacent grid cells differ by 10-20 points).",
        "The fallback (24 h, 1.3/1.0) is itself a lone spike in lookback: 12 h -12.6, 36 h -15.4, 48 h -12.9 at the same thresholds.",
        "Hedged APR is <= +1% for every gate: gating avoids losing periods but finds no period with fees clearly above LVR.",
        "Every absolute fees/LVR gate is out of the market for the last third of tuning (falling price, 24 h fees/LVR 0.3-0.9).",
        "Volume-spike and volatility-regime signals do not predict next-24h fees/LVR (Spearman -0.03 and 0.06) and lose as gates.",
        "Hour-of-day: the best hours on the first half (12-24 UTC) are not the best on the second half; filtering entries adds nothing, forcing exits by hour costs.",
    ]
    out["seconds"] = time.time() - t0
    os.makedirs(os.path.join(h.HERE, "results"), exist_ok=True)
    path = os.path.join(h.HERE, "results", "family2_gate.json")
    json.dump(out, open(path, "w"), indent=1)
    print(f"{len(res)} variants in {out['seconds']:.0f}s -> {path}")


if __name__ == "__main__":
    main()
