# Leverage agent: local run on Jupiter Perps (SOL-PERP)

How to run the Leverage Trader from your own machine. It goes in four steps: a mock run, a mainnet dry run, funding from the app, then a live week with at most $100, starting with a scripted $10 trade on day 0. The experiment log is at the end.

The strategy and why it is the default are in the perp strategy research write-up, kept local (out of the repo: `findings/perp-strategy-research.md`). What Jupiter's API does, and what the agent checks before it signs, is in [jupiter-perps-spike.md](jupiter-perps-spike.md).

**Custody:** this is a dev-only mode.
- **Its own wallet.** The agent derives a separate **perp wallet** for your account from `agent/data/dev-root.key` (`solanaPerpWalletFor`, under its own label, never the LP wallet or the vault delegate). The wallet owns the Jupiter position, and only this machine can sign for it.
- **Refusals.** The agent refuses `PERP_VENUE=jupiter` unless `ATTESTATION=dev`, `CHAIN=solana` and `SOLANA_CLUSTER=mainnet-beta` are all set.
- **Limits in code.** Collateral is capped at $100 (`PERP_LOCAL_WALLET_CAP_USD`), leverage at 5x and risk at 10% a trade. A larger order is rejected, not shrunk.

**What is public:**
- **Public:** the perp wallet, its Jupiter position (side, size, collateral, entry and liquidation price) and every transaction. Funding it from your wallet links the two on chain.
- **Sealed:** the strategy, its limits, the receipts and the snapshots, sealed to your browser as for every agent.
- The app labels this "Sealed strategy, public position".

## How you connect

- **The agent trades from its own wallet, not yours.** You never connect your Jupiter account to it, and it never asks for your keys. You only fund it, from the app.
- **Jupiter's website can't show the agent's position.** It shows positions only for a wallet connected in your browser, and the agent's key isn't one. Watch it on the app's position card instead. Each transaction in the activity log links to the explorer. You can also look up the agent's address on Solscan.
- **Your RPC URL stays on this machine.** You paste it into `agent/.env` yourself. A keyed URL never goes in a `NEXT_PUBLIC_*` variable.
- **If Jupiter refuses your location, the agent stops.** Every later call refuses too, and the agent stands down. It never routes around it.

## 1. Mock run (no chain)

In `agent/.env`:

```sh
ATTESTATION=dev
CHAIN=solana
MARKET=mock
LP_VENUE=mock
PERP_VENUE=mock
EVAL_INTERVAL_OVERRIDE_SEC=20   # optional: evaluate every 20 s
```

Run `pnpm dev`. In the app, open **Agents → Leverage Trader** and save a strategy (the defaults are the researched ones: 2x, 5% risk a trade, a 25% loss limit). The mock wallet starts with $100 of USDC and 0.1 SOL. The mock candles follow a slow wave, so the 7, 14 and 30-day trends agree for long stretches. What to expect:

- **Signal:** the card shows the three trend readings, read on the 00:00 UTC bar and held all day, and BTC's 30-day reading, which vetoes a new short while it is up. The mock's BTC follows SOL's candles, so the veto never fires there; the tests cover it.
- **Open:** if the day's signal is long or short, the first evaluation opens. The size is set so that a stop-out loses 5% of the account, and the stop is attached in the same step.
- **Hold:** after that it holds. One open a day at most.
- **Close:** press **Exit position**. The next tick closes, and the funds go back to USDC in the mock wallet.
- **Sample data:** the card carries the sample-data note while the venue is the mock.

## 2. Mainnet dry run (real quotes, nothing sent)

Paste your RPC line into `agent/.env` yourself. It never goes anywhere else:

```sh
SOLANA_RPC_URL=<your mainnet RPC>
```

Then set:

```sh
ATTESTATION=dev
CHAIN=solana
SOLANA_CLUSTER=mainnet-beta
MARKET=mock                 # swaps stay on the mock ledger
LP_VENUE=mock               # keep the LP agent off the chain
PERP_VENUE=jupiter
EXECUTION_ENABLED=0
# PERP_SIMULATE_AS=<a mainnet address of yours holding some SOL and at least $65 of USDC>   # optional
```

`PERP_SIMULATE_AS` is a public address, never a key. With it, the dry run reads and simulates as that funded address, so real opens can be exercised before the perp wallet holds anything.
- **How much:** the agent sizes from at most $100 of it, so with $100 or more of USDC the simulated open is the one the funded perp wallet would make. Under about $62, a wide stop sizes the collateral under Jupiter's $10 minimum and the agent holds; at a 10% stop it needs about $43.
- **Without it:** the agent reads its own empty wallet and holds ("fund it with USDC to open"). It builds no transaction, so only the reads are exercised.
- **Only on a signal day:** a flat day builds nothing either way.

What happens on each evaluation:
- **Reads:** Jupiter's pool (price, borrow rates, fees), the wallet, and Binance's public hourly candles for SOL and, for the short filter, BTC. The candle requests are the same for everyone, so they carry nothing about you. If the BTC read fails, the agent opens no short until it works again.
- **Open:** Jupiter builds the transaction, with the stop in it. The agent decodes it and checks:
  - the shape (fee payer, programs, instructions);
  - the arguments (side, size, collateral, price bound, stop trigger);
  - the effects, by simulation (the wallet's USDC moves by the collateral and no more).
- **Not sent:** the transaction is signed and simulated, never sent. The receipt says "simulated".
- **Compare:** the receipt's liquidation price should match Jupiter's UI for the same inputs.
- **After the mock run:** the first evaluation on Jupiter writes a receipt saying the agent is now on Jupiter instead of the mock venue. The record of positions, today's opens and the loss limit's baseline start again, so nothing from the mock carries over. Setting or removing `PERP_SIMULATE_AS` starts them again the same way.

To see Jupiter's raw transactions without the agent: `cd agent && npx tsx scripts/jup-perps-spike.ts`. It is read-only.

## 3. The app on mainnet, for funding

In `app/.env.local`:

```sh
NEXT_PUBLIC_SOLANA_CLUSTER=mainnet-beta   # names the cluster only; no URL, no key
```

Restart the app, connect your wallet, and open **Agents → Leverage Trader**. The position card shows the agent's wallet address and a **Fund** button.
- **What Fund sends:** one transaction from your wallet, with 0.03 SOL for fees and rent plus the USDC you choose, up to $100. Fund once: the loss limit measures from the first balance of $10 or more, so a later top-up loosens it.
- **How much:** at 2x and 5% risk, the agent needs about $62 of USDC to open at any stop, and about $43 at a 10% stop. With less, Jupiter's $10 minimum collateral makes it hold. Lowering the strategy's leverage fixes that without raising the risk: at 1.2x, $30 opens at stops up to about 12%.
- **The reserve:** the agent keeps 0.02 SOL in reserve. An open with its stop locks about 0.007 SOL of account rent, which is expected back on close.
- Funding links your wallet to the agent's on chain.

## 4. Live run (each step only after Sohil's go-ahead)

1. **Back up `agent/data/dev-root.key`.** The perp wallet is derived from it. Lose the file and you lose the funds.
2. **Fund** the perp wallet from the app (step 3): at most $100 of USDC, plus 0.03 SOL.
3. Set `EXECUTION_ENABLED=1` and remove `PERP_SIMULATE_AS`. **Keep the agent stopped** until day 0 is done, so the two never act on the wallet at once.
4. **Day 0: one scripted trade at the minimum size.** A typical week has less than one entry, so this trade proves execution on day one:

   ```sh
   cd agent && npx tsx --env-file-if-exists=.env scripts/perp-wallet.ts <your address> --day0
   ```

   - It opens $10 of collateral (Jupiter's minimum) on the day's signal side (long if the signal is flat), with the strategy's stop. Add `long` or `short` after `--day0` to choose the side.
   - It trades at 2x unless you add `--leverage` with your strategy's value, for example `--day0 --leverage 1.2`. On a small wallet, $10 at 2x can risk more than 5% at a wide stop, and the limits refuse it.
   - Run it once first with `EXECUTION_ENABLED=0` in front of the command (a variable set there overrides `agent/.env`). It then quotes, checks and simulates the open from the funded wallet without sending.
   - It waits for the fill, reads the position back, then closes it.
   - It prints the quote (size, fees, liquidation price, borrow rate) and the round trip's change in USDC and SOL. Record those in the log.
   - It goes through the same checks and limits as the agent, and refuses to run if a position is already open.
5. **The week.** Start the agent. It runs on autopilot within its limits:
   - one open a day at most;
   - a stop on every position;
   - liquidation at least twice as far away as the stop;
   - no open while borrow is above 0.008%/h;
   - it closes and stands down if equity falls 25% under its first funded value.

## 5. Exit and reconcile

1. Press **Exit position** in the app. The next tick closes the position, and the funds stay in the perp wallet as USDC.
2. **Sweep** everything back to your address. Run it once with `EXECUTION_ENABLED=0` to simulate, then with `EXECUTION_ENABLED=1`:

   ```sh
   cd agent && npx tsx --env-file-if-exists=.env scripts/perp-wallet.ts <your address> --sweep
   ```

   It closes any open position, then sends all the USDC and the SOL (less the fee) to your address and nowhere else.
3. **Reconcile:**
   - fees, the swap, borrow and SOL spent against the research's cost model (fee 0.06% + 1 bp a side, 0.10% swap each way on a long, borrow at the live rate);
   - the week's P&L against the receipts.

   Record both in the log below.

## Safety notes

- **Guardrails are code.** `validatePerpAction` in `packages/shared/src/guardrails.ts` rejects an over-limit open and never shrinks it. A CLOSE is always allowed unless a transaction is still in flight.
- **Stops.** The stop rides in the same transaction as the open. A position found without a stop gets one, and is closed if it is still missing after 10 minutes. If the price is through the stop and the position is still open, the agent closes at market.
- **Verify before signing.** The agent signs nothing Jupiter built until the checks in step 2 pass. A validation error from Jupiter's API stops the action; it is never retried with a different request.
- **One switch.** `EXECUTION_ENABLED` covers every venue. Keep `LP_VENUE=mock` unless the LP run should be live too.
- **Location.** If Jupiter answers HTTP 451, or a 403 naming a region, the agent stands down and stays down.

## Experiment log

| Date (UTC) | Step | What happened | Fees + swap | Borrow | SOL spent / refunded | P&L | Notes |
|---|---|---|---|---|---|---|---|
| 2026-12-27 19:34 | Fund (test) | 5 USDC + 0.05 SOL from 2H89…aB4 to 2SHq…iYSR, one transaction (`fMCB5qCv…`) | — | — | 0.05 SOL in | — | A small test first. The dry run then refused day 0 correctly: $11.98 is over 1× the $6.83 equity (USDC plus SOL above the 0.02 reserve), and its $1.26 stop-out risk is over 5%. |
| 2026-12-27 20:00 | Fund (top-up) | +25 USDC, 0 SOL (`FfHP1r2v…`), wallet at 30 USDC + 0.05 SOL | — | — | — | — | The loss baseline wasn't set yet (equity was under $10), so the top-up counts as the first funding. |
| 2026-12-27 ~20:10 | Dry run | Long at 1.2x quoted at $11.98 on $9.98 collateral after fees, entry 60.92, stop 10.25% away, liquidation 10.32; checked, signed and simulated (335,754 CU) | — | — | — | — | All limits passed. |
| 2026-12-27 ~20:10 | Day 0 live | Open `5dkykjgt…` (slot 486725019), position read back as long $11.98 on $9.98, entry 60.91, liquidation 10.32, stop 54.67 resting on Jupiter; close `4YAsdzyD…` (slot 486725060, 41 slots later). Both finalized | −0.039925 USDC, 0.33% of size (model: about 0.31% for a long, swap both ways included) | ≈0 (held about 16 s) | −0.002809 at close, +0.001887 refunded when the keeper closed two request accounts; net −0.000922 | −$0.04 USDC, −0.00092 SOL | Jupiter accepted $9.98 of collateral after fees, so its $10 minimum applies before the open fee. 0.000886 SOL stays as rent in the wallet's Jupiter position account (`FRW1bYxX…`, 216 bytes), which stays open and is reused by later opens. Network fees were 0.000036 SOL. |
