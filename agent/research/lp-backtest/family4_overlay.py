"""Family 4: hedged and directional overlays on Orca SOL-USDC (roadmap only: the live run has no hedge).

    python3 family4_overlay.py            # tuning window only; writes results/family4_overlay.json

Q1  A real perp hedge: short SOL perp against the LP's SOL delta, rebalanced on a drift threshold or a
    schedule, 5 bp taker on every hedge trade's notional, funding as a parameter (no funding data in
    the cache). `run_ov(policy, p, a, b, hedge=...)` is harness.run plus a perp leg.
Q2  One-sided range orders: a SOL-only range just above the price (sells into rises), re-placed after a
    fill or after N hours; and the USDC-only mirror below the price. `range_orders(...)`.
Q3  What a hedge removes: the LP's P&L split bar by bar into direction (delta x dP) and the hedged part
    (fees - LVR - costs). `decompose(...)`.

Rules kept: tuning window only (never holdout), a decision at bar i reads bars <= i, harness.py is not
edited (Sim, amounts, fees_over_lvr, the strategies are imported).
"""
import json, math, os, statistics as stats
import harness as h

TAKER = 0.0005                  # 5 bp per hedge trade, on notional
FUNDING = (-0.10, 0.0, 0.10)    # APR paid by shorts on the short notional: -10% = shorts receive
MARGIN_LEVERAGE = 3.0           # collateral for the perp, posted on top of the LP deposit (capital-efficiency view)
OUT = os.path.join(h.HERE, "results", "family4_overlay.json")


# ---- LP policies (factories) -----------------------------------------------------------------

def lp(kind, w=0.05, wait_h=1.0, r_on=1.3, r_off=1.0):
    """kind: 'recenter' (always on), 'gated' (fees/LVR gate around recenter), 'static'."""
    def factory(p):
        wait = h.hours(p, wait_h)
        if kind == "recenter":
            return lambda: h.recenter(w, wait)
        if kind == "gated":
            return lambda: h.gated(lambda: h.recenter(w, wait), r_on, r_off)
        if kind == "static":
            return lambda: h.static(w)
        raise ValueError(kind)
    return factory


# ---- run loop with a perp leg -----------------------------------------------------------------

def _swap_all(s, P, to_a):
    """Swap the whole wallet into one token at P: pool fee + impact on what is swapped, one transaction."""
    if to_a and s.b > 1e-12:
        cost = s.b * (s.p.fee + h.SWAP_IMPACT)
        s.costs += cost
        s.a += (s.b - cost) / P
        s.b = 0.0
        s._tx(P)
    elif not to_a and s.a > 1e-15:
        v = s.a * P
        cost = v * (s.p.fee + h.SWAP_IMPACT)
        s.costs += cost
        s.b += v - cost
        s.a = 0.0
        s._tx(P)


def run_ov(policy, p, start, end, cap=10000.0, hedge=None, init="5050"):
    """harness.run with (a) a short-perp hedge and (b) a choice of starting wallet.

    hedge: None, or dict(mode='every'|'threshold'|'schedule', thr=0.10 (drift, fraction of LP wealth),
           every_h=1.0, when='open' (hedge only while an LP position is open) | 'always' (wallet SOL too)).
    init:  '5050' (the harness), 'A' (all SOL), 'B' (all USDC).
    The hedge acts at bar i's close, after the policy, at C[i]; its P&L accrues from bar i+1.
    """
    if end > p.holdout_start:
        raise PermissionError("family 4 tunes only: the held-out window is the verifier's")
    P0 = p.C[start]
    s = h.Sim(p, cap, P0)
    if init == "A":
        s.a, s.b = cap / P0, 0.0
    elif init == "B":
        s.a, s.b = 0.0, cap
    bpd = p.bars_per_day
    dt = 1.0 / (bpd * 365)
    hq = 0.0                                   # SOL short on the perp
    perp_pnl = hedge_cost = fund_units = turnover = 0.0
    n_hedges, max_notional, notional_sum = 0, 0.0, 0.0
    dir_res = 0.0                              # sum (delta - hedge) dP: the direction left unhedged
    st = {"out": 0}
    every = h.hours(p, hedge.get("every_h", 1.0)) if hedge else 0

    def rehedge(i, P):
        nonlocal hq, hedge_cost, turnover, n_hedges
        if not hedge:
            return
        on = hedge.get("when", "open") == "always" or s.pos is not None
        target = s.delta(P) if on else 0.0
        mode = hedge["mode"]
        if target == 0.0 and hq != 0.0:
            go = True                           # gate closed: flatten
        elif mode == "every":
            go = True
        elif mode == "schedule":
            go = (i - start) % every == 0 or (hq == 0.0 and target != 0.0)
        else:
            go = abs(target - hq) * P > hedge.get("thr", 0.1) * s.wealth(P)
        if go and abs(target - hq) > 1e-12:
            tr = abs(target - hq) * P
            hedge_cost += TAKER * tr
            turnover += tr
            n_hedges += 1
            hq = target

    policy(s, p, start, st, True)
    rehedge(start, P0)
    W0 = s.wealth(P0)                          # after the opening costs (the harness's hedged_apr leaves them out)
    hodl_a, hodl_b = cap / 2 / P0, cap / 2
    in_mkt = 0
    lp_hedged = 0.0
    # daily buckets
    days = []
    cur = dict(dW=0.0, dirn=0.0, hedged=0.0, fees=0.0, costs=0.0, lvr_th=0.0, perp=0.0, hcost=0.0, fund=0.0, r=0.0, r2=0.0)
    last_cost, last_hcost = s.costs, 0.0
    for i in range(start + 1, end):
        P_prev, P1 = p.C[i - 1], p.C[i]
        w_prev, d = s.wealth(P_prev), s.delta(P_prev)
        fee_bar = lvr_bar = 0.0
        if s.pos:
            ell, pa, pb = s.pos
            s.active += 1
            in_mkt += 1
            hi, lo = max(p.H[i], P_prev), min(p.Lo[i], P_prev)
            if hi > lo:
                frac = max(0.0, min(hi, pb) - max(lo, pa)) / (hi - lo)
            else:
                frac = 1.0 if pa <= P1 <= pb else 0.0
            fee_bar = p.fee * (1 - p.prot) * p.V[i] * ell / (p.L[i] + ell) * frac
            s.fees += fee_bar
            if pa <= P_prev <= pb:
                lvr_bar = ell * math.sqrt(P_prev) / 4 * p.r2[i]   # LVR of an in-range position, sigma^2 l sqrt(P)/4 per unit var
        # perp leg over the bar (position set at bar i-1's close)
        dpp = -hq * (P1 - P_prev)
        perp_pnl += dpp
        fu = hq * P_prev * dt
        fund_units += fu
        notional_sum += hq * P_prev
        max_notional = max(max_notional, hq * P_prev)
        dir_res += (d - hq) * (P1 - P_prev)
        policy(s, p, i, st, False)
        w1 = s.wealth(P1)
        hb = w1 - w_prev - d * (P1 - P_prev)
        lp_hedged += hb
        cur["dW"] += w1 - w_prev
        cur["dirn"] += d * (P1 - P_prev)
        cur["hedged"] += hb
        cur["fees"] += fee_bar
        cur["costs"] += s.costs - last_cost
        last_cost = s.costs
        cur["lvr_th"] += lvr_bar
        cur["perp"] += dpp
        cur["fund"] += fu
        cur["r"] += math.log(P1 / P_prev)
        cur["r2"] += p.r2[i]
        rehedge(i, P1)
        cur["hcost"] += hedge_cost - last_hcost
        last_hcost = hedge_cost
        if (i - start) % bpd == 0 or i == end - 1:
            days.append(cur)
            cur = {k: 0.0 for k in cur}
    P_end = p.C[end - 1]
    n = end - start
    yrs = n / bpd / 365
    W = s.wealth(P_end)
    net0 = W + perp_pnl - hedge_cost - cap          # vs cash (USDC), funding 0
    hodl5050 = hodl_a * P_end + hodl_b
    holdA = cap / P0 * P_end
    apr = lambda x: x / cap / yrs * 100
    out = dict(
        days=n / bpd, in_market_days=in_mkt / bpd, rebals=s.rebals, lp_actions=s.actions,
        # unhedged LP, as the harness reports it
        excess=(W - hodl5050) / cap * 100, ret=(W / cap - 1) * 100, hedged_apr=apr(lp_hedged),
        vs_hold_sol=(W - holdA) / cap * 100, vs_hold_usdc=(W - cap) / cap * 100,
        lp_costs_pct=s.costs / cap * 100, fills=getattr(s, "fills", None),
    )
    if hedge:
        avg_notional = notional_sum / max(1, n - 1)
        net_daily0 = [(x["dW"] + x["perp"] - x["hcost"]) / cap * 100 for x in days]
        fund_daily = [x["fund"] / cap * 100 for x in days]
        out.update(
            net_apr={f"{f:+.0%}": apr(net0 - f * fund_units) for f in FUNDING},
            net_total_pct={f"{f:+.0%}": (net0 - f * fund_units) / cap * 100 for f in FUNDING},
            hedge_cost_apr=apr(hedge_cost), funding_per_10pct_apr=apr(0.10 * fund_units),
            unhedged_direction_apr=apr(dir_res),     # net0 = hedged_apr + this - hedge_cost (identity, checked below)
            hedge_trades=n_hedges, turnover_x=turnover / cap, avg_short_pct=avg_notional / cap * 100,
            max_short_pct=max_notional / cap * 100,
            net_apr_on_capital_0={  # net APR at 0 funding on deposit + perp collateral (max notional / leverage)
                f"{MARGIN_LEVERAGE:.0f}x": apr(net0) * cap / (cap + max_notional / MARGIN_LEVERAGE)},
            net_ci_0=list(h.bootstrap_ci(net_daily0)),
            net_daily_sd=stats.pstdev(net_daily0) if len(net_daily0) > 1 else 0.0,
            beta_daily=_beta(net_daily0, [x["r"] * 100 for x in days]),
            _identity_err=abs(net0 - (lp_hedged + dir_res - hedge_cost + W0 - cap)) / cap,
        )
        out["_net_daily0"], out["_fund_daily"] = net_daily0, fund_daily
    out["_days"] = days
    return out


def _beta(y, x):
    if len(x) < 3:
        return 0.0
    mx, my = stats.mean(x), stats.mean(y)
    vx = sum((a - mx) ** 2 for a in x)
    return sum((a - mx) * (b - my) for a, b in zip(x, y)) / vx if vx else 0.0


def _corr(y, x):
    mx, my = stats.mean(x), stats.mean(y)
    sx = math.sqrt(sum((a - mx) ** 2 for a in x))
    sy = math.sqrt(sum((b - my) ** 2 for b in y))
    return sum((a - mx) * (b - my) for a, b in zip(x, y)) / (sx * sy) if sx and sy else 0.0


def hedged_lp(p, lp_kind, w=0.05, wait_h=1.0, r_on=1.3, r_off=1.0, mode="threshold", thr=0.10, every_h=1.0,
              when="open", window="tune"):
    """Q1 entry point for a verifier: one hedged LP variant on a window inside the tuning window."""
    a, b = p.tune if window == "tune" else window
    hedge = None if mode == "none" else dict(mode=mode, thr=thr, every_h=every_h, when=when)
    return run_ov(lp(lp_kind, w, wait_h, r_on, r_off)(p)(), p, a, b, hedge=hedge)


# ---- Q2: one-sided range orders -------------------------------------------------------------

def range_order_policy(side="sell", gap=0.0, width=0.02, replace_h=None, after_fill="rebuy"):
    """One-sided range orders.

    side='sell': hold SOL; a range [P(1+gap), P(1+gap)(1+width)] above the price, SOL only. When the price
      closes above it (filled: all USDC), after_fill='rebuy' swaps back to SOL at market and re-places
      (a covered-call-like loop), 'flip' places the mirror buy range below with the USDC.
    side='buy': hold USDC; the mirror below the price; 'rebuy' swaps back to USDC and re-places.
    replace_h: if the range is untouched for that long and the price has moved away by more than half
      a width, close and re-place it at the current price (None: never).
    """
    up = lambda P: (P * (1 + gap) * 1.0001, P * (1 + gap) * 1.0001 * (1 + width))
    dn = lambda P: (P / (1 + gap) / 1.0001 / (1 + width), P / (1 + gap) / 1.0001)

    def pol(s, p, i, st, first):
        P = p.C[i]
        if first:
            st["side"], st["away"] = side, 0
            if side == "sell":
                _swap_all(s, P, True) if s.b > 1e-9 * s.cap else None
            else:
                _swap_all(s, P, False) if s.a * P > 1e-9 * s.cap else None
            pa, pb = up(P) if st["side"] == "sell" else dn(P)
            s.open(P, pa, pb, swap=False)
            st["fills"] = 0
            s.fills = 0
            return
        if s.pos is None:
            return
        _, pa, pb = s.pos
        sell = st["side"] == "sell"
        filled = P > pb if sell else P < pa
        if filled:
            st["fills"] += 1
            s.fills = st["fills"]
            s.close(P)
            if after_fill == "rebuy":
                _swap_all(s, P, sell)          # back to the side's token
            else:
                st["side"] = "buy" if sell else "sell"
            sell = st["side"] == "sell"
            a2, b2 = up(P) if sell else dn(P)
            s.open(P, a2, b2, swap=False)
            st["away"] = 0
            return
        untouched = P < pa if sell else P > pb
        if replace_h is not None and untouched:
            st["away"] += 1
            a2, b2 = up(P) if sell else dn(P)
            moved = (a2 < pa / (1 + width / 2)) if sell else (b2 > pb * (1 + width / 2))
            if st["away"] > h.hours(p, replace_h) and moved:
                s.close(P)
                s.open(P, a2, b2, swap=False)
                st["away"] = 0
        else:
            st["away"] = 0
    return pol


def range_orders(p, side="sell", gap=0.0, width=0.02, replace_h=None, after_fill="rebuy", window="tune"):
    """Q2 entry point: starts all SOL (sell side) or all USDC (buy side); compare with holding that token."""
    a, b = p.tune if window == "tune" else window
    pol = range_order_policy(side, gap, width, replace_h, after_fill)
    r = run_ov(pol, p, a, b, init="A" if side == "sell" else "B")
    yrs = r["days"] / 365
    r["vs_benchmark"] = r["vs_hold_sol"] if side == "sell" else r["vs_hold_usdc"]
    r["vs_benchmark_apr"] = r["vs_benchmark"] / yrs
    return r


def _daily_excess(p, args):
    """Daily change of excess vs 50/50, for the bootstrap: (dW - d(hold 50/50)) per day."""
    a, b = p.tune
    r = run_ov(range_order_policy(**{k: v for k, v in args.items()}), p, a, b, init="A" if args["side"] == "sell" else "B")
    P0, cap = p.C[a], 10000.0
    out, i = [], a
    for x in r["_days"]:
        j = min(i + p.bars_per_day, b - 1)
        hold = cap / 2 / P0 * (p.C[j] - p.C[i])
        out.append((x["dW"] - hold) / cap * 100)
        i = j
    return out


# ---- Q3: direction vs LVR -------------------------------------------------------------------

def decompose(p, lp_kind="recenter", w=0.05, wait_h=1.0, thr=0.05):
    """Unhedged LP P&L vs cash = direction (delta x dP) + hedged (fees - LVR - costs). A hedge cancels the
    first term and leaves the second (plus its own cost). Daily series, tuning window."""
    a, b = p.tune
    unh = hedged_lp(p, lp_kind, w, wait_h, mode="none")
    hd = hedged_lp(p, lp_kind, w, wait_h, mode="threshold", thr=thr, when="always")
    D, cap = unh["_days"], 10000.0
    yrs = unh["days"] / 365
    tot = lambda k: sum(x[k] for x in D)
    fees, costs, hedged, dirn = tot("fees"), tot("costs"), tot("hedged"), tot("dirn")
    lvr = fees - costs - hedged
    r = [x["r"] * 100 for x in D]
    r2 = [x["r2"] for x in D]
    u = [x["dW"] / cap * 100 for x in D]
    hg = [x["hedged"] / cap * 100 for x in D]
    real = hd["_net_daily0"]
    up_days = [i for i in range(len(D)) if r[i] > 0]
    dn_days = [i for i in range(len(D)) if r[i] <= 0]
    m = lambda xs, idx: stats.mean([xs[i] for i in idx]) if idx else 0.0
    apr = lambda x: x / cap / yrs * 100
    return dict(
        strategy=f"{lp_kind} ±{w:.0%} / {wait_h:g} h",
        apr=dict(unhedged_vs_cash=apr(dirn + hedged), direction=apr(dirn), hedged_frictionless=apr(hedged),
                 fees=apr(fees), lvr_realized=apr(lvr), lvr_theory_in_range=apr(tot("lvr_th")), lp_costs=apr(costs),
                 real_hedge_net_f0=hd["net_apr"]["+0%"], real_hedge_cost=hd["hedge_cost_apr"],
                 real_hedge_leftover_direction=hd["unhedged_direction_apr"]),
        daily_sd_pct=dict(unhedged=stats.pstdev(u), frictionless_hedged=stats.pstdev(hg), real_hedge=stats.pstdev(real)),
        beta_to_sol_daily=dict(unhedged=_beta(u, r), frictionless_hedged=_beta(hg, r), real_hedge=_beta(real, r)),
        corr_with_daily_r2=dict(unhedged=_corr(u, r2), frictionless_hedged=_corr(hg, r2), real_hedge=_corr(real, r2)),
        mean_daily_pct_up_vs_down_days=dict(
            unhedged=[m(u, up_days), m(u, dn_days)], frictionless_hedged=[m(hg, up_days), m(hg, dn_days)],
            real_hedge=[m(real, up_days), m(real, dn_days)], n_days=[len(up_days), len(dn_days)]),
        lvr_by_vol_tercile=_terciles(D, cap, yrs),
    )


def _terciles(D, cap, yrs):
    idx = sorted(range(len(D)), key=lambda i: D[i]["r2"])
    k = len(idx) // 3
    out = []
    for j, part in enumerate((idx[:k], idx[k:2 * k], idx[2 * k:])):
        f = sum(D[i]["fees"] for i in part)
        c = sum(D[i]["costs"] for i in part)
        hd = sum(D[i]["hedged"] for i in part)
        out.append(dict(tercile=["calm", "mid", "volatile"][j], days=len(part),
                        fees_pct=f / cap * 100, lvr_pct=(f - c - hd) / cap * 100, hedged_pct=hd / cap * 100))
    return out


# ---- the sweep ------------------------------------------------------------------------------

LP_SET = [
    ("always-on ±5%/1h", dict(lp_kind="recenter", w=0.05, wait_h=1.0)),
    ("always-on ±10%/1h", dict(lp_kind="recenter", w=0.10, wait_h=1.0)),
    ("always-on ±20%/1h", dict(lp_kind="recenter", w=0.20, wait_h=1.0)),
    ("fallback gated 1.3/1.0 ±5%/1h", dict(lp_kind="gated", w=0.05, wait_h=1.0)),
    ("gated 1.3/1.0 ±20%/1h", dict(lp_kind="gated", w=0.20, wait_h=1.0)),
]
HEDGES = [
    ("every bar", dict(mode="every")),
    ("drift 5%", dict(mode="threshold", thr=0.05)),
    ("drift 10%", dict(mode="threshold", thr=0.10)),
    ("drift 20%", dict(mode="threshold", thr=0.20)),
    ("every 1 h", dict(mode="schedule", every_h=1.0)),
    ("every 4 h", dict(mode="schedule", every_h=4.0)),
    ("every 24 h", dict(mode="schedule", every_h=24.0)),
]


def _clean(r):
    return {k: v for k, v in r.items() if not k.startswith("_")}


def main():
    p = h.load("SOL-USDC")
    print(h.summary(p))
    # the loop reproduces the harness when there is no hedge
    for label, kw in LP_SET[:1] + LP_SET[3:4]:
        mine = hedged_lp(p, mode="none", **kw)
        ref = h.score(lp(kw["lp_kind"], kw["w"], kw["wait_h"])(p), p)
        assert abs(mine["excess"] - ref["excess"]) < 1e-9 and abs(mine["hedged_apr"] - ref["hedged_apr"]) < 1e-9, label
    out = {"pool": h.summary(p), "assumptions": dict(
        taker_bp=TAKER * 1e4, funding_apr_paid_by_shorts=list(FUNDING),
        funding_note="no funding data cached; SOL perp funding is usually positive (longs pay shorts, i.e. the -10% case) in rising markets and near zero or negative in sell-offs",
        hedge_target="the LP account's whole SOL delta (wallet + position), as in hedged_apr",
        when_open="perp flat while no LP position (gated strategies: the idle wallet's SOL stays unhedged)",
        when_always="the whole wallet's SOL is hedged at all times (gate closed too)",
        margin=f"net_apr_on_capital adds perp collateral = max short notional / {MARGIN_LEVERAGE:.0f}",
        window="tuning window only (147 d)"), "q1_hedge": [], "q2_range_orders": [], "q3_decompose": None}

    print("\nQ1 hedged LP (net APR vs cash at funding -10/0/+10% paid by shorts)")
    for label, kw in LP_SET:
        base = hedged_lp(p, mode="none", **kw)
        print(f"{label}: unhedged excess {base['excess']:.2f}%  frictionless hedged {base['hedged_apr']:.1f}% APR  in mkt {base['in_market_days']:.1f} d")
        whens = ["open", "always"] if kw["lp_kind"] == "gated" else ["open"]
        for when in whens:
            for hl, hk in HEDGES:
                r = hedged_lp(p, when=when, **kw, **hk)
                assert r["_identity_err"] < 1e-9
                na = r["net_apr"]
                print(f"   {when:<6} {hl:<11} net {na['-10%']:>7.1f} {na['+0%']:>7.1f} {na['+10%']:>7.1f}  "
                      f"hedge cost {r['hedge_cost_apr']:>5.1f}  left dir {r['unhedged_direction_apr']:>6.1f}  "
                      f"trades {r['hedge_trades']:>5}  sd/d {r['net_daily_sd']:.2f}%  beta {r['beta_daily']:+.3f}")
                args = dict(kw, mode=hk["mode"], thr=hk.get("thr", 0.10), every_h=hk.get("every_h", 1.0), when=when)
                out["q1_hedge"].append(dict(lp=label, hedge=hl, when=when, fn="hedged_lp", args=args,
                                            frictionless_hedged_apr=base["hedged_apr"], unhedged_excess=base["excess"],
                                            **{k: v for k, v in _clean(r).items() if k not in ("excess", "ret", "hedged_apr")}))

    print("\nQ2 range orders (vs holding the side's token, % of deposit over 147 d)")
    hold_sol = (p.C[p.tune[1] - 1] / p.C[p.tune[0]] - 1) * 100
    print(f"   hold SOL {hold_sol:+.1f}% vs USDC over the window")
    grid = []
    for side in ("sell", "buy"):
        for after in ("rebuy", "flip"):
            for gap in (0.0, 0.01):
                for width in (0.01, 0.02, 0.05):
                    for rep in (None, 6.0, 24.0):
                        grid.append(dict(side=side, gap=gap, width=width, replace_h=rep, after_fill=after))
    for g in grid:
        r = range_orders(p, **g)
        out["q2_range_orders"].append(dict(fn="range_orders", args=g, **_clean(r)))
    for side in ("sell", "buy"):
        rows = sorted([x for x in out["q2_range_orders"] if x["args"]["side"] == side], key=lambda x: -x["vs_benchmark"])
        for x in rows[:5] + rows[-2:]:
            a = x["args"]
            print(f"   {side} {a['after_fill']:<5} gap {a['gap']:.0%} w {a['width']:.0%} re {str(a['replace_h']):<4}  "
                  f"vs bench {x['vs_benchmark']:>6.2f}%  excess(50/50) {x['excess']:>6.2f}%  hedged {x['hedged_apr']:>6.1f}% APR  "
                  f"opens {x['rebals']:>4}  in mkt {x['in_market_days']:.0f} d")

    print("\nQ3 direction vs LVR")
    dec = [decompose(p, "recenter", 0.05, 1.0), decompose(p, "recenter", 0.20, 1.0)]
    for d in dec:
        print(json.dumps(d, indent=1))
    out["q3_decompose"] = dec

    # robustness: the tuning window in thirds, for every market-neutral hedged variant (|beta| < 0.05:
    # always-on LPs, and gated LPs with when='always'); 'open' on a gated LP leaves the idle wallet's
    # SOL unhedged (beta ~0.48), so it is a directional bet, not a hedged LP.
    a, b = p.tune
    k = (b - a) // 3
    wins = [(a + j * k, a + (j + 1) * k) for j in range(3)]
    for x in out["q1_hedge"]:
        if abs(x["beta_daily"]) < 0.05:
            x["thirds_net_apr_f0"] = [hedged_lp(p, window=w_, **x["args"])["net_apr"]["+0%"] for w_ in wins]
    neutral = [x for x in out["q1_hedge"] if "thirds_net_apr_f0" in x]
    top = sorted(neutral, key=lambda x: -min(x["thirds_net_apr_f0"]))[:3]
    out["top3"] = [dict(rank_by="worst third of net APR at 0 funding, market-neutral variants only",
                        fn="hedged_lp", args=x["args"], lp=x["lp"], hedge=x["hedge"], net_apr=x["net_apr"],
                        frictionless_hedged_apr=x["frictionless_hedged_apr"], hedge_cost_apr=x["hedge_cost_apr"],
                        unhedged_direction_apr=x["unhedged_direction_apr"], net_ci_0=x["net_ci_0"],
                        thirds_net_apr_f0=x["thirds_net_apr_f0"], in_market_days=x["in_market_days"]) for x in top]
    print("\nTop 3 market-neutral hedged LPs (by worst third, net APR at 0 funding)")
    for t_ in out["top3"]:
        print(f"   {t_['lp']} / {t_['hedge']} / {t_['args']['when']}: net {t_['net_apr']['+0%']:.1f}% (f -10/+10: {t_['net_apr']['-10%']:.1f}/{t_['net_apr']['+10%']:.1f})  "
              f"thirds {['%.1f' % v for v in t_['thirds_net_apr_f0']]}  CI {['%.2f' % v for v in t_['net_ci_0']]}")
    by_mean = sorted(neutral, key=lambda x: -x["net_apr"]["+0%"])[:3]
    print("   (best by full-window net:", [(x["lp"], x["hedge"], x["when"], round(x["net_apr"]["+0%"], 1), [round(v, 1) for v in x["thirds_net_apr_f0"]]) for x in by_mean], ")")

    # Q2 thirds for the best five per side
    for side in ("sell", "buy"):
        rows = sorted([x for x in out["q2_range_orders"] if x["args"]["side"] == side], key=lambda x: -x["vs_benchmark"])[:5]
        for x in rows:
            x["thirds_vs_benchmark"] = [range_orders(p, window=w_, **x["args"])["vs_benchmark"] for w_ in wins]
            x["thirds_excess_5050"] = [range_orders(p, window=w_, **x["args"])["excess"] for w_ in wins]
            x["excess_ci"] = list(h.bootstrap_ci(_daily_excess(p, x["args"])))
            print(f"   Q2 {side} {x['args']}: vs bench {x['vs_benchmark']:.1f}% thirds {['%.1f' % v for v in x['thirds_vs_benchmark']]}  "
                  f"excess(50/50) thirds {['%.1f' % v for v in x['thirds_excess_5050']]}  excess CI {['%.1f' % v for v in x['excess_ci']]}")
    json.dump(out, open(OUT, "w"), indent=1)
    print("wrote", OUT)


if __name__ == "__main__":
    main()
