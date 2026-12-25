# Handoff: get `shade_pool` running on devnet (after M2 lands)

_Written 2026-12-23. **Deployed to devnet 2026-12-24** (see Resume here, item 5)._

## Goal

Make `solana/pool` (the confidential swap pool, program `shade_pool`) testable on Solana devnet against Arcium's devnet cluster:
- deploy the program;
- publish its circuits;
- initialise the MXE;
- run the test suite there with at least two users.

**Start only once M2 (on-chain Pyth pricing) has landed**, because M2 edits the same program, tests and possibly the circuits.

Background, in reading order:
1. [solana/pool/README.md](../solana/pool/README.md): the design, the build steps, known limits.
2. [docs/handoff-confidential-swap-pool.md](handoff-confidential-swap-pool.md): the M1–M5 plan and the decisions the user settled.
3. [docs/arcium-spike.md § Devnet run](arcium-spike.md#devnet-run-2026-12-23-arcium-0200-rc4): the spike already ran on devnet with this exact toolchain. Copy its approach.
4. [spikes/arcium_ledger/README.md](../spikes/arcium_ledger/README.md): build gotchas and how its devnet test keeps SOL spend down.
5. [spikes/arcium_ledger/tests/arcium_ledger.ts](../spikes/arcium_ledger/tests/arcium_ledger.ts): the devnet-aware test to copy from (`LOCALNET`, `REFUND_TO`, per-user funding, `claimComputationRent`, the sweep).

## Rules for this work (from the user; don't skip)

- **Ask before spending devnet SOL, and state the cost first.** Fund tests minimally, claim rent back, sweep leftovers to `2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4`.
- **Ask before publishing a GitHub release** (the circuit files).
- **Never deploy `solana/pool/keys/*.json`.** It's the localnet-only program key, `9jq8…fLcan`.
- **The Helius RPC key never goes in the repo, logs, or command lines you echo.** Rotate it before the deploy, since the old one passed through a transcript. The user pastes keys into env files themselves: give them the line to add (e.g. `HELIUS_DEVNET_RPC=…` in an untracked env file) and don't ask for the key.
- Commit only when asked. Keep `ROADMAP.md` current (CLAUDE.md rule 1). Run `pnpm typecheck` and `pnpm test` before calling it done.

## State at handoff (verified 2026-12-23)

| Item | State |
|---|---|
| `shade_pool` on devnet | **Not deployed.** `solana program show 9jq8yjLzeEJVsPUJZ3PQNoA9Ncz16F5JCu8w7K5fLcan -u devnet` reports that the account can't be found |
| Devnet build | ✅ `cargo check -p shade_pool` passes without the `localnet` feature (the circuits-off-chain path) |
| Circuits | ✅ `solana/pool/build/{deposit,swap,settle_epoch,withdraw}.arcis`. `build/*.hash` matches each file's SHA-256 |
| Circuit release `shade-pool-circuits-v1` | **Doesn't exist** (GitHub API returns 404). The program already points at it: `CIRCUIT_BASE_URL` in `programs/shade_pool/src/lib.rs` |
| Tests | Localnet only. `tests/shade_pool.ts:40` throws when `ARCIUM_CLUSTER_OFFSET != 0`, and setup calls `uploadCircuit` |
| `Arcium.toml` | No `[clusters.devnet]` |
| `Anchor.toml` | `[programs.localnet]` only, and the provider is localnet |
| Deploy wallet `~/.config/solana/id.json` = `4SQP…DvPQ` | 1.145 SOL on devnet: **not enough to deploy** |
| User wallet `2H89…aB4` | 3.51 SOL on devnet |
| Program size | 809,784 bytes (localnet build, after the 2026-12-23 audit fixes). Devnet rent is about **2.08 SOL**. Re-measure on the devnet build |
| `gh` CLI | Not installed. Use the GitHub web UI, or ask the user to install it |

SOL balances change. Re-check them before asking the user.

Circuit SHA-256s, current as of the circuit fixes (2026-12-24; only `swap` changed, from `bc0de6a0…`). They match `solana/pool/build/SHA256SUMS`:
```
b613f3c36cef5b92b51bd2d41a3e9b74e49e4ab0d761c4902de4f595b6da5092  deposit.arcis
474ce541aa2f5dc6e54ef0ad2ab08ac09cfa988293fe1c529eebc2f1c9d2a0d7  settle_epoch.arcis
4d21a30b06da8cd00c20ec5a1eaeea69769218077af50436a85a550a847d5c79  swap.arcis
d757e6acc25570a33106a29767b27e07017fcf648196b2f3b77e14986879f1ce  withdraw.arcis
```

## Changed after this was written (2026-12-23)

- **Pricing is answered.** `refresh_price` reads any `PriceUpdateV2` on the pinned feed, owned by the Pyth receiver. On devnet no account is fresh enough on its own (see the run results under step 6), so the suite posts a fresh Hermes update first, which needs `PYTH_API_KEY`.
- **Parameters changed:**
  - `max_price_age_slots` → `max_price_age_secs`, measured on Pyth's `publish_time`. Use **5–15 s** on devnet.
  - `init_pool` now requires `lp_exit_delay_slots ≥ stall_slots`.
  - `init_pool` now requires fee + `k_conf·max_conf/10⁴` + `k_skew·max(target, 10⁴−target)/10⁴` ≤ `max_spread_bps`.
- **`settle_epoch` may return without queuing.** That is the epoch closing while swaps are in flight. The test and keeper should call it again once `swapsPending == 0`.
- **The circuits are unchanged by M2.** The `swap` circuit then changed on 2026-12-24 for the two audit fixes (`docs/handoff-circuit-fixes.md`). The table above holds the current hashes.
- **Open audit items** are in `solana/pool/README.md` § Pre-devnet audit. None blocks a devnet test on fresh mints.

## Step 1 is done (2026-12-24)

- **Program id:** `FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo`. The keypair is `~/.config/solana/shade_pool-devnet.json`. `declare_id!` is cfg-gated, so the localnet build keeps `9jq8…`.
- **Config:** `Anchor.toml` has `[programs.devnet]`, and `Arcium.toml` has `[clusters.devnet] offset = 456`.
- **Devnet build:** `target/devnet/shade_pool.so`, 806,320 bytes, SBPF v3, sha256 `6cbb8a56…049b1f9` (rebuilt 2026-12-24 with the fixed `swap` hash; was `bee52e4b…77e45fa`), with its IDL in `target/devnet/shade_pool.json`. `target/` is gitignored. Rebuild if lost (README § Real clusters).
- **Test devnet mode:** `tests/shade_pool.ts` with `ARCIUM_CLUSTER_OFFSET=456`.
  - A devnet build refuses a stub-priced pool, so the main pool prices from live Pyth with the conf and skew terms off. The test refreshes before each swap.
  - Amounts are 1/100 of localnet's.
  - The escape hatch and the Pyth guards that need extra pools are skipped. The LP removes its reserve at the end.
  - `after()` claims computation rent, closes the token accounts and sweeps everything to `2H89…aB4`.
  - Before running, copy `target/devnet/shade_pool.json` over `target/idl/`.
- **Revised costs:** program rent is 2.077 SOL, not 2.08. A test run as written strands about 0.056 SOL (2 pools, 8 vaults, 4 mints, 4 ledgers, fees), plus about 0.01 once for the comp defs. Recounted 2026-12-24; the earlier 0.03 was low. The plan to make it reusable is in [handoff-shade-pool-devnet-run.md](handoff-shade-pool-devnet-run.md).

## Resume here (2026-12-24)

Do these in order:

1. ✅ **Circuit fixes (done 2026-12-24):** `docs/handoff-circuit-fixes.md`. Only `swap.arcis` changed. The hash table and the devnet build's sha256 above are current, and `solana/pool/build/SHA256SUMS` is regenerated, so it can be uploaded with the release as-is.
2. **RPC.** The user rotated the Helius key and put it in `solana/pool/.env.devnet` as `HELIUS_DEVNET_RPC=…` (git-ignored by the root `.env*` rule). `agent/.env` `SOLANA_RPC_URL` is also updated.
   - Load it without echoing: `set -a; source solana/pool/.env.devnet; set +a`, then use `"$HELIUS_DEVNET_RPC"`.
   - Never `cat` the file or print the variable.
3. ✅ **Circuit release published (2026-12-24):** [`shade-pool-circuits-v1`](https://github.com/s-singh18/shadegpt/releases/tag/shade-pool-circuits-v1), a prerelease tagged on `main`. All four `.arcis` files and `SHA256SUMS` were downloaded anonymously, and each matched `SHA256SUMS`. The original instructions follow for reference. `gh` is installed and authenticated as `s-singh18`.
   - The repo `s-singh18/shadegpt` is public, so the ARX nodes can download release assets anonymously.
   - Publish the release only after the user's yes:
     ```sh
     cd solana/pool/build
     gh release create shade-pool-circuits-v1 --repo s-singh18/shadegpt --prerelease \
       --title "shade_pool circuits v1" --notes "Arcium 0.20.0-rc.4 circuits for shade_pool. Pinned by hash in the program." \
       deposit.arcis settle_epoch.arcis swap.arcis withdraw.arcis SHA256SUMS
     ```
     `gh release create` needs a tag target. With no local tag it tags the default branch's HEAD on GitHub, which is fine because the assets are what matter.
   - Then verify each URL: `curl -sL https://github.com/s-singh18/shadegpt/releases/download/shade-pool-circuits-v1/<name>.arcis | shasum -a 256`, and compare with `SHA256SUMS`.
4. **SOL.** Measured 2026-12-24 on the public devnet RPC: deploy wallet `4SQP…DvPQ` holds 1.145 SOL, and `2H89…aB4` holds 3.51.
   - The user sends about 1.05 SOL to `4SQP…DvPQ` themselves.
   - Needed: about 2.17 (2.077 program rent, about 0.052 MXE, about 0.03 per test run as first estimated, fees; recounted to about 0.06, see item 6).
   - Ask before spending.
5. ✅ **Deployed to devnet (2026-12-24).**
   - **Program:** `FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo`, ProgramData `EViVFvQ8…P3he`, upgrade authority `4SQP…DvPQ`, slot 536694203. Deploy signature `xZEV6oGw…oXxLg`.
   - It was deployed through the saved buffer `~/.config/solana/shade_pool-devnet-buffer.json` (`GMKJ…JedT`), which was consumed. The on-chain bytes match `target/devnet/shade_pool.so` (sha256 `6cbb8a56…`).
   - **MXE:** `arcium deploy --skip-deploy --cluster-offset 456 --recovery-set-size 4 --program-keypair ~/.config/solana/shade_pool-devnet.json --program-name shade_pool`. Pass the program keypair explicitly, because `target/deploy/` holds the localnet key. MXE init `3B8XErxx…Gauq1`, key recovery material `zT1gZQrG…awgPj`.
   - **Cost:** the wallet went from 2.645 to 0.512 SOL: 2.081 for the program (2.077 of it rent) and 0.052 for the MXE.
   - **RPC:** `solana/pool/.env.devnet` holds only the Helius **API key** in `HELIUS_DEVNET_RPC`, not a URL. Build the URL in-shell without echoing it: `RPC="https://devnet.helius-rpc.com/?api-key=$HELIUS_DEVNET_RPC"`.
6. **Step 3's devnet run: passing as of 2026-12-24.** Follow [handoff-shade-pool-devnet-run.md](handoff-shade-pool-devnet-run.md): first make the test fixtures persistent so the rent is paid once. The first run then locks about 0.06–0.07 SOL in reusable accounts, and later runs cost about 0.003.
   - **First run, 2026-12-24 (Helius RPC): 5 passing, 2 pending, 7 failing.**
     - **Worked:**
       - All four comp defs registered, with the off-chain source from `shade-pool-circuits-v1`. So the nodes accept the release hashes.
       - Deposits and withdrawals pass, at 3.2–5.7 s per MPC step.
       - The LP exit, the end-of-run withdrawals (custody ends empty) and the Pyth guard test pass.
       - The fixtures file is created (mode 600).
     - **Failed:** every test that calls `refresh_price` on the main pool fails with `StalePrice`. The account the suite read, `HB9yUZ6…`, had a price about 15 minutes old that never moved, measured three times over a minute (publish 2026-12-25T02:22:43Z). The pool allows 30 s.
     - **Cause, found after the run:** `HB9yUZ6…` is a third party's `PriceUpdateV2` account, not Pyth's own feed, and it's now updated only rarely. Pyth's shard-0 SOL/USD push account on devnet is `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`, the address `PythSolanaReceiver.getPriceFeedAccountAddress(0, feed)` gives. It updates, but was about 30 s old when measured, so it's still too old for a 15–30 s limit. Since Pyth's Core upgrade (2026-08-26), Hermes needs a Pyth API key (`Authorization: Bearer`); unauthenticated calls get a 401. The receiver program and the `PriceUpdateV2` layout didn't change.
     - **SOL:** the deploy wallet went from 0.5117 to 0.4303 (−0.0814). Of that, 0.0479 is parked in the 7 fixture signers (recoverable). About 0.034 is locked in rent, all reused by later runs, plus fees.
   - **Fix:** the suite posts a fresh Hermes update before each refresh (`pushPythPrice()` in `tests/shade_pool.ts`). It fetches the latest signed SOL/USD update with `PYTH_API_KEY` from `.env.devnet`, then posts it to `7UVim…` through `PythSolanaReceiver` (2 transactions, the encoded-VAA account closed afterwards). The Pyth SDKs load through their CommonJS builds, and an npm override pins jito-ts's `@solana/web3.js` to the workspace's 1.99.0.
   - **Second run, 2026-12-24 (Helius RPC): 12 passing, 2 pending, 0 failing, about 4 min.** The 2 pending are the escape hatch and the localnet-only guard pools, as designed. Cost: 0.4303 → 0.4289 SOL (−0.0014), nothing new locked. 0.0480 SOL stays in the fixture signers for the next run (`POOL_SWEEP_ALL=1` returns it).
   - **Still open:** the app and agent need the same posting step, with the key kept server-side. The app pool's limit is 15 s, so the push account alone isn't fresh enough.

## Step 0: confirm M2 has landed

- `git log -- solana/pool` shows the M2 work, and its localnet suite passes.
- Find out from M2's code or README **how a price reaches the program on devnet**. This was an open item:
  - Pyth's `PriceUpdateV2` posted by us, if possible without a Hermes key;
  - a sponsored feed account;
  - or a devnet-only keeper price behind a feature flag. Never on mainnet.

  The devnet test has to produce a fresh price, so this decides part of step 3.
- Check whether M2 touched `encrypted-ixs/src/lib.rs`. If it did, rebuild and use the new hashes everywhere below.

## Step 1: code and config (no SOL, no publishing)

1. **New program keypair, outside the repo**, e.g. `~/.config/solana/shade_pool-devnet.json` (`solana-keygen new --no-bip39-passphrase -o …`). Don't put it in `solana/pool/keys/`.
2. `declare_id!` in `programs/shade_pool/src/lib.rs` gets the new address.
   - The localnet tests use the `localnet` build with the same `declare_id!`, so either:
     - deploy localnet with the new keypair too (point `target/deploy/shade_pool-keypair.json` at it locally, never committed), or
     - cfg-gate `declare_id!` on `feature = "localnet"`.
   - Prefer the cfg gate: localnet keeps `9jq8…`, devnet gets the new id.
3. `Anchor.toml`: add `[programs.devnet] shade_pool = "<new id>"`. Leave `[provider] cluster` as localnet; pass the devnet URL per command.
4. `Arcium.toml`: add
   ```toml
   [clusters.devnet]
   offset = 456
   ```
5. **Tests: add a devnet mode** to `tests/shade_pool.ts`, modelled on the spike:
   - `const LOCALNET = (process.env.ARCIUM_CLUSTER_OFFSET ?? "0") === "0"`. Replace the throw at line 40 with this.
   - Call `uploadCircuit` only on localnet. On devnet the comp-def inits register the off-chain source.
   - `(LOCALNET ? it : it.skip)` the escape-hatch test, because it stops the cluster's Docker nodes.
   - **Fund each throwaway user with only what its steps lock.** That covers:
     - ledger rent;
     - the rent of its token accounts;
     - the rent and Arcium fee (10,000 lamports + 1 per million ACU) of each computation account it queues.

     Compute these from `getMinimumBalanceForRentExemption`, not a flat 0.2 SOL. The spike lost 0.6 SOL that way.
   - When the run ends, even after a failure (`after()`), `claimComputationRent` for every finished computation. Then close the users' token accounts and sweep their SOL to `REFUND_TO` (env `POOL_REFUND_TO`, default `2H89…aB4`).
   - Keep **≥ 2 users per epoch**. A single-user epoch reveals the order through the net flow.
   - **Shrink the amounts on devnet:**
     - LP seed: today 10 base and 3000 quote. Use something like 0.1 base and 30 quote.
     - User deposits: today 1,000 quote and 10 base. Use a few quote and 0.05 base.

     The test mints its own SPL test tokens, so the tokens cost nothing beyond mint and account rent. Still, keep the pool small, because the LP removes it at the end.
   - **The pool PDA is `["pool", base_mint, quote_mint]`.** Fresh test mints per run give a fresh pool, so no state carries over between runs. If a run reuses mints, make the custody and reserve checks relative to balances before the run, as the spike does.
   - The delegate test's daily limit and epoch timing use slots. Devnet slots are about 400 ms, as on localnet. Check that every wait uses `getSlot`, not wall-clock assumptions.
   - The provider uses `commitment: "confirmed"`. Helius's load-balanced RPC loses `processed` blockhashes.
   - Callbacks are v1 transactions. Read logs and CU with raw `getTransaction` (`maxSupportedTransactionVersion: 1`) as the spike does.
   - Leave the LP's liquidity removed at the end (`remove_liquidity` after the final settle), so the seed comes back.
6. Write the devnet steps and results into `solana/pool/README.md`.
7. Rebuild both variants:
   - Circuits: `arcium build --skip-program --skip-keys-sync`.
   - Devnet program: `anchor build --ignore-keys`, no feature. It must be SBPF v3, so check that `e_flags` (the 4 bytes at ELF offset 48) is `0x3`.
   - Localnet program: `anchor build --ignore-keys -- --features localnet`. Run the localnet suite again to confirm it still passes.
   - While `arcium localnet` runs, the avm `anchor` shim blocks on a lock. Put the real `~/.avm/bin/anchor-1.2.2` first on `PATH`, or stop the localnet before building.
   - Agave **4.4.2** CLI: `~/.local/share/solana/install/releases/4.4.2/solana-release/bin`, first on `PATH`. The default 3.1.10 stays installed.

**Build order matters:** the devnet `.so` must be built from the final circuit hashes, because `circuit_hash!` reads `build/<name>.hash` at compile time.

## Step 2: ask the user (one message), then publish and deploy

Present this and wait for a yes on each:

**a. Publish the circuit release.**
- Upload the four `build/*.arcis` files plus `SHA256SUMS` (`shasum -a 256 *.arcis`) to a GitHub pre-release tagged `shade-pool-circuits-v1`, with the user's approval. If `gh` isn't installed, the user uploads through the web UI.
- If that tag ever holds different files, use `-v2` and bump `CIRCUIT_BASE_URL`. **Never replace files under an existing tag.**
- After publishing, fetch each URL with `curl -sL … | shasum -a 256` and compare the hashes.

**b. Spend devnet SOL.** Re-check the numbers first:

| Item | SOL |
|---|---|
| Program rent, 806,320 bytes (returned if the program is ever closed) | 2.077 |
| Deploy transactions | ~0.005 |
| `arcium deploy --skip-deploy` (MXE + key recovery material) | ~0.052 |
| Each test run as written, after rent is claimed back (pools, vaults, mints, ledgers, fees) | ~0.056 (~0.003 once fixtures persist) |
| **Total for a first deploy and run** | **≈ 2.17** |

The deploy wallet `4SQP…DvPQ` has about 1.145 SOL, so it needs about 1.0 SOL from `2H89…aB4`. The user sends that themselves.

Then:
1. Have the user put the **rotated** Helius devnet URL in an untracked env file. Reference it as an env var and never echo it.
2. Deploy through a saved buffer with the 4.4.2 CLI, as the spike did:
   ```sh
   solana program deploy target/devnet/shade_pool.so \
     --program-id ~/.config/solana/shade_pool-devnet.json \
     --url "$HELIUS_DEVNET_RPC" --use-rpc --buffer <buffer-keypair>
   ```
   Keep the buffer keypair so a failed upload resumes instead of paying twice. If a buffer is abandoned, close it to get the rent back: `solana program close <buffer>`.
3. `arcium deploy --skip-deploy` with cluster offset 456, the same RPC, and a recovery set, as the spike did with 4. Check the spike README and docs for the exact flags, since they change between rc versions.

## Step 3: run on devnet

```sh
ARCIUM_CLUSTER_OFFSET=456 ANCHOR_PROVIDER_URL="$HELIUS_DEVNET_RPC" ANCHOR_WALLET=~/.config/solana/id.json \
  npx ts-mocha -p ./tsconfig.json -t 3000000 tests/shade_pool.ts
```

Expect:
- every test except the escape hatch to pass;
- about 3.5 s per MPC step;
- the devnet nodes to fetch and hash-check the circuits from GitHub.

If an `OffChainCircuitHashMismatch` shows, the release and the build disagree.

After the run:
- confirm the users were swept and the computation rent was claimed;
- report the wallet's balance before and after.

## Step 4: write it down

- `solana/pool/README.md`: devnet program id, release tag, measured latency and costs.
- `ROADMAP.md`: mark shade_pool devnet done with the date. Leave the agent executor and UI (M4) under Next up.
- `docs/handoff-confidential-swap-pool.md`: one line under the decisions section.

## Known limits that still apply on devnet

- An aborted computation leaves its request pending until exit mode. Failure outputs carry no Falcon signature, so the program can't safely trust them.
- In exit mode, base an unsettled epoch owed the reserve stays stranded in custody.
- Arcium 0.20.0-rc.4 is a release candidate. Re-pin and rerun at GA.
- **Devnet can't show:** the escape hatch (it needs a stalled cluster) or whether the 180-slot computation expiry applies.
- After this comes M4: the agent's `ConfidentialSwapExecutor`, the keeper, the drawer and Swap UI, and `shield` in `shade_vault`. Each needs its own handoff.
