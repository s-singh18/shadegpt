"""Robustness checks for bt.py: calibration against Orca's UI estimate, gate predictiveness, thirds, fee sensitivity."""
import math, sys
sys.argv = sys.argv[:1]
import bt
from bt import *
# 1) calibration against Orca's own estimate for a +-1% position (0.259% per 8h on 2026-12-26)
P = C[-1]; pa, pb = 59.543, 60.746
x1, y1 = amounts(1.0, 60.15, pa, pb); per = x1*60.15 + y1
for hrs in (8, 24):
    n = hrs*12; fee = sum(FEE*(1-PROT)*V[i]/L_POOL for i in range(N-n, N))
    print(f"model fee yield, +-1% position, last {hrs}h if always in range: {fee/per*100:.3f}%  (Orca UI showed 0.259% per 8h)")
# 2) does the trailing ratio predict the next 24h?
buckets = {}
for i in range(288, N-288, 12):
    R = edge_ratio(i)
    fee = FEE*(1-PROT)*sum(V[i+1:i+289]); lvr = sum(r2[i+1:i+289])/8*2*L_POOL*math.sqrt(C[i])
    b = "<0.5" if R < 0.5 else "0.5-1" if R < 1 else "1-1.3" if R < 1.3 else "1.3-2" if R < 2 else ">2"
    f, l, n = buckets.get(b, (0, 0, 0)); buckets[b] = (f+fee, l+lvr, n+1)
print("trailing-24h fees/LVR  ->  next-24h fees/LVR (share of time)")
tot = sum(v[2] for v in buckets.values())
for b in ("<0.5", "0.5-1", "1-1.3", "1.3-2", ">2"):
    if b in buckets: f, l, n = buckets[b]; print(f"  {b:<6} -> {f/l:.2f}   ({100*n/tot:.0f}% of the time)")
# 3) thirds of the period and fee sensitivity
third = (N-288)//3
print(f"\n{'by 30-day third':<40}{'vsHODL%':>24}{'hedged APR%':>30}")
for name, pol in (("recenter ±1% (1h)", lambda: recenter(0.01, 12)), ("recenter ±5% (24h)", lambda: recenter(0.05, 288)),
                  ("vol-scaled k=2 1d", lambda: volscaled(2, 1.0, 12)), ("static ±20%", lambda: static(0.20)),
                  ("gated 1.3/1.0 + recenter ±5%", lambda: gated(lambda: recenter(0.05, 12), 1.3, 1.0)),
                  ("gated 2.0/1.3 + recenter ±5%", lambda: gated(lambda: recenter(0.05, 12), 2.0, 1.3))):
    rs = [run(pol(), start=288+k*third, end=288+(k+1)*third) for k in range(3)]
    print(f"{name:<40}" + "".join(f"{r['excess']:>8.1f}" for r in rs) + "      " + "".join(f"{r['hedged_apr']:>8.1f}" for r in rs) + "   active% " + "/".join(f"{r['active']:.0f}" for r in rs))
for k in range(3):
    a, b = 288+k*third, 288+(k+1)*third
    print(f"  third {k+1}: price {C[a]:.1f} -> {C[b-1]:.1f}, realized vol {math.sqrt(sum(r2[a:b])/((b-a)/288)*365)*100:.0f}% annualised, volume ${sum(V[a:b])/((b-a)/288)/1e6:.0f}M/day")
print()
for fs in (0.68, 1.5, 2.0):
    bt.FEE_SCALE = fs
    out = []
    for name, pol in (("recenter ±5% (24h)", recenter(0.05, 288)), ("vol-scaled k=2", volscaled(2, 1.0, 12)), ("gated 1.3/1.0 ±5%", gated(lambda: recenter(0.05, 12), 1.3, 1.0))):
        r = run(pol); out.append(f"{name}: hedged {r['hedged_apr']:.1f}% APR, active {r['active']:.0f}%")
    print(f"fees x{fs}: " + " | ".join(out))
