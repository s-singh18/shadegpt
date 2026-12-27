# LP strategy research: which concentrated-liquidity strategies pay on Solana

_2026-12-26. Code and cached data: `agent/research/lp-backtest/` (the data is not committed)._

This picks the strategy and the pool for the first LP Manager run: a $50 Orca position from a local wallet, with no hedge. It follows the 2026-12-26 first look (ROADMAP, Completed), which found that always-on LP on Orca SOL/USDC lost to holding over 90 days, and that only a gate on fees against the arbitrage loss came out ahead.

## Method

**Data.** All of it is public market data.

| Data | Source | What it gives |
|---|---|---|
| Price and volume | GeckoTerminal, per pool | 180 days of 5-minute candles on the pools that decide; 15-minute candles on the screen pools; 7 days of 1-minute candles on SOL/USDC for the verifier. Price is token B per token A (`currency=token`), volume is in token B. |
| Pool settings and snapshot | Orca API v2 | Fee tier, protocol fee and today's active liquidity |
| TVL history | DefiLlama yields | Daily TVL, used to build a liquidity history |
| Meteora DLMM pool | `dlmm.datapi.meteora.ag` | The same for the Meteora family |

GeckoTerminal's public API allows 5 calls a minute (`ratelimit-limit: 5`), so the download is paced and resumable.

**Liquidity history.** No public source serves a Whirlpool's past active liquidity. The harness scales today's snapshot by DefiLlama's daily TVL:

L(t) = L_now × TVL(t) / TVL_now × √(P_now / P(t))

It is clamped to between 0.2× and 5× of today's value. `pool.liq_source` records whether a pool got this history or only the constant snapshot.

**Simulator** (`harness.py`).
- A position earns fee × (1 − protocol cut) × bar volume × its share of active liquidity, ℓ / (L + ℓ), times the share of the bar's high–low range that falls inside the position's range.
- A policy sees data up to and including bar i's close, acts at that close, and earns from bar i+1, so there is no look-ahead.
- Costs:
  - pool fee plus 1 bp of impact on whatever a rebalance swaps;
  - $0.005 per transaction, scaled to a $50 position, about 2.5× the agent's real fee budget of 0.00003 SOL;
  - a rebalance is three transactions: close, swap, open;
  - no rent that is never refunded, because the live guardrail rejects any open that would create it.
- Pools with an adaptive fee are modelled at their base fee, so their numbers are approximate.

**The decisive metric.** `excess` is the position's unhedged value (wallet, position and uncollected fees) against holding the starting 50/50 deposit, in % of the deposit, after costs. It is what a live position with no hedge gets. `hedged_apr` (fees − LVR − costs, for a holder who hedges continuously at no cost) is reported beside it and decides nothing.

**The split, fixed in advance.**
- The last 30 days of every pool are held out.
- Tuning uses the rest, after a 3-day warm-up for the 72 h signals.
- `score()` refuses the held-out window to everyone but the verifier.

**Decision rule, fixed before any result.**
- The default is SOL/USDC, entering at a trailing 24 h fees/LVR of 1.3, leaving below 1.0, with a ±5% range recentred after 1 h out of range.
- A challenger replaces it only if, on the hold-out, its day-by-day excess over the default has a block-bootstrap 95% interval above zero, and it spent at least 7 days in the market.
- If nothing passes, the default goes live as an engineering run, labelled as no evidence of an edge.

**Fan-out.** Five researchers, one strategy family each, worked only on the cached data and the tuning window, and counted every variant they scored:
1. pools and pairs;
2. gate design;
3. range and rebalancing;
4. hedged and directional overlays (reported only);
5. Meteora DLMM.

A verifier then got the code and not the conclusions. It reran each family's top three on the hold-out and checked for look-ahead and for errors in the fee share.

## Baseline on the tuning window (SOL/USDC, 147 days)

Pool-wide fees/LVR was 0.79, and fees were ahead on 56 of 147 days. Annualised volatility was 62%.

| Strategy | Excess vs holding | 95% interval | Hedged APR | Days in market | Opens |
|---|---|---|---|---|---|
| static ±5% | +2.5% | −34 to +38 | −3.5% | 147 | 1 |
| static ±20% | +6.1% | −26 to +37 | −8.0% | 147 | 1 |
| recentre ±1% at once | −61.7% | −93 to −33 | −225% | 147 | 920 |
| recentre ±2% after 1 h | −10.4% | −40 to +18 | −90% | 147 | 139 |
| recentre ±5% after 1 h | +4.1% | −17 to +25 | −42.5% | 147 | 32 |
| recentre ±5% after 24 h | +0.3% | −30 to +26 | −21.9% | 147 | 14 |
| ranges of 2 daily σ, after 1 h | −0.9% | −22 to +18 | −25.7% | 147 | 19 |
| **gate 1.3/1.0 + ±5% after 1 h (default)** | **+4.7%** | −19 to +26 | **+0.4%** | 28 | 15 |
| gate 1.0/0.7 + ±5% after 1 h | −15.3% | −44 to +10 | −5.8% | 92 | 26 |

The unhedged intervals are wide, because an unhedged position's result is mostly the price path. That is why the decision compares a challenger with the default day by day rather than each against zero.

## Results by family (tuning window)

Variants scored: 2,256 across families 1, 2, 3 and 5 (pools 763, gate 320, range 522, Meteora 651), plus family 4's overlays. The verifier reproduced every finalist's tuning numbers exactly.

**1. Pools and pairs.** 11 Orca pools were tested at a $50 position, with fees/LVR measured on 15-minute bars.

| Pool | Fees/LVR | Days fees ahead (of 147) | Default rule: excess [95% interval] | Hedged APR | Days in market |
|---|---|---|---|---|---|
| SOL/USDC | 0.86 | 86 | +4.7 [−19, 26] | +0.5% | 28 |
| SOL/JLP | 1.30 | 108 | +5.8 [1.1, 10.1] | +7.3% | 66 |
| JLP/USDC | 0.69 | 33 | +6.1 [0.3, 11.9] | −2.4% | 22 |
| cbBTC/USDC | 0.62 | 94 | +4.9 [−11, 19] | −1.7% | 78 |
| SOL/whETH | 0.82 | 60 | +0.7 [−1.4, 2.8] | 0.0% | 6 |
| SOL/PUMP | 0.82 | 78 | +41 [−2, 85] | +32.9% | 59 |
| SOL/ORCA | 0.43 | 22 | +8.6 [−11, 29] | −4.8% | 9 |
| SOL/PENGU | 0.53 | 8 | 0.0 | −3.2% | 2 |
| SOL/ZEC | 0.39 | 6 | 0 (the gate never opens) | — | 0 |
| JTO/JitoSOL | 0.40 | 3 | −7.9 [−16.5, −0.1] | — | — |

- **Correlated pairs don't help in general.** Lower volatility in the pair's ratio goes with a higher fees/LVR, because volume tracks volatility. But it doesn't carry over to results: the rank correlation with the default rule's excess is +0.01.
- **SOL/JLP is the exception.** JLP is roughly half SOL, so the ratio moves 24% a day against 56% and 34% for its legs.
- **Staked SOL is never worth providing.** SOL/JitoSOL fees pay 0–0.4% APR, below the 4.8% a year JitoSOL gained against SOL.
- **SOL/PUMP** is a memecoin pair at 129% volatility. Its results swing from −12% to +50% across nearby settings.

**2. Gate design** (SOL/USDC, 320 variants).
- No gate beat the default with confidence. The best were:
  1. a 72 h gate entering at 1.2 and leaving at 0.8 (+9.2%), the only broad plateau found;
  2. the default plus a 48 h minimum hold (+11.9%);
  3. a relative-ratio gate (+8.8%).
- The default may be luck. The same 1.3/1.0 thresholds lose 12–15% on 12, 36 and 48 h lookbacks.
- The trailing ratio sorts bad days from fair ones (rank correlation about 0.47), but it levels off near break-even. Even the best bucket predicts a next-24 h ratio of only about 1.0.
- Volume-spike, volatility-regime and hour-of-day gates add nothing.

**3. Range and rebalancing** (SOL/USDC, 522 variants).
- No range rule beat the default with confidence.
- About +2.9 of the default's +4.7 points came from tokens left in the wallet after the gate closed, an accidental directional bet.
- **Exit to deposit mix** (swap back to the 50/50 deposit's tokens on every exit) removes that bet. It narrows the 95% interval from [−19, +26] to [−7.4, +8.6] and cuts the worst drawdown against holding from −16.8% to −4.4%.
- Always-on LP loses after hedging out price moves at every width (±1%: −148% APR; ±5%: −42%; ±20%: −11%).
- Re-ranging without a swap, skewed ranges and trend stops don't help.
- Ranges of 1σ over 72 h look slightly better, but only below the ±5% minimum width.

**4. Hedged and directional overlays** (report only).
- A perp hedge removes the price direction, not the loss to arbitrage. Measured LVR (209.5% APR always-on at ±5%) matched σ²/8 (210.6%).
- The default rule hedged hourly nets about +1.3% APR: −4.8% to +7.4% depending on funding, which isn't in the data.
- A hedged LP pays only if fees/LVR holds at about 1.2–1.4 or more, ranges are wide, and shorts receive funding.
- One-sided range orders lose to simply holding.

**5. Meteora DLMM SOL/USDC.**
- Under the likeliest liquidity model (Meteora's active liquidity in proportion to its 27% share of volume), Meteora is about the same pool as Orca. Its pool-wide fees/LVR is 0.88–0.97 against Orca's 0.86.
- Its edge is a lower protocol cut plus a dynamic fee of uncertain size.
- Only static ranges differ significantly between the two venues. Every active strategy's difference is within noise.
- Keep Orca first. A Meteora adapter is worth building once on-chain bin data confirms thinner active liquidity there.

## Hold-out (the last 30 days, the verifier only)

The default never opened: trailing 24 h fees/LVR peaked at 0.88. So every challenger's paired interval equals its own.

| Strategy | Excess [95% interval] | Hedged APR | Days in market | Passes the rule |
|---|---|---|---|---|
| Default, SOL/USDC | 0.00 | 0 | 0 | — |
| **Default rule on SOL/JLP** | **+3.47 [0.67, 7.56]** | +30.9% | 13.5 | **yes, literally** |
| SOL/JLP, 2σ ranges, no gate | +2.19 [−1.58, 4.99] | +1.7% | 30 | no |
| SOL/PUMP, ±10%, gated | +7.54 [−1.98, 19.05] | +31.4% | 14.9 | no |
| Gate family #1 and #2 | 0.00 | — | 0 | no |
| Relative gate | −3.34 [−15.07, 6.48] | −82.3% | 27 | no |
| Range family (exit to deposit mix included) | 0.00 | — | 0 | no |
| Meteora finalists | −0.9, −18.1, −13.4 | negative | 1.6–30 | no |

**Robustness checks:**
- On the last 7 days, 1-minute variance was 1.35× the 5-minute. That gives fees/LVR 0.50 on 1-minute returns against 0.67 on 5-minute.
- Over the tuning window, 1-hour variance was 0.86× the 5-minute. So the 5-minute measure overstates the loss by about 16%, and the 1.3 gate acts like about 1.5 on hourly returns.
- The default's result depends on bar size:
  - 1-hour bars: +4.2 on tuning, −4.6 on the hold-out;
  - 15-minute bars: +0.5 on tuning, +0.7 on the hold-out.

**Bugs and leaks the verifier found:**
- **A selection leak (serious).** The screen that added SOL/JLP, SOL/PUMP, SOL/PENGU, JTO/JitoSOL and JLP/USDC ranked pools on fees/LVR over the hold-out itself, and SOL/JLP was #1 of 37.
- **The harness applies DefiLlama's daily TVL from 00:00 UTC**, although it is stamped at about 23:00. Lagging it a day leaves SOL/USDC unchanged and raises SOL/JLP, so this doesn't flatter the result.
- **Checks that passed:**
  - no look-ahead: a probe that corrupts future bars changed no result;
  - the fee share is correct;
  - costs apply on every rebalance;
  - the $50 cap is used throughout.

## Decision

**Read literally, the rule promotes the default rule moved to SOL/JLP. We don't.**
- SOL/JLP entered the study through a screen over the held-out month, so the hold-out was not unseen for it. The rule assumes it was.
- On the tuning window it did not beat the default day by day: +1.1 [−20.9, 24.5].
- With 13 finalists tested, there was roughly a 28% chance of one false pass.

**What goes live:**
- **The default:** SOL/USDC, gate enter 1.3 and leave 1.0 on trailing 24 h fees/LVR, a ±5% range, recentre after 1 h out of range. It runs inside the coded limits: the $50 cap, at most 4 opens and rebalances a day, a ±2% minimum width, and 50 bp swap slippage.
- **Labelled:** an engineering run, with no evidence of an edge.
- **Expect it to sit out:** it stayed out for the whole hold-out.

**SOL/JLP is allow-listed as a forward test.** The form shows a note saying why. Its numbers so far are not evidence; fresh data from 2026-12-26 on will be.

**Exit to deposit mix is adopted (2026-12-26) as a risk control, not as a source of return.** It equalled the default on the hold-out (neither entered), and on SOL/JLP scored +3.41 against +3.47. It is the one change that clearly lowers risk on the tuning window. When the rules close because fees fell behind, the agent swaps the wallet back to the token mix the deposit would hold at today's price, on the same pool, inside the swap-impact limit and above the SOL fee reserve. If the limits refuse the swap, the close still happens without it. An exit the user asks for never swaps, because the sweep follows. The form's **On stepping out** control turns it off (`exitMix: "keep"`).

**What this means for the platform:** passive Orca LP mostly loses to arbitrage on the pairs that matter. Gating mainly avoids bad periods; it rarely finds good ones. LP yield for agents is better sought in an oracle-priced pool (`shade_pool`) than in passive ranges on Orca.

## Limits

- **Liquidity history:** an estimate built from TVL, not the pool's real active liquidity. SOL/JLP's result is sensitive to it.
- **One market:** 180 days cover a mostly falling market for SOL.
- **No funding data:** the hedged family states its funding assumption.
- **A short hold-out:** 30 days, and the default spent none of it in the market.
- **The screen leak:** the screen used the hold-out month, so the hold-out results for screened pools are biased upward.
