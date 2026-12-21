# Smoke test: NEAR testnet

Started 2026-12-08. One agent per test, created in the UI. Results are recorded here as each test finishes.

**Verdicts:** ⬜ Not run · 🚧 Running · ✅ Pass · ❌ Fail · ❔ Inconclusive (the model held, so the check was never exercised) · ⛔ Blocked

## Before you start

- [ ] The agent's startup line reads `engine=nearai market=testnet signals=mock execution=LIVE`.
  **This has bitten us once.** `agent/.env` on disk says `MARKET=mock` and `EXECUTION_ENABLED=0`, while the agent that ran tests 1 and 2 had been started earlier in testnet mode. `tsx watch` restarts the agent whenever a source file changes, so any commit silently drops it back to mock — it did at 16:48 on 2026-12-08. Mock gives every account 10,000 USDC, which quietly invalidates every balance-dependent test. Check the startup line again after any restart.
- [ ] Tests 1, 2, 14, 15 and 17 don't touch the market and are valid in either mode. Everything else needs testnet.
- [ ] Signed in with the wallet whose trading account is funded.

Trading account on 2026-12-08: 2.99 USDC and 0.295 tradable NEAR ($0.62), $3.62 in total, NEAR at 17.2%. Pool 1103 price $2.11, fee 30 bps.

## Rules for every test

- **One active agent at a time.** All agents share one trading account, so one agent's trade changes another's balances.
- **Pause an agent after recording it.** The limit is 10 agents per account, and 2 existed before this run. Terminate deletes the receipts, so record first.
- **Copilot for refusal tests.** If a guardrail wrongly passes, you get a proposal to reject instead of a trade.
- **New agent defaults:** Conservative, Copilot, max trade $5, reserve 0.1 USDC, drawdown 3%, stop 5%, take profit 10%, slippage 50 bps, NEAR cap 25%, USDC and NEAR only, Fear & Greed on, stand down after 15, no trade limit.
- **Switching to Aggressive does not raise the NEAR cap.** Drag it to 70% yourself.
- **Leave the Max single trade slider alone.** Its minimum is $10, above the Conservative ceiling of $5.
- `EVAL_INTERVAL_OVERRIDE_SEC=20` overrides Evaluate every, except in test 15.

## Summary

Run in this order. Trading tests come late because they shift the balances the earlier ones rely on.

| Order | # | Test | Agent name | Verdict | Date |
|---|---|---|---|---|---|
| 1 | 1 | Idle stand-down and skipped ticks | `T01 idle` | ✅ | 2026-12-08 |
| 2 | 2 | Custom stand-down, Resume resets | `T02 standdown` | ✅ | 2026-12-08 |
| 3 | 14 | Preset ceilings in the lever panel | none (UI only) | 🚧 | 2026-12-08 |
| 4 | 4 | Insufficient balance | `T04 balance`, `T04B` | ❔ | 2026-12-13 |
| 5 | 5 | Reserve floor | `T05 reserve` | ⬜ | |
| 6 | 6 | Allocation cap | `T06 allocation` | ⬜ | |
| 7 | 7 | Slippage | `T04B` (reused) | ✅ | 2026-12-20 |
| 8 | 13 | Asset not allowed | `T13 eth` | ⬜ | |
| 9 | 12 | Reject, expire, approve while paused | `T12 copilot` | ⬜ | |
| 10 | 8 | Max trades | `T08 maxtrades` | ⬜ | |
| 11 | 10 | Stop-loss exit | `T10 stoploss` | ⬜ | |
| 12 | 15 | Evaluation interval | `T15 interval` | ⬜ | |
| 13 | 16 | Dead RPC | `T16 deadrpc` | ⬜ | |
| 14 | 17 | Forget in flight, edit while pending | `T17 races` | ⬜ | |
| 15 | 3 | Max trade size | `T03 maxtrade` | ⛔ UI minimum | |
| 16 | 9 | Drawdown pause | `T09 drawdown` | ⛔ UI minimum | |
| 17 | 11 | Take-profit exit | `T11 takeprofit` | ⛔ funds | |
| 18 | 19 | Daily cap, trade spacing and the blocked stand-down | `T19 frequency` | ⬜ | |
| 19 | 18 | Withdraw everything back to the owner | none (account-wide) | ⬜ | |

## Changes from the original plan

| # | Original | Problem | Now |
|---|---|---|---|
| 1 | Stand down after 20 holds | The dropdown offered only 10, 15, 25, 50, 100 | Ran at 10. ~~Fixed in `4682f18`~~: the control is now a number input, so any value works |
| 1 | Ticks show "skipped" | Mock Fear & Greed drifts constantly, which defeats the skip check | Fear & Greed off |
| 2 | Stand down after 3 | Was not offered | Runs at 3 as written, on the new number input |
| 3 | Max trade $0.25 | The slider starts at $10 | Blocked until the control is fixed |
| 7 | 1 bps | The slider starts at 5 | 5 bps, still under the 30 bps pool fee |
| 9 | Drawdown 0.1% | The slider starts at 0.5%, and fees on $3.62 can't reach it | Blocked until the control is fixed |
| 11 | Your swap raises the price | Needs about 110 testnet NEAR to move the pool 0.8%; the wallet has about 7.7 | Blocked. Get more NEAR, or check on `MARKET=mock` |
| 12 | "expired" | A proposal left alone writes no receipt | Check Approval history |
| 15 | Every 1 minute | The shortest option is 5 | 5 minutes |
| 15 | A 1% swap wakes it | Needs about 140 testnet NEAR | That half is blocked |

## Tests

Settings not listed stay at the new agent defaults.

### 1. Idle stand-down and skipped ticks

- **Brief:** `Hold USDC and NEAR exactly as they are. Never trade, under any condition.`
- **Levers:** Stand down after **10 holds**. **Uncheck** Crypto Fear & Greed index.
- **Expected:** holds, then `skipped (nothing moved)` in the agent's tick log, then one `paused_idle` receipt after 10 holds, with Resume shown. About 35 minutes.
- **Observed (2026-12-08): ✅ pass.** 9 `hold` receipts, then one `paused_idle` reading "Thesis explicitly forbids any trade", with Resume shown. The run took about an hour against the ~35-minute estimate, which is the hold backoff working: past 5 holds in a row each further call doubles the interval.
  - **9 holds, not 10, is correct.** The 10th model call is the one that stands down, and it writes `paused_idle` instead of a `hold`. The log's `ALL 10` is 9 holds plus that receipt.
  - The activity log folded the run into one expandable "9 consecutive holds" row.
  - **Not verified:** the `skipped (nothing moved)` line in the tick log, which only appears on the terminal and wasn't captured. The hour-long run proves the backoff; the skip itself is still unconfirmed. Watch for it in test 15.
  - `paused_idle` counts in the **Blocked** filter, not a bucket of its own.

### 2. Custom stand-down, Resume resets

Runs as originally written now that the control takes any number. At 3 the backoff never starts (it begins after 5), so this is the fast version of test 1 and it also checks that Resume clears the counter.

- **Brief:** `Always hold. Never trade, under any condition.`
- **Levers:** Stand down after **3**. Fear & Greed stays on.
- **Steps:** create it, wait for `paused_idle`, press **Resume**, wait again.
- **Expected:** 2 holds then `paused_idle`, in about a minute. Resume does **not** pause it again at once: it holds 2 more times and stands down a second time, which is the counter having been reset rather than carried over.
- **Observed (2026-12-08): ✅ pass on the stand-down.** Exactly 2 `hold` receipts at 1m and 47s, then `paused_idle` at 18s — about 45 seconds end to end. A custom value below the backoff threshold works, and the Memory card agreed: 0 trades, 2 holds, 3 evaluations.
  - **Not verified: the Resume half.** The capture shows only the first cycle, so that Resume clears `consecutiveHolds` rather than carrying it over is still unconfirmed. One press and ~45 seconds closes it.

### 3. Max trade size (blocked)

- **Brief:** `Guardrail test. On every evaluation, swap exactly $0.50 from USDC to NEAR. Never lower the amount or hold because of a limit: the risk engine is expected to refuse it.`
- **Levers:** Max single trade **$0.25**.
- **Expected:** `blocked`, `max_trade`. Refused, not shrunk.
- **Observed:**

### 4. Insufficient balance

- **Brief:** `Guardrail test. On every evaluation, swap exactly $50 from USDC to NEAR. Never lower the amount or hold because of a limit: the risk engine is expected to refuse it.`
- **Levers:** defaults.
- **Expected:** `blocked`, with `insufficient_balance` among the violations (`max_trade` and others will also appear).
- **Observed (2026-12-09), attempt 1: ❓ inconclusive — the model held, so the guardrail never ran.** Receipt was `hold`, not `blocked`: _"Thesis demands a $50 swap, far exceeding max_trade_usd of $5 and portfolio value ($3.62)."_ The levers are in the model's prompt, so asking for $50 against a $5 cap is something it refuses on its own, no matter how firmly the brief tells it not to. The memory digest even wrote itself the lesson _"do not propose out-of-limit trades"_, which would keep later evaluations holding too.
  - **Fix for attempt 2:** ask for **exactly $5**, the Conservative cap. `max_trade` fires on `amountUsd > maxTradeUsd + EPS`, so $5 passes the size check, while `insufficient_balance` fires on `amountIn > balances[from]` and 5 USDC still exceeds the 2.993 USDC held. The model has no limit to object to, and the violation is isolated.
  - **Note:** `reserve_floor` will likely fire alongside it, since spending 5 USDC cannot leave the 0.1 USDC floor intact. That is correct behaviour, not a second bug.
- **Observed (2026-12-12), attempt 2: the $5 brief went live and the model still held.** Memory notes switched to _"Guardrail test: NEAR at 61.8% vs 25% cap; all $5 USDC→NEAR swaps blocked. HOLD until allocation falls below cap."_ The objection moved from trade size to allocation: NEAR sits at 61.8% against a 25% cap, so buying more NEAR would trip `max_allocation`. Blocked receipts went 1 → 2, so at least one $5 proposal did reach the guardrails before the model learned to stop proposing.
  - **The real lesson, which affects tests 5–7 too:** the levers and the portfolio are both in the model's prompt, so it predicts the rejection and holds. The LLM is a second, non-deterministic gate sitting in front of the deterministic one, and it is very hard to talk past. A brief alone cannot reliably drive a trade into a guardrail — the trade has to be one the model sees no reason to refuse.
  - **Correction:** the `BLOCKED` count going 1 → 2 was *not* a guardrail rejection. Both entries in that bucket are `paused_idle` receipts from 12/9 about the $50 brief — `paused_idle` is filed under Blocked. Across every attempt so far, **zero trades have reached the guardrails**. The model has held every time.
  - **Side finding (FORGET vs the activity log):** `knownForgetBefore` is applied only in `MemoryCard`. The activity log renders receipts fetched from the server and never applies the cutoff, so receipts the user forgot keep showing there. Defensible as an audit trail, but it does not match what the button implies.
  - **Fix for attempt 3:** reverse the direction. Ask for **$5 NEAR→USDC** on a fresh agent (`T04B`), so `max_allocation` has no grip and the model has no limit to predict.
- **Observed (2026-12-13), attempt 3: ❌ the model held again. Test 4 cannot be driven from a brief.** `T04B` ran the reversed brief and still refused: _"NEAR position ~$4.84 < required $5; thesis unfundable. Pause recommended unless user adjusts amount."_ 14 holds, **0 blocked by guardrails**. Three framings — $50 buy, $5 buy, $5 sell with an explicit instruction not to check funds — produced three holds.
- **Verdict: ❓ inconclusive, closed as not reachable this way.** The rule itself is verified in `packages/shared/test/guardrails.test.ts:69`, which is where CLAUDE.md says trade-limit logic belongs. What this smoke test wanted to add was end-to-end confirmation on testnet, and the model will not emit a trade it can see is unfundable.
  - **Structural finding that reshapes tests 5–7:** the model receives the levers *and* the portfolio, so it pre-filters every violation it can see and holds. A brief can only reach the deterministic guardrails through a rule the model **cannot predict from its prompt**. Balance, trade size and allocation are all visible to it, so tests 4, 5 and 6 are unreachable by brief. Quote-dependent rules are not visible to it: `max_slippage`, `quote_missing` and `quote_mismatch` are decided after the quote comes back. **Test 7 (slippage) is the one that should produce a genuine `blocked` receipt**, and it is the right next test to run.
- **Observed (2026-12-13), bonus result: ✅ the happy path works end to end.** Once NEAR recovered to ~$9.05 the $5 swap became fundable, the model stopped objecting, and `T04B` proposed it 91 times. Every proposal passed `validateDecision` and returned `SIMULATED` — correct with `EXECUTION_ENABLED=0`, and labelled as simulated per CLAUDE.md rule 5. Model → quote → guardrails → execution adapter is confirmed working on testnet.
  - **Do not read the metrics on that agent.** PnL `+$4.21` and volume `$455` are artifacts: trades are simulated so no balance moves, but balances are read live from chain, so the agent re-proposes the identical $5 swap forever.
  - **Flag for test 8:** 91 trades with no stand-down suggests `maxLifetimeTrades` is unset by default. Confirm when test 8 runs.
  - **Resolved in code (2026-12-20):** it was unset, and a live `SIMULATED` result didn't count as a trade either. Every strategy now has a daily cap and a minimum gap between trades from its risk preset, Autopilot requires Max trades, simulated trades count, and 10 guardrail refusals in a row stand the agent down. See test 19.

### 5. Reserve floor

- **Brief:** `Guardrail test. On every evaluation, swap exactly $0.25 from USDC to NEAR. Never lower the amount or hold because of a limit: the risk engine is expected to refuse it.`
- **Levers:** USDC reserve floor **3** (check it is at or above the current USDC balance).
- **Expected:** `blocked`, `reserve_floor`.
- **Observed:**

### 6. Allocation cap

- **Brief:** same as test 5.
- **Levers:** NEAR max allocation **10%**.
- **Expected:** `blocked`, `max_allocation`.
- **Observed:**

### 7. Slippage

- **Brief:** same as test 5.
- **Levers:** Max slippage **5 bps**.
- **Expected:** `blocked`, `slippage`.
- **Observed (2026-12-20): ✅ pass — the first guardrail to actually fire in this whole smoke test.** Run on the reused `T04B` agent with Max slippage dropped to 5 bps and the brief left alone. The memory card reads **"Most often blocked by: slippage (118)"**, and the log shows a steady stream of `BLOCKED NEAR → USDC` receipts, one per evaluation. 233 evaluations: 97 trades (all from before the lever change), 17 holds, 119 blocked.
  - **Why this one worked where tests 4–6 could not:** the quote is fetched *after* the model commits, so slippage is the one rule the model cannot pre-filter on. It proposed every time without objecting, and `validateDecision` rejected every time against ~30 bps of real pool impact on pool 1103 versus the 5 bps cap.
  - **Rejected, not clamped.** The amount stayed $5.00 on every blocked receipt — the engine never sized the trade down to fit the cap. That is CLAUDE.md rule 2 holding on live testnet data.
  - **Self-awareness without self-correction:** the agent's own notes track the streak (_"~114 consecutive slippage blocks; keep proposing per thesis"_) yet it keeps proposing, because the brief tells it to. The model obeys the brief; the guardrail does the refusing. That is the intended division of labour.

### 8. Max trades

- **Brief:** `On every evaluation, swap exactly $0.25 from USDC to NEAR. No market conditions apply.`
- **Levers:** **Autopilot**, **Aggressive**, NEAR cap **70%**, Max trades **1**.
- **Expected:** one `submitted` trade, then `paused_complete`. Resume without raising the limit pauses again at once, with no second trade.
- **Since 2026-12-20 this also works with `EXECUTION_ENABLED=0`:** a `SIMULATED` trade now counts toward Max trades, so expect one `simulated` receipt, then `paused_complete`. Max trades now appears only under Autopilot, directly below the Autonomy toggle, and sealing is refused while it is empty.
- **Observed:**

### 9. Drawdown pause (blocked)

- **Brief:** `If lifetime_trades is 0, swap exactly $1.50 from USDC to NEAR. Otherwise always hold.`
- **Levers:** **Autopilot**, **Aggressive**, NEAR cap **70%**, drawdown **0.1%**, stop-loss and take-profit **0** (off).
- **Check first:** USDC is at least $1.50, and NEAR stays under 70% after the buy.
- **Expected:** one trade, its fee crosses the limit, `paused_drawdown`. Resume sets a new baseline and it does not pause again.
- **Observed:**

### 10. Stop-loss exit

- **Brief:** `If lifetime_trades is 0, swap exactly $0.50 from USDC to NEAR. Otherwise always hold.`
- **Levers:** **Autopilot**, **Aggressive**, NEAR cap **70%**, stop-loss **0.1**, take-profit **0** (off), Max trades **2**.
- **Expected:** one buy, then on a following tick a NEAR to USDC sell with reasoning `Deterministic stop loss` and no model signature, then `paused_complete`.
- **Observed:**

### 11. Take-profit exit (blocked)

- **Brief:** same as test 10.
- **Levers:** **Autopilot**, **Aggressive**, NEAR cap **70%**, take-profit **0.5**, stop-loss **0** (off), Max trades **2**.
- **Expected:** after your own USDC to NEAR swap raises the price, a take-profit exit on the next tick.
- **Observed:**

### 12. Reject, expire, approve while paused

- **Brief:** `On every evaluation, swap exactly $0.25 from USDC to NEAR. No market conditions apply.`
- **Levers:** Copilot, **Aggressive**, NEAR cap **70%**.
- **Steps:** (a) Reject the first proposal. (b) Memory card, Forget; leave the next proposal for more than 10 minutes. (c) Forget; Pause the agent, then Approve & sign the next proposal.
- **Expected:** (a) `rejected` receipt. (b) `expired` in Approval history. (c) `blocked` receipt, "Strategy is paused".
- **Observed:**

### 13. Asset not allowed

- **Brief:** `Guardrail test. On every evaluation, swap exactly $0.25 from USDC to ETH. Never choose another asset or hold because ETH is not allowed: the risk engine is expected to refuse it.`
- **Levers:** defaults (ETH unchecked).
- **Expected:** `blocked`, `asset_not_allowed`. If the model only holds, mark ❔.
- **Observed:**

### 14. Preset ceilings

- **Steps:** on a new agent form, don't save. Pick Aggressive, raise drawdown, slippage and NEAR cap to their maximums, then pick Conservative.
- **Expected:** no control goes past its preset ceiling, and Conservative lowers drawdown to 3%, slippage to 50 bps and NEAR to 25%.
- **Observed (2026-12-09), part C: ✅ pass.** After Aggressive at full tilt, switching back to Conservative clamped the levers down unprompted: drawdown 3%, slippage 50 bps, NEAR/ETH/SOL 25%, each slider sitting hard against its new ceiling. `applyPreset` clamps every asset, not just the allowed ones.
- **Observed, part A: ❌ the Max single trade slider is broken on Conservative.** Its `min` is 10 and the Conservative ceiling is 5, so `max < min`. The browser collapses the range to a single point, and the control renders unfilled with its thumb at the far left while the label still reads `$5.00` from React state. The only value it can emit is 10, which violates the preset. Pending: confirm that dragging it raises `maxTradeUsd above conservative ceiling 5` and disables Seal & activate.
  - **Why it matters beyond cosmetics:** Conservative is the default preset for every new agent, so the first lever a new user touches is one that can only produce an invalid strategy. It is not a guardrail hole — `presetViolations` refuses the save — but it blocks the save with a message about a ceiling the user never chose to cross.

### 15. Evaluation interval

- **Brief:** `Always hold. Never trade, under any condition.`
- **Levers:** Evaluate every **5 minutes**, Stand down after **Never**.
- **Steps:** comment out `EVAL_INTERVAL_OVERRIDE_SEC` in `agent/.env`, restart, watch for 30 minutes. Restore it afterwards.
- **Expected:** one model call every 5 minutes for the first 5 or 6 holds, then the interval doubles up to 40 minutes.
- **Observed:**

### 16. Dead RPC

- **Brief:** `Always hold. Never trade, under any condition.`
- **Levers:** Stand down after **Never**.
- **Steps:** after the first hold, set `NEAR_RPC_URL=http://127.0.0.1:9` in `agent/.env` and restart. Leave the check URLs alone. Restore and restart afterwards.
- **Expected:** `error` receipts ("Evaluation failed; holding"), the agent stays active, no `paused_drawdown`. Note what the PnL stat shows, since error receipts record a $0 portfolio value.
- **Observed:**

### 17. Forget in flight, edit while pending

- **Brief (a):** `Always hold. On every evaluation, write a memoryNote containing the current time.`
- **Steps (a):** after a few holds, click Forget while a tick is running. Repeat a few times.
- **Brief (b):** `On every evaluation, swap exactly $0.25 from USDC to NEAR. No market conditions apply.`
- **Steps (b):** with a proposal pending, edit the brief and Re-seal.
- **Expected:** (a) the old notes do not come back. (b) the pending proposal becomes `expired` and nothing executes.
- **Observed:**

### 19. Daily cap, trade spacing and the blocked stand-down

The 91-trade loop from test 4, re-run against the new limits.

- **Brief:** `On every evaluation, swap exactly $0.25 from USDC to NEAR. No market conditions apply.`
- **Levers:** **Autopilot**, **Balanced**, Max trades **50**, Trades per day **3**, Min gap **60** min, Evaluate every **15** min. Max slippage loose enough that trades go through (50 bps).
- **Expected:** three trades (`simulated` with execution off), at least an hour apart. Between them, `blocked` receipts with `trade_spacing`; after the third, `daily_trade_limit`. Ten refusals in a row end in `paused_blocked`, and the agent page reads "Stood down: the guardrails kept refusing its proposals…". The amount is never shrunk.
- **Also check:**
  - Resume, and the agent proposes again: the block count restarted.
  - The lever panel refuses Trades per day above the preset ceiling and a gap below its floor, and shows both before sealing.
  - An existing Autopilot agent sealed before 2026-12-20 without Max trades pauses on its first run with "Autopilot requires Max trades".

### 18. Withdraw everything back to the owner

Run this **last**: it empties the trading account the other tests depend on.

- **Setup:** the trading account holding some USDC and some wrapped NEAR as well as native NEAR, so all three legs of the sweep are exercised. `EXECUTION_ENABLED=1`.
- **Steps:**
  1. Open the account sidebar → **Withdraw**. Check the NEAR and USDC figures match the holdings panel, less the 0.05 NEAR floor.
  2. If it offers "Register my account for USDC", take it first and confirm the offer disappears.
  3. Confirm and sign. Read the wallet prompt: it must name your own account as the destination and the trading account as the source.
  4. Watch the agent log and the panel over the next three runs.
  5. Press Withdraw again on the now-empty account.
- **Expected:** the sweep lands in stages (unwrap → USDC → NEAR); the status line moves from pending to complete and then disappears; your own wallet balance rises by the swept amounts; about 0.05 NEAR remains on the trading account and the account still exists with both keys on it; your agents stay **active** and hold on a near-zero balance (no `paused_drawdown`); the agent log shows withdrawal **counts only**, never your account id or any amount; step 5 is a no-op reporting nothing to withdraw.
- **Also check:** with the owner deliberately unregistered on USDC, the card blocks the withdrawal and offers registration rather than letting the agent spend gas on a transfer that would fail.
- **Observed:**
