"""Backtest of concentrated-liquidity strategies on the Orca SOL/USDC 0.04% Whirlpool (Czfq3x...).

Run from this folder, standard library only:
    python3 fetch.py      # 90 days of the pool's own 5-minute price and volume -> bars5m.json
    python3 bt.py [fee_scale]
    python3 checks.py     # fee-model calibration, gate predictiveness, 30-day thirds, fee sensitivity
    python3 scan.py       # fees against LVR for other large Orca pools

Model: a position earns fee * (1 - protocol cut) * bar volume * its share of the pool's active liquidity
while the price is inside its range. "hedgAPR" is what a continuously delta-hedged holder keeps:
fees - arbitrage loss (LVR) - rebalance swap costs, with no hedge cost or funding.
Limits: L_POOL is one snapshot (2026-12-26) held for the whole window, since no liquidity history is
public; 5-minute bars; one 90-day window. Results as of 2026-12-26 are in ROADMAP.md.
"""
import json, math, sys
bars = json.load(open("bars5m.json"))            # [ts, o, h, l, c, vol_usd] 5-minute, the Orca pool's own trades
N = len(bars)
FEE, PROT = 0.0004, 0.13                          # pool fee, protocol's cut of it
L_POOL = 444149768081428 * math.sqrt(1000) / 1e9  # active liquidity today, in sqrt(SOL*USDC) units
SWAP_COST = 0.0005                                # 4 bps fee + 1 bp impact on what a rebalance swaps
FEE_SCALE = float(sys.argv[1]) if len(sys.argv) > 1 else 1.0
C = [b[4] for b in bars]; H = [b[2] for b in bars]; Lo = [b[3] for b in bars]; V = [b[5] for b in bars]
r2 = [0.0] + [math.log(C[i] / C[i-1]) ** 2 for i in range(1, N)]
# rolling 24h sums
def rolling(xs, n):
    out, s = [], 0.0
    for i, x in enumerate(xs):
        s += x
        if i >= n: s -= xs[i-n]
        out.append(s)
    return out
var24 = rolling(r2, 288); vol24 = rolling(V, 288)
days = N / 288

def amounts(ell, P, pa, pb):
    pc = min(max(P, pa), pb)
    return ell * (1/math.sqrt(pc) - 1/math.sqrt(pb)), ell * (math.sqrt(pc) - math.sqrt(pa))

class Sim:
    def __init__(s, cap=10000.0):
        s.sol, s.usdc = cap/2/C[0], cap/2
        s.pos = None; s.fees = 0.0; s.costs = 0.0; s.rebals = 0; s.inrange = 0; s.active = 0
        s.hedged = 0.0; s.cap = cap
    def wealth(s, P):
        w = s.sol*P + s.usdc + s.fees
        if s.pos:
            x, y = amounts(s.pos[0], P, s.pos[1], s.pos[2]); w += x*P + y
        return w
    def delta(s, P):
        d = s.sol
        if s.pos: d += amounts(s.pos[0], P, s.pos[1], s.pos[2])[0]
        return d
    def close(s, P):
        if s.pos:
            x, y = amounts(s.pos[0], P, s.pos[1], s.pos[2]); s.sol += x; s.usdc += y; s.pos = None
    def open(s, P, pa, pb, swap=True):
        s.usdc += s.fees; s.fees = 0.0                      # compound collected fees
        W = s.sol*P + s.usdc
        x1, y1 = amounts(1.0, P, pa, pb); per = x1*P + y1
        if swap:
            ell = W/per
            cost = abs(s.sol*P - ell*x1*P) * SWAP_COST
            W -= cost; s.costs += cost; ell = W/per
            s.sol, s.usdc = 0.0, 0.0
        else:                                               # use what we hold; leave the rest idle
            ell = min(s.sol/x1 if x1 > 1e-12 else 1e30, s.usdc/y1 if y1 > 1e-12 else 1e30)
            s.sol -= ell*x1; s.usdc -= ell*y1
        s.pos = (ell, pa, pb); s.rebals += 1

def run(policy, cap=10000.0, start=288, end=N):
    s = Sim(cap); s.sol, s.usdc = cap/2/C[start], cap/2
    st = {"out": 0}
    policy(s, start, st, True)
    w0 = s.wealth(C[start]); peak_ex, mdd_ex = 0.0, 0.0
    for i in range(start+1, end):
        P0, P1 = C[i-1], C[i]
        wprev, d = s.wealth(P0), s.delta(P0)
        if s.pos:
            ell, pa, pb = s.pos; s.active += 1
            hi, lo = max(H[i], P0), min(Lo[i], P0)
            if hi > lo: frac = max(0.0, min(hi, pb) - max(lo, pa)) / (hi - lo)
            else: frac = 1.0 if pa <= P1 <= pb else 0.0
            s.fees += FEE_SCALE * FEE * (1-PROT) * V[i] * ell/(L_POOL+ell) * frac
            if pa <= P1 <= pb: s.inrange += 1
        policy(s, i, st, False)
        s.hedged += s.wealth(P1) - wprev - d*(P1-P0)       # what a continuously delta-hedged holder keeps
        hodl = cap/2/C[start]*P1 + cap/2
        ex = (s.wealth(P1) - hodl)/cap
        peak_ex = max(peak_ex, ex); mdd_ex = min(mdd_ex, ex - peak_ex)
    n = end - start; yrs = n/288/365
    hodl = cap/2/C[start]*C[end-1] + cap/2
    return dict(ret=(s.wealth(C[end-1])/cap-1)*100, hodl=(hodl/cap-1)*100, excess=(s.wealth(C[end-1])-hodl)/cap*100,
                hedged_apr=s.hedged/cap/yrs*100, mdd_ex=mdd_ex*100, rebals=s.rebals,
                inrange=100*s.inrange/max(1, n), active=100*s.active/max(1, n), costs=s.costs/cap*100)

def static(w):
    def p(s, i, st, first):
        if first: s.open(C[i], C[i]/(1+w), C[i]*(1+w))
    return p
def recenter(w, wait=0):
    def p(s, i, st, first):
        P = C[i]
        if first: s.open(P, P/(1+w), P*(1+w)); return
        ell, pa, pb = s.pos
        if pa <= P <= pb: st["out"] = 0; return
        st["out"] += 1
        if st["out"] > wait: s.close(P); s.open(P, P/(1+w), P*(1+w)); st["out"] = 0
    return p
def noswap(w, wait=0):
    # on exit, re-range around what we hold without swapping (one-sided, price at the edge)
    def p(s, i, st, first):
        P = C[i]
        if first: s.open(P, P/(1+w), P*(1+w)); return
        ell, pa, pb = s.pos
        if pa <= P <= pb: st["out"] = 0; return
        st["out"] += 1
        if st["out"] > wait:
            above = P > pb; s.close(P)
            if above: s.open(P*1.0001, P/(1+2*w), P*1.0001, swap=False)   # holding USDC: range below
            else: s.open(P/1.0001, P/1.0001, P*(1+2*w), swap=False)      # holding SOL: range above
            st["out"] = 0
    return p
def width_from_vol(i, k, horizon_days):
    sd = math.sqrt(max(var24[i], 1e-10))                    # 24h realized vol (daily)
    return min(0.40, max(0.004, k * sd * math.sqrt(horizon_days)))
def volscaled(k, horizon_days=1.0, wait=0):
    def p(s, i, st, first):
        P = C[i]
        if first: w = width_from_vol(i, k, horizon_days); s.open(P, P/(1+w), P*(1+w)); return
        ell, pa, pb = s.pos
        if pa <= P <= pb: st["out"] = 0; return
        st["out"] += 1
        if st["out"] > wait:
            w = width_from_vol(i, k, horizon_days); s.close(P); s.open(P, P/(1+w), P*(1+w)); st["out"] = 0
    return p
def edge_ratio(i):
    P = C[i]
    fee_rate = FEE_SCALE * FEE*(1-PROT)*vol24[i] / (2*L_POOL*math.sqrt(P))   # per day, per $ of full-range liquidity
    lvr = max(var24[i], 1e-10) / 8
    return fee_rate / lvr
def gated(inner_factory, r_on=1.3, r_off=1.0):
    def p(s, i, st, first):
        R = edge_ratio(i); P = C[i]
        if first: st["inner"] = None
        if s.pos is None:
            if R >= r_on:
                st["out"] = 0; st["inner"] = inner_factory(); st["inner"](s, i, st, True)
            return
        if R < r_off: s.close(P); return
        st["inner"](s, i, st, False)
    return p

def show(name, r):
    print(f"{name:<44}{r['ret']:>8.2f}{r['excess']:>9.2f}{r['hedged_apr']:>10.1f}{r['mdd_ex']:>8.2f}{r['rebals']:>7}{r['inrange']:>8.1f}{r['active']:>8.1f}{r['costs']:>7.2f}")

if __name__ == "__main__":
    print(f"bars {N}, {days:.1f} days, price {C[0]:.2f} -> {C[-1]:.2f} (min {min(C):.2f}, max {max(C):.2f}), fee scale {FEE_SCALE}")
    # pool-level: LP fees against LVR, per day
    tot_fee = tot_lvr = 0.0; win = 0; nd = 0; ann = []
    for d in range(1, int(days)):
        a, b = d*288, (d+1)*288
        var = sum(r2[a:b]); vol = sum(V[a:b]); P = C[b-1]
        fee = FEE*(1-PROT)*vol; lvr = var/8 * 2*L_POOL*math.sqrt(P)
        tot_fee += fee; tot_lvr += lvr; win += fee > lvr; nd += 1; ann.append(math.sqrt(var*365)*100)
    ann.sort()
    print(f"pool, {nd} days: LP fees ${tot_fee/1e6:.2f}M, est. LVR ${tot_lvr/1e6:.2f}M, fees/LVR {tot_fee/tot_lvr:.2f}, days fees>LVR {win}/{nd}")
    print(f"daily realized vol (annualised %): median {ann[len(ann)//2]:.0f}, p25 {ann[len(ann)//4]:.0f}, p75 {ann[3*len(ann)//4]:.0f}, max {ann[-1]:.0f}; avg daily volume ${sum(V)/days/1e6:.1f}M")
    print()
    print(f"{'strategy':<44}{'ret%':>8}{'vsHODL%':>9}{'hedgAPR%':>10}{'mddEx%':>8}{'rebal':>7}{'inRng%':>8}{'activ%':>8}{'cost%':>7}")
    r = run(static(10.0)); print(f"{'HODL 50/50 return over period':<44}{r['hodl']:>8.2f}")
    for w in (0.01, 0.02, 0.05, 0.10, 0.20, 0.50): show(f"static ±{w*100:.0f}%, never rebalance", run(static(w)))
    for w in (0.01, 0.02, 0.05, 0.10):
        for wait in (0, 12, 288):
            show(f"recenter ±{w*100:.0f}% after {wait*5/60:.0f}h out", run(recenter(w, wait)))
    for w in (0.01, 0.02, 0.05):
        show(f"no-swap re-range ±{w*100:.0f}% (wait 1h)", run(noswap(w, 12)))
    for k in (1, 2, 3):
        for hz in (1.0, 7.0):
            show(f"vol-scaled k={k} horizon {hz:.0f}d (wait 1h)", run(volscaled(k, hz, 12)))
    for (ron, roff) in ((1.0, 0.7), (1.3, 1.0), (2.0, 1.3)):
        show(f"gated {ron}/{roff} + recenter ±2% (1h)", run(gated(lambda: recenter(0.02, 12), ron, roff)))
        show(f"gated {ron}/{roff} + recenter ±5% (1h)", run(gated(lambda: recenter(0.05, 12), ron, roff)))
        show(f"gated {ron}/{roff} + vol-scaled k=2 1d", run(gated(lambda: volscaled(2, 1.0, 12), ron, roff)))
