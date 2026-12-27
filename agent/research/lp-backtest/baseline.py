"""Baseline on the tuning window: the base strategies and the fallback, per pool, so every family
starts from the same numbers. Also a sanity check of the harness against the 2026-12-26 research.

    python3 baseline.py [POOL ...]      # default: every pool in data/index.json
Writes results/baseline.json.
"""
import json, os, sys
import harness as h

OUT = os.path.join(h.HERE, "results")


def strategies(p):
    hr = lambda x: h.hours(p, x)
    return [
        ("hold 50/50", lambda: h.hold()),
        ("static ±5%", lambda: h.static(0.05)),
        ("static ±20%", lambda: h.static(0.20)),
        ("recenter ±1% at once", lambda: h.recenter(0.01, 0)),
        ("recenter ±2% after 1 h", lambda: h.recenter(0.02, hr(1))),
        ("recenter ±5% after 1 h", lambda: h.recenter(0.05, hr(1))),
        ("recenter ±5% after 24 h", lambda: h.recenter(0.05, hr(24))),
        ("vol-scaled 2σ (1 h)", lambda: h.volscaled(2, 1.0, hr(1))),
        ("gated 1.3/1.0 + recenter ±5% (1 h)", lambda: h.gated(lambda: h.recenter(0.05, hr(1)), 1.3, 1.0)),
        ("gated 1.0/0.7 + recenter ±5% (1 h)", lambda: h.gated(lambda: h.recenter(0.05, hr(1)), 1.0, 0.7)),
    ]


def pool_stats(p):
    a, b = p.tune
    bpd = p.bars_per_day
    fee = lvr = 0.0
    days_ahead = days = 0
    for d0 in range(a, b - bpd + 1, bpd):
        d1 = d0 + bpd
        P = p.C[d1 - 1]
        # both per unit of value at the current price, as in harness.fees_over_lvr
        f = p.fee * (1 - p.prot) * (p.cum_v[d1] - p.cum_v[d0]) / (2 * p.L[d1 - 1] * P ** 0.5)
        l = (p.cum_r2[d1] - p.cum_r2[d0]) / 8
        fee += f
        lvr += l
        days += 1
        days_ahead += f > l
    return {"fees_over_lvr": fee / lvr if lvr else None, "days_fees_ahead": days_ahead, "days": days,
            "ann_vol_pct": (sum(p.r2[a:b]) / ((b - a) / bpd) * 365) ** 0.5 * 100}


def main():
    names = sys.argv[1:] or [x["name"] for x in json.load(open(os.path.join(h.DATA, "index.json")))["pools"]]
    os.makedirs(OUT, exist_ok=True)
    out = {}
    for name in names:
        try:
            p = h.load(name)
        except FileNotFoundError:
            print(f"{name}: not downloaded yet")
            continue
        if p.L[0] is None:
            print(f"{name}: Meteora, modelled by its own family")
            continue
        print(h.summary(p))
        ps = pool_stats(p)
        print(f"  tuning window: fees/LVR {ps['fees_over_lvr']:.2f}, fees ahead on {ps['days_fees_ahead']}/{ps['days']} days, vol {ps['ann_vol_pct']:.0f}%/yr")
        rows = []
        for label, f in strategies(p):
            r = h.score(f, p)
            lo, tot, hi = h.bootstrap_ci(r["daily_excess"])
            rows.append({"strategy": label, **{k: v for k, v in r.items() if k != "daily_excess"}, "excess_ci": [lo, hi]})
            print(f"  {label:<40} excess {r['excess']:>7.2f}% [{lo:>6.1f}, {hi:>6.1f}]  hedged {r['hedged_apr']:>7.1f}% APR  in mkt {r['in_market_days']:>5.1f} d  rebals {r['rebals']:>4}")
        out[name] = {"summary": h.summary(p), "pool": ps, "strategies": rows}
    json.dump(out, open(os.path.join(OUT, "baseline.json"), "w"), indent=1)


if __name__ == "__main__":
    main()
