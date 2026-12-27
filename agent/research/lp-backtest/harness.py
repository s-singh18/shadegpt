"""The LP backtest library: any pool in data/, one simulator, one split, one score. Standard library,
Python 3.9+. Run fetch_all.py first.

    import harness as h
    pool = h.load("SOL-USDC")
    r = h.score(lambda: h.gated(lambda: h.recenter(0.05, wait=12), 1.3, 1.0), pool)       # tuning window
    print(r["excess"], r["hedged_apr"], r["in_market_days"])

THE SPLIT IS FIXED: the last 30 days of every pool are held out. `score` refuses the held-out window
unless called with holdout=True, which only the verifier does. Tune on `window="tune"`.

THE DECISIVE METRIC is `excess`: the position's value (wallet, position and uncollected fees,
unhedged) against holding the starting 50/50 deposit, in % of the deposit, after swap, transaction
and rent costs. That is what a live position with no hedge gets. `hedged_apr` (fees - LVR - costs, a
continuously delta-hedged holder, no hedge cost or funding) and `ret` (against holding token B) are
reported beside it and do not decide anything.

Model (Orca Whirlpools): a position earns fee * (1 - protocol cut) * bar volume * its share of the
pool's active liquidity, ell / (L + ell), times the share of the bar's high-low range inside the
position's range. L is the pool's active liquidity per bar: today's snapshot, scaled by DefiLlama's
daily TVL history (L(t) = L_now * TVL(t)/TVL_now * sqrt(P_now/P(t)), clamped to 0.2x-5x) when there
is one, or the snapshot held constant when not (`pool.liq_source` says which). Values are in token B.

No look-ahead: a policy called at bar i sees data up to and including bar i's close, acts at that
close, and its position earns from bar i+1. Signals must not read past index i.

Pools whose fee is adaptive (`pool.adaptive`) are modelled at their base fee: the numbers are
approximate. The fees/LVR measure does not work for pegged pairs (SOL/JitoSOL): their 5-minute price
bounces between ticks, which reads as variance.
"""
import json, math, os, random

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "data")
BARS_PER_DAY = 288
HOLDOUT_DAYS = 30
WARMUP_DAYS = 3  # the longest lookback a signal may use (72 h); the tuning window starts after it

# Costs for a small live position. A rebalance is close + swap + open: three transactions.
SWAP_IMPACT = 0.0001       # 1 bp of price impact on top of the pool fee, on what a rebalance swaps
CAP_USD = 50.0             # the live cap, used to turn fixed costs into a fraction
TX_COST_USD = 0.005        # per transaction: base fee + priority fee is ~0.00003 SOL (~$0.002 at $60); 2.5x that, for congestion
RENT_UNREFUNDED_USD = 0.0  # assumes the range's tick arrays exist (the live guardrail rejects opens that would create them)


class Pool:
    pass


def _fill(bars, step):
    """GeckoTerminal leaves out bars with no trades: fill them flat with zero volume."""
    out = [bars[0]]
    for b in bars[1:]:
        prev = out[-1]
        t = prev[0] + step
        while t < b[0]:
            c = prev[4]
            out.append([t, c, c, c, c, 0.0])
            t += step
        out.append(b)
    return out


def _aggregate(bars, k):
    """k consecutive bars into one (5-minute to 15-minute with k=3), aligned to k*step boundaries."""
    out = []
    step = bars[1][0] - bars[0][0]
    span = step * k
    cur = None
    for b in bars:
        slot = b[0] - b[0] % span
        if cur is None or cur[0] != slot:
            if cur is not None:
                out.append(cur)
            cur = [slot, b[1], b[2], b[3], b[4], b[5]]
        else:
            cur[2] = max(cur[2], b[2])
            cur[3] = min(cur[3], b[3])
            cur[4] = b[4]
            cur[5] += b[5]
    if cur is not None:
        out.append(cur)
    return out


def available(name):
    """The bar files a pool has: some of '1m', '5m', '15m'."""
    d = os.path.join(DATA, name)
    return [k for k in ("1m", "5m", "15m") if os.path.exists(os.path.join(d, f"bars{k}.json"))]


def load(name, minute=False, bar_minutes=None):
    """Load a pool. Default: its finest of 5- or 15-minute bars. bar_minutes=15 aggregates 5-minute
    bars to 15 (compare pools at one bar size: realized variance depends on it). minute=True loads
    the 1-minute file (SOL-USDC, last 7 days: the verifier's check only, all of it held out)."""
    d = os.path.join(DATA, name)
    meta = json.load(open(os.path.join(d, "meta.json")))
    if minute:
        raw, step = json.load(open(os.path.join(d, "bars1m.json"))), 60
    elif os.path.exists(os.path.join(d, "bars5m.json")):
        raw, step = json.load(open(os.path.join(d, "bars5m.json"))), 300
    else:
        raw, step = json.load(open(os.path.join(d, "bars15m.json"))), 900
    raw = [b for b in raw if b[4] > 0]
    bars = _fill(raw, step)
    if bar_minutes and bar_minutes * 60 != step:
        if (bar_minutes * 60) % step:
            raise ValueError(f"{name}: can't make {bar_minutes}-minute bars from {step // 60}-minute bars")
        k = bar_minutes * 60 // step
        bars = _aggregate(bars, k)
        step = bar_minutes * 60
    p = Pool()
    p.name, p.minute, p.step = name, minute, step
    p.bars_per_day = 86400 // step
    p.venue = "orca" if "tokenMintA" in meta else "meteora"
    p.meta = meta
    if p.venue == "orca":
        p.symA, p.symB = meta["tokenA"]["symbol"], meta["tokenB"]["symbol"]
        p.decA, p.decB = meta["tokenA"]["decimals"], meta["tokenB"]["decimals"]
        p.fee, p.prot = meta["feeRate"] / 1e6, meta["protocolFeeRate"] / 1e4
        p.adaptive = bool(meta.get("adaptiveFeeEnabled"))
        p.L_now = int(meta["liquidity"]) * 10 ** (-(p.decA + p.decB) / 2)
        p.price_now = float(meta["price"])
    else:  # Meteora DLMM: no single active-liquidity number; family 5 models it from bins
        p.symA, p.symB = meta["token_x"]["symbol"], meta["token_y"]["symbol"]
        p.decA, p.decB = meta["token_x"]["decimals"], meta["token_y"]["decimals"]
        p.fee = float(meta.get("pool_config", {}).get("base_fee_pct", 0) or 0) / 100
        p.prot = float(meta.get("pool_config", {}).get("protocol_fee_pct", 0) or 0) / 100
        p.adaptive = True
        p.L_now = None
        p.price_now = float(meta.get("current_price") or bars[-1][4])
    p.ts = [b[0] for b in bars]
    p.O = [b[1] for b in bars]
    p.H = [b[2] for b in bars]
    p.Lo = [b[3] for b in bars]
    p.C = [b[4] for b in bars]
    p.V = [b[5] for b in bars]  # token B
    p.n = len(bars)
    p.r2 = [0.0] + [math.log(p.C[i] / p.C[i - 1]) ** 2 for i in range(1, p.n)]
    p.cum_r2 = _cum(p.r2)
    p.cum_v = _cum(p.V)
    tvl = []
    tvl_path = os.path.join(d, "tvl.json")
    if os.path.exists(tvl_path):
        tvl = json.load(open(tvl_path))
    p.L, p.liq_source = _liquidity(p, tvl)
    p.holdout_start = max(0, p.n - HOLDOUT_DAYS * p.bars_per_day)
    warm = 3 * p.bars_per_day  # the longest lookback a signal may use (72 h)
    p.tune = (warm, p.holdout_start)
    p.holdout = (p.holdout_start, p.n)
    return p


def _cum(xs):
    out, s = [0.0], 0.0
    for x in xs:
        s += x
        out.append(s)
    return out


def _liquidity(p, tvl):
    if p.L_now is None:
        return [None] * p.n, "none (meteora)"
    tvl = [row for row in tvl if row[1] and row[1] > 0]
    if len(tvl) < 30 or tvl[-1][0] < p.ts[-1] - 3 * 86400:
        return [p.L_now] * p.n, "snapshot"
    tvl_now = tvl[-1][1]
    days = {int(t // 86400): v for t, v in tvl}
    first_day = min(days)
    L, last = [], None
    for i in range(p.n):
        day = int(p.ts[i] // 86400)
        v = days.get(day)
        if v is None:
            v = last if last is not None else days[first_day]
        last = v
        scale = (v / tvl_now) * math.sqrt(p.price_now / p.C[i])
        L.append(p.L_now * min(5.0, max(0.2, scale)))
    return L, "defillama-tvl"


# ---- signals (each reads data up to and including bar i) ------------------------------------

def var_sum(p, i, n):
    """Sum of squared 5-minute log returns over the n bars ending at i."""
    a = max(0, i - n + 1)
    return p.cum_r2[i + 1] - p.cum_r2[a]


def vol_sum(p, i, n):
    a = max(0, i - n + 1)
    return p.cum_v[i + 1] - p.cum_v[a]


def daily_sigma(p, i, n=None):
    """Realized daily volatility (a fraction) from the n bars ending at i (default 24 h)."""
    n = n or p.bars_per_day
    return math.sqrt(max(var_sum(p, i, n), 1e-12) * p.bars_per_day / n)


def fees_over_lvr(p, i, n=None):
    """Trailing fees/LVR for liquidity at the current price, over the n bars ending at i (default 24 h).
    Fees per unit of full-range value: fee*(1-prot)*volume / (2 L sqrt(P)). LVR: sigma^2/8 of value."""
    n = n or p.bars_per_day
    P = p.C[i]
    fee_rate = p.fee * (1 - p.prot) * vol_sum(p, i, n) / (2 * p.L[i] * math.sqrt(P))
    lvr = max(var_sum(p, i, n), 1e-14) / 8
    return fee_rate / lvr


# ---- the simulator ---------------------------------------------------------------------------

def amounts(ell, P, pa, pb):
    pc = min(max(P, pa), pb)
    return ell * (1 / math.sqrt(pc) - 1 / math.sqrt(pb)), ell * (math.sqrt(pc) - math.sqrt(pa))


class Sim:
    def __init__(s, p, cap, P0):
        s.p = p
        s.a, s.b = cap / 2 / P0, cap / 2  # wallet: token A, token B
        s.pos = None                      # (ell, pa, pb)
        s.fees = 0.0
        s.costs = 0.0
        s.actions = 0                     # opens, closes and swaps (transactions)
        s.rebals = 0                      # opens
        s.inrange = s.active = 0
        s.hedged = 0.0
        s.cap = cap
        s.tx_frac = TX_COST_USD / CAP_USD

    def wealth(s, P):
        w = s.a * P + s.b + s.fees
        if s.pos:
            x, y = amounts(s.pos[0], P, s.pos[1], s.pos[2])
            w += x * P + y
        return w

    def delta(s, P):
        d = s.a
        if s.pos:
            d += amounts(s.pos[0], P, s.pos[1], s.pos[2])[0]
        return d

    def _tx(s, P, n=1):
        c = n * s.tx_frac * s.cap
        s.b -= c
        s.costs += c
        s.actions += n

    def close(s, P):
        if s.pos:
            x, y = amounts(s.pos[0], P, s.pos[1], s.pos[2])
            s.a += x
            s.b += y + s.fees
            s.fees = 0.0
            s.pos = None
            s._tx(P)

    def open(s, P, pa, pb, swap=True):
        """Open [pa, pb] at price P with the whole wallet. swap=True first swaps to the range's ratio
        (one more transaction, paying the pool fee plus impact on what is swapped); swap=False uses
        what the wallet holds and leaves the rest idle."""
        s.b += s.fees
        s.fees = 0.0
        x1, y1 = amounts(1.0, P, pa, pb)
        per = x1 * P + y1
        if swap:
            W = s.a * P + s.b
            ell = W / per
            moved = abs(s.a * P - ell * x1 * P)
            if moved > 1e-12 * max(W, 1e-12):
                cost = moved * (s.p.fee + SWAP_IMPACT)
                s.b -= cost
                s.costs += cost
                s._tx(P)
            W = s.a * P + s.b
            ell = W / per
            s.a, s.b = 0.0, 0.0
        else:
            ell = min(s.a / x1 if x1 > 1e-15 else 1e300, s.b / y1 if y1 > 1e-15 else 1e300)
            s.a -= ell * x1
            s.b -= ell * y1
        s.pos = (ell, pa, pb)
        s.rebals += 1
        s._tx(P)
        if RENT_UNREFUNDED_USD:
            c = RENT_UNREFUNDED_USD / CAP_USD * s.cap
            s.b -= c
            s.costs += c


def run(policy, p, start, end, cap=10000.0):
    """Run one policy over bars [start, end). A policy is called as policy(sim, pool, i, state, first)."""
    if p.L[0] is None:
        raise ValueError(f"{p.name}: no active-liquidity series (Meteora); model it in the family's own code")
    P0 = p.C[start]
    s = Sim(p, cap, P0)
    st = {"out": 0}
    policy(s, p, start, st, True)
    peak_ex = mdd_ex = 0.0
    hodl_a, hodl_b = cap / 2 / P0, cap / 2
    day_ex, last_ex, in_mkt_bars = [], 0.0, 0
    bpd = p.bars_per_day
    for i in range(start + 1, end):
        P_prev, P1 = p.C[i - 1], p.C[i]
        w_prev, d = s.wealth(P_prev), s.delta(P_prev)
        if s.pos:
            ell, pa, pb = s.pos
            s.active += 1
            in_mkt_bars += 1
            hi, lo = max(p.H[i], P_prev), min(p.Lo[i], P_prev)
            if hi > lo:
                frac = max(0.0, min(hi, pb) - max(lo, pa)) / (hi - lo)
            else:
                frac = 1.0 if pa <= P1 <= pb else 0.0
            s.fees += p.fee * (1 - p.prot) * p.V[i] * ell / (p.L[i] + ell) * frac
            if pa <= P1 <= pb:
                s.inrange += 1
        policy(s, p, i, st, False)
        s.hedged += s.wealth(P1) - w_prev - d * (P1 - P_prev)
        hodl = hodl_a * P1 + hodl_b
        ex = (s.wealth(P1) - hodl) / cap
        peak_ex = max(peak_ex, ex)
        mdd_ex = min(mdd_ex, ex - peak_ex)
        if (i - start) % bpd == 0:
            day_ex.append(ex - last_ex)
            last_ex = ex
    P_end = p.C[end - 1]
    hodl = hodl_a * P_end + hodl_b
    ex_end = (s.wealth(P_end) - hodl) / cap
    if (end - 1 - start) % bpd:
        day_ex.append(ex_end - last_ex)
    n = end - start
    yrs = n / bpd / 365
    return dict(
        pool=p.name, start=p.ts[start], end=p.ts[end - 1], days=n / bpd,
        excess=ex_end * 100,
        ret=(s.wealth(P_end) / cap - 1) * 100, hodl=(hodl / cap - 1) * 100,
        hedged_apr=s.hedged / cap / yrs * 100, mdd_ex=mdd_ex * 100,
        rebals=s.rebals, actions=s.actions, costs=s.costs / cap * 100,
        inrange=100 * s.inrange / max(1, n), active=100 * s.active / max(1, n),
        in_market_days=in_mkt_bars / bpd,
        daily_excess=[x * 100 for x in day_ex],
    )


def score(policy_factory, p, window="tune", holdout=False, cap=10000.0):
    """Score a fresh policy (policy_factory() -> policy) on a window: "tune", "holdout" (needs
    holdout=True: the verifier only), or (start, end) bar indices inside the tuning window."""
    if window == "holdout":
        if not holdout:
            raise PermissionError("the held-out window is the verifier's: tune on window='tune'")
        a, b = p.holdout
    elif window == "tune":
        a, b = p.tune
    else:
        a, b = window
        if b > p.holdout_start and not holdout:
            raise PermissionError("that window reaches into the held-out 30 days")
    return run(policy_factory(), p, a, b, cap)


def thirds(policy_factory, p):
    """The tuning window cut into three equal parts: a check that a result is not one regime."""
    a, b = p.tune
    k = (b - a) // 3
    return [score(policy_factory, p, (a + j * k, a + (j + 1) * k)) for j in range(3)]


# ---- statistics ----------------------------------------------------------------------------

def bootstrap_ci(daily, block=3, n=4000, seed=7, alpha=0.05):
    """Moving-block bootstrap of the total of a daily series: (low, total, high)."""
    m = len(daily)
    if m == 0:
        return (0.0, 0.0, 0.0)
    rnd = random.Random(seed)
    block = max(1, min(block, m))
    starts = list(range(m - block + 1))
    totals = []
    for _ in range(n):
        t, got = 0.0, 0
        while got < m:
            s = rnd.choice(starts)
            take = min(block, m - got)
            t += sum(daily[s:s + take])
            got += take
        totals.append(t)
    totals.sort()
    return (totals[int(alpha / 2 * n)], sum(daily), totals[int((1 - alpha / 2) * n) - 1])


def paired_ci(a_daily, b_daily, **kw):
    """Bootstrap interval of (a - b), day by day: does strategy a beat strategy b?"""
    m = min(len(a_daily), len(b_daily))
    return bootstrap_ci([a_daily[i] - b_daily[i] for i in range(m)], **kw)


# ---- strategies ----------------------------------------------------------------------------
# Widths w are fractions: a range of [P/(1+w), P*(1+w)]. Waits are in bars: use hours(p, h) to
# convert, since a pool may have 5- or 15-minute bars (12 bars = 1 h on 5-minute bars, 4 on 15).

def hours(p, h):
    return int(round(h * 3600 / p.step))

def hold():
    """Never provide: the 50/50 deposit held. Its excess is zero by construction."""
    def pol(s, p, i, st, first):
        return
    return pol


def static(w):
    def pol(s, p, i, st, first):
        if first:
            P = p.C[i]
            s.open(P, P / (1 + w), P * (1 + w))
    return pol


def recenter(w, wait=0):
    def pol(s, p, i, st, first):
        P = p.C[i]
        if first or s.pos is None:
            s.open(P, P / (1 + w), P * (1 + w))
            st["out"] = 0
            return
        _, pa, pb = s.pos
        if pa <= P <= pb:
            st["out"] = 0
            return
        st["out"] += 1
        if st["out"] > wait:
            s.close(P)
            s.open(P, P / (1 + w), P * (1 + w))
            st["out"] = 0
    return pol


def noswap(w, wait=0):
    """On exit, re-range around what the wallet holds without swapping (one-sided at the edge)."""
    def pol(s, p, i, st, first):
        P = p.C[i]
        if first or s.pos is None:
            s.open(P, P / (1 + w), P * (1 + w))
            st["out"] = 0
            return
        _, pa, pb = s.pos
        if pa <= P <= pb:
            st["out"] = 0
            return
        st["out"] += 1
        if st["out"] > wait:
            above = P > pb
            s.close(P)
            if above:
                s.open(P * 1.0001, P / (1 + 2 * w), P * 1.0001, swap=False)  # holding B: range below
            else:
                s.open(P / 1.0001, P / 1.0001, P * (1 + 2 * w), swap=False)  # holding A: range above
            st["out"] = 0
    return pol


def sigma_width(p, i, k, horizon_days=1.0, lo=0.004, hi=0.40):
    return min(hi, max(lo, k * daily_sigma(p, i) * math.sqrt(horizon_days)))


def volscaled(k, horizon_days=1.0, wait=0):
    def pol(s, p, i, st, first):
        P = p.C[i]
        if first or s.pos is None:
            w = sigma_width(p, i, k, horizon_days)
            s.open(P, P / (1 + w), P * (1 + w))
            st["out"] = 0
            return
        _, pa, pb = s.pos
        if pa <= P <= pb:
            st["out"] = 0
            return
        st["out"] += 1
        if st["out"] > wait:
            w = sigma_width(p, i, k, horizon_days)
            s.close(P)
            s.open(P, P / (1 + w), P * (1 + w))
            st["out"] = 0
    return pol


def gated(inner_factory, r_on=1.3, r_off=1.0, lookback=None):
    """Provide (with the inner policy) while trailing fees/LVR is high; close below r_off. Between
    r_off and r_on the current state is kept (hysteresis). lookback in bars, default 24 h."""
    def pol(s, p, i, st, first):
        R = fees_over_lvr(p, i, lookback)
        P = p.C[i]
        if s.pos is None:
            if R >= r_on:
                st["out"] = 0
                st["inner"] = inner_factory()
                st["inner"](s, p, i, st, True)
            return
        if R < r_off:
            s.close(P)
            return
        st["inner"](s, p, i, st, False)
    return pol


FALLBACK = dict(name="fallback: SOL/USDC gated 1.3/1.0 (24 h), recenter ±5% after 1 h",
                pool="SOL-USDC", factory=lambda: gated(lambda: recenter(0.05, 12), 1.3, 1.0))  # 12 = 1 h on SOL-USDC's 5-minute bars


def summary(p):
    a, b = p.tune
    return (f"{p.name}: {p.symA}/{p.symB} fee {p.fee*100:.2f}% prot {p.prot*100:.0f}%{' (adaptive)' if p.adaptive else ''}, "
            f"{p.n} x {p.step // 60}m bars ({p.n/p.bars_per_day:.0f} d), tune {((b-a)/p.bars_per_day):.0f} d, holdout {HOLDOUT_DAYS} d, "
            f"price {p.C[0]:.6g} -> {p.C[-1]:.6g}, liquidity {p.liq_source}")
