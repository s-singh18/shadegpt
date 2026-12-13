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
```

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

## Later

- An indicators signal computed in code (RSI, moving averages, 7-day change) so theses can use them.
- Distilled reasoning from an open-weight teacher whose license allows training on its outputs.
- Train Qwen4-35B-A3B on a Phala GPU TEE (Axolotl), and serve the tuned weights there too.
