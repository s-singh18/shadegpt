# Arcium ledger spike (phase 2)

A throwaway program that answers the phase 2 go/no-go questions in
[docs/solana-arcium-handoff.md](../../docs/solana-arcium-handoff.md). It covers:

- an encrypted per-user ledger;
- swaps batched against a pool, with only each epoch's net flow revealed;
- the commitment escape hatch for a stalled cluster.

Results are in [docs/arcium-spike.md](../../docs/arcium-spike.md). This is not production code. Custody is two public counters, not SPL token accounts, and nothing has an authority.

The spike lives outside the pnpm workspace, so `pnpm test`, `pnpm typecheck` and `pnpm lint` at the repo root never touch it.

## Toolchain (pinned; moved to Arcium 0.20 on 2026-12-23, macOS arm64)

| Tool | Version | Install |
|---|---|---|
| Rust | 1.100.1 (the project pins 1.97.1 via `rust-toolchain.toml`, as Arcium 0.20's template does) | rustup |
| Solana / Agave CLI | **4.4.2** for building, deploying and the localnet validator (3.1.10 stays installed as the default) | `https://github.com/anza-xyz/agave/releases/download/v4.4.2/solana-release-aarch64-apple-darwin.tar.bz2`, unpacked into its own folder and put first on `PATH` for this work. 4.4.2 is the newest with a macOS build |
| Anchor | 1.2.2 (avm's default stays 1.0.2) | `avm install 1.2.2`, which switches avm's default; switch back with `avm use 1.0.2` |
| Arcium CLI, arcup, `@arcium-hq/client`, ARX node image | 0.20.0-rc.4 | `arcup install 0.20.0-rc.4`, which makes it the active `arcium` and tags its images `latest`. `arcup use 0.16.0` switches back |
| Docker | 29.5.2 (Colima) | `colima start` |

Arcium releases the CLI, crates, TS client and node image together, so keep them on one version.

**Why 0.20 and Agave 4.x:** devnet accepts only SBPF v3 programs (SIMD-0500), and its Arcium cluster runs 0.20. Arcium 0.16 can't build v3: it pulls in `solana-nostd-sha256`, a raw `extern "C"` syscall import that v3 forbids. 0.20 drops it. Anchor 1.2.2's `anchor build` defaults to `--arch v3` with platform-tools v1.57, so `arcium build` produces a v3 program as is. To check it, `e_flags` (the 4 bytes at ELF offset 48) is `0x3`. The build prints "overflows the maximum allowed frame space" errors for `anchor_syn` parser functions; they are build-time code, not in the program, and the build succeeds.

**Callbacks are version 1 transactions in 0.20.** web3.js 1.x can't decode them (`Transaction version (1) is not supported`), so the test reads a transaction's fee and compute units with a raw `getTransaction` (`maxSupportedTransactionVersion: 1`, base64) and looks only at `meta`.

## Running

`arcium test` does not work non-interactively (seen with CLI 0.16.0 / Anchor 1.0.2 and again with 0.20.0-rc.4 / Anchor 1.2.2). It runs `anchor localnet`, which waits on stdin, gets EOF and panics with `Option::unwrap()` on `None` (`cli/src/lib.rs:4843` in 0.16, `:7044` in 0.20). In 0.20 the panic comes after the cluster is up and does not stop it. The workaround is to run the localnet and the test separately:

```sh
export ARCIUM_NO_UPDATE_CHECK=1   # the update check can hang `arcium build` indefinitely
arcium build
(sleep 100000 | arcium localnet --skip-build) &   # stdin held open; add --skip-keygen after the first run
# once `docker ps` shows the arx-node containers:
ARCIUM_CLUSTER_OFFSET=0 ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 ANCHOR_WALLET=~/.config/solana/id.json \
  npx ts-mocha -p ./tsconfig.json -t 3000000 tests/arcium_ledger.ts
```

There is a second gotcha. While `arcium localnet` runs, its `anchor` process (avm's shim) holds `~/.avm/.platform-tools.lock`. Every other `anchor` call through the shim then blocks on that lock, `arcium build` included (it runs `anchor --version`). Put the real binary first on `PATH` (`ln -s ~/.avm/bin/anchor-1.2.2 <dir>/anchor`) or stop the localnet before building.

The localnet's cluster offset is 0. Devnet's is 456 and mainnet's is 2026 (from the deployment docs).

The test stops and restarts the cluster's two ARX node containers to simulate a stall. The 0.20 localnet also starts a backup cluster (two more nodes and a second trusted dealer); the test leaves it running, and it does not pick up the stalled computation. It writes `spike-measurements.json`.

With `ARCIUM_CLUSTER_OFFSET=456` (devnet) the test skips the escape-hatch test, which needs the cluster stopped.

**Devnet SOL is scarce, so the test spends as little as it can.** On every cluster it funds each throwaway user from the deploy wallet with only what that user's steps lock: its ledger's rent plus six computation accounts and their Arcium fees, computed from the cluster's rent rate (about 0.014 SOL each on devnet). When the run ends it claims back every finished computation's rent and sweeps each user's balance to `SPIKE_REFUND_TO` (default `2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4`), with the deploy wallet paying the fees. What stays spent is the fees, Arcium's per-step fee and the three ledgers' rent: about 0.005 SOL a run on devnet. A run that crashes partway still gives back what it can. Don't add a test that funds accounts it then throws away.

## Circuits are hosted off-chain

The program registers each circuit as `CircuitSource::OffChain`. The source is a URL in the GitHub pre-release `arcium-circuits-spike-v1`, and the circuit's SHA-256 is compiled in by `circuit_hash!` from `build/<name>.hash`. ARX nodes fetch the file and refuse it if the hash differs. So nothing is uploaded on chain, which saves about 24.6 SOL of rent.

**After changing a circuit:**
1. Run `arcium build`.
2. Upload the four `build/*.arcis` files and a `SHA256SUMS` to a **new** release tag. Never replace the files under an existing tag: programs already deployed pin the old hashes.
3. Point `CIRCUIT_BASE_URL` in `programs/arcium_ledger/src/lib.rs` at the new tag.
4. Rebuild the program.

## Layout

| Path | Purpose |
|---|---|
| `encrypted-ixs/src/lib.rs` | Arcis circuits: `deposit`, `swap`, `settle_epoch`, `withdraw` |
| `programs/arcium_ledger/src/lib.rs` | Anchor program: queues, callbacks, `enter_exit_mode`, `exit_withdraw` |
| `tests/arcium_ledger.ts` | The end-to-end spike run, with timings |
