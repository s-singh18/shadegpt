# Arcium spike: the confidential ledger and its escape hatch

_Run 2026-12-21 on the Arcium localnet; circuits moved off-chain 2026-12-23. Devnet is not run yet ([below](#devnet-not-run-yet))._

Phase 2 of the [Solana + Arcium handoff](solana-arcium-handoff.md) asks two things. Can we build swap option C, our own MXE ledger of encrypted per-user balances that reveals only each epoch's net flow? And does the commitment escape hatch from phase 1 decision 4 work when the Arcium cluster stalls? The code is in [`spikes/arcium_ledger/`](../spikes/arcium_ledger/README.md), which sits outside the pnpm workspace.

## Verdict: go, on localnet

Every circuit and every exit path works end to end on Arcium 0.16.0. The full run is 6 tests, all passing:
- deposit, swap, settle, withdraw and refusals
- a stalled cluster, exit mode, and exits from the openings

Nothing found blocks option C. Three results change the design. They are in [What changes in the design](#what-changes-in-the-design).

What the spike leaves out on purpose:
- **Custody is two counters, not SPL token accounts.** The vault arrives in phase 4.
- **The price is a public argument**, not Pyth.
- **One pool and one cluster**: the localnet's two nodes with a trusted dealer.

## What we built

| Piece | What it does |
|---|---|
| `deposit` circuit | Adds a public amount to the user's `Enc<Mxe>` balances. Returns the new balances, an `Enc<Shared>` opening `(usdc, sol, salt, ok)` for the user, and the revealed commitment `SHA3-256(usdc ‖ sol ‖ salt)`. |
| `swap` circuit | Takes an encrypted order (side, amount) and the public price. Debits and credits, or changes nothing and says so only in the user's opening. Adds to the epoch's encrypted net-flow accumulator, then re-commits. |
| `settle_epoch` circuit | Reveals only the epoch's net USDC and SOL flow, then resets the accumulator. |
| `withdraw` circuit | Checks the balance covers a public amount and reveals one ok bit. The callback releases custody. |
| `enter_exit_mode` | Anyone may call it once a pending request is older than `stall_slots` and no callback has landed since. It is one-way, and from then on callbacks do nothing. |
| `exit_withdraw(usdc, sol, salt)` | Recomputes SHA3-256 on chain with the `sha3` crate (Solana's syscall is Keccak-256, which pads differently). Pays the opened balances plus any deposit still pending. |

## The six questions

1. **Offline `Enc<Shared>` decryption: yes.** Each user decrypts their opening with their own x25519 key and the MXE's public key, with no cluster involved. The test checks every opening against the expected balances and recomputes the on-chain commitment from it with `@noble/hashes`.
2. **SHA3-256 over secret values in a circuit: yes.** The revealed digest matches the client's. On cost, the circuit weights are below. `settle_epoch` has no hash and no user output, and it weighs 188 M ACU against 763 M for `deposit`. So the hash, the Shared re-encryption and the balance logic together cost at most about 575 M ACU per user step. Every user step still finishes in about 3.2 s on localnet.
3. **On-chain SHA3-256: cheap.** A whole `exit_withdraw` uses **20,201 CU**, including the hash, the checks and the payout. `enter_exit_mode` uses 5,750 CU.
4. **Latency and SOL per step (localnet):**

   | Step | Seconds | User pays (SOL) | Queue tx CU | Callback CU |
   |---|---|---|---|---|
   | deposit (warm) | 3.2–3.5 | 0.004666 | 119k–124k | 24.2k |
   | swap (refused) | 3.2 | 0.005529 | 131k–149k | 24.8k |
   | 3 swaps queued at once | 8.2 (all three) | — | — | — |
   | settle_epoch | 3.0–3.5 | 0.004121 | 115k | 23.2k |
   | withdraw | 3.2–3.3 | 0.004652 | 118k–150k | 24.2k |
   | exit_withdraw (no MPC) | 0.5 | 0.000010 | 20.2k | — |

   - **First runs are slower.** The first MPC call after start takes 6 s, and the first `settle_epoch` takes 15–17 s.
   - **The SOL is almost all refundable rent**, held in Arcium's computation account. After a computation finalizes, `claim_computation_rent` returned 4,652,320 lamports, the whole cost of a withdraw. Localnet may charge no Arcium computation fee, so devnet decides the real cost.
   - **The cluster submits and pays for the callbacks.**
5. **The 180-slot queue expiry: not seen.** With both nodes stopped, the queued withdrawal was still `queued` after 185 slots. `claim_computation_rent` refused it (`InvalidComputationStatus`) at 42 and at 185 slots.
   - When the nodes came back, **they ran the stale withdrawal and its callback landed, after exit mode had been entered.** Only the exit-mode check in the callback kept the exited ledger unchanged, and the test asserts that it did.
   - Once the computation finalized, its rent could be claimed.
   - I could not tell whether the documented expiry is simply not enforced on localnet, so devnet must check it.
6. **Batch net flow: works.** Three users queued swaps at once, and all three landed in one epoch. Settle revealed only `+300 USDC, −2 SOL`, never the individual orders. The pool's custody matches that net after every user has exited.

Circuit sizes and weights:

| Circuit | `.arcis` bytes | ACU |
|---|---|---|
| deposit | 2,901,783 | 762,585,562 |
| swap | 3,425,950 | 976,704,912 |
| settle_epoch | 218,850 | 187,864,700 |
| withdraw | 3,025,714 | 808,361,358 |

## What changes in the design

1. **Every callback must check exit mode.** A stalled cluster can come back and finish old work after exit mode is entered. A callback that moved custody or overwrote a commitment then would pay twice or break the openings users exit with. The spike's callbacks return early in exit mode. The production programs (phases 4–6) must do the same, and an audit should check it.
2. **The stall trigger stays our own timer.** Arcium's expiry is not something to build on. `enter_exit_mode` compares the oldest pending request's slot with the slot of the last callback (`stall_slots`, 7 days on mainnet, about 1.5 M slots). That is what the spike tests.
3. **Circuits live off-chain, pinned by hash (decided and done 2026-12-23).** Storing the four circuits in Solana accounts would lock about **24.6 SOL** in rent (8.8 SOL for `swap` alone).
   - **Where they are:** the GitHub pre-release [`arcium-circuits-spike-v1`](https://github.com/s-singh18/shadegpt/releases/tag/arcium-circuits-spike-v1), with a `SHA256SUMS` file. Circuits are not secret: they hold no keys and no data.
   - **How the hash is pinned:** each computation definition registers `CircuitSource::OffChain { source, hash }`. The hash is compiled in by `circuit_hash!` from `build/<name>.hash`, which is the SHA-256 of the `.arcis` bytes. ARX nodes fetch the file and refuse it on a mismatch (`OffChainCircuitHashMismatch`), so the host can make a circuit unavailable but cannot change it.
   - **What a host outage costs:** new MPC steps can't start, but `exit_withdraw` never touches the circuits, so the escape hatch still works.
   - **On localnet:** all six tests pass with the nodes fetching from GitHub, following its redirect. The first use of each circuit costs about a second for the fetch (deposit 7.0 s against 6.05 s); later steps run in about 2.8 s.
   - **Rebuilding a circuit changes its hash:** upload the files under a new tag and bump `CIRCUIT_BASE_URL` in the program.
   - **For mainnet:** revisit storing the circuits on chain once the audited circuits are frozen, to remove our hosting as an availability dependency.

## Facts checked (2026-12-21)

**Arcium**
- **Cluster offsets:** devnet **456**, mainnet **2026** ([deployment](https://docs.arcium.com/developers/deployment.md)). The latest release is **v0.16.0**, from 2026-10-23.
- **Mainnet:** the docs say Arcium "is currently live on Solana mainnet". Press called the February 2026 launch "Mainnet Alpha", with operator guardrails. Full permissionless mainnet is unconfirmed.
- **C-SPL:** not confirmed live on either cluster. It is absent from the docs, and the only repo is example skeletons, last pushed 2025-09. We don't depend on it.

**Solana**
- **Token-2022 confidential transfers:** the ZK ElGamal proof program is **re-enabled**. On mainnet it was activated at slot 424,224,000 (epoch 982), after the June 2025 shutdown. Devnet is re-enabled too.
- **Mainnet mints**, checked on chain (all now in `SOLANA_ASSETS`, except cbBTC and WBTC, which are for phase 5):
  - USDC: `EPjF…Dt1v`, 6 decimals
  - wSOL: `So11…1112`, 9 decimals
  - ETH (Wormhole Portal): `7vfC…voxs`, **8 decimals**
  - cbBTC: `cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij`, 8 decimals
  - WBTC (Wormhole Portal): `3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh`, 8 decimals
- **Devnet USDC:** `4zMM…JncDU` (Circle).
- **NEAR on Solana:** wNEAR `3ZLekZYq2qkZiSpnSvabjit34tUkjSwD1JFuW9as9wBG`, 9 decimals. It is not minted by Wormhole, and its issuer is unconfirmed. Liquidity is about $714k: a 1,000 wNEAR quote filled at 0% impact, but through a single venue. **We leave it out** (`mint: null`) until someone decides otherwise.

**Pyth**
- **Feed ids** (Hermes):
  - SOL `ef0d8b6f…b56d`
  - BTC `e62df6c8…5b43`
  - ETH `ff61491a…0ace`
  - USDC `eaa020c6…c94a`
  - NEAR `c415de8d…6750`
- **On-chain programs:** the receiver and push oracle use the same addresses on every network, and both run on devnet. Whether sponsored push feeds exist on devnet is unconfirmed.

**Jupiter**
- **API:** `https://api.jup.ag` (Swap V2 `/swap/v2/order`; v1 still answers). Calls work without a key at 0.5 requests a second, or at 1 a second with a free key. `lite-api` is being retired.
- **Devnet:** the swap API is **mainnet-only**. A devnet USDC quote returns `TOKEN_NOT_TRADABLE`, so phase 5 tests Direct swaps against mocks, plus a mainnet check that only fetches a quote.

## Devnet: not run yet

**Tried on 2026-12-23: the program cannot deploy as built.** The wallet was funded (4 devnet SOL), but two changes on devnet block it. The localnet does not have either of them, so the localnet run never showed them.

1. **Devnet accepts only SBPF v3 programs.** Feature `B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g`, *SIMD-0500: Disable deployment of SBPF v0, v1 and v2 programs*, is active on devnet since epoch 1224. Mainnet should be expected to follow.
   - The loader rejects our v0 build, and a v2 build too, with "Detected sbpf_version required by the executable which are not enabled".
   - Building v3 (`cargo-build-sbf --arch v3`, platform-tools v1.57) fails inside Arcium 0.16 itself. `arcium-anchor` 0.16.0 pulls in `solana-alt-bn128-bls` → `solana-nostd-sha256` 0.1.3, which declares `sol_sha256` as a raw `extern "C"`. That is a dynamic syscall import, which v3 forbids. The 4.x build tool refuses to link it ("undefined symbol: sol_sha256"); the 3.1 tool links it, and the verifier then rejects the file ("Invalid function at instruction 37279").
   - Solana CLI 3.1.10 can't read v3 files and doesn't know the v3 feature gates. It takes Agave 4.x (devnet runs 4.5.1; 4.4.2 is the newest with a macOS build).
2. **Devnet's cluster runs Arcium 0.20, not 0.16.** Arcium's devnet program (`Arcj82pX…`) was redeployed on 2026-12-22, the day 0.20.0-rc.3 and rc.4 were published. Its binary has 0.20-only instructions (`InitMxeMlKemKey`, `AcknowledgeRecoveryPairing`, `EvictMigratedComputation`). The IDL stored on chain says 0.10.2, but it is stale.
   - `arcium-anchor` 0.20 drops the BLS crate (and with it the bad syscall import) and adds `solana-falcon512`. That points to outputs now signed with Falcon-512, which a 0.16 program would fail to verify in every callback.
   - The queue, callback, computation-definition and MXE instructions are unchanged between the 0.16 and 0.20 IDLs; `ComputationDefinitionAccount` and `ArgumentRef` changed.

**So the devnet run needs the spike moved to Arcium 0.20** (CLI, `arcium-anchor`/`arcium-client`, anchor 1.2.2, `@arcium-hq/client`), built as SBPF v3, retested on localnet, and then deployed. 0.20 is a release candidate today.

**Cost:** about 1.9 SOL of rent for a 612 KB v3 program, plus a refundable buffer of the same size while it uploads, plus a few tenths for the MXE, definitions and test users (0.2 SOL each). The failed attempts cost under 0.01 SOL; the wallet holds 3.99 SOL.

**RPC:** the public devnet endpoint rate-limits a program upload (HTTP 429, "Max retries exceeded"). Use a dedicated one, such as a free Helius key, and `solana program deploy --buffer <keypair> --use-rpc`, which can resume an interrupted upload. `arcium deploy` can't resume: it wraps `anchor program deploy`, which drops the buffer's keypair.

Circuit storage costs nothing (see design change 3 above).

**The run, once ported:**
1. `solana program deploy` (Agave 4.x CLI) of the v3 build, then `arcium deploy --skip-deploy --cluster-offset 456 --recovery-set-size 4` to create the MXE, with a dedicated RPC.
2. The same test file, with `ARCIUM_CLUSTER_OFFSET=456`. Its setup reuses an existing pool and definitions, so a rerun works.

It measures latency and fees on a real cluster.

**What devnet cannot show:**
- **The escape-hatch test.** It needs the cluster stopped, so it runs only on localnet.
- **Whether the 180-slot expiry applies.** That needs a stalled cluster, so we can only ask Arcium about it.

## Gotchas met along the way

All are written up in the spike's [README](../spikes/arcium_ledger/README.md).
- **`arcium test` panics.** Anchor 1.0.2's `localnet` reads stdin and dies at EOF. Run `arcium localnet` with stdin held open, then run the tests yourself.
- **`anchor` calls hang while the localnet runs.** The running localnet's `anchor` process holds avm's `~/.avm/.platform-tools.lock`. Every other `anchor` call through the avm shim blocks on it, `arcium build` included. Put the real `anchor-1.0.2` binary first on `PATH`.
- **The update check can hang `arcium build` silently.** Set `ARCIUM_NO_UPDATE_CHECK=1`.
- **`macro_rules` hygiene.** Wrapping the Arcium account structs in `macro_rules` breaks seeds that name `payer`. Pass the field's identifier into the macro.
