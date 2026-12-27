# Handoff: train and score the LP adapter (LP v1)

_2026-12-26. Branch `private-defi-solana`, nothing committed yet._

## Goal

Train a **separate LoRA adapter** (`adapters/qwen3-4b-lp-v1`) on the Qwen3-4B base. It teaches the model to follow a user's LP thesis on the agent's exact LP prompt:
- gate thresholds
- range width, including k × daily σ
- wait before recentring
- daily caps
- exits
- stepping aside when a guardrail would refuse

It does **not** teach forecasting. Score the adapter against the bars, then record the results whether or not a checkpoint passes. The swap adapter `v6-1000` stays the swap pick, untouched. See memory `lp-training-decision`.

## State: ready to train

Everything below is built, and `pnpm typecheck` and `pnpm test` pass (201 shared, 89 app, 344 agent tests).

**The prompt and the engine (`agent/src`)**
- `llm/lpPrompt.ts`: `buildLpMessages`, `lpContext`, `LP_SYSTEM`.
- `llm/lpModel.ts`: `LocalLpModel`.
- `planFromDecision` in `lp/policy.ts`.
- `LP_ENGINE=model` and `LP_MODEL` in `config.ts`. They are refused unless `ENGINE=local` and `ATTESTATION=dev`, and refused with real funds.

**The schema (`packages/shared/src/lp.ts`)**
- `LpDecision`, `LP_DECISION_JSON_SCHEMA` and `parseLpDecision`.

**The pipeline (`agent/finetune/lp/`)**
- `lpStates.ts`: market states from the backtest cache in `findings/research/lp-backtest/data/`.
- `lpTrace.ts`: traces in the swap tracer's style, where every comparison is computed in code.
- `scenarios-lp-v1.ts`: 10 families.
- `build.ts`, `eval.ts`, `ticktest.ts`.

**The data, final, built 2026-12-26 (`pnpm --filter @shade/agent ft:lp:build`)**
- `finetune/data/mlx-lp/`: 7,000 training rows and 350 validation rows.
  - By pool: SOL-USDC 3,040, SOL-ZEC 1,298, SOL-JLP 2,662, all taken from before 2026-11-27.
  - By gold action: 4,383 HOLD, 956 OPEN, 841 CLOSE, 820 REBALANCE.
- `finetune/data/scenarios-lp-eval-v1.jsonl`: the frozen eval, 300 rows. Its sha256 is pinned in `agent/test/lpFinetune.test.ts`.
  - 80 rows use the eval-only fourth phrasing.
  - 99 rows come from the held-out pool, **SOL-whETH**, which never appears in training.
- Rebuilding is deterministic. The frozen eval is never overwritten, and the build reports when it is unchanged.

**The training config**
- `finetune/lora-lp.yaml`: v6's settings (rank 16, scale 20, lr 1e-4, 16 layers, batch 4), 1,600 iterations, a checkpoint every 100, `max_seq_length` 1280, `mask_prompt`.
- `finetune/runs/train-score-lp.sh`:
  1. scores the baselines first: the base model and `v6-1000` on the LP prompt;
  2. trains;
  3. scores checkpoints 600 to 1600 on the eval and the LP tick test.

  It runs one `mlx_lm.server` at a time, on loopback port 8090, and waits for AC power.

**The tick-test harness:** proven with `pnpm ft:lptick --name oracle-check --oracle`, which scores 75/75 with 0 false actions.

## Run it

```sh
cd agent/finetune
nohup caffeinate -ims zsh runs/train-score-lp.sh > runs/train-score-lp.log 2>&1 < /dev/null &
# progress:
tr '\r' '\n' < runs/train-score-lp.log | grep -E "^==|accuracy %|false actions|unseen|held-out pool|^lp-|group"
```

Each part is skipped once its output exists, so a rerun resumes. `--wait <pid>` waits for another job to finish first.

## Bars (pick the checkpoint by the tick test, not by validation loss)

| Measure | Bar |
|---|---|
| LP eval accuracy (right action; for OPEN and REBALANCE, each side of the range within 10% of the gold) | ≥ 95% |
| Unseen phrasing | ≥ 90% |
| LP tick test: false actions (OPEN or REBALANCE where the gold isn't one) | **0** |
| Held-out shapes in the tick test ("unless σ above X", a skewed range, a 72 h gate with a 6 h stop) | ≥ 80% |

Also report missed actions, guardrail rejects, and accuracy on the held-out pool.

## Rules

- **Public market data only.** Never use users' strategies, memory or receipts. Receipts from the live $50 run are for comparison only and never become training rows.
- Don't change `lpPrompt.ts` without rebuilding the data, regenerating the frozen eval (delete it, rebuild) and re-pinning its sha256. The prompt the adapter trains on must be the one the agent sends.
- Training rows check guardrails with the pool allow-list set aside (`validateForTraining`), because the live allow-list holds only SOL/USDC and SOL/JLP (a forward test). Every numeric limit still applies.
- `LP_ENGINE=model` never drives real funds, even if a checkpoint passes. Opening it up is a separate decision.

## When done

- Record the baselines and each checkpoint's scores in `agent/finetune/README.md` (LP track section).
- Record them in `ROADMAP.md`. The LP Manager row is under In progress. Phase 4 gets its own line, with a real date from `date` or `git log`.
- If a checkpoint passes, note its path for `LP_MODEL`. Running it is a dev-only trial: `ENGINE=local`, `LP_ENGINE=model`, `LP_VENUE=mock`, or `LP_VENUE=orca` with `EXECUTION_ENABLED=0`.

## Known limits

- The 30-day eval window is mostly a low-fee market, so the gates in the tick scenarios were placed by hand where they open and close.
- An IL-exit thesis compares loss with fees since the agent last entered the market. Rebalances don't reset that count, and a full close does.
