# Arcium spike: the confidential ledger and its escape hatch

_Run 2026-12-21 on the Arcium localnet; circuits moved off-chain 2026-12-23; ported to Arcium 0.20.0-rc.4 and run on **devnet** 2026-12-23 ([below](#devnet-run-2026-12-23-arcium-0200-rc4))._

Phase 2 of the move to Solana with Arcium ([ROADMAP.md](../ROADMAP.md)) asks two things. Can we build swap option C, our own MXE ledger of encrypted per-user balances that reveals only each epoch's net flow? And does the commitment escape hatch from phase 1 decision 4 work when the Arcium cluster stalls? The code is in [`spikes/arcium_ledger/`](../spikes/arcium_ledger/README.md), which sits outside the pnpm workspace.

## Verdict: go, on localnet and devnet

Every circuit and every exit path works end to end on the localnet, first on Arcium 0.16.0 and again on 0.20.0-rc.4. On devnet, every MPC step runs against Arcium's real cluster (offset 456) at the same latency as on localnet, about 3.5 s, for about 0.00001 SOL of Arcium fee per step plus refundable rent. The full run is 6 tests, all passing:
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
4. **Latency and SOL per step (localnet, Arcium 0.16; devnet numbers are [below](#devnet-run-2026-12-23-arcium-0200-rc4)):**

   | Step | Seconds | User pays (SOL) | Queue tx CU | Callback CU |
   |---|---|---|---|---|
   | deposit (warm) | 3.2–3.5 | 0.004666 | 119k–124k | 24.2k |
   | swap (refused) | 3.2 | 0.005529 | 131k–149k | 24.8k |
   | 3 swaps queued at once | 8.2 (all three) | — | — | — |
   | settle_epoch | 3.0–3.5 | 0.004121 | 115k | 23.2k |
   | withdraw | 3.2–3.3 | 0.004652 | 118k–150k | 24.2k |
   | exit_withdraw (no MPC) | 0.5 | 0.000010 | 20.2k | — |

   - **"User pays"** is the balance change of the computation's payer. The test's provider wallet pays the transaction fees (10,000 lamports for a user's two signatures), so they are not in this column.
   - **On the 0.20 localnet** the numbers are the same within noise: deposit 2.8–3.5 s at 0.004666 SOL, settle 2.7 s, three concurrent swaps 8.4 s, queue tx 116k–138k CU, callbacks 23.5k–25.1k CU, `exit_withdraw` 19.9k CU, `enter_exit_mode` 5.4k CU.
   - **First runs are slower.** The first MPC call after start takes 6 s, and the first `settle_epoch` takes 15–17 s.
   - **The SOL is almost all refundable rent**, held in Arcium's computation account. After a computation finalizes, `claim_computation_rent` returned 4,652,320 lamports, the whole cost of a withdraw. Localnet charges a flat 10,000 lamports on top of the rent. Devnet's fee is measured [below](#devnet-run-2026-12-23-arcium-0200-rc4).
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
- **Cluster offsets:** devnet **456**, mainnet **2026** ([deployment](https://docs.arcium.com/developers/deployment.md)). The latest release then was **v0.16.0**, from 2026-10-23. **0.20.0-rc.3 and rc.4** came out on 2026-12-22, and devnet's cluster runs 0.20.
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

## Devnet run (2026-12-23, Arcium 0.20.0-rc.4)

**Result: 5 of 5 tests pass on devnet** against Arcium's devnet cluster (offset 456): setup, deposits, three concurrent swaps netted in one epoch, a refused swap, and a withdrawal plus a refused one. The escape-hatch test is skipped there, because it has to stop the cluster. Program `8XRNa6AsrEGFptYaKZ8VjBKw8CkeKJ8YuWEte5ndS8xr`, MXE initialized with a recovery set of 4.

| Step | Seconds | Payer's SOL | Of which Arcium fee (lamports) | Queue tx CU | Callback CU |
|---|---|---|---|---|---|
| settle_epoch (first, incl. the one-time signer PDA) | 4.5 | 0.001887 | 10,187 | 127k | 22.9k |
| deposit | 3.5–4.4 | 0.001733 | 10,762 | 122k–131k | 23.8k |
| 3 swaps queued at once | 8.7 (all three) | — | — | — | — |
| settle_epoch | 3.5 | 0.001534 | 10,187 | 113k | 22.9k |
| swap (refused) | 3.2 | 0.002053 | 10,976 | 129k | 24.3k |
| withdraw (ok or refused) | 3.4–3.8 | 0.001728 | 10,808 | 125k | 23.7k |

- **Latency is the same as on localnet:** about 3.5 s per step, and 8.7 s for three swaps queued at once.
- **Cost:** each step locks the computation account's rent and pays Arcium a fee of **10,000 lamports + 1 lamport per million ACU**. That formula matches all four circuits to the lamport. The rent is the refundable part: `claim_computation_rent` on a finished `settle_epoch` returned exactly the account's rent (1,519,250 lamports) and closed it, and the fee stayed with Arcium.
  - The real cost of a step is the fee (about 0.00001 SOL) plus transaction fees: 5,000 lamports a signature, and 5,000 more to claim the rent back.
  - Devnet's rent is about 2,575 lamports a byte against 6,960 on localnet. That is why the payer's column is about 0.37× localnet's.
- **Deploy cost:**

  | Item | SOL |
  |---|---|
  | The v3 program (603,152 bytes), rent | 1.5536 |
  | Deploy transactions | 0.0036 |
  | Buffer | 0 (refunded when the deploy finished) |
  | `arcium deploy --skip-deploy` (MXE, key recovery material) | 0.0519 |
  | A full test run, including 0.2 SOL to each of 3 throwaway users, who kept it | about 0.61 |

  That 0.2 SOL per user was far more than needed, and it was lost with the users' keys. Since then the test funds each user with only what its steps lock (about 0.014 SOL on devnet), claims back every computation's rent, and sweeps what is left to a wallet. That brings a devnet run down to about 0.005 SOL. On localnet, 90% of what the users were funded with came back.

  The wallet went from 3.99 to 1.77 SOL, including one failed run.
- **Circuits:** the four computation definitions point at the `arcium-circuits-spike-v1` release, and the devnet nodes fetched and hash-checked them from GitHub. The 0.20 compiler produced byte-identical `.arcis` files, so the hashes and the release did not change.

**What the port took:**
- **Why it was needed:** devnet accepts only SBPF v3 programs (SIMD-0500, feature `B8JJXCy5…o83g`, active since epoch 1224). Arcium 0.16 can't build v3: `solana-nostd-sha256` declares `sol_sha256` as a raw `extern "C"`. Devnet's cluster also runs Arcium 0.20, which signs outputs with Falcon-512.
- **The bump:**
  - `arcium-anchor`, `arcium-client` and `arcium-macros` `=0.20.0-rc.4`, `arcis` 0.20.0-rc.4, and `@arcium-hq/client` 0.20.0-rc.4.
  - `anchor-lang` 1.2.2 with `default-features = false` and the `solana-v4` feature.
  - Rust 1.97.1.
  - The template's `[profile.release.package.solana-falcon512] overflow-checks = false`.
- **The program code did not change.** The 0.16 → 0.20 IDL changes are additive: `ComputationDefinitionAccount.created_slot` and `ArgumentRef::MlKemCiphertext`. No dependency declares a raw `sol_*` syscall any more.
- **Build:** Anchor 1.2.2 builds `--arch v3` by default (platform-tools v1.57), so `arcium build` gives a v3 file (`e_flags` 0x3). It was deployed with Agave 4.4.2's CLI through a saved buffer (`solana program deploy --buffer … --use-rpc`), then `arcium deploy --skip-deploy`.
- **Test changes:**
  - Callbacks are now **version 1 transactions**, which web3.js 1.x refuses to decode, so the test reads fee and CU from a raw `getTransaction` (`maxSupportedTransactionVersion: 1`, base64).
  - The provider uses `confirmed`, because a `processed` blockhash from Helius's load-balanced RPC was unknown to the node that simulated the transaction ("Blockhash not found").
  - The custody check is relative to the pool's balance before the run, so a reused pool passes.
- **Localnet on 0.20: 6 of 6 pass**, escape hatch included. The 0.20 localnet adds a backup cluster (two more nodes and a trusted dealer). With the primary nodes stopped, the backup did **not** pick up the stalled computation: it stayed `queued` past 185 slots and finalized when the primary returned, as on 0.16.

**What devnet cannot show:**
- **The escape-hatch test.** It needs the cluster stopped, so it runs only on localnet.
- **Whether the 180-slot expiry applies.** That needs a stalled cluster, so we can only ask Arcium about it.

**Still open:** 0.20 is a release candidate, so re-pin and rerun at 0.20 GA. Mainnet should be expected to require SBPF v3 too. The public devnet RPC rate-limits program uploads (HTTP 429), so deploys use a dedicated RPC (Helius); keep its key out of the repo and logs.

## Gotchas met along the way

All are written up in the spike's [README](../spikes/arcium_ledger/README.md).
- **`arcium test` panics.** Anchor 1.0.2's `localnet` reads stdin and dies at EOF. Run `arcium localnet` with stdin held open, then run the tests yourself.
- **`anchor` calls hang while the localnet runs.** The running localnet's `anchor` process holds avm's `~/.avm/.platform-tools.lock`. Every other `anchor` call through the avm shim blocks on it, `arcium build` included. Put the real `anchor-1.0.2` binary first on `PATH`.
- **The update check can hang `arcium build` silently.** Set `ARCIUM_NO_UPDATE_CHECK=1`.
- **`macro_rules` hygiene.** Wrapping the Arcium account structs in `macro_rules` breaks seeds that name `payer`. Pass the field's identifier into the macro.
