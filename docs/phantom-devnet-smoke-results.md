# Phantom devnet smoke test — run of 2026-12-23/24

Wallet `2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4`, vault PDA
`5NEiyMiRvb9iKgegEfYvvhSrVKWDP5j1da1tvP8snTcL`, program
`6quxXmGYgUsDYEPPa9rAARPyFXb8bDgRL2ifiFaWuNDQ`. Agent: `ENGINE=mock`, `MOCK_LLM=swap`,
`MARKET=solana`, `EXECUTION_ENABLED=0`, Helius devnet RPC.

## Step results

| # | Step | Result |
|---|------|--------|
| 1 | Wallet picker lists Phantom | pass |
| 2 | Sign in | pass |
| 3 | Create vault | pass — `3Xfdr56uHqhqvzYdmSFWA5jCEAv5YXEBA5zqN6VRBHzo9DtYJWvFBns4Y4xyNT2vZhjKDwVtGH7cXwmpryUbgfYH` |
| 4 | Deposit | pass — 0.02 then 0.6 SOL, wrapped into the vault's WSOL ATA `5ekkXwEijgsxbC135u2UPRE9NWDeQZj64XjE3V6XAgKk` |
| 5 | Set delegate | pass — delegate matches the key derived from the enclave root |
| 6 | Agent tick | pass as HOLD — `1 evaluated, 1 receipts`; 13 HOLDs in the activity log, 0 trades/blocked/failed. The `simulated` execution leg is **not** exercised: nothing reached the executor |
| 7 | Withdraw | pass (run early, out of order) — 0.2 SOL back, `4kzkcK1sygeVev6WtmM7f8b7fdVRY2NDj49w7XC8maSgmbv4abhmz9Wrb4nu6pM5cfTtufVXZSajLQK8L6o2g8wg` |
| 8 | Revoke delegate | pass — `delegate` back to `null`, cost 0.00008 (fee only) |

Step 5 detail: on-chain delegate `7UkzM2tYg2h4B8UhNpdWsDjhshoptSzVcxZdwE8vdgbL` equals
`solanaDelegateFor()` derived from `agent/data/dev-root.key`. Caps: USDC `max_in` 50 USDC,
WSOL `max_in` 0.25 SOL, `max_trades_per_day` 10. Delegate funded with exactly 0.01 SOL.

Step 7 detail: withdraw succeeded **with no delegate set**, confirming the owner path does not
depend on step 5. Partial (0.2 of 0.62) withdrawal works; the old NEAR "sweep all" rule does not
apply to the Solana vault, whose `withdraw` takes an amount.

Step 8 detail: `revoke_delegate` clears only `delegate`; `caps` and `max_trades_per_day` stay in
the account. Inert, because `begin_swap` requires `delegate == Some(..)` and `set_delegate`
overwrites `caps` wholesale and rejects an empty list. Cosmetic only, but the UI can show caps on a
vault that has no delegate.

**The 0.01 SOL fee top-up is not returned by revoke.** It stays at the delegate key
`7UkzM2tYg2h4B8UhNpdWsDjhshoptSzVcxZdwE8vdgbL`, spendable only by the enclave. The key is
*deterministic* (enclave root + account id), so it is reused on re-delegation rather than
abandoned — but `setDelegateIxs` (`packages/shared/src/vault.ts:255`) tops up
**unconditionally, with no balance check**, so every re-delegate adds another 0.01 SOL to a key that
may already hold fees. Confirmed 2026-12-24: after revoke the key still held exactly 0.01 SOL.

## Findings

1. **The handoff's step order cannot work as written.** Step 5 needs the enclave's delegate pubkey,
   published at `agent/src/loop.ts:770`, which sits inside the `byAccount` loop built from *opened
   strategies*. A new account with a vault but no strategy is never visited, so the UI shows
   "Waiting for the agent's delegate key" forever. **A strategy must be created before step 5.**
   Add it to the handoff, or move the delegate statement out of the strategy loop.

2. **`MOCK_LLM=swap` cannot produce a swap against a SOL-only vault.** `agent/src/llm/model.ts:82`
   requires `USDC - reserveFloorUsdc >= 10` *and* a target asset whose balance is exactly 0. A
   SOL-only vault fails both: 0 USDC, and SOL is non-zero so it is skipped (ETH/NEAR are not devnet
   assets). The handoff's claim that "a SOL-only vault exercises the whole path" is wrong for the
   trade leg. A simulated swap needs the mirror image: **USDC in the vault and zero SOL.**

3. **`conservative` (the form default) caps max trade at $5**, so any mock trade is rejected by
   `max_trade`. The preset ceiling clamps `maxTradeUsd`, so the preset must be changed first. This
   is the e2e item already noted in ROADMAP, and it bites on the default path.

4. **`pnpm dev` uses `pnpm --parallel`, so a Next.js restart on an `.env.local` change kills the
   agent**, which can survive as an orphan still holding :8080 while all log output stops — an app
   that answers 200 with an agent that is silently unobservable. Worth splitting the two dev
   processes or giving the agent its own log file.

5. **The UI attaches a priority fee**: create-vault cost 80,000 lamports, not the 5,000 base. The
   handoff's cost estimates do not account for it. Harmless on devnet.

6. **A HOLD-only run auto-pauses after 15 ticks.** `pauseAfterConsecutiveHolds` defaults to 15 and a
   SOL-only vault can only ever hold, so a smoke test that leaves the agent running stands the
   strategy down in about five minutes. Correct behaviour, but it must be un-paused before a
   second pass.

7. **The delegate fee top-up is unconditional.** `setDelegateIxs` always sends
   `DELEGATE_FEE_TOPUP_LAMPORTS`, so re-delegating pays 0.01 SOL again even when the (deterministic,
   reused) delegate key already has fees. Top up only below a floor, and consider sweeping the
   remainder back on revoke, since only the enclave can spend it.

8. **`NEXT_PUBLIC_SOLANA_RPC_URL` is an easy footgun.** A keyed Helius URL placed there is bundled
   into the browser bundle. The comment in `app/.env.local` now says so explicitly. A server-side
   proxy route would let the browser use a private RPC without shipping the key.

## Found in the USDC second pass (2026-12-24)

9. **Deposits and withdrawals count as drawdown, and pause the agent.** `dayStartValueUsd` is the
   portfolio value at the day's first tick, and `drawdownPct` compares the current value against it
   with no adjustment for money the user moved in or out (`packages/shared/src/guardrails.ts:90`).
   Emptying a 0.42 SOL vault (~$24.78) and depositing 15 USDC instead showed as a **-39% drawdown**
   and stood the agent down with `PnL -$9.75`, having made zero trades. A user who tops up or
   withdraws will have their agent paused by a loss it never took. Track deposits and withdrawals
   and adjust the baseline by the net flow, the way the withdraw pass already recomputes from chain.
   Resuming is not broken — `agent/src/loop.ts:480` re-baselines after a drawdown pause — but the
   user must notice and click.

10. **Reaching a swap through the UI needs more setup than the handoff implies**: a vault with USDC
    and no SOL, a preset above `conservative`, `autonomy: autopilot` (copilot only files an
    approval), and a strategy that is neither idle-paused nor drawdown-paused. Several of these
    only show up after the fact.

11. **`MOCK_LLM=swap` can never produce an executable swap on devnet — it is blocked by
    `max_allocation` by construction.** The mock trades `min(100, USDC - reserveFloorUsdc)` and only
    fires when that is >= 10, and it only targets an asset whose balance is 0, which forces a
    USDC-only vault. The post-trade share of the target is then `(USDC - 0.1) / USDC`, i.e. ~99% for
    any amount that fires, while `maxAllocationPct` for a non-USDC asset is capped by the **preset
    ceiling** (conservative 25, balanced 40, aggressive 70, `packages/shared/src/levers.ts:89`).
    99% > 70%, so the guardrail rejects every mock swap whatever the levers say. Confirmed live on
    2026-12-24: the mock proposed `USDC -> SOL` on each tick and `max_allocation` blocked all of them
    (`0 trades, 3 blocked`). The guardrail is correct — it rejects rather than clamping, per
    `CLAUDE.md` rule 2. The mock is what cannot be satisfied.

    Escapes: use `ENGINE=nearai`, which is told `max_allocation_pct` and should size to fit; or hold
    at least ~$150-300 USDC, since the mock's $100 cap then falls under the ceiling. For a
    deterministic mock trade, the mock itself needs to size to the allocation limit.

12. **The NEAR AI confidential (E2EE) path refused every request on 2026-12-24; cause unconfirmed.**
    Every E2EE request returned
    `429 The service is temporarily overloaded` after ~7s, 4 times out of 4, while plain
    `POST /v1/chat/completions` to the *same* model (`z-ai/glm-5.3-flash`) returned 200 on each try.
    So the key, the model and the account are fine; the confidential path specifically fails.
    **What this does not establish:** NEAR AI's own status page (`https://status.near.ai/status-data.json`)
    reported `Cloud API`, `Private Inference Models` and `Attestation` all **operational** at the time,
    and no incident was found. The 429 carries `type: "service_overloaded"` with **no rate-limit
    headers** (no `retry-after`, no `x-ratelimit-*`), which argues against our own quota but rests on
    the provider's own classification. A cross-model comparison was attempted and was inconclusive:
    other models failed with `Connection error` rather than 429, apparently having no TEE endpoint,
    and the models API exposes no flag for which models support confidential inference. So the
    remaining candidates are TEE-pool saturation not reflected on the status page, a per-key
    confidential quota reported as overload, or an SDK/endpoint mismatch in `@nearai/inference-sdk`
    0.4.0.

    **Re-tested with the agent paused** (so none of its 20s ticks contributed load): E2EE failed
    3/3 with 429 in 6.6-7.0s, and a plaintext call through the same client and key succeeded in
    3.4s immediately after. **Self-inflicted rate limiting is ruled out**; the cause is upstream.
    NEAR AI support can trace request id `01a2a5c5-f0c0-76d1-b2cf-824caf76ca4d`.

    Two side observations: a probe with **no per-call timeout hung for over 7 minutes** rather than
    returning 429 — the SDK has no client-level timeout, which is why `nearai.ts` sets one on every
    `create()`; and a plaintext reply with `max_tokens: 16` came back `null`, the reasoning-token
    trap that `NEARAI_REASONING_EFFORT=low` and `NEARAI_MAX_TOKENS=1500` exist to avoid.
    In the UI this shows as bare `ERROR` rows in the activity log with no message, which is the
    second problem: **an inference failure should say why.** The SDK is deliberately `maxRetries: 0`
    ("a retry is a second, different decision"), so each tick fails fast and the agent keeps
    retrying at the tick interval.

    Probe it before blaming the agent:

    ```sh
    cd agent && set -a && . ./.env && set +a
    curl -s -m 30 https://cloud-api.near.ai/v1/chat/completions \
      -H "Authorization: Bearer $NEARAI_API_KEY" -H 'content-type: application/json' \
      -d '{"model":"z-ai/glm-5.3-flash","max_tokens":16,"messages":[{"role":"user","content":"say ok"}]}' \
      -w ' http %{http_code}\n'
    ```

    If plaintext answers 200 and the agent still errors, it is the E2EE path.

## Not yet tested

- The `simulated` execution leg (needs a swap decision; see finding 2) and step 8 (revoke).
- Solflare.
- USDC: no devnet USDC was used, so the USDC cap and the token leg are unexercised.

### 2026-12-23 follow-up: the 429 is model-scoped, and E2EE works on another model

A **new NEAR AI API key** still returned `429 service_overloaded` on the E2EE path for
`z-ai/glm-5.3-flash` (request id `01a2a5d8-6eaf-735b-98e0-76ef4c079e5c`, 6858ms), while a
plaintext call on the same new key succeeded in 5444ms. So the overload is **not** key-scoped
and not account-scoped.

Probing E2EE across four models isolated it to the model's TEE pool:

| model | E2EE result |
| --- | --- |
| `z-ai/glm-5.3-flash` | 429 overloaded |
| `z-ai/glm-5.3` | Connection error (no TEE endpoint) |
| `deepseek-ai/DeepSeek-V4.1-Flash-1214` | Connection error (no TEE endpoint) |
| `moonshotai/kimi-k3.1-pro` | Connection error (no TEE endpoint) |
| **`Qwen/Qwen3.8-27B`** | **OK, attestation verified** |

`/v1/models` exposes no TEE or confidential flag, so which models have a confidential endpoint
can only be found by trying them.

Re-running the agent's exact request shape over E2EE on `Qwen/Qwen3.8-27B` -- strict
`json_schema` from `DECISION_JSON_SCHEMA`, `temperature: 0`, `max_tokens: 1500`,
`reasoning_effort: "low"` -- returned a valid decision in **19342ms**:

```json
{"action":"SWAP","fromAsset":"USDC","toAsset":"SOL","amountUsd":5,"confidence":0.7, ...}
```

Two things follow:

1. **The `max_allocation` deadlock is escapable on the real engine.** The model sized the trade
   at the `max_trade` ceiling of $5, which puts SOL at 5/15 = 33% of the vault, under the 70%
   preset cap. The mock's fixed `min(100, USDC - floor)` could never do this on a small balance.
2. **19s is close to the tick interval.** `REQUEST_TIMEOUT_MS` is 60s so the call itself is safe,
   but with `TICK_SECONDS=20` a decision can still be in flight when the next tick is due. Raise
   `TICK_SECONDS` to 60 for the swap run.

### Finding 13: mock sentiment is presented as real market data (CLAUDE.md rule 4)

`SIGNALS` defaults to `mock` in `agent/src/config.ts` (`oneOf(env, "SIGNALS", ["mock", "live"], "mock")`),
and `MockSignals` generates a sine wave, `index = round(50 + 35 * sin(now / 600_000))`, a ~63 minute
period sweeping 15-85.

During this run the UI showed "Fear & Greed index is 79 (Extreme Greed)", then 76, then 72, with the
agent's own memory digest recording lessons such as "Sentiment 72 (Greed), down 9 from 81 over ~50 min.
Still far from fear. Continuing to wait." **The real index at that moment was 13 (Extreme Fear)**
(`https://api.alternative.me/fng/`). The descending 79 -> 76 -> 72 was the sine wave, not the market.

Nothing in the Activity log or the Memory digest marks these as generated. Rule 4 requires a
`PreviewNote` on any UI backed by mock or sample data until it is live. Two consequences:

1. A reader cannot tell a generated reading from a market one, and the agent's self-written lessons
   bake the fiction in ("down 9 from 81 over ~50 min" reads as market history).
2. It cost real debugging time here: the live index and the displayed index disagreed by 59 points.

Fix: show a `PreviewNote` wherever signal readings are surfaced while `SIGNALS=mock`, and consider
labelling the readings themselves in the prompt so the model does not write memory lessons that
present generated numbers as observed history.

### Note: unchecking a signal does not relax a thesis that depends on it

With the thesis "buy SOL on fearful sentiment", unchecking **Crypto Fear & Greed** in the strategy's
signals does not make the condition moot -- it removes the only evidence that could satisfy it, so the
agent holds indefinitely. `loop.ts:530` gathers exactly `levers.signals`, so an unchecked source is
simply absent from the prompt. Worth a UI warning when a thesis references a signal the strategy does
not subscribe to.

### Finding 14 (superseded): the allocation deadlock is a mock-engine limitation, not arithmetic

An earlier draft of this finding claimed that on a small vault a swap was *arithmetically* impossible,
because a trade at the `maxTradeUsd` ceiling needs `portfolio >= maxTradeUsd / (maxAllocationPct/100)`.
**That is wrong**, and the live run disproved it. The real engine does not size to the ceiling: given
`max_allocation_pct` in the prompt, it sizes the trade to fit under it. From the winning receipt:

> "Buying a small $3.50 position (~23% of portfolio) to stay under the 25% SOL allocation cap."

$3.50 / $15 = 23.3%, under the 25% lever, so the guardrail passed. The `$20 minimum portfolio` rule
only applies to an engine that always proposes `maxTradeUsd` -- which is exactly what `MockModel` does
(`min(100, USDC - reserveFloor)`, `model.ts:82`). So the original analysis stands: **the deadlock is a
property of the mock, and the real engine escapes it.**

The product gap is narrower than claimed, but real: `MockModel` cannot open a position in a small
vault under any preset, so a mock-engine dev run can never reach the executor. Worth making the mock
size to the allocation cap the way the real engine does, so the two engines exercise the same path.

## Executor leg proven: 2026-12-23 18:40:46

`TRADES 1` -- `SIMULATED $3.50 USDC -> SOL`. The last unproven leg of the smoke test.

What the receipt establishes, end to end:

| leg | evidence |
| --- | --- |
| confidential inference | `Model Qwen/Qwen3.8-27B`, prompt encrypted to `89154a43a4768474...`, `receipt verified (provider_tee, UpToDate)` |
| attestation | enclave measurement `291e0ec173ce00f6d2bb7fc604f1a912...`, quote hash `5b47cd63efe5c9f30784e55726a9df72...` |
| signals -> decision | `Signals: fearGreed index=41, change1d=-1.00e+1, classification=Fear`, matching the thesis trigger |
| guardrails | passed on merit; `BLOCKED` stayed at 9, and the model sized to 23% against a 25% cap |
| executor | `No swap venue on devnet: priced at the oracle, not sent.` -- correct behaviour with `EXECUTION_ENABLED=0` |

Getting here required, in order: a model whose TEE pool was not overloaded (`Qwen/Qwen3.8-27B`), a
restart so `agent/.env` was re-read, the **Crypto Fear & Greed** signal left *enabled* (unchecking it
made the thesis unsatisfiable rather than moot), and the mock sentiment wave to descend into Fear.
