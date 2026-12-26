# Handoff: run the `shade_pool` test suite on devnet, keeping the SOL recoverable

_Written 2026-12-24. Nothing has run on devnet yet. **Update, 2026-12-24:** the persistent-fixtures change (§ The change) is in `tests/shade_pool.ts` and passed on localnet; it is committed in `1d777fb`. The program and MXE are deployed (see [handoff-shade-pool-devnet.md](handoff-shade-pool-devnet.md), Resume item 5)._

## Goal

Run `solana/pool/tests/shade_pool.ts` against Arcium's devnet cluster (offset 456), and confirm the nodes fetch the circuits from the `shade-pool-circuits-v1` release and accept their hashes.

The user's requirement: **most of the SOL a run uses must be recoverable.** That's why the suite now keeps its test users, mints and pools across runs (§ The change, done 2026-12-24).

## Rules (from the earlier handoffs; they still apply)

- **Ask before spending devnet SOL, and state the cost first.** Each run needs the user's yes.
- Sweep leftovers only to addresses the user names (§ Where SOL goes).
- The Helius key lives in `solana/pool/.env.devnet` as `HELIUS_DEVNET_RPC`. It's only the API key, not a URL. Build the URL in the shell and never echo it:
  ```sh
  set -a; . solana/pool/.env.devnet; set +a
  RPC="https://devnet.helius-rpc.com/?api-key=$HELIUS_DEVNET_RPC"
  ```
  Mask any output that might contain it: `| sed -E 's#api-key=[^ &"]*#api-key=***#g'`.
- The same file holds `PYTH_API_KEY`, which the suite needs on devnet to fetch a fresh Hermes update before each price refresh (since 2026-12-24). `set -a` exports it. Never print it; also mask `s#Bearer [A-Za-z0-9._-]+#Bearer ***#g`.
- Always pass `-u devnet` or `--url "$RPC"` to the Solana CLI, because its default is mainnet.
- Never print or copy `~/.config/solana/id.json`. Never deploy `solana/pool/keys/*.json`.
- Commit only when asked. Keep `ROADMAP.md` current. Run `pnpm typecheck` and `pnpm test` before calling it done.
- Stop only processes you started.

## Where things stand

| | |
|---|---|
| Program | `FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo` ([explorer](https://explorer.solana.com/address/FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo?cluster=devnet)). Its bytes match `target/devnet/shade_pool.so`, sha256 `6cbb8a56…` |
| MXE | `3mwHosgKHQGi6c8hwhtHrS9ZTvkRT9njvcjzycwzgW1d`, cluster offset 456, recovery set 4 |
| Deploy wallet | `4SQPGm4Kk5etc1a953LWTAEjzERKEzscnfGJHcNKDvPQ` (`~/.config/solana/id.json`). It held 0.512 SOL after the deploy. Check with `solana balance -u devnet` |
| Circuits | release `shade-pool-circuits-v1`. The program pins their hashes, so the comp-def inits register the off-chain source |
| Computation definitions | Not created yet. The first run creates all four and later runs reuse them. That costs roughly 0.01 SOL, and the rent stays locked, since Arcium has no way to close them |

## Why today's suite loses SOL

Funding throwaway users is not the problem. Of the ~0.36 SOL a run sends to them, about 0.3 comes back:
- the test claims back the rent on each computation account;
- it closes the users' token accounts;
- it sweeps their SOL to `REFUND_TO`.

Separate signers are needed because each ledger belongs to one owner (PDA `["ledger", pool, owner]`), and the suite needs at least 2 users in an epoch, plus a delegate and a stranger.

The real loss, about 0.056 SOL per run, is rent on accounts that can't be closed:

| Account, created by every run | Count on devnet | SOL |
|---|---|---|
| Pool (`init_pool`) | 2 (the main pool and the Pyth test pool) | 0.010 |
| Custody and reserve token vaults (owned by the pool PDA) | 8 | 0.016 |
| Test SPL mints | 4 | 0.006 |
| Ledgers (`init_ledger`) | 4 (users a, b, c and the whale) | 0.022 |
| Fees and Arcium's per-step fee (~11,000 lamports per step) | | ~0.002 |

`shade_pool` has no instruction that closes a pool, a vault or a ledger, and SPL mints can't be closed. Each run also leaks about 0.002 in the "someone else's token account" check (`tests/shade_pool.ts`, in the withdraw test): that account's owner is `Keypair.generate().publicKey`, so nobody can close it.

## The change: persistent test fixtures

Pay that rent once, then reuse the accounts on every later run. The rent stays in accounts the tests keep using, so it isn't wasted, and later runs cost only fees, about 0.002–0.003 SOL.

1. **A fixtures file outside the repo:** `~/.config/solana/shade-pool-devnet-fixtures.json`, mode 600. Never commit it or print it. It holds:
   - the 2 base/quote mint pairs (public keys only; the mint authority is the deploy wallet);
   - the user signers: secret keys for a, b, c, the whale, the agent, the stranger, and the owner of the "other" token account;
   - each user's x25519 secret key. Without it, a persisted ledger's balance can't be decrypted.
2. **Load or create.** On devnet, load the file if it exists. Otherwise create the fixtures and write the file **before** spending anything, so a crash mid-run doesn't orphan funded keys. Localnet keeps today's fresh-state path unchanged.
3. **Reuse pools:**
   - If the pool PDA `["pool", base, quote]` exists, skip `init_pool` and read the vault addresses from the account.
   - Seed liquidity again each run. The devnet-only LP exit test already removes it at the end.
   - Do the same for the Pyth test pool (`pool2`), whose `init_pool` call is part of that test. The Pyth guard checks that run there must still run against an existing pool. Keep any check that needs a fresh `init_pool` (feed pinning on init, for example) local-only, or run it once against the existing pool.
4. **Reuse ledgers:**
   - Skip `init_ledger` when the ledger exists.
   - Seed `u.bal` by decrypting the current opening with the persisted x25519 key, using the test's existing `opening()` helper, instead of assuming zero.
   - The tests assert changes relative to `u.bal`, so they keep working. Check each `expectBalances` call and each hard-coded balance.
5. **Keep balances small and return tokens.** At the end of a run, withdraw what's left in each ledger, so the next run starts near zero and custody doesn't build up. The tokens are worthless test mints, but it keeps the state predictable.
6. **Top up, don't over-fund.**
   - Replace `fundPayer` with "top the user up to a target", with the target computed as today: `rent(0)` + ledger rent on the first run + 8 × (computation rent + step fee) + 100,000.
   - Computation rent comes back to the payer through `claimComputationRent`, so after the first run a user barely needs a top-up.
7. **Change `giveBack`:**
   - Claim computation rent every run.
   - Leave the persisted users' SOL and token accounts alone; a top-up next run is cheaper than a reopen.
   - Add `POOL_SWEEP_ALL=1` for when the user is finished with devnet: it sweeps every fixture signer's SOL and closes their token accounts. Pools, vaults, ledgers and mints still can't be recovered (§ Later).

### Cost to state to the user before running

- **First run:**
  - about 0.06–0.07 SOL locked in rent: the pools, vaults, mints, ledgers and the four comp defs. All of it except the comp defs is reused by later runs;
  - plus about 0.13 SOL parked in the 7 fixture signers, which stays recoverable. Measured on localnet: 0.127 SOL after a run. It's lower than the first estimate of 0.3 because each computation's rent is now claimed right after its step, so a payer is funded for 3 computation accounts, not 8.
- **Each later run:** about 0.003 SOL in fees and Arcium step fees.
- **`POOL_SWEEP_ALL=1`:** returns the fixture signers' SOL (about 0.13) and their token-account rent, less what the runs spent. Tested on localnet: all 7 signers ended at 0 SOL with no token accounts.
- Measure the deploy wallet balance and each fixture signer's balance before and after, and report the real figures.

## Where SOL goes

- The test signers have to be keypairs on this machine, because the test signs as them. An address alone (a Phantom account, for example) can't be a test user. It can only receive a sweep.
- **Sweep target:** `REFUND_TO` (env `POOL_REFUND_TO`, default `2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4`). This is the user's test account, confirmed by the user on 2026-12-24. Use it unless the user names a different address; they may give more later.
- Under the persistent design, a normal run sweeps nothing. Only `POOL_SWEEP_ALL=1` sends SOL to `REFUND_TO`.
- If the user would rather get SOL back into the deploy wallet, set `POOL_REFUND_TO=4SQPGm4Kk5etc1a953LWTAEjzERKEzscnfGJHcNKDvPQ`.

## Running it

1. ~~Make the change above.~~ Done 2026-12-24 and tested on localnet (no circuit changes):
   - Default localnet (fresh state): 12 passing, 2 pending (the LP exit and the end-of-run withdrawals, which run only when persisting).
   - `POOL_PERSIST=1 POOL_FIXTURES=<file>` on one localnet: a first run, then 3 runs that reused the pool, mints, ledgers and signers (13 passing, 1 pending each, the escape hatch skipped). One of them started from non-zero ledgers left by a partial run. Then `POOL_SWEEP_ALL=1` emptied every fixture signer.
   - Restart the localnet if MPC steps take about 20 s. That happens after the escape-hatch test stops and restarts the nodes (README § Localnet).
2. Tell the user the cost (§ Cost) and get a yes.
3. Run it from `solana/pool`, with the toolchain PATH from README § Real clusters:
   ```sh
   cp target/idl/shade_pool.json /private/tmp/…/scratchpad/shade_pool.localnet.json   # back up
   cp target/devnet/shade_pool.json target/idl/
   solana balance -u devnet                                   # before
   ARCIUM_CLUSTER_OFFSET=456 ANCHOR_PROVIDER_URL="$RPC" ANCHOR_WALLET=~/.config/solana/id.json \
     POOL_REFUND_TO=2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4 \
     npx ts-mocha -p ./tsconfig.json -t 3000000 tests/shade_pool.ts 2>&1 | sed -E 's#api-key=[^ &"]*#api-key=***#g'
   solana balance -u devnet                                   # after
   cp /private/tmp/…/scratchpad/shade_pool.localnet.json target/idl/shade_pool.json   # restore
   ```
4. **Expect:**
   - On the first run, the comp-def log lines say `circuit source off-chain https://github.com/s-singh18/shadegpt/releases/download/shade-pool-circuits-v1/…`.
   - The MXE key may take minutes to appear after keygen; the retry waits up to 300 s.
   - Each MPC step takes about 3.5 s.
   - The escape hatch and the u64 overflow test are skipped (local only).
5. **Failures:**
   - `OffChainCircuitHashMismatch`: the release and the build disagree. Don't replace files under the tag. Publish `-v2`, bump `CIRCUIT_BASE_URL` and upgrade the program. The upgrade needs ~2.08 SOL for a buffer; most of that comes back when the buffer closes, but the wallet must hold it. Ask first.
   - A stalled computation: its rent stays locked until it finishes. Report it, and don't retry in a loop.
   - Pyth staleness: the test calls `refresh_price` before each swap. A `PriceTooOld` means the devnet feed lagged, so rerun once.
6. **Afterwards:**
   - Record the run in `docs/handoff-shade-pool-devnet.md` (Resume item 6) and `ROADMAP.md`: real costs, timings, and any failures.
   - Confirm the computation rent was claimed. `giveBack` logs it.
   - Confirm the fixtures file still exists and holds every signer.

## Later: making the rest recoverable

- **`close_ledger`:**
  - The program can't see an encrypted balance, so it can't check for zero by itself.
  - Options: an MPC circuit that reveals only "balance is zero" and closes in the callback, or closing against the plaintext commitment opening.
  - Recovers 0.0056 per ledger.
- **`close_pool`:**
  - LP-only, once custody and the reserve are empty, no ledger is left and the epoch is settled.
  - It closes the 4 vaults and the pool, recovering about 0.013 per pool.
- Both need a program upgrade, and with it ~2.08 SOL on hand for the buffer.
- Worth doing before mainnet anyway: users will want their ledger rent back.
