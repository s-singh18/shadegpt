# Handoff: LP paper trading on live Orca data, a smoke test, and the operator brief

_Written 2026-12-26 for a fresh session. Branch `private-defi-solana`, at `3321937` (pushed)._

## What Sohil asked for

1. **Paper-trade the LP agent on live mainnet data before any real money.** Run several strategy variants side by side and see which plays out best. Use **Pyth** to check the pool's price in real time.
2. **Show that the agent handles different kinds of strategy**: different gates, widths, pools and exits, not just the default.
3. **A smoke test:** an agent that runs and manages an Orca position end to end on autopilot (paper first).
4. **An operator brief** (`docs/lp-agent-brief.md`, Markdown, written for Sohil). It covers what the agent does, what its strategy is, what to expect, and, while he watches the position in Orca's UI, **when to step in**. He will run it on autopilot.
5. **The next steps to mainnet.**

He asked whether devnet could stand in for fees. **Answer: no.** Devnet Orca pools have no real volume or price, so their fees mean nothing. Reading mainnet costs nothing and sends nothing. The pool's own fee-growth counter gives the **real** fees a virtual position would have earned (see below). So paper trading runs on mainnet reads, not on devnet.

## Rules that still apply (CLAUDE.md and earlier decisions)

- **Guardrails are code:** any limit goes in `packages/shared/src/guardrails.ts`. Reject; never clamp.
- **No plaintext strategy on the server:** receipts and snapshots are sealed. Logs carry counts only.
- **Mock data shows a `PreviewNote`.** A paper venue is not live: the position card must say so.
- **Adapters:** every external service has a mock. Real chain writes stay behind `EXECUTION_ENABLED`. **The paper venue never sends a transaction.**
- **Before calling a change done:** `pnpm typecheck` and `pnpm test`. Keep `ROADMAP.md` current for milestones.
- **Keys:** Sohil pastes RPC URLs and keys into env files himself. Give the line, e.g. `SOLANA_RPC_URL=<your mainnet RPC>`. The public `https://api.mainnet-beta.solana.com` is fine for paper reads at a 5-minute interval.
- **Ask before spending real funds.** The live $50 run needs his explicit go-ahead for each step.
- **Commit or push only when asked.** Other sessions' uncommitted work sits in the tree: the v8 fine-tune, perps, shade_pool, `app/app/globals.css`, and their ROADMAP rows and README hunks. Never stage it with yours. Stage your own files or hunks only.

## Where things stand (read these first)

- **`docs/lp-strategy-research.md`:** the backtest findings.
  - Fees don't beat the arbitrage loss pool-wide on the major pairs.
  - The gate mostly avoids bad periods.
  - The default never opened on the 30-day hold-out (its fees/LVR peaked at 0.88).
  - SOL/JLP is a forward test only (hold-out leak).
  - Exiting to the deposit mix cut the worst drawdown against holding from −17% to −4%.
- **`docs/lp-agent-local-run.md`:** the runbook. Mock run, mainnet dry run (`LP_VENUE=orca`, `EXECUTION_ENABLED=0`, optional `LP_SIMULATE_AS`), live steps, sweep, experiment log.
- **Code:**
  - `packages/shared/src/lp.ts`: `LpConfig`, `LpAction`, `LP_POOLS`. SOL/USDC 0.04% `Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE`; SOL/JLP.
  - `packages/shared/src/clmm.ts`: `tickToPrice`, `priceToTick`, `alignTick`, `amountsForLiquidity`, `liquidityForValue`, `lvrEstimate`, ...
  - `guardrails.ts`: `validateLpAction`.
  - `agent/src/lp/policy.ts`: the rules. Gate with hysteresis, range, recentre wait, and the close's swap back to the deposit mix (`depositMixSwap`).
  - `agent/src/lp/evaluate.ts`: one evaluation. Read the chain → policy → guardrails → venue → receipt → state.
  - `agent/src/adapters/lpVenue.ts`: the `LpVenue` interface and `MockLpVenue`.
  - `agent/src/adapters/orca.ts`: `OrcaLpVenue`, the only file importing `@orca-so/whirlpools`.
  - `agent/src/adapters/poolStats.ts`: `GeckoPoolStats` (5-minute candles, 5 calls/min public limit, cached per pool) and `MockPoolStats`.
  - `agent/src/chains/solana.ts`: `lpDeps(cfg)` picks the venue.
  - `agent/src/config.ts`: `LP_VENUE`, `LP_SIMULATE_AS`, `LP_ENGINE`, and the refusals.
- **Tests:** `agent/test/lp.test.ts` (policy, the real `tick()` on `MockLpVenue`, deposit-mix exit cases) and `packages/shared/test/lp.test.ts`.
- **Mock run, simulated clock:** the scratch script from the last session drove `evaluateLp` directly with a fake clock. A clean copy of that pattern is the base for the runner below. In the mock, after each gate close the wallet returned to the deposit mix (about 0.49 SOL and 29.4 USDC), and the gap against holding stayed flat while the price moved.
- **Your `pnpm dev` is running** (web :3000, agent with `tsx watch`). `agent/.env` has `CHAIN=solana`, `ATTESTATION=dev`, `SOLANA_CLUSTER=devnet`, `MARKET=shadepool`, `EVAL_INTERVAL_OVERRIDE_SEC=20`, and no `LP_VENUE` (so it uses mock). Don't stop processes you didn't start.

## What to build

### 1. `PaperLpVenue` (`agent/src/adapters/paperLp.ts`)

It implements `LpVenue` with `kind: "paper"`. Widen the `kind` union, and `StrategyHealth.lp.venue` in `packages/shared/src/receipt.ts`.

- **Reads are live mainnet. Writes are virtual.** Reuse `OrcaLpVenue` for reads and quotes; compose it, don't copy it.
  - `pool()`
  - `quoteSwap()`: the real tick-array quote, so impact is real
  - `quoteOpenRent()`

  `orca.ts` stays the only SDK importer. If you need `fetchWhirlpool` for fee growth, add a read method to `orca.ts`.
- **Virtual wallet and positions:**
  - Keyed by owner, persisted to `agent/data/lp-paper/<owner>.json` (gitignored) so `tsx watch` restarts keep them.
  - The starting balance comes from `LP_PAPER_FUND_USD` (default 50), split 50/50 at the live price, plus 0.05 SOL for fees.
  - Deduct `TX_FEE_SOL` (`evaluate.ts`) per virtual transaction.
- **Open:**
  - Align the range to the pool's tick spacing with `priceToTick` and `alignTick`, the way Orca does.
  - Compute liquidity from the budget (most liquidity both amounts allow, as in `MockLpVenue.open`).
  - Record a fee-growth checkpoint.
- **Fees, the real ones:**
  - Orca's `feeGrowthGlobalA/B` (Q64.64, per unit of raw liquidity, already net of the protocol fee) only grows by fees ÷ active liquidity.
  - So a virtual position in range over an interval earns `L_raw × ΔfeeGrowthGlobal / 2^64` raw tokens.
  - Convert: `L_raw = L_human × 10^((decA + decB) / 2)`, the same conversion as `humanL` in `orca.ts`, inverted.
  - **Accrue only when the price was in range at both reads.** If it crossed, count half and note the approximation. Exact accrual would need `feeGrowthInside`, from the two tick accounts' `feeGrowthOutside`: a later refinement.
  - A $50 position doesn't dilute the pool. Say so in a comment.
- **Swap:** the output is `quoteSwap().amountOut` at the live pool, so fee and impact are real.
- **Close:** returns the amounts at the live price plus accrued fees.
- **`signatureStatus`:** always `"confirmed"`. Signatures look like `paper-<n>`.

### 2. Config and wiring

- Add `paper` to `LP_VENUE`.
- Allowed only with `ATTESTATION=dev`. Any `SOLANA_CLUSTER` is fine, because the paper venue reads mainnet through its own URL: `LP_RPC_URL`, defaulting to the public mainnet endpoint.
- Refuse `EXECUTION_ENABLED=1` with `LP_VENUE=paper`? No: paper never writes, so allow it. But log that the venue is paper.
- `lpDeps` in `chains/solana.ts`:
  - venue: `PaperLpVenue`
  - stats: `GeckoPoolStats` (real)
  - `localWallet: true`
- Add tests for the config refusals.
- **The position card** shows a `PreviewNote` when the venue is `paper`: "Paper position on live Orca data. Nothing is on chain." Update `LpPositionCard.tsx`.

### 3. USD prices and the Pyth cross-check

- **Bug to fix first:** `usdFor` in `evaluate.ts` values SOL at the **market's** price.
  - With `MARKET=mock` that's $165, far from the pool, which breaks sizing. Tests had to pin it (`at(price)` in `lp.test.ts`).
  - For a pool quoted in USDC, use the pool price itself (USDC = 1).
  - For SOL/JLP, SOL's USD price must come from Pyth.
- **Pyth:**
  - Either read Hermes (`https://hermes.pyth.network/v2/updates/price/latest?ids[]=<feed id>`) or the sponsored SOL/USD `PriceUpdateV2` account over RPC. `agent/src/adapters/priceSource.ts` and `packages/shared/src/pythPull.ts` already decode those accounts.
  - The SOL/USD feed id is `0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d`. **Verify** the id and any account address against Pyth's docs before use.
  - Put it behind an adapter with a mock.
- **A new guardrail, `lp_oracle_divergence`,** in `validateLpAction`:
  - Reject OPEN and REBALANCE when the pool price is more than `LP_MAX_ORACLE_DEVIATION_PCT` (start at 1%) away from Pyth, or when Pyth is unavailable or stale.
  - Never block CLOSE.
  - This protects an open from a manipulated or stale pool price. Record the deviation on the receipt and on the position card.

### 4. The paper tournament runner (`agent/scripts/lp-paper.ts`)

This is a standalone script, not the app, so many variants run at once without wallets or sealing.

- It drives `evaluateLp` for each variant with its own virtual wallet, on the same live pool reads, at a real-time interval (default 5 min; `--interval`).
- It shares one `GeckoPoolStats` instance, so the 5 calls/min limit isn't hit.
- Log every receipt to `agent/data/lp-paper/<run>.jsonl` (gitignored).
- Print a table every tick: per variant, action, in range, value, value against holding the deposit, fees, estimated LVR, costs, and the Pyth deviation.
- `--report <run>` summarises a finished run.
- **Variants to start with,** to show the agent handles different strategies; each is just an `LpConfig`:
  1. The default: SOL/USDC, gate 1.3/1.0 on 24 h, ±5%, 60 min wait, exit to the deposit mix.
  2. The same with `exitMix: "keep"`.
  3. Always on (`gateEnter: 0`, `gateLeave: 0`), ±5%. Expect it to be in the market; it shows rebalancing on real prices.
  4. Always on, ±10%.
  5. σ-sized range (`sigmaK: 2`), gated.
  6. Gate on the 6 h lookback (1.3/1.0).
  7. SOL/JLP with the default rule (the forward test).
  8. A 15 min wait, always on: the backtests say this loses. It's a useful sanity check.
- Expect the gated variants to sit out (fees/LVR has been under 1.3). That's the finding, not a bug. The always-on ones exercise the machinery.
- **Do not judge strategies on a few days.** The backtests needed weeks to separate them. The runner is a smoke test and a forward log. Say so in its output.

### 5. The smoke test

1. Unit tests for `PaperLpVenue` with a fake reader. Cover:
   - fee accrual from Δ fee growth (a golden case for the raw-L conversion);
   - no accrual out of range;
   - half accrual on a crossing;
   - tick-aligned ranges;
   - persistence across a restart;
   - swap output from the quote.
2. A live smoke run: `cd agent && npx tsx --env-file-if-exists=.env scripts/lp-paper.ts --interval 60 --minutes 30`. Check that pool reads, Pyth and GeckoTerminal all work and the always-on variants open on live data.
3. **In the app:** set `LP_VENUE=paper` in `agent/.env`. Sohil restarts `pnpm dev` himself. Hire the LP agent with an always-on gate, and watch it open on real prices with the paper note on the card.
4. The mainnet dry run of real transactions stays as in the runbook: `LP_VENUE=orca`, `EXECUTION_ENABLED=0`, `LP_SIMULATE_AS=<a funded address>`.

### 6. The operator brief (`docs/lp-agent-brief.md`, for Sohil)

Plain language, short sections. Base it on the research and the code; nothing invented. Cover:

- **What the agent does and won't do.**
  - It only touches the allowed pool.
  - The cap is $50.
  - At most 4 opens or rebalances a day.
  - It never opens below the gate.
  - It swaps back to the deposit mix after stepping out.
  - Your own exit never swaps.
  - The limits that reject an action are listed.
- **The strategy in one paragraph,** and the honest expectation:
  - It is an engineering run with no evidence of an edge.
  - **Expect long idle stretches:** it sat out the whole last month of the backtest.
  - When it does provide, a typical position earns a few cents a day against $50.
  - The result against holding is what counts, not fee APR.
- **Reading Orca's UI** for the LP wallet's position, and what each number corresponds to on the agent's card:
  - range and current price;
  - in or out of range;
  - liquidity value;
  - uncollected fees.
  - Orca shows fee APR, not the arbitrage loss: why the card's "fees vs estimated arbitrage loss" is the number to watch.
- **When to step in.** A table of situation, what it means, and what to do. Start from these and check each against the code:

  | Situation | Do |
  |---|---|
  | The card says paused (`paused_blocked` after 10 refusals in a row, or `paused_failing` after 3 failures) | Read the activity log's last refusal. Fix the setting or the wallet, then Resume. |
  | Orca's position value differs from the card by more than about 2%, or Orca shows a pool or position the agent didn't open | Press Exit position, then run `lp-wallet --sweep`. Investigate before resuming. |
  | Pool price and Pyth differ by more than 1% (once the cross-check lands) | The agent refuses to open. If it persists, exit. |
  | The SOL in the LP wallet falls toward 0.015 (the fee reserve) | Top up a little SOL, or exit. |
  | No new activity-log entries for over 3 intervals | The agent process is down. The position stays as it is, earning or not. Restart `pnpm dev`, or run the sweep script, which needs only the local key. |
  | A transaction from the LP wallet you don't recognise | Sweep at once. The key lives in `agent/data/dev-root.key`. |
  | Big market stress: SOL moves 10% in an hour, or USDC depegs | Consider Exit position. The agent only reacts at its next interval. |
  | More than 4 opens or rebalances in a UTC day | Should be impossible (the limit is code). Exit and report. |

- **Kill switch, step by step:**
  1. Exit position in the app; the next tick closes it.
  2. `cd agent && npx tsx --env-file-if-exists=.env scripts/lp-wallet.ts <owner> --sweep` closes everything and returns it to the owner address only.
  3. Confirm the LP wallet is empty on Orca and a block explorer.
- **What is public:** the LP wallet, the position and every transaction. Only the strategy is sealed.

### 7. Next steps to mainnet (put them in the brief and the runbook)

1. Paper tournament for at least 1–2 weeks. The in-app paper agent alongside it.
2. Mainnet dry run of real transactions (`LP_VENUE=orca`, `EXECUTION_ENABLED=0`, `LP_SIMULATE_AS`). Every action must simulate cleanly, with 0 unrefunded rent.
3. Back up `agent/data/dev-root.key`. **Sohil's go-ahead.** He funds the LP wallet with at most $50 in SOL and USDC, plus about 0.05 SOL. Then `EXECUTION_ENABLED=1`.
4. Watch it in Orca's UI with the brief. Log every action in the runbook's experiment log.
5. Exit and sweep. Reconcile against holding.

Known follow-ups:
- the Orca open transaction has about 150 bytes of headroom;
- `agent/scripts` isn't covered by typecheck. Add a tsconfig include, or a `pnpm typecheck` step, so the new scripts are checked;
- a swap back to the deposit mix that fails after its close isn't retried.

## Done means

- `PaperLpVenue`, `LP_VENUE=paper`, the USD-price fix, the Pyth adapter and `lp_oracle_divergence` are built, each with tests.
- The runner is built.
- A 30-minute live smoke run worked, and its results are reported.
- `docs/lp-agent-brief.md` is written.
- The runbook and `ROADMAP.md` are updated.
- `pnpm typecheck`, `pnpm test` and `pnpm lint` pass.
- Nothing is committed unless Sohil asks; then stage only these files.
