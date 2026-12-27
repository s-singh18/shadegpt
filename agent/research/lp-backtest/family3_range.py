"""Family 3: RANGE AND REBALANCING on SOL-USDC (Orca Whirlpool, 0.04%).

How wide the range is and when/how to move it: fixed vs sigma widths, skewed ranges, one-sided
re-ranging without a swap, the wait before recentring, a per-UTC-day cap on opens, and trend stops.

    python3 family3_range.py            # runs the whole grid on the tuning window, writes results/family3_range.json

For the verifier:

    import family3_range as f3
    fac = f3.factory(f3.TOP3[0]["spec"])     # zero-argument factory -> policy(s, p, i, st, first)
    r = h.score(fac, pool, "holdout", holdout=True)

One policy, `policy(**spec)`, covers every variant. Spec keys (all optional):
    width     ("fix", w)               half-width w as a fraction: range [P/(1+w), P*(1+w)]
              ("sig", k, hours)        w = k * trailing daily sigma over `hours` (24 or 72), clipped to [0.4%, 40%]
    floor     minimum half-width (fraction) applied after the width rule, like the live guardrail minimum
    wait      bars the price must be out of range before recentring (12 = 1 h on 5-minute bars)
    cap       opens + rebalances allowed per UTC day (None = no cap); counts gate opens as the live guardrail does
    mode      "swap": close, swap to the range's ratio, reopen centred
              "noswap": close and reopen a one-sided range (log width 2h) on the side the wallet holds; no swap
    skew      a in [-1, 1]: log bounds [lnP - h(1 - a d), lnP + h(1 + a d)], d = sign of the trailing move over
              skew_h hours. a > 0 gives more room on the trend side; a < 0 more room against it. Total width kept.
    stop_n    trend stop by count: if the price leaves the range in the same direction as the last stop_n
              recentres (stop_n consecutive same-direction recentres already done), close and stay out stop_cool hours
    move_x, move_h   trend stop by move: if |P_i / P_{i - move_h hours} - 1| > move_x when a recentre (or open)
              is due, close and stay out move_cool hours
    gate      (r_on, r_off) trailing-24 h fees/LVR gate with hysteresis, same semantics as harness.gated; None = always on
    exit_mix  what the wallet holds while out of the market (after a gate close or a trend stop):
              None: whatever the closed position left (the harness default, a directional bet);
              "hodl": swap to the token mix of the held 50/50 deposit (the benchmark), so the excess stops drifting;
              "half": swap to 50/50 by value

Signals read bars up to and including i only. State that must survive gate closes (the daily cap, the
stop's block and streak) lives in the simulator's `st` dict, not in the closure.
"""
import json, math, os, sys
import harness as h

OUT = os.path.join(h.HERE, "results", "family3_range.json")
POOL = "SOL-USDC"


# ---- the policy ----------------------------------------------------------------------------

DEFAULT = dict(width=("fix", 0.05), floor=0.0, wait=12, cap=None, mode="swap", skew=0.0, skew_h=24,
               stop_n=None, stop_cool=24, move_x=None, move_h=24, move_cool=24, gate=None, exit_mix=None)

EXIT_SKIP = 0.02  # an exit swap smaller than 2% of the wallet is not worth a transaction


def _swap_to(s, P, frac_a):
    """Swap the wallet so token A is frac_a of its value: one transaction, pool fee + impact on what moves."""
    W = s.a * P + s.b
    moved = abs(s.a * P - frac_a * W)
    if W <= 0 or moved < EXIT_SKIP * W:
        return
    cost = moved * (s.p.fee + h.SWAP_IMPACT)
    s.a = frac_a * W / P
    s.b = (1 - frac_a) * W - cost
    s.costs += cost
    s._tx(P)


def _width(p, i, width, floor):
    if width[0] == "fix":
        w = width[1]
    else:
        _, k, hrs = width
        w = min(0.40, max(0.004, k * h.daily_sigma(p, i, h.hours(p, hrs))))
    return max(w, floor)


def policy(**spec):
    c = dict(DEFAULT)
    unknown = set(spec) - set(DEFAULT)
    if unknown:
        raise ValueError(f"unknown spec keys {unknown}")
    c.update(spec)
    width, floor, wait, cap, mode = c["width"], c["floor"], c["wait"], c["cap"], c["mode"]
    skew, gate = c["skew"], c["gate"]

    def cap_ok(p, i, st):
        if cap is None:
            return True
        day = int(p.ts[i] // 86400)
        if st.get("f3_day") != day:
            st["f3_day"], st["f3_n"] = day, 0
        return st["f3_n"] < cap

    def count_open(p, i, st):
        day = int(p.ts[i] // 86400)
        if st.get("f3_day") != day:
            st["f3_day"], st["f3_n"] = day, 0
        st["f3_n"] += 1

    def big_move(p, i):
        if c["move_x"] is None:
            return False
        j = max(0, i - h.hours(p, c["move_h"]))
        return abs(p.C[i] / p.C[j] - 1) > c["move_x"]

    def bounds(p, i, P):
        hw = math.log(1 + _width(p, i, width, floor))
        d = 0.0
        if skew:
            j = max(0, i - h.hours(p, c["skew_h"]))
            mv = p.C[i] / p.C[j]
            d = 1.0 if mv > 1 else (-1.0 if mv < 1 else 0.0)
        return P * math.exp(-hw * (1 - skew * d)), P * math.exp(hw * (1 + skew * d))

    def flatten(s, p, i, st):
        P = p.C[i]
        if c["exit_mix"] == "hodl":
            ha, hb = st["f3_hodl"]
            _swap_to(s, P, ha * P / (ha * P + hb))
        elif c["exit_mix"] == "half":
            _swap_to(s, P, 0.5)

    def block(p, i, st, hours):
        s = s_pos_holder[0]
        if s is not None and s.pos is not None:
            s.close(p.C[i])
            flatten(s, p, i, st)
        st["f3_block"] = i + h.hours(p, hours)
        st["f3_streak"], st["f3_dir"] = 0, 0

    s_pos_holder = [None]

    def fresh_open(s, p, i, st):
        P = p.C[i]
        if i < st.get("f3_block", -1) or not cap_ok(p, i, st):
            return
        if big_move(p, i):
            block(p, i, st, c["move_cool"])
            return
        lo, hi = bounds(p, i, P)
        s.open(P, lo, hi)
        count_open(p, i, st)
        st["out"] = 0

    def pol(s, p, i, st, first):
        s_pos_holder[0] = s
        P = p.C[i]
        if first:
            st["f3_hodl"] = (s.cap / 2 / P, s.cap / 2)
        if gate is not None:
            R = h.fees_over_lvr(p, i)
            if s.pos is None:
                if R >= gate[0]:
                    st["out"] = 0
                    fresh_open(s, p, i, st)
                return
            if R < gate[1]:
                s.close(P)
                flatten(s, p, i, st)
                return
        elif first or s.pos is None:
            fresh_open(s, p, i, st)
            return
        _, pa, pb = s.pos
        if pa <= P <= pb:
            st["out"] = 0
            return
        st["out"] += 1
        if st["out"] <= wait or not cap_ok(p, i, st):
            return
        direction = 1 if P > pb else -1
        if big_move(p, i):
            block(p, i, st, c["move_cool"])
            return
        if c["stop_n"] is not None:
            if st.get("f3_dir") == direction and st.get("f3_streak", 0) >= c["stop_n"]:
                block(p, i, st, c["stop_cool"])
                return
            if st.get("f3_dir") == direction:
                st["f3_streak"] += 1
            else:
                st["f3_dir"], st["f3_streak"] = direction, 1
        s.close(P)
        if mode == "swap":
            lo, hi = bounds(p, i, P)
            s.open(P, lo, hi)
        else:
            hw = math.log(1 + _width(p, i, width, floor))
            if direction > 0:   # holding token B: a buy range below, opened at its upper edge
                s.open(P, P * math.exp(-2 * hw), P, swap=False)
            else:               # holding token A: a sell range above
                s.open(P, P, P * math.exp(2 * hw), swap=False)
        count_open(p, i, st)
        st["out"] = 0
    return pol


def factory(spec):
    spec = dict(spec)
    if "width" in spec:
        spec["width"] = tuple(spec["width"])
    if spec.get("gate") is not None:
        spec["gate"] = tuple(spec["gate"])
    return lambda: policy(**spec)


# ---- the finalists (tuning window only; see results/family3_range.json) ----------------------
# All three: gate 1.3/1.0 on trailing-24 h fees/LVR (the fallback's gate), swap-and-recentre after the
# price has been out of range 1 h (12 five-minute bars), and on every exit the wallet is swapped back to
# the held deposit's token mix. Build with factory(TOP3[k]["spec"]).
TOP3 = [
    dict(name="1σ(72h) recentre, gated, exit to deposit mix", function="policy",
         spec=dict(width=("sig", 1, 72), wait=12, gate=(1.3, 1.0), exit_mix="hodl")),
    dict(name="2σ(24h) recentre, gated, exit to deposit mix", function="policy",
         spec=dict(width=("sig", 2, 24), wait=12, gate=(1.3, 1.0), exit_mix="hodl")),
    dict(name="±5% recentre, gated, exit to deposit mix (the fallback + exit mix; inside every live guardrail)",
         function="policy", spec=dict(width=("fix", 0.05), wait=12, gate=(1.3, 1.0), exit_mix="hodl")),
]


# ---- the grid ------------------------------------------------------------------------------

def label(spec):
    w = spec.get("width", DEFAULT["width"])
    ws = f"±{w[1]*100:g}%" if w[0] == "fix" else f"{w[1]:g}σ{w[2]}h"
    parts = [ws, spec.get("mode", "swap"), f"wait{spec.get('wait', 12)}"]
    if spec.get("floor"):
        parts.append(f"floor{spec['floor']*100:g}%")
    if spec.get("cap") is not None:
        parts.append(f"cap{spec['cap']}")
    if spec.get("skew"):
        parts.append(f"skew{spec['skew']:+g}@{spec.get('skew_h', 24)}h")
    if spec.get("stop_n") is not None:
        parts.append(f"stopN{spec['stop_n']}cool{spec.get('stop_cool', 24)}h")
    if spec.get("move_x") is not None:
        parts.append(f"move{spec['move_x']*100:g}%/{spec.get('move_h', 24)}h cool{spec.get('move_cool', 24)}h")
    if spec.get("exit_mix"):
        parts.append(f"exit-{spec['exit_mix']}")
    g = spec.get("gate")
    parts.append(("gated" if tuple(g) == G else f"gated{g[0]:g}/{g[1]:g}") if g else "on")
    return " ".join(parts)


def guardrail_fit(p, spec, r):
    """Would the live defaults (±5% minimum half-width, a wait, a daily cap) accept this rule?"""
    w = spec.get("width", DEFAULT["width"])
    notes = []
    if w[0] == "fix" and w[1] < 0.05 - 1e-9 and spec.get("floor", 0) < 0.05 - 1e-9:
        notes.append("half-width under ±5%")
    if w[0] == "sig" and spec.get("floor", 0) < 0.05 - 1e-9:
        notes.append("sigma width can fall under ±5% (no floor)")
    if spec.get("wait", 12) == 0:
        notes.append("no wait")
    if spec.get("cap") is None:
        notes.append("no daily cap in the rule (rebals/day max not bounded)")
    return notes


def evaluate(p, spec, fb):
    fac = factory(spec)
    r = h.score(fac, p)
    th = h.thirds(fac, p)
    lo, tot, hi = h.paired_ci(r["daily_excess"], fb["daily_excess"])
    blo, _, bhi = h.bootstrap_ci(r["daily_excess"])
    return dict(
        label=label(spec), spec=spec_json(spec),
        excess=r["excess"], excess_ci=[blo, bhi], hedged_apr=r["hedged_apr"], in_market_days=r["in_market_days"],
        rebals=r["rebals"], actions=r["actions"], costs=r["costs"], mdd_ex=r["mdd_ex"], inrange=r["inrange"],
        thirds_excess=[t["excess"] for t in th], thirds_in_market=[t["in_market_days"] for t in th],
        vs_fallback=dict(low=lo, total=tot, high=hi),
        guardrail_notes=guardrail_fit(p, spec, r),
    )


def spec_json(spec):
    out = {}
    for k, v in spec.items():
        out[k] = list(v) if isinstance(v, tuple) else v
    return out


G = (1.3, 1.0)
FIX = [0.01, 0.02, 0.03, 0.05, 0.075, 0.10, 0.15, 0.20]
SIG = [(k, hrs) for hrs in (24, 72) for k in (1, 1.5, 2, 3, 4)]


def widths_all():
    return [("fix", w) for w in FIX] + [("sig", k, hrs) for k, hrs in SIG]


def grid(p):
    hr = lambda x: h.hours(p, x)
    stages = {}
    both = [None, G]
    # S1: width, swap-and-recentre after 1 h
    stages["S1_width_swap"] = [dict(width=w, wait=hr(1), gate=g) for w in widths_all() for g in both]
    # S2: one-sided re-ranging without a swap
    stages["S2_width_noswap"] = [dict(width=w, wait=hr(1), mode="noswap", gate=g) for w in widths_all() for g in both]
    # S3: wait x daily cap
    s3 = []
    for w in [("fix", 0.05), ("fix", 0.10), ("sig", 2, 24), ("sig", 3, 72)]:
        for wt in (0, 3, hr(1), hr(4), hr(24)):
            for cp in (None, 1, 2, 4, 8):
                for g in both:
                    s3.append(dict(width=w, wait=wt, cap=cp, gate=g))
    stages["S3_wait_cap"] = s3
    # S4: skew toward (+) or against (-) the trailing move
    stages["S4_skew"] = [dict(width=w, wait=hr(1), skew=a, skew_h=lb, gate=g)
                         for w in [("fix", 0.05), ("fix", 0.10), ("sig", 2, 24)]
                         for a in (-0.5, -0.25, 0.25, 0.5) for lb in (6, 24) for g in both]
    # S5: trend stops
    s5 = []
    for w in [("fix", 0.05), ("fix", 0.10), ("sig", 2, 24)]:
        for g in both:
            for n in (1, 2, 3):
                for cool in (24, 72):
                    s5.append(dict(width=w, wait=hr(1), stop_n=n, stop_cool=cool, gate=g))
            for x in (0.05, 0.10):
                for yh in (6, 24):
                    s5.append(dict(width=w, wait=hr(1), move_x=x, move_h=yh, move_cool=24, gate=g))
    stages["S5_trend_stop"] = s5
    # S6: the same range rules, but the wallet goes back to the benchmark's mix when the market is left
    s6 = []
    for mix in ("hodl", "half"):
        s6 += [dict(width=w, wait=hr(1), gate=G, exit_mix=mix) for w in widths_all()]
    s6 += [dict(width=w, wait=hr(1), mode="noswap", gate=G, exit_mix="hodl") for w in widths_all()]
    for w in [("fix", 0.02), ("fix", 0.03), ("fix", 0.05), ("sig", 1, 72), ("sig", 2, 24)]:
        for wt in (0, 3, hr(4), hr(24)):
            s6.append(dict(width=w, wait=wt, gate=G, exit_mix="hodl"))
    for w in [("fix", 0.05), ("sig", 2, 24)]:
        for a in (-0.5, -0.25, 0.25, 0.5):
            s6.append(dict(width=w, wait=hr(1), skew=a, skew_h=6, gate=G, exit_mix="hodl"))
    stages["S6_exit_mix_gated"] = s6
    # S7: trend stops that leave the market need the exit mix too, always-on and gated
    s7 = []
    for w in [("fix", 0.05), ("fix", 0.10), ("sig", 2, 24)]:
        for g in both:
            for n in (1, 2):
                for cool in (24, 72):
                    s7.append(dict(width=w, wait=hr(1), stop_n=n, stop_cool=cool, gate=g, exit_mix="hodl"))
            for x in (0.05, 0.10):
                for yh in (6, 24):
                    s7.append(dict(width=w, wait=hr(1), move_x=x, move_h=yh, move_cool=24, gate=g, exit_mix="hodl"))
    stages["S7_trend_stop_exit_mix"] = s7
    # S8: guardrail-compatible floors on sigma widths, and looser gates (more days in market) with the exit mix
    s8 = [dict(width=("sig", k, hrs), floor=0.05, wait=hr(1), gate=G, exit_mix="hodl")
          for k, hrs in ((1, 72), (1.5, 72), (2, 24), (2, 72))]
    s8 += [dict(width=w, wait=hr(1), gate=G, exit_mix="hodl", floor=0.03) for w in [("sig", 1, 72), ("sig", 1, 24)]]
    for g in ((1.15, 0.9), (1.0, 0.8)):
        for w in [("fix", 0.02), ("fix", 0.03), ("fix", 0.05), ("sig", 1, 72), ("sig", 1.5, 72), ("sig", 2, 24)]:
            s8.append(dict(width=w, wait=hr(1), gate=g, exit_mix="hodl"))
            if w == ("fix", 0.05):
                s8.append(dict(width=w, wait=hr(1), gate=g))
    stages["S8_floor_and_gate_level"] = s8
    return stages


def dedupe_key(spec):
    full = dict(DEFAULT)
    full.update(spec)
    return json.dumps(spec_json(full), sort_keys=True)


def main():
    p = h.load(POOL)
    fb = h.score(h.FALLBACK["factory"], p)
    fb_th = [t["excess"] for t in h.thirds(h.FALLBACK["factory"], p)]
    # sanity: this policy with the fallback's spec must reproduce the fallback exactly
    mine = h.score(factory(dict(width=("fix", 0.05), wait=h.hours(p, 1), gate=G)), p)
    assert abs(mine["excess"] - fb["excess"]) < 1e-9, (mine["excess"], fb["excess"])
    print(f"fallback: excess {fb['excess']:.2f}% hedged {fb['hedged_apr']:.1f}% in mkt {fb['in_market_days']:.1f} d "
          f"thirds {[round(x, 2) for x in fb_th]}")
    stages = grid(p)
    extra = json.loads(sys.argv[1]) if len(sys.argv) > 1 else None
    if extra:
        stages.update(extra)
    seen, rows = {}, []
    for name, specs in stages.items():
        print(f"== {name}: {len(specs)} specs")
        for spec in specs:
            k = dedupe_key(spec)
            if k in seen:
                seen[k]["stages"].append(name)
                continue
            row = evaluate(p, spec, fb)
            row["stages"] = [name]
            seen[k] = row
            rows.append(row)
            v = row["vs_fallback"]
            print(f"  {row['label']:<52} ex {row['excess']:>7.2f} hed {row['hedged_apr']:>7.1f} mkt {row['in_market_days']:>5.1f} "
                  f"rb {row['rebals']:>4} cost {row['costs']:>5.2f} thirds {' '.join(f'{x:>6.2f}' for x in row['thirds_excess'])} "
                  f"vsFB {v['total']:>6.2f} [{v['low']:>6.2f},{v['high']:>6.2f}]")
    out = dict(pool=POOL, window="tune", n_variants=len(rows),
               fallback=dict(excess=fb["excess"], hedged_apr=fb["hedged_apr"], in_market_days=fb["in_market_days"],
                             rebals=fb["rebals"], costs=fb["costs"], thirds_excess=fb_th),
               variants=rows)
    out["n_specs_including_duplicates"] = sum(len(v) for v in stages.values())
    out["top3"] = []
    for rank, t in enumerate(TOP3, 1):
        k = dedupe_key(t["spec"])
        row = seen[k] if k in seen else evaluate(p, t["spec"], fb)
        out["top3"].append(dict(rank=rank, name=t["name"], module="family3_range", function=t["function"],
                                spec=spec_json(t["spec"]),
                                call="family3_range.factory(family3_range.TOP3[%d]['spec'])" % (rank - 1),
                                metrics={k2: v for k2, v in row.items() if k2 not in ("spec",)}))
    if os.path.exists(OUT):
        old = json.load(open(OUT))
        if "notes" in old:
            out["notes"] = old["notes"]
    json.dump(out, open(OUT, "w"), indent=1)
    print(f"{len(rows)} variants -> {OUT}")


if __name__ == "__main__":
    main()
