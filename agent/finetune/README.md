# Fine-tuning the decision model

A dev pipeline for training a small open-weight model to make ShadeGPT's trading decisions, then
running it against the real agent with `ENGINE=local`. Everything here runs on an Apple Silicon Mac
(MLX). Nothing in this folder ships in the agent image.

**Only public market data goes into training.** Never add users' strategies, memory or receipts
(CLAUDE.md rule 3).

## What phase 1 teaches

Real market days (daily Fear & Greed from alternative.me, SOL/ETH/NEAR closes from Binance's
public mirror) combined with rule-based theses whose correct answer code can compute:

| family | thesis | the skill |
|---|---|---|
| `fear_buy` | buy $N of X when Fear & Greed < T | read a signal, compare strictly |
| `greed_sell` | sell $N of X when Fear & Greed > T | the same, selling a holding |
| `take_profit` | sell $N once the position is up P% | read `positions.pnl_pct` |
| `price_dip` | buy $N if X is below $P | read prices |
| `capped` | … at most K trades in total | read `lifetime_trades`, suggest a pause when done |
| `spaced` | … wait H hours between buys | read `recent_trades[].seconds_ago` |

About 20% of scenarios are *tight*: the thesis condition is met, but the exact trade would break
the reserve floor, the allocation cap or the balance. The gold answer is HOLD, and a smaller trade
the guardrails accept also counts as correct. Every gold SWAP is checked by `validateDecision`.

**Splits are by time:** training days are before 2025-01-01 and eval days from 2025-07-01. Each
family has four phrasings, and the fourth never appears in training, so eval also reports accuracy
on unseen wording.

This teaches thesis-following on the signals the prompt carries. It does not teach market
prediction, and it cannot teach indicators (RSI, moving averages, ...) the prompt does not contain.

## Training reasoning (v4 and later)

Every answer is written by one tracer (`trace.ts`) from a small spec of the thesis: its rules, one
check line per rule against the numbers as the prompt shows them, the trade against the limits,
then `Decision:`. Every comparison and sum is computed in code and recomputed by the tests.
`scenarios-v4.ts` adds compound AND, percentage sizing, rebalancing bands, per-side caps,
alternation, day-over-day change and vague wording (`scenarios-eval-v2.jsonl`).

`scenarios-v5.ts` adds (`scenarios-eval-v3.jsonl`, held-out frame 3):

| family | thesis | the skill |
|---|---|---|
| `or` | buy $N when A or B (either / whichever comes first / if any of) | one branch per condition; the first met applies |
| `fit` | buy or sell the most the limits allow | `Size: min(max trade, spendable USDC, room under the allocation cap)`, one line per term |
| `alternate` | rebuilt: a fresh strategy holds none of the asset, outcomes balanced | v4's version biased toward an over-cap block |
| `classic` | the six original theses (frames 0-2) | with the frequency fields production prompts carry |

About 78% of v5 rows carry the frequency fields the app seals for every strategy:
`max_trades_per_day` and `min_minutes_between_trades` under limits, `trades_today` under
short_term, and `max_lifetime_trades` for every autopilot strategy. The trace then checks each
(`Trades today: 2. Max per day: 3. 2 < 3 is true → ok.`, spacing from `recent_trades[0].seconds_ago`
in minutes), and about one HOLD in six is a met thesis that one of them blocks. The rest of the v4
families are reused with those fields added; v4's own alternate rows stay out of the training mix.
Percentages are written out as a multiplication (`25% of spendable_usdc 1710 = 1710 × 0.25 = 427.5`).

`scenarios-v6.ts` adds (`scenarios-eval-v4.jsonl`, held-out frame 3):

| family | thesis | the skill |
|---|---|---|
| `sellback` | alternation, and round trips (buy on A, sell the same amount back on B) | swap fees leave a bought holding just under its size: within 5%, sell the whole holding (`39.94 >= 38 is true → sell the whole holding, $39.94.`); further short, hold |
| `edge` | thresholds within a few points of the index, equality included, often at a classification boundary | compare the number, not the label ("above 75" at 73, classed Greed, is a hold) |
| `alloc_near` | buys just under or just over the asset's allocation cap, half without the frequency fields | the room under the cap written out (`… = 16.86. 25 <= 16.86 is false → over the cap.`), so a cap block is computed, never assumed |
| `cap_edge` | per-side caps exactly reached or one short, over history with both sides | count only that side's trades |
| `downday` | single and AND conditions on a down day | `day_start_value_usd` above `value_usd`: not a block |

v6 also moves `day_start_value_usd` away from `value_usd` on most of its rows (every earlier row had
the two equal). It stays inside the drawdown limit: the prompt shows no drawdown limit, and the loop
stands down on a breach before the model runs, so the trace never checks drawdown.

`scenarios-v7.ts` adds (`scenarios-eval-v5.jsonl`, held-out frame 3):

| family | thesis | the skill |
|---|---|---|
| `first_trade` | alternation (v3's wording and v6's) and round trips with no trades yet, or one | make the first buy or sell (`No SOL trades yet → met.`), then its reverse |
| `sellback_big` | sell-backs from a holding well above the size | sell exactly the size; the "all of it" clause is not written |
| `spacing_min` | a gap in hours with the last trade minutes ago, or an hour or two past it | `1402 seconds ago = 0 hours`, read both ways |
| `range` | a range on Fear & Greed, a price or an allocation, worded "from X to Y", "at least X and at most Y", never "between" | both bounds, ends included: `44 >= 40 is true. 44 <= 50 is true → met.` |
| `cap_tight` | buys under a 5–20% allocation cap after earlier buys, in the tick loop's prompt form | the room line every time, never a share over 100% |

From v7 the sell-all clause ("all of it if the holding is under $N but within 5%") is written only
where it applies: that sell-back's conditions hold and the holding is under the size
(`Spec.allIfShortWhenShort`). v6's training rows take it too, with no rng call changed, while
eval-v4 keeps its bytes. Rows whose trace quotes an allocation over 100% (a double violation's
guardrail message, "USDC would be 101.0% of the portfolio") stay out of the mix: v6 copied them.

No v7 checkpoint beat v6-1000, so **v8 resumes v6-1000** (`resume_adapter_file`, lr 3e-5, 800
steps) on a smaller mix: all of v8, 1,200 v7 rows without `first_trade`, and a replay of 2,000
original, v4, v5 and v6 rows (5,600 rows; the v7 mix is kept in `data/mlx-v7/`). `scenarios-v8.ts`
adds (`scenarios-eval-v6.jsonl`, held-out frame 3):

| family | thesis | the skill |
|---|---|---|
| `sellback_short` | alternation (v3's "Alternate between …" wording included) and round trips whose last trade was a buy, sizes $15–150, never $55 | the clause, `85 × 0.95 = 80.75`, then sell the fee-shaved holding whole; under 95% hold; a bigger holding sells the size |
| `except` | a condition plus an exception: "except when", "but not if", "except if", "skip it if", "as long as X is not above", never "unless" | `(2) Not blocked by: ETH price above $3000` checked as `3100 > 3000 is true → blocked → not met.` |
| `alt_side` | alternation buy-first and sell-first 50/50, rule order reversed in half | pick the rule by the last trade's side, not its position |
| `first_trade` | v7's first trade at 50/50 buy-first and sell-first | as v7 |

From v8 the sell-all clause is back on every sell-back rule, as v6-1000 trained (`Spec.allIfShortWhenShort`
is off for v6's and v7's training rows; eval-v4 and eval-v5 keep their bytes). v8's tick filter
(`tickClashV8`) blocks only a range's "between N and M": v7's blocked every "between", so it never
trained v3's alternation wording.

**Frozen eval files.** `scenarios-eval.jsonl` (sha256 `1be25383…`) and `scenarios-eval-v2.jsonl`
keep their bytes: each set comes from its own seed, and `ft:build` only checks eval-v2 against the
regenerated set once it exists. eval-v3, eval-v4, eval-v5 and eval-v6 are written once, then
byte-checked on every build. Check the hash after every build.

**Held out of every training set:** the tick test's theses and numbers, and six tick shapes
(`unless`, `two_assets`, `daily_cap`: an "unless" exception, a condition on two assets at once, a
cap per day in the thesis; v6's `round_trip`, `fg_range`, `near_cap`: a sell-back gated on holding
the asset, a range on the index, repeated buys up to a tight allocation cap on a down day), and v7's
four (`first_buy`, `short_gap`, `px_range`, `tight_cap`: alternation from no trades in new wording,
a 2-hour gap crossed on half-hour ticks, a price "window" with ticks on both ends, buys up to a 9%
cap), and v8's three (`sell_back`, `hold_off`, `sell_first`: a sell-back of the fee-shaved first
buy in "rotate" wording, an exception worded "hold off if", alternation that starts with a sell).
The tests fail if a training thesis comes close. The tick test counts a trade in the opposite direction of the
one wanted as a false swap, and `ft:eval` keeps each answer's reasoning in its run file.

## Run it

```sh
cd agent
pnpm ft:build                                   # data/ (cached downloads + scenarios + mlx/*.jsonl)

# Python side, once
python3 -m venv finetune/.venv && finetune/.venv/bin/pip install mlx-lm

# Baseline: any OpenAI-compatible server on loopback
ENGINE=local LOCAL_MODEL=qwen3:4b-instruct pnpm ft:eval --name ollama-qwen3-4b

# Same weights MLX will train, no adapter (the fair baseline)
finetune/.venv/bin/mlx_lm.server --model mlx-community/Qwen3-4B-Instruct-2507-4bit --port 8090
ENGINE=local LOCAL_BASE_URL=http://127.0.0.1:8090/v1 LOCAL_MODEL=default_model pnpm ft:eval --name mlx-4b-base

# Train (from agent/finetune). Plug in, and keep the Mac awake: if it sleeps, MLX freezes mid-run.
cd finetune && caffeinate -i .venv/bin/mlx_lm.lora --config lora.yaml && cd ..
# Resume from a checkpoint after an interruption (lower `iters` in lora.yaml to what is left):
#   caffeinate -i .venv/bin/mlx_lm.lora --config lora.yaml --resume-adapter-file adapters/qwen3-4b/0000200_adapters.safetensors

# Serve with the adapter and evaluate
finetune/.venv/bin/mlx_lm.server --model mlx-community/Qwen3-4B-Instruct-2507-4bit --adapter-path finetune/adapters/qwen3-4b --port 8090
ENGINE=local LOCAL_BASE_URL=http://127.0.0.1:8090/v1 LOCAL_MODEL=default_model pnpm ft:eval --name mlx-4b-lora

pnpm ft:eval --compare ollama-qwen3-4b,mlx-4b-base,mlx-4b-lora

# Tick-loop test: the agent's real tick() on scripted markets. Strategies are sealed the way the
# app seals them (frequency fields on); --no-freq reproduces the prompts of runs before v5.
ENGINE=local LOCAL_BASE_URL=http://127.0.0.1:8090/v1 LOCAL_MODEL=default_model pnpm ft:ticktest --name mlx-4b-lora

# Train v8 and score its checkpoints on all six evals and the tick test, detached
# (runs/train-score-v8.sh runs runs/score-v8.sh when training ends). MARKET=mock EXECUTION_ENABLED=0
# are exported by the scripts; set them for any ft command run by hand (agent/.env enables execution).
cd finetune && nohup caffeinate -ims zsh runs/train-score-v8.sh > runs/train-score-v8.log 2>&1 < /dev/null &
```

Train and score on AC power with the lid open: on battery the Mac throttles until requests time out.

`LOCAL_MODEL=default_model` tells `mlx_lm.server` to use the model and adapter it was started with.
`mlx_lm.server` ignores `response_format`, so unlike Ollama nothing forces the output into the
schema. That is part of what the eval measures.

To run the tuned model in the agent, start `mlx_lm.server` as above and set the same `ENGINE`,
`LOCAL_BASE_URL` and `LOCAL_MODEL` in `agent/.env`.

## Reading the results

- **accuracy**: right action, and for a SWAP the right pair and amount within 5%.
- **false swaps**: traded when it should have held. The costly mistake.
- **missed swaps**: held when it should have traded.
- **guardrail rejects**: proposed a trade the guardrails would refuse. Harmless (it is refused),
  but wasted.
- **unseen phrasing**: if this is far below seen phrasings, the model memorised the templates.

## LP track (separate adapter)

A second adapter, `adapters/qwen3-4b-lp-v1`, on the same base model, for `LP_ENGINE=model` (dev-only:
`ENGINE=local` on loopback, `ATTESTATION=dev`, and never with `LP_VENUE=orca` plus
`EXECUTION_ENABLED=1`). It teaches **following an LP thesis**, not forecasting: with 180 days of one
falling market and a weak gate signal, a model trained to predict LP returns would only overfit.
The swap adapter (v6-1000) and the swap prompt are untouched. The live $50 run uses the rules.

**Data** (`lp/`, public candles only, cached by `findings/research/lp-backtest/fetch_all.py`):

- `lpStates.ts`: market states from 5-minute candles of SOL pools. fees/LVR over 6, 24 and 72 h,
  daily σ and 24 h volume come from the agent's own `statsFromCandles` (so `clmm.ts`), with
  liquidity scaled by DefiLlama TVL as in `harness.py`. The split is fixed in time: training states
  before 2026-11-27 (the backtests' held-out 30 days), eval states from it on. `SOL-whETH` is held
  out of training entirely.
- `lpTrace.ts`: a thesis spec and one tracer, in the swap tracer's style (`Rules: (1) ...`, one check
  line per rule on the numbers as `lpContext` shows them, `Range: 2 × daily σ 3.1% = 6.2% ...`,
  `Limits: ...`, `Decision:`). The limits line runs `planFromDecision` and `validateLpAction`, so a
  gold OPEN or REBALANCE always passes the guardrails.
- `scenarios-lp-v1.ts`: ten families. Thesis settings are drawn around the findings (gates 0.8–2,
  ranges ±1–10%, waits 0–24 h), losing settings included. The model learns to follow the thesis it
  is given; which settings pay is in `docs/lp-strategy-research.md`, not in the weights.

| family | thesis | the skill |
|---|---|---|
| `gate_enter` | provide when fees/LVR over L h is at least X | compare the ratio, open with the stated range |
| `gate_leave` | close below Y; between Y and X keep the current state | hysteresis: the band in between is a HOLD |
| `recentre` | out of range for at least H → rebalance | minutes out of range against the wait |
| `sigma_width` | range = k × daily σ, with a floor | the product written out, then the floor |
| `rebalance_cap` | at most N opens or rebalances a day | count, with the limit reached as a HOLD |
| `il_exit` | close when estimated arbitrage loss beats fees earned | a sum and one comparison |
| `exit_mode` / `pending` / `no_stats` | exit set; a transaction in flight; no stats | CLOSE or HOLD; HOLD; HOLD |
| `tight` | met, but the gate, range minimum, daily cap or wait in the limits refuses | the guardrail's message, then HOLD |

Four phrasings per family; the fourth is eval-only. `pnpm ft:lp:build` writes
`data/scenarios-lp-v1-{train,valid}.jsonl`, the frozen `data/scenarios-lp-eval-v1.jsonl` (300 rows,
written once, sha256 pinned in `test/lpFinetune.test.ts`) and `data/mlx-lp/{train,valid}.jsonl`.

**Scoring:** `pnpm ft:lp:eval --name <run>` (accuracy: the right action, and for OPEN and REBALANCE
each side of the range within 10% of the gold; **false actions**, an OPEN or REBALANCE where the gold
is not one; missed actions; guardrail rejects; unseen phrasing; the held-out pool).
`pnpm ft:lptick --name <run>` runs the real `tick()` on `MockLpVenue`, replaying held-out SOL/USDC
candles an hour a tick, with the gold computed from the prompt the loop actually built. Three
control scenarios use training shapes in new wording; three use shapes no training row has (an
"unless volatility is above X" exception, a range skewed to one side, a 72 h gate with a 6 h stop).
`--oracle` runs the gold itself and must score 100% with 0 false actions.

**Bars:** LP eval ≥ 95%, unseen phrasing ≥ 90%, the LP tick test with 0 false actions, and the
held-out shapes ≥ 80%. Pick the checkpoint by the tick test, not by validation loss.

```sh
pnpm --filter @shade/agent ft:lp:build
cd agent/finetune
nohup caffeinate -ims zsh runs/train-score-lp.sh > runs/train-score-lp.log 2>&1 < /dev/null &
```

The script scores the baselines first (the base model, and v6-1000 on the LP prompt), trains
`lora-lp.yaml`, then scores checkpoints 600–1600 on both.

## Later

- An indicators signal computed in code (RSI, moving averages, 7-day change) so theses can use them.
- Distilled reasoning from an open-weight teacher whose license allows training on its outputs.
- Train Qwen4-35B-A3B on a Phala GPU TEE (Axolotl), and serve the tuned weights there too.
