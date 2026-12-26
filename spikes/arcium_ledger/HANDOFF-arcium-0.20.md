# Handoff: port the Arcium spike to 0.20 and run it on devnet

> **Done 2026-12-23.** Ported to 0.20.0-rc.4, 6/6 on the 0.20 localnet, 5/5 on devnet (escape hatch skipped there). Results are in `docs/arcium-spike.md` ("Devnet run"); the toolchain is in this folder's README. Kept for the record.

Written 2026-12-23. Read first: `CLAUDE.md`, `docs/arcium-spike.md` (the "Devnet" section especially), `spikes/arcium_ledger/README.md`, and the phase 2 row in `ROADMAP.md`.

## Goal

Finish ShadeGPT's Solana **phase 2**: run the Arcium ledger spike (`spikes/arcium_ledger/`) on **devnet** and record real latency and fees. It already passes 6/6 on localnet with Arcium 0.16. Devnet needs a port first.

## Why it can't deploy as is

1. **Devnet only accepts SBPF v3 programs.** SIMD-0500 (*Disable deployment of SBPF v0, v1 and v2 programs*, feature `B8JJXCy5…o83g`) has been active since epoch 1224.
   - The loader rejects our v0 and v2 builds with "Detected sbpf_version required by the executable which are not enabled".
   - The localnet validator doesn't have this gate, which is why localnet never showed it.
2. **Arcium 0.16 can't build v3.** `arcium-anchor 0.16.0` → `solana-alt-bn128-bls 0.1.0` → `solana-nostd-sha256 0.1.3`, which declares `extern "C" fn sol_sha256`. That's a dynamic syscall import, which v3 forbids.
   - With cargo-build-sbf 3.1.10 and platform-tools v1.57, it links, then fails verification: "Invalid function at instruction 37279".
   - With cargo-build-sbf 4.5.0 (from Agave 4.4.2), it fails to link: "undefined symbol: sol_sha256".
3. **The devnet cluster runs Arcium 0.20.** The Arcium program `Arcj82pX7HxYKLR92qvgZUAd7vGS1k4hQvAFcPATFdEQ` was redeployed 2026-12-22.
   - Its binary has 0.20-only instructions: `InitMxeMlKemKey`, `AcknowledgeRecoveryPairing`, `EvictMigratedComputation`.
   - The IDL stored on chain says 0.10.2. That's stale; ignore it.
   - `arcium-anchor 0.20.0-rc.4` drops the BLS crate and adds `solana-falcon512`, so output signatures are most likely Falcon-512 now. A 0.16 program would fail every callback.
4. **The Solana CLI is too old.** 3.1.10 can't parse v3 ELFs and doesn't know the v3 feature gates. Use Agave **4.x** (devnet runs 4.5.1). 4.4.2 is the newest with a macOS build on GitHub; 4.5.x darwin tarballs return 404 on release.anza.xyz.

## Version facts (checked 2026-12-23)

- **Crates:** `arcium-anchor 0.20.0-rc.4` pins `anchor-lang =1.2.2`, `arcium-client =0.20.0-rc.4`, `arcium-macros =0.20.0-rc.4`, `solana-falcon512 ^0.2.1`, `solana-instructions-sysvar ^4`.
- **npm:** `@arcium-hq/client` 0.20.0-rc.4.
- **IDL diff, 0.16 → 0.20:** these are identical: `queue_computation`, `init_computation_definition`, `claim_computation_rent`, `callback_computation`, `init_mxe_part1/2`, `MXEAccount`, `CircuitSource`, `OffChainCircuitSource`. These **changed**: `ComputationDefinitionAccount`, `ArgumentRef`. The tests read `computationDefinitionAccount.circuitSource`; check that still works.
- **Current toolchain:** Rust 1.100.1, Solana CLI 3.1.10 (`~/.local/share/solana/install/active_release/bin`), Anchor 1.0.2 via avm, Arcium CLI 0.16.0. Platform-tools v1.51 through v1.57 are cached in `~/.cache/solana/`; v1.57 has the `sbpfv3` sysroot and v1.52 doesn't. platform-tools v1.59 (2026-12-17) also exists.

## Steps

1. Install the Arcium 0.20.0-rc.4 CLI (see Arcium's install docs; it was installed with their installer before). Install Anchor 1.2.2 **alongside** 1.0.2, and don't change the avm default without asking.
2. Get an Agave 4.x CLI. `.../agave-4.4.2/solana-release/bin/` in the old session's scratchpad may be gone; re-download from `https://github.com/anza-xyz/agave/releases/download/v4.4.2/solana-release-aarch64-apple-darwin.tar.bz2` into its own folder. Don't replace the user's installed 3.1.10 without asking.
3. Bump the program's `Cargo.toml` to arcium 0.20.0-rc.4 / anchor 1.2.2, and `package.json` to `@arcium-hq/client` 0.20.0-rc.4. Fix compile errors and the two changed types. Then check the lockfile for any other crate that declares a raw `extern "C" fn sol_*`; v3 needs every syscall to come through `solana-define-syscall`.
4. Rebuild the circuits with the 0.20 `arcium build`. If the `.arcis` hashes change, publish a **new** GitHub release tag (for example `arcium-circuits-spike-v2`) and bump `CIRCUIT_BASE_URL` in `programs/arcium_ledger/src/lib.rs`. Never replace files under an existing tag. The README has the steps. `gh` isn't installed; the last release was made through the GitHub REST API.
5. Build the program as v3: `cargo-build-sbf --arch v3` (from the 4.x toolchain if needed), or via `arcium build` if 0.20 does it. Check that `e_flags == 0x3` at ELF offset 48.
6. **Localnet first.** Run the 6 tests on the 0.20 localnet (`/private/tmp/.../scratchpad/run-spike.sh` is the old runner script; README documents the same steps). Expect all 6 to pass.
7. **Devnet.**
   - `solana program deploy target/deploy/arcium_ledger.so --program-id target/deploy/arcium_ledger-keypair.json --buffer <saved buffer keypair> --keypair ~/.config/solana/id.json -u <HELIUS_URL> --use-rpc --max-sign-attempts 50 --with-compute-unit-price 20000`, using the 4.x CLI.
   - Then `arcium deploy --skip-deploy --keypair-path ~/.config/solana/id.json --cluster-offset 456 --recovery-set-size 4 --rpc-url <HELIUS_URL>`.
   - Then run the test: `ARCIUM_CLUSTER_OFFSET=456 ANCHOR_PROVIDER_URL=<HELIUS_URL> ANCHOR_WALLET=~/.config/solana/id.json npx ts-mocha -p ./tsconfig.json -t 3000000 tests/arcium_ledger.ts`.
   - On devnet the escape-hatch test is skipped automatically. Setup reuses an existing pool and definitions, so reruns are safe. Each test user gets 0.2 SOL from the deploy wallet.
8. Record the devnet numbers in `docs/arcium-spike.md` (replace the "Devnet: not run yet" section). Move the ROADMAP phase 2 row to **Completed** with the real date. Run `pnpm typecheck` and `pnpm test` (the spike is outside the workspace, but this is the repo rule).

## State and resources

- **Program id:** `8XRNa6AsrEGFptYaKZ8VjBKw8CkeKJ8YuWEte5ndS8xr` (keypair in `target/deploy/`). Not deployed on devnet.
- **Deploy wallet:** `4SQPGm4Kk5etc1a953LWTAEjzERKEzscnfGJHcNKDvPQ` (`~/.config/solana/id.json`). It holds **3.99 devnet SOL**, and no buffers are open. A 612 KB v3 program needs about 1.9 SOL of rent, plus an equal refundable buffer while it uploads.
- **`target/deploy/arcium_ledger.so`** is currently a **bad v3 build** (v1.57 tools; it fails verification). Rebuild it. The last good v0 build, for localnet only, was copied to the old scratchpad as `arcium_ledger.v0.so`.
- **RPC:** the public devnet endpoint rate-limits program uploads (429). Ask the user for their Helius devnet URL; don't write it into the repo or into logs.
- **`arcium deploy`** wraps `anchor program deploy`, which loses the buffer keypair, so it can't resume. Use `solana program deploy --buffer` for the program, then `arcium deploy --skip-deploy`.

## Gotchas

- **The Solana CLI default RPC is mainnet** (`~/.config/solana/cli/config.yml`). Always pass `-u` explicitly. Don't change the user's config without asking.
- **avm lock:** while `arcium localnet` runs, its anchor holds `~/.avm/.platform-tools.lock`, so any other `anchor` call through the avm shim hangs. Put a symlink to the real binary (`~/.avm/bin/anchor-<ver>`) first on PATH.
- **The localnet needs about 20 s of warm-up** after "Arx nodes are online", or the first transaction fails with "Blockhash not found".
- **`grep` in this shell is ugrep;** use `/usr/bin/grep` for GNU-style flags.

## Rules for this work

- No commits unless the user asks. Don't print or copy `~/.config/solana/id.json`.
- Stop only the processes you started.
- Keep `ROADMAP.md` current with real dates (CLAUDE.md rule 1).
