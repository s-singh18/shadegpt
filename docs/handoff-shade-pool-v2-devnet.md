# Handoff: upgrade `shade_pool` on devnet to v2 (user reserve positions)

_Written 2026-12-25. Devnet still runs **v1**. v2 is built and passes on localnet (41 Rust unit tests on both builds; localnet suite 13 passing, 2 persist-only pending; `pnpm typecheck`, `pnpm lint` and `pnpm test` clean). The on-chain figures below were read from devnet on 2026-12-25. Read them again before acting._

What v2 is: [solana/pool/README.md](../solana/pool/README.md) § Reserve shares, and the plan's "Decisions (2026-12-25)" in [handoff-confidential-swap-pool.md](handoff-confidential-swap-pool.md). How the suite runs on devnet (fixtures, give-back, Pyth posting): [handoff-shade-pool-devnet-run.md](handoff-shade-pool-devnet-run.md) and the README's § Real clusters.

## Rules

- **Ask before every devnet spend, and state the cost first.** Each numbered step below that spends SOL needs its own yes (memory `conserve-devnet-sol`).
- **Ask before publishing the `shade-pool-circuits-v2` GitHub release.** Never replace files under an existing tag.
- The Helius key is `HELIUS_DEVNET_RPC` in `solana/pool/.env.devnet`. It is the bare key, not a URL. Never echo it, and mask any output that might contain it:
  ```sh
  set -a; . solana/pool/.env.devnet; set +a
  RPC="https://devnet.helius-rpc.com/?api-key=$HELIUS_DEVNET_RPC"
  … | sed -E 's#api-key=[^ &"]*#api-key=***#g; s#Bearer [A-Za-z0-9._-]+#Bearer ***#g'
  ```
  The same file holds `PYTH_API_KEY`, which the suite needs on devnet.
- Always pass `--url "$RPC"` or `-u devnet` to the Solana CLI, because it defaults to mainnet.
- Never print or copy `~/.config/solana/*.json` keypairs. Never deploy `solana/pool/keys/*.json`, the localnet keypair.
- Sohil pastes keys into env files himself: give him the line to add, not a request for the key.
- Commit only when asked. Stop only processes you started. Sohil's dev server on :3000 is his.

## Before you start

- The v2 work is committed on branch `private-defi-solana`, in the commit right after `7017d76`, which is the last v1 commit. Step 1 checks out `7017d76` to run the v1 app.
- Still uncommitted, and not part of this work: the fine-tuning changes (`agent/finetune/*`, `agent/test/finetune.test.ts`, two fine-tuning lines in `ROADMAP.md`), and `solana/pool/Anchor.toml`'s localnet block, which `arcium localnet` generates with paths from this machine.
- Toolchain: README § Toolchain. That's `ARCIUM_NO_UPDATE_CHECK=1`, `/tmp/anchor-bin/anchor` linked to `~/.avm/bin/anchor-1.2.2` (recreate it if `/tmp` was cleared), and Agave 4.4.2 first on `PATH`.

## Where things stand (read 2026-12-25)

| | |
|---|---|
| Program | `FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo`, upgrade authority the deploy wallet. Program data holds 806,320 bytes, 2.0767 SOL of rent |
| MXE | `3mwHosgKHQGi6c8hwhtHrS9ZTvkRT9njvcjzycwzgW1d`, cluster offset 456. **It stays the same:** an in-place upgrade needs no `arcium deploy` |
| Deploy wallet | `4SQPGm4Kk5etc1a953LWTAEjzERKEzscnfGJHcNKDvPQ` (`~/.config/solana/id.json`), **0.3789 SOL** |
| Sohil's Phantom / `REFUND_TO` | `2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4`, 6.6587 SOL. It is the v1 app pool's `lp_authority` and owns its only ledger |
| Upgrade buffer keypair | `~/.config/solana/shade_pool-devnet-buffer.json`. Its account is closed, so it can be reused |
| v1 circuits | release `shade-pool-circuits-v1` (prerelease, 4 `.arcis` + `SHA256SUMS`). The repo `s-singh18/shadegpt` is public, so the nodes can fetch from it |
| v2 circuits | `solana/pool/build/*_v2.arcis`, built 2026-12-25 11:12. Each `build/<name>.hash` is the SHA-256 of its `.arcis`, as a byte array, and the program pins those hashes at compile time. `CIRCUIT_BASE_URL` already points at `…/releases/download/shade-pool-circuits-v2` |
| v2 pools | none yet: app `pool_v2` wSOL/USDC would be `7FowPhKmn7G53gtTqVhWbss13brBySTsnSStM9Fg3fa6` |
| Comp defs | the 4 v1 ones exist. The 5 `_v2` ones don't; the suite's `before()` creates them (`tests/shade_pool.ts`, `initCompDef`) |

**v1 accounts on devnet (9 program accounts):**
- **App pool** `ABTgGhcjq6z7jH6HzWHMjt7jBA9WkvS5H1CsHoh6SYB4` (wSOL / Circle USDC `4zMMC9sr…DncDU`):
  - **reserve:** 0.254981 SOL and 14.695039 USDC;
  - **custody:** 0.046019 SOL and 0.304961 USDC;
  - **epoch 1 with 1 unsettled order** (`orders_in_epoch` 1).
- **Its one ledger** `Dfoszc8KSqGmd6bRMoEnX9N6xR9jeBXw2HAshe1tX8qB`: owner `2H89…aB4`, delegate `7UkzM2tYg2h4B8UhNpdWsDjhshoptSzVcxZdwE8vdgbL` (the agent), `swap_epoch` 2. All of the custody above is Sohil's.
- **Suite pools** `3Nu2orqE…` (4 ledgers) and `DNCt4cP2…`: every vault is at 0, so there's nothing to withdraw. Their rent, about 0.03 SOL, can't be recovered, because the program has no close instruction.

**After the upgrade, v1 instructions stop existing.** The v1 pool and ledgers stay on chain, but nothing can move tokens out of the v1 vaults, since only the v1 pool PDA (seed `"pool"`) can sign for them. That's why step 1 comes first.

## Steps

### 1. Drain the v1 app pool (Sohil signs; about 0.0001 SOL in fees)

Every signature here belongs to Phantom `2H89…aB4`, so Sohil does it in the browser. **The working-tree app speaks v2 only**, so it can't do this. Run the v1 app from `7017d76`:

```sh
git worktree add /private/tmp/shadegpt-v1 7017d76
cp app/.env.local /private/tmp/shadegpt-v1/app/.env.local   # don't print it
cd /private/tmp/shadegpt-v1 && pnpm install && pnpm --filter app exec next dev -p 3001
```

Then, in Sohil's browser at `localhost:3001`:
1. If the agent is running with `MARKET=shadepool`, stop it first, so it doesn't trade into the v1 pool.
2. **`/swap` → Settle now.** Epoch 1 has an unsettled order, and the ledger can't unshield until its `swap_epoch` (2) has settled. Settling may take more than one settle if the epoch hasn't reached `epoch_slots` (150 slots, about 1 minute).
3. **`/swap` → Unlock → Withdraw everything** shown, SOL and USDC. SOL arrives unwrapped. The custody vaults should end at 0.
4. **`/pool` → Remove** all of the reserve, SOL and USDC; v1's protocol LP can take the whole reserve. The reserve vaults should end at 0.
5. Optionally, **revoke the delegate** on the v1 ledger. It doesn't matter after the upgrade.
6. Check all 4 vaults read 0: re-run the read in § Checking state. Then remove the worktree with `git worktree remove /private/tmp/shadegpt-v1`, and stop the :3001 server you started.

### 2. Build the devnet program and measure it (free)

From `solana/pool`, following README § Build, **without** re-running `arcium build`. The `.hash` files must match the `.arcis` files you will upload in step 4.

```sh
for f in build/*_v2.arcis; do n=${f%.arcis}; node -e 'const [h,f]=process.argv.slice(1);const c=require("crypto"),fs=require("fs");const a=Buffer.from(JSON.parse(fs.readFileSync(h))).toString("hex"),b=c.createHash("sha256").update(fs.readFileSync(f)).digest("hex");console.log(a===b?"ok":"MISMATCH",f)' $n.hash $f; done
anchor build --ignore-keys                         # devnet build: no localnet feature
mkdir -p target/devnet && cp target/deploy/shade_pool.so target/idl/shade_pool.json target/devnet/
ls -l target/devnet/shade_pool.so                  # size to quote
anchor build --ignore-keys -- --features localnet  # restore the localnet build
```

- Check the ELF `e_flags` at offset 48 are `0x3`, i.e. SBPF v3: `xxd -s 48 -l 4 target/devnet/shade_pool.so`.
- Check the devnet IDL has the devnet address and **no** `set_price` instruction.
- `target/devnet/` currently holds the v1 build (806,320 bytes, sha256 `6cbb8a56…`). Copy it aside first if you want to keep it.

### 3. Upgrade the program (ask first; about 0.21 SOL kept, about 2.28 SOL held temporarily)

Measured rent on devnet 2026-12-25: about 0.0026 SOL per KB, much lower than the older README figures. The **localnet** v2 build is 886,160 bytes. If the devnet build is about the same:

| | SOL |
|---|---|
| Program data extension, 806,320 → about 886,160 bytes. Permanent, it stays in the program account | **about 0.206** |
| Upgrade buffer: written, then closed by the upgrade, with its lamports returned to the payer | about 2.282 held, then returned |
| Transaction fees for writing the buffer (about 900 writes) | about 0.005 |

- **The deploy wallet holds 0.379 SOL, so it needs a top-up of about 2.2–2.3 SOL first.** Sohil sends it from Phantom `2H89…aB4`. Recompute from the measured `.so` size: `getMinimumBalanceForRentExemption(len + 45)` minus the current 2.0767.
- Solana CLI 4.4.2 **auto-extends** program data on an upgrade (`--no-auto-extend` turns that off), so a separate `solana program extend` isn't needed.

```sh
solana program show FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo --url "$RPC" | sed -E 's#api-key=[^ &"]*#api-key=***#g'   # authority must be 4SQP…
solana balance --url "$RPC" | sed …                 # before
solana program deploy target/devnet/shade_pool.so \
  --program-id ~/.config/solana/shade_pool-devnet.json \
  --buffer ~/.config/solana/shade_pool-devnet-buffer.json \
  --url "$RPC" --use-rpc 2>&1 | sed -E 's#api-key=[^ &"]*#api-key=***#g'
solana balance --url "$RPC" | sed …                 # after: should be about 0.21 below "before"
```

- **If the write fails partway:** re-run the same command; the buffer keypair resumes. If you abandon the upgrade, `solana program close <buffer address> --url "$RPC"` returns the buffer's rent.
- **Verify:** `solana program dump` the program and compare its sha256 with `target/devnet/shade_pool.so` (strip trailing zero padding, as the v1 check did).

### 4. Publish `shade-pool-circuits-v2` (ask first; free)

Do this **before** creating the comp defs: the nodes fetch from the URL the program pins.

```sh
cd solana/pool/build && shasum -a 256 deposit_v2.arcis swap_v2.arcis provide_v2.arcis settle_epoch_v2.arcis withdraw_v2.arcis > /private/tmp/…/scratchpad/SHA256SUMS
gh release create shade-pool-circuits-v2 --prerelease --target <commit with the v2 circuits> \
  --title shade-pool-circuits-v2 --notes "Arcium 0.20.0-rc.4 circuits for shade_pool v2 (user reserve shares). Pinned by hash in the program." \
  deposit_v2.arcis swap_v2.arcis provide_v2.arcis settle_epoch_v2.arcis withdraw_v2.arcis /private/tmp/…/scratchpad/SHA256SUMS
```

- v1 was released the same way: prerelease, target `main`, 4 files plus `SHA256SUMS`.
- `provide_v2.arcis` is 11.2 MB. On devnet it's an off-chain source, so the 10 MiB raw-circuit chunking that localnet does doesn't apply.
- Afterwards, download each asset and check it against `SHA256SUMS`.

### 5. Run the v2 suite on devnet (ask first)

What the first v2 run creates, all new because the pool seed is now `pool_v2` and the ledger PDA includes the pool:
- the 5 `_v2` comp defs (permanent);
- 2 `pool_v2` pools with 4 vaults each, for the same fixture mints;
- 4 new 777-byte ledgers, about 0.0023 SOL each;
- the fixture signers are reused.

**Estimate about 0.05–0.08 SOL, mostly rent that can't be recovered**, plus about 0.003 SOL in fees and Arcium step fees. Measure before and after.

```sh
cd solana/pool
cp target/idl/shade_pool.json /private/tmp/…/scratchpad/shade_pool.localnet.json      # back up the localnet IDL
cp target/devnet/shade_pool.json target/idl/
ARCIUM_CLUSTER_OFFSET=456 ANCHOR_PROVIDER_URL="$RPC" ANCHOR_WALLET=~/.config/solana/id.json \
  POOL_REFUND_TO=2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4 \
  caffeinate -i npx ts-mocha -p ./tsconfig.json -t 3000000 tests/shade_pool.ts 2>&1 | sed -E 's#api-key=[^ &"]*#api-key=***#g' | tee /private/tmp/…/scratchpad/devnet-v2.log
cp /private/tmp/…/scratchpad/shade_pool.localnet.json target/idl/shade_pool.json      # restore
```

**Expect:**
- the comp-def lines say `circuit source off-chain https://github.com/s-singh18/shadegpt/releases/download/shade-pool-circuits-v2/…`;
- each MPC step takes about 3.5 s;
- the escape hatch and the u64-overflow test are skipped;
- the LP exit and the end-of-run withdrawals run.

**The v1 devnet run** got 12 passing, 2 pending. v2 adds the provide cases, so expect more.

**Failures:**
- `OffChainCircuitHashMismatch`: the release and the build disagree. Don't touch the tag; publish `-v3`, bump `CIRCUIT_BASE_URL`, rebuild and upgrade again. Ask first, since that's another buffer.
- A stalled computation: report it, and don't retry in a loop.
- `PriceTooOld`: rerun once.
- The fixtures file: `~/.config/solana/shade-pool-devnet-fixtures.json` (version 1, 4 mints, 7 signers) is reused unchanged by v2.

### 6. App round trip (Sohil drives Phantom; about 0.02 SOL of rent)

Run the working-tree (v2) app. `/pool/sol-usdc` → **Pool admin (protocol LP)**:
1. **Create pool** (`DEVNET_APP_POOL_PARAMS`). The creator, `2H89…`, becomes the LP. Rent is about 0.005 SOL for the pool plus 4 vaults, and the program can't return it.
2. **Add** SOL and USDC to the reserve. This mints the protocol's shares at 1 share per quote unit.
3. **Start first epoch.**

Then check, writing down what each screen shows:
- **Shield** SOL and USDC into custody. The first shield creates the v2 ledger, about 0.0023 SOL.
- **Provide** custody → reserve on the Provide tab. After the epoch settles: custody is down, reserve shares are up, and the estimate roughly matched.
- **A second account swaps.** That's a second Phantom account with its own shield and swap, or a fixture signer through a script. Settle. Share value rises: the chart, and the share value tile.
- **Withdraw** reserve → custody as SOL, then as USDC. Then **Unshield**, which waits for the epoch of the last swap or provide.
- **Account drawer:**
  - "Trading account (private)" shows custody and reserve;
  - "Agent access" sets the ledger delegate (`can_provide` stays off);
  - if the old `shade_vault` holds a balance, **Move to private** shields it in one transaction.
- **Agent:** `CHAIN=solana MARKET=shadepool EXECUTION_ENABLED=1` (plus `POOL_KEEPER=1` to settle on a timer). Its reserve position is reported but never traded.

`/pool` should list SOL/USDC, with your position once unlocked.

### 7. Give back

- After the upgrade, sweep what's left of the top-up from the deploy wallet back to `2H89…aB4`. Ask how much to keep for later runs; keeping about 0.3 SOL was the earlier pattern.
- Computation rent is claimed after each step: the suite logs it, and the app keeps unclaimed offsets in `localStorage`.
- When devnet testing is finished: run the suite once with `POOL_SWEEP_ALL=1` to empty the fixture signers.
- The v1 accounts, `pool_v2` pools, ledgers and comp defs can't be closed. `close_ledger` and `close_pool` remain open follow-ups.

## Checking state

The read-only checks used for this handoff: the program-data size, wallet balances, each pool's vault balances by mint, and the program's accounts decoded with `target/devnet/shade_pool.json`. Before the upgrade that file is the v1 IDL; after step 2 it's the v2 IDL. Rewrite them as a short `node` script in the scratchpad, using `solana/pool/node_modules/@solana/web3.js`, `@solana/spl-token`'s `TOKEN_PROGRAM_ID` and `@anchor-lang/core`'s `BorshAccountsCoder`. The fixture mints are stored as **secret keys**: derive their public keys with `Keypair.fromSecretKey` and never print the secret.

## Afterwards: records to update

- `solana/pool/README.md`: the status block (devnet runs v2, with the date and the suite result), § Real clusters (the program size and rent, now about 0.0026 SOL/KB), and the § Test from the app steps (Create pool now sits under Pool admin on `/pool/sol-usdc`; Deposit/Withdraw are now Shield/Unshield).
- `ROADMAP.md`: the v2 row moves from In progress to Completed for devnet, with the date and commit, and the "v2 on devnet" Next-up item is ticked. Update `_Last updated:_` from `date`.
- `docs/handoff-confidential-swap-pool.md`: the M4 status line.
- This file: mark each step done, with the real costs.
- Memory `shade-pool-decisions`: only if a decision changed.
- `pnpm typecheck` and `pnpm test` before calling it done.
