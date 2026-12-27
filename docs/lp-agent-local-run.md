# LP agent: local run on Orca SOL/USDC

How to run the LP Manager from your own machine. It goes in three steps: a mock run, a mainnet dry run, then a live run with at most $50. The experiment log is at the end.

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

## 2. Mainnet dry run (real pool, nothing sent)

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

## 3. Live run (each step only after a go-ahead)

1. **Back up `agent/data/dev-root.key`.** The LP wallet is derived from it. Lose the file and you lose the funds.
2. **Fund the LP wallet** from your own wallet: at most $50 in SOL and USDC together, plus about 0.02 SOL for fees and rent. The agent keeps a 0.015 SOL reserve and sizes the position from what is left.
3. Set `EXECUTION_ENABLED=1` and remove `LP_SIMULATE_AS`. Restart the agent.
4. The agent opens only while the 24 h fees/LVR is at or above the enter threshold, and it can sit out for days. Each action's signature links to the Solana explorer from the activity log.
5. Open Orca's UI with that wallet's address and compare its fee estimate with the position card's.

## 4. Exit and reconcile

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

## Experiment log

| Date | Step | What happened | Signatures | Fees | Costs | Against holding |
|---|---|---|---|---|---|---|
| | | | | | | |
