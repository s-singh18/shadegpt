# LP agent: operator brief

_For Sohil, before and during the autopilot run. Written 2026-12-26 from the code on `private-defi-solana` and the LP strategy backtests (write-up kept local, out of the repo: `findings/lp-strategy-research.md`). How to run it: [lp-agent-local-run.md](lp-agent-local-run.md)._

## What the agent does

Every 5 minutes the agent reads the pool, its own position and its wallet from the chain. Its rules then choose one action: hold, open, recentre or close. The limits are checked in code before anything is signed, and an action over a limit is refused, never shrunk. The agent never decides on remembered state: it re-reads the chain at every check, so a recentre that fails halfway leaves the tokens in the wallet and the next check starts from there.

**It will:**
- touch only the pool the strategy names, and only an allow-listed one: SOL/USDC 0.04%, or SOL/JLP 0.04% as a forward test;
- open only while the pool's trailing 24 h fees run at least 1.3× the estimated arbitrage loss ("fees/LVR"), and close once that falls under 1.0;
- recentre only after the price has stayed out of range for 60 minutes;
- after a close because fees fell behind, swap the wallet back to the token mix your deposit would hold at today's price, so the result against holding stops drifting while it sits out.

**It won't:**
- hold a position worth more than **$50**, whatever the strategy says (`LP_LOCAL_WALLET_CAP_USD`);
- open or recentre more than **4 times a UTC day** (the default; you can lower it in the form);
- open a range narrower than **±2%**;
- open or recentre while the pool's price is more than **1% from Pyth's**, or while Pyth has no fresh price;
- swap with more than **50 bps** of price impact;
- spend SOL below the **0.015 SOL** it keeps for fees;
- spend rent that is never refunded (new tick or bin arrays) above **15% of the position** (the strategy can set 0–25%), or above **0.12 SOL** whatever the strategy says. The SOL to pay it is kept back like the fee reserve;
- act while an earlier transaction is still unconfirmed (up to 3 minutes);
- swap when **you** press Exit position: your exit closes the position and leaves the tokens where they are, ready for the sweep.

**The limits that refuse an action:** `lp_pool_not_allowed`, `lp_position_cap`, `lp_local_hard_cap`, `lp_range_too_narrow`, `lp_gate_closed`, `lp_recentre_wait`, `lp_daily_rebalance_limit`, `lp_slippage`, `lp_fee_reserve`, `lp_unrefunded_rent`, `lp_oracle_divergence`, `lp_pending_tx` and `lp_exit_mode`. A close is refused only for the wrong pool or a transaction still in flight. Its swap back to the deposit mix must also pass the impact and fee-reserve limits, and if the limits refuse only that swap, the close still goes ahead without it.

## The strategy, and what to expect

The agent provides SOL/USDC liquidity in a ±5% range only while the pool's fees have recently beaten what arbitrageurs take from liquidity providers. It steps out, back into your deposit's mix, when fees fall behind. That's the default the backtests kept. Nothing beat it with confidence, and it is **an engineering run with no evidence of an edge.**

- **Expect long idle stretches.** On the last 30 days of the backtest the default never opened: the 24 h fees/LVR peaked at 0.88, under the 1.3 it needs. The smoke run below read 0.86. Sitting out is the agent working, not a fault.
- **When it does provide, it earns little.** On live data a $50 position at ±5% earned about $0.002 in fees per half hour, roughly $0.10 a day, while its estimated arbitrage loss ran slightly higher (smoke run below). Either way it's cents.
- **The number that counts is the result against holding**, not fee APR. Passive LP on the major pairs mostly loses to arbitrage. The gate mainly avoids bad periods; it rarely finds good ones.

## Reading Orca's UI against the agent's card

Open Orca's portfolio for the **LP wallet's address** (the card's footer shows it, linked to the explorer). Orca's labels may change; what matters is what each number corresponds to.

| On Orca | On the agent's card | Notes |
|---|---|---|
| The position's price range | **Range** | Orca stores ranges on its tick spacing, so the bounds can differ from the card's in the last digit. |
| The current price | **Price** | The pool's own price, in USDC per SOL. |
| In or out of range | The **In range** / **Out of range** pill | Out of range earns nothing. The agent waits 60 minutes before recentring. |
| The position's value or balance | **In position** | The card values it at the pool price, uncollected fees included. |
| Uncollected or pending fees | Part of **Fees earned** | The card's figure adds the fees already collected on earlier closes. |
| Fee APR or yield | Nothing on the card | Ignore it. It counts fees and leaves out the arbitrage loss. |
| (Not shown) | **Est. arbitrage loss** | The loss to arbitrageurs while in range (volatility² / 8 on the position's liquidity). Fees above it are the edge. |
| (Not shown) | **Against holding** | Wallet plus position against holding your first balance untouched. **The number to watch.** |
| (Not shown) | **Pool vs Pyth** | The pool's price against Pyth's. Beyond ±1%, opens and recentres are refused. |

The **fees/LVR** pill is the pool-wide trailing ratio the gate reads, not this position's own result.

## When to step in

| Situation | What it means | Do |
|---|---|---|
| The card says paused: `paused_blocked` after 10 refusals with no successful action between them (holds don't reset the count), or `paused_failing` after 3 failed transactions in a row | The agent stood itself down. A refusal streak is usually a setting, an empty wallet, or Pyth unavailable. | Read the activity log's last refusal or failure. Fix the setting or the wallet, then press Resume. |
| Orca's position value differs from the card's by more than about 2%, or Orca shows a pool or position the agent didn't open | The agent's view of the wallet is wrong, or someone else is using it. | Press **Exit position**, then run the sweep (below). Investigate before resuming. |
| **Pool vs Pyth** is beyond ±1% | The pool's price may be stale or pushed around. The agent refuses to open or recentre. A position already open stays. | Nothing, if it passes. If it lasts, or the pool is the side that's off, press Exit position. |
| **Pool vs Pyth** says "no price" for long | Pyth's accounts are unreadable (often RPC rate limits). Opens are refused; 10 in a row pause the agent. | Set `LP_RPC_URL=<your mainnet RPC>` (or `SOLANA_RPC_URL` for the live venue) and restart. |
| The LP wallet's SOL falls toward 0.015 | The fee reserve. The agent won't swap or open below it. | Top up a little SOL, or exit. |
| The card's "checked … ago" is older than 3 intervals (15 minutes) | The agent process is down. The position stays as it is, earning or not. A quiet activity log alone is normal: a hold writes a line only when its reason changes. | Restart `pnpm dev`. To get out without the agent, run the sweep, which needs only the local key. |
| A transaction from the LP wallet you don't recognise | The key may be exposed. | Sweep at once. The key is derived from `agent/data/dev-root.key`. |
| Big market stress: SOL moves 10% in an hour, or USDC depegs | The agent only reacts at its next check, and only by its rules. | Consider Exit position. |
| More than 4 opens or rebalances in a UTC day | Should be impossible: the limit is code. | Exit, sweep, and report it. |

## Kill switch

1. Press **Exit position** in the app. The agent's next tick, about a minute later, closes the position without swapping.
2. Sweep everything back to your own address (the only destination it can send to). Run it with `EXECUTION_ENABLED=0` first to simulate, then with `EXECUTION_ENABLED=1`:

   ```sh
   cd agent && npx tsx --env-file-if-exists=.env scripts/lp-wallet.ts <your Solana address> --sweep
   ```

   It closes any position, sends every token and the SOL back, and closes the wallet's token accounts.
3. Confirm the LP wallet is empty on Orca and on a block explorer.

## What is public

The LP wallet, the position, and every transaction are public on chain. Only the strategy is sealed: the receipts and the card's figures are sealed to your browser.

## Steps to mainnet

1. **Paper first, for at least 1–2 weeks.** Run the tournament (`scripts/lp-paper.ts`) and the in-app paper agent (`LP_VENUE=paper`) side by side. Don't judge strategies on a few days: the backtests needed weeks to separate them.
2. **Mainnet dry run of real transactions:** `LP_VENUE=orca`, `EXECUTION_ENABLED=0`, `LP_SIMULATE_AS=<a funded address>`. Every action must simulate cleanly, with 0 unrefunded rent.
3. **Back up `agent/data/dev-root.key`.** Then, with your go-ahead, fund the LP wallet with at most $50 in SOL and USDC, plus about 0.05 SOL, and set `EXECUTION_ENABLED=1`.
4. Watch it in Orca's UI with this brief. Log every action in the runbook's experiment log.
5. Exit and sweep. Reconcile what came back against holding the deposit.

## Smoke run, 2026-12-26

A 30-minute paper run of the tournament (`--interval 60`, run `smoke-20261226`) on live mainnet reads, with SOL at about $59.6–59.7:

- **Every live read worked:** the Orca pool, swap and rent quotes over the public RPC, Pyth's push accounts (never missing; the pool stayed within 0.08% of Pyth, mean 0.01%), and GeckoTerminal's candles. No evaluation failed.
- **The gated variants sat out,** as the backtests predicted. Fees/LVR read 0.86 on 24 h and 0.70 on 6 h for SOL/USDC, and 0.73–1.17 for SOL/JLP, all under the 1.3 needed.
- **The three always-on variants opened on live prices and stayed in range.**

| Variant | Fees earned | Est. arbitrage loss | Costs | Against holding |
|---|---|---|---|---|
| Always on, ±5% | $0.0020 | $0.0023 | $0.0018 (one transaction) | −$0.0002 |
| Always on, ±10% | $0.0010 | $0.0012 | $0.0018 | −$0.0010 |

The fees are the real ones, from the pool's fee-growth counter. Their ratio to the estimated loss (0.86) matches the pool-wide gate reading, a check that the two measures agree. Half an hour says nothing about which strategy is better.

Two problems found and fixed during the run:
- the Orca SDK refused an open-rent quote for the placeholder address, so the open was refused as "Infinity SOL of rent" (fail-safe, but wrong);
- the public RPC returns 429 after a few quotes in a row. The paper reader now retries with backoff and caches rent quotes. For a long run, set `LP_RPC_URL=<your mainnet RPC>`.
