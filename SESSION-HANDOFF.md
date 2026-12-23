# Session handoff: testnet smoke test → first mainnet trade

_Written 2026-12-20. Read `SMOKE-TEST-TESTNET.md` for the per-test detail and `CLAUDE.md` for the repo rules._

## Where things stand

The agent has been running on **NEAR testnet** with `EXECUTION_ENABLED=0` for the whole smoke test.
**No trade has ever touched a chain.** Every "trade" so far came back `SIMULATED`.

### Confirmed working
- **The happy path, end to end on testnet:** model → quote → `validateDecision` → execution adapter. 91 proposals passed guardrails and returned `SIMULATED`, correctly labelled.
- **Slippage guardrail against live quote data (test 7, the headline result).** Cap at 5 bps against ~30 bps of real impact on Rhea pool 1103: 118 consecutive rejections, amount never clamped down. CLAUDE.md rule 2 holds.
- Stand-down on consecutive holds (tests 1, 2). Preset clamping when switching Aggressive → Conservative (test 14 part C).

### The finding that reshaped the plan
The model is given **both the levers and the portfolio** in its prompt, so it refuses to propose any violation it can foresee, and the deterministic guardrail never runs. Three separate briefs for test 4 — a $50 buy, a $5 buy, and a $5 sell with an explicit "checking funds is the risk engine's job, not yours" — all produced holds.

**Consequence:** a guardrail is only reachable from a brief if the model cannot predict it.
- **Unreachable by brief** (closed, covered by unit tests): balance, max trade, allocation, allowed assets — tests 4, 5, 6, 13.
- **Reachable:** quote-dependent rules (slippage ✅, quote freshness/mismatch) and rules that fire without consulting the model (stop-loss, take-profit, trade count, drawdown) — tests 8, 10, 12, 15, 16, 17.

### Known defects logged
- **Max single trade slider is broken on Conservative** (`LeverPanel.tsx`): `min={10}` against a ceiling of `5`, so the range is degenerate and the only value it can emit violates the preset. Conservative is the default for every new agent. Not a guardrail hole — `presetViolations` refuses the save — but the first lever a new user touches can only produce an invalid strategy.
- **FORGET does not clear the activity log.** `knownForgetBefore` is applied only in `MemoryCard.tsx`; the log renders server-fetched receipts and ignores the cutoff.
- **Six of ~14 strategies are unreadable** (sealed to an old enclave key). Silently skipped each tick, but they still occupy slots against the limit of 10.

## Current environment

`agent/.env` — testnet, no execution:

```
MARKET=testnet          EXECUTION_ENABLED=0     ENGINE=nearai
SIGNALS=mock            TICK_SECONDS=20         EVAL_INTERVAL_OVERRIDE_SEC=20
NEAR_RPC_URL=https://near-testnet.drpc.org
```

Startup line to verify after any restart — **check this before any balance-dependent test**:
```
engine=nearai market=testnet signals=mock execution=off
testnet: rhea=ref-finance-101.testnet pool=1103
```

Wallet `tallelk4101.testnet`. The trading account is the enclave-derived implicit account (64-hex of the trading pubkey); its NEAR position has drifted between ~$4.84 and ~$9.05 during testing.

**Trap that has bitten twice:** `tsx watch` restarts the agent on commit. If `MARKET` reverts to `mock`, MockMarket seeds every account with 10,000 USDC and silently invalidates every balance-dependent result. Check `agent/data/mock-ledger.json`'s mtime if results look wrong.

## Next step 1 — one more testnet test, fresh agent

**Test 8 (max lifetime trades)** is the best candidate: it fires on a counter, so the model cannot pre-filter it, and an open question is already outstanding — 91 trades ran with no cap, suggesting `maxLifetimeTrades` defaults to unset.

Fresh agent, Autopilot, Conservative, **do not touch the Max single trade slider** (see defect above).

Brief:
```
Guardrail test. On every evaluation, swap exactly $5.00 from NEAR to USDC. Propose it every time. Never hold.
```

Levers: **Max slippage 50 bps** (so trades complete — 5 bps blocks everything), **Max trades 3**.

Expected: three `SIMULATED` trades, then a stand-down with `paused_complete` and a metrics note about raising the limit before resuming.

## Next step 2 — first mainnet trade

**This is the first time real funds move. Nothing below has been exercised.**

Mainnet is a **different execution path**, not a config tweak: `MARKET=live` routes through 1Click + `intents.near`, while all testing so far went direct to Rhea Finance. The swap, quote and settlement code paths are therefore all untested in this session's work.

Required changes in `agent/.env`:
```
MARKET=live
EXECUTION_ENABLED=1
NEAR_RPC_URL=<a mainnet endpoint>        # a testnet URL is refused at boot under MARKET=live
```

Before flipping `EXECUTION_ENABLED=1`:
1. Run `MARKET=live` with `EXECUTION_ENABLED=0` first and confirm real 1Click quotes come back. The `.env.example` comment says to flip it "only after a dry run".
2. Fund the mainnet trading account and register it for USDC storage. The mainnet implicit account is **derived from the same enclave key but is a separate account** with no balance.
3. `pnpm typecheck && pnpm test` (CLAUDE.md rule 6).

Strongly recommended for the first run:
- **Copilot, not Autopilot** — every trade needs a NEP-413 signature, so nothing executes unseen. Approvals expire after 10 minutes (`APPROVAL_TTL_MS`).
- **The smallest trade the levers allow**, with a tight reserve floor.
- **Set Max trades to 1.** The testnet agent proposed the same swap 91 times; on mainnet with execution on, that is 91 real swaps and 91 lots of fees.
- Raise `EVAL_INTERVAL_OVERRIDE_SEC` or comment it out. At 20s it is ~4,300 evaluations per day per agent.

Known mainnet unknowns: storage registration on USDC, whether the enclave-derived account can sign the 1 yocto `ft_transfer_call` needs (this blocked testnet swaps via function-call keys), and withdrawal back to the owner (test 18, never run).
