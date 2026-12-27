# LP agent: local run on Orca and Meteora SOL/USDC

How to run the LP Manager from your own machine. It goes in four steps: a mock run, a paper run on live mainnet data, a mainnet dry run, then a live run with at most $50. The experiment log is at the end. What to watch while it runs, and when to step in: [lp-agent-brief.md](lp-agent-brief.md).

**Custody:** this is a dev-only mode. The agent derives a separate **LP wallet** for your account from `agent/data/dev-root.key` (`solanaLpWalletFor`, its own label, never the vault delegate). The wallet owns the Orca position, and only this machine can sign for it. The agent refuses `LP_VENUE=orca` unless `ATTESTATION=dev`, `CHAIN=solana` and `SOLANA_CLUSTER=mainnet-beta` are all set. The code caps the position at $50 (`LP_LOCAL_WALLET_CAP_USD`). A larger order is rejected, not shrunk.

**What is public:** the LP wallet, the position and every transaction are on chain. Only the strategy is sealed. The agent's receipts and snapshots are sealed to your browser, as for every agent.

## 1. Mock run (no chain)

In `agent/.env`:

```sh
ATTESTATION=dev
CHAIN=solana
MARKET=mock
LP_VENUE=mock
EVAL_INTERVAL_OVERRIDE_SEC=20   # optional: evaluate every 20 s instead of every 5 min
```

Run `pnpm dev`. In the app, open **Agents → LP Manager** and save a strategy. The mock wallet starts with 0.5 SOL and 30 USDC. The mock pool's price swings ±6% every 2 hours, and its fees/LVR cycles between 0.70 and 1.60 every 5 hours, so the gate opens and closes at different prices. These are real-time clocks, so a full cycle takes hours. What to expect:

- **Open:** an OPEN once fees/LVR reaches 1.3.
- **Hold:** holds while the price stays in range.
- **Recentre:** a REBALANCE once the price has been out of range longer than the wait.
- **Close:** a CLOSE once the ratio falls under 1.0. Its line reads "Closed the position and swapped $… back to the deposit's mix", and the wallet returns to about 0.49 SOL and 29.4 USDC.

The position card carries a sample-data note. Fees on the mock are a few cents: its pool is deep against a $50 position.

To exit, press **Exit position**. The next tick closes without the swap, and the agent then holds with `exit_done`.

## 2. Paper run on live Orca data (nothing sent)

Paper positions read the real pool and earn the real fees, but the position and the wallet are virtual (`agent/src/adapters/paperLp.ts`). Nothing is signed or sent. Devnet can't stand in: its Orca pools have no real volume or price.

- **Reads:** the pool, the swap quotes (so the fee and the impact are real) and the open rent from Orca on mainnet, through `LP_RPC_URL`. The default is the public `https://api.mainnet-beta.solana.com`. It is fine at a 5-minute interval but returns 429 after a few quotes in a row, which the reader retries with backoff. For anything faster, add your own line: `LP_RPC_URL=<your mainnet RPC>`.
- **Fees:** from the pool's own fee-growth counter. A position in range at both reads earns its liquidity × the growth. If the price crossed a bound between reads, it earns half (the receipt says how many intervals were approximate). If it was out of range at both reads, it earns nothing.
- **Pyth:** USD prices and the pool-price cross-check come from Pyth's sponsored push accounts over the same RPC: SOL/USD and JLP/USD, no key needed. Hermes is the fallback when `PYTH_API_KEY` is set, but the current key is not entitled to JLP/USD.
- **The wallet:** a fresh paper wallet gets `LP_PAPER_FUND_USD` (default 50), split 50/50 at the live price, plus 0.05 SOL. Each virtual transaction costs 0.00003 SOL.

**The tournament** runs several strategies side by side, each with its own paper wallet, on the same reads. It drives the agent's own `evaluateLp`, so every rule and limit runs as in the app:

```sh
cd agent && npx tsx --env-file-if-exists=.env scripts/lp-paper.ts --interval 300 --run <name>     # until Ctrl-C; --minutes N to stop
cd agent && npx tsx --env-file-if-exists=.env scripts/lp-paper.ts --report <name>
```

- It prints a table every tick and logs every receipt to `agent/data/lp-paper/<name>.jsonl`. Start it again with the same `--run` to carry on.
- The variants: the default; the default with `exitMix: "keep"`; always on at ±5% and at ±10%; a ±2σ range, gated; the 6 h gate; SOL/JLP (the forward test); and always on with a 15-minute wait, which the backtests say loses. `--only a,b` picks some.
- Expect the gated variants to sit out (fees/LVR has been under 1.3); the always-on ones exercise the machinery. **It is a smoke test and a forward log, not a verdict.**

**In the app:** add `LP_VENUE=paper` to `agent/.env` and restart `pnpm dev`. It works on any `SOLANA_CLUSTER`, because the paper venue reads mainnet through `LP_RPC_URL`. Save an LP strategy (gate 0 / 0 to see it open at once). The position card carries a note: "Paper position on live Orca data. Nothing is on chain." `EVAL_INTERVAL_OVERRIDE_SEC=20` makes every strategy read mainnet every 20 s: remove it, or set your own `LP_RPC_URL`.

## 3. Mainnet dry run (real pool, nothing sent)

Add your mainnet RPC line to `agent/.env` yourself:

```sh
SOLANA_RPC_URL=<your mainnet RPC>
```

Also set:

```sh
ATTESTATION=dev
CHAIN=solana
MARKET=mock                 # the swap path stays on the mock ledger; the LP venue is the only chain path
SOLANA_CLUSTER=mainnet-beta
LP_VENUE=orca
EXECUTION_ENABLED=0
# LP_SIMULATE_AS=<a mainnet address holding some SOL and USDC>   # optional, see below
```

With `EXECUTION_ENABLED=0`, every transaction is built, signed and passed to `simulateTransaction`, and never sent. Receipts read `simulated`.

The LP wallet is empty until you fund it, so a dry run with it alone ends at `unfunded`. To dry-run the whole open path first, set `LP_SIMULATE_AS` to a funded mainnet address. The agent then reads that address's balances and simulates as it, signing with noop signers and with the signature check off. The agent refuses `LP_SIMULATE_AS` while `EXECUTION_ENABLED=1`.

Check that:
- the open simulates cleanly, and its receipt shows the range, the value and the rent;
- unrefunded rent is 0 (a ±5% range on SOL/USDC needs no new tick arrays);
- the gate ratio matches what the position card shows;
- a close stops after its own simulation. The swap back to the deposit mix, or a rebalance's reopen, spends what the close would return, so the receipt says those steps were not simulated.

To see the wallet you will fund:

```sh
cd agent && npx tsx --env-file-if-exists=.env scripts/lp-wallet.ts <your Solana address>
```

This prints the LP wallet address, its balances and any position.

### Meteora DLMM (same dry run, another pool)

`LP_VENUE=orca` serves Meteora pools too: each pool goes to its own venue (`MainnetLpVenue`), and `adapters/meteora.ts` is the only file that imports the Meteora SDK (`@meteora-ag/dlmm` 2.0.1, pinned). To try it, pick **SOL/USDC Meteora DLMM 0.1%** in the strategy form (bin step 10, `BGm1tav5…`). Everything else in this section applies unchanged: Pyth check, gate, `EXECUTION_ENABLED`, `LP_SIMULATE_AS`.

What differs from Orca:
- **Width.** A position the agent opens holds at most 70 bins, which is what one transaction can create and fill. On bin step 10 that is ±3.46%, so set the range between ±2% and ±3.4%. The form refuses a wider one, and so does the guardrail (`lp_range_too_wide`).
- **Rent.** A DLMM position holds about 0.042 SOL of rent while it is open, refunded on close. The agent keeps it back on top of the 0.015 SOL fee reserve, so fund about 0.1 SOL rather than 0.05. Creating a new bin array costs 0.052 SOL that is never refunded, and a fresh pool can need two plus the bitmap extension (0.113 SOL). The agent pays it when it is at most the strategy's **Rent never refunded** share of the position (default 15%, up to 25%) and at most 0.12 SOL; otherwise `lp_unrefunded_rent` refuses the open. It sizes the position with that rent kept back, so on such a pool fund about 0.22 SOL. At $50 and SOL $60 two arrays are about 14% of the position: only a pool earning several percent of TVL a day pays that back.
- **Shape.** Liquidity is spread evenly across the bins (Spot), the closest to an Orca range. Curve and Bid-Ask come later.
- **Fees.** The gate counts the base fee only. The dynamic fee comes in bursts, mostly on high-bin-step pools (`docs/lp-meteora-strategies.md`).
- **Paper.** `LP_VENUE=paper` reads Orca pools only, so a Meteora strategy can't be paper traded yet.

Checked on mainnet on 2026-12-27, simulating as the SDK's own simulation wallet:
- The pool read $60.65 (Orca read about $60.6), with a 0.1% base fee and a 10% protocol cut.
- A ±3% range covered 60 bins, with 0 unrefunded rent.
- An all-SOL open simulated cleanly at 244k compute units, and a swap at 35k.
- On the 4 bp pair, 69 bins took 545k compute units in a 908-byte transaction, and 101 bins failed with `InvalidRealloc`. That is why the limit is 70 bins.
- **Close is untested on chain:** it needs a real position. Watch the first live close.

## 4. Live run (each step only after a go-ahead)

1. **Back up `agent/data/dev-root.key`.** The LP wallet is derived from it. Lose the file and you lose the funds.
2. **Fund the LP wallet** from your own wallet: at most $50 in SOL and USDC together, plus about 0.05 SOL for fees and rent. The agent keeps a 0.015 SOL reserve and sizes the position from what is left.
3. Set `EXECUTION_ENABLED=1` and remove `LP_SIMULATE_AS`. Restart the agent.
4. The agent opens only while the 24 h fees/LVR is at or above the enter threshold, and it can sit out for days. Each action's signature links to the Solana explorer from the activity log.
5. Open Orca's UI with that wallet's address and compare its fee estimate with the position card's.

## 5. Exit and reconcile

1. Press **Exit position** in the app. The next tick closes the position, and the funds stay in the LP wallet.
2. Sweep everything back to your address. Run it once with `EXECUTION_ENABLED=0` to simulate, then with `EXECUTION_ENABLED=1`:

   ```sh
   cd agent && npx tsx --env-file-if-exists=.env scripts/lp-wallet.ts <your Solana address> --sweep
   ```

   The sweep closes any position, sends every token to your address's token accounts, closes the LP wallet's token accounts (their rent goes back to you), and sends the remaining SOL less fees. The destination is always the owner the wallet belongs to. No other address can be named.
3. Reconcile: what came back against what you deposited, and against holding the deposit unchanged. Record it in the log below.

## Safety notes

- `EXECUTION_ENABLED=0` never sends: both the Orca venue and the sweep script check it themselves.
- A rebalance runs close → swap → open. If a step fails, the funds stay in the LP wallet and the next tick starts from what the chain shows.
- A transaction that was sent but not confirmed blocks new actions for up to 3 minutes, until its status is known.
- The agent stands down after 10 guardrail refusals or 3 failed transactions in a row. The agent pauses itself; look at the activity log, then resume from the agent page.
- The open transaction has only about 150 bytes of headroom. If Orca's SDK grows it, the open fails in simulation, not on chain.
- Opens and recentres are refused while the pool's price is more than 1% from Pyth's, or Pyth has no fresh price (`lp_oracle_divergence`). A close never is.

## Steps to mainnet

1. Paper tournament for at least 1–2 weeks, with the in-app paper agent beside it.
2. Mainnet dry run of real transactions (step 3). Every action must simulate cleanly, with 0 unrefunded rent.
3. Back up `agent/data/dev-root.key`. **Sohil's go-ahead.** Fund the LP wallet with at most $50 in SOL and USDC, plus about 0.05 SOL. Then `EXECUTION_ENABLED=1`.
4. Watch it in Orca's UI with [the brief](lp-agent-brief.md). Log every action below.
5. Exit and sweep. Reconcile against holding.

**Known follow-ups:**
- The open transaction's headroom (above).
- A swap back to the deposit mix that fails after its close isn't retried.
- Paper fees count half when the price crossed a bound between reads. Exact accrual needs `feeGrowthInside` from the two tick accounts.
- Pyth's Hermes key isn't entitled to JLP/USD: if the push accounts can't be read, SOL/JLP opens are refused until they can.
- Meteora: a close hasn't run on chain yet. Ranges are capped at 70 bins until the adapter creates wider positions over several transactions. Paper trading doesn't cover Meteora pools.

## Experiment log

| Date | Step | What happened | Signatures | Fees | Costs | Against holding |
|---|---|---|---|---|---|---|
| | | | | | | |
