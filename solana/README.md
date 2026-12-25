# shade_vault: the per-user Solana trading vault

The agent trades from a vault that each user owns. The user's wallet is the vault's authority and can always withdraw. The enclave holds a per-account **delegate** key, which can only swap, within caps the owner sets on chain.

This is an Anchor workspace. It sits outside the pnpm workspace, like `spikes/`.

| Program | What it is |
|---|---|
| `programs/shade_vault` | The vault |
| `programs/mock_swap` | A swap venue for tests. It is built only with the `localnet` feature and is never deployed anywhere else |

## The vault

- **State.** `Vault` is a PDA with seeds `["vault", owner]`. It holds:
  - the owner
  - an optional delegate
  - up to 4 `(mint, max_in_per_trade)` caps
  - `max_trades_per_day`, and today's count
  - an open-swap snapshot
  - `mode` (0 = plain; reserved for the Arcium encrypted ledger)
- **Tokens** sit in the vault PDA's own associated token accounts, so wallets, explorers and Jupiter's `destinationTokenAccount` work as they do for any account.
- **Deposit** is a plain token transfer into the vault's ATA. SOL is wrapped straight into the vault's wSOL ATA. No program instruction is involved.
- **`withdraw(amount)`** can be signed by the owner only, and pays only to an account the owner controls. It works whatever the delegate's state is, and there is no admin key.
- **`set_delegate(delegate, caps, max_trades_per_day)`** and **`revoke_delegate`** can be signed by the owner only.
- **Swaps use the flash-fill pattern Jupiter recommends for programs.** Each swap is one transaction: `begin_swap` → Jupiter's instructions → `end_swap`, all signed by the delegate.
  - `begin_swap` checks the caps and the daily count. It reads the instructions sysvar to check that every instruction before the matching `end_swap` comes from the allowlist (Jupiter v6, ComputeBudget and the ATA program; `mock_swap` under `localnet`). It then lends `amount_in` to the delegate's ATA.
  - `end_swap` requires the vault's output ATA to have grown by at least `min_out`. It returns any unspent input and counts the trade.
- **What a compromised delegate can lose:** it can route a swap through a bad pool, down to `min_out`. Its loss is bounded by `max_in × max_trades_per_day`.
  - A Pyth floor in `end_swap` is on the roadmap.
  - These caps sit on top of the enclave's guardrails (`packages/shared/src/guardrails.ts`), never in place of them.

**Balances and trades are public on chain.** The strategy itself stays sealed in the enclave. Encrypted balances (an Arcium MXE ledger, proven in `spikes/arcium_ledger`) are the next phase; see `docs/solana-arcium-handoff.md`.

The browser and the agent never use an Anchor client. Both build instructions with `packages/shared/src/vault.ts`, which is checked against the IDL in `packages/shared/test/fixtures/shade_vault.idl.json`. Copy that file from `target/idl/shade_vault.json` whenever the program's interface changes.

## Toolchain

Pinned to the versions in `spikes/arcium_ledger/README.md`:

- Rust 1.89.0 (`rust-toolchain.toml`)
- Solana / Agave CLI 3.1.10
- Anchor 1.0.2

`anchor-lang` and `anchor-spl` are pinned to `=1.0.2`, and `Cargo.lock` holds every anchor subcrate at 1.0.2. Newer subcrates fail to build against Anchor 1.0.2.

## Build and test

```sh
cd solana
npm install
npm run build   # anchor build -- --features localnet (both programs, mock_swap allowed)
npm test        # anchor test --skip-build --validator legacy: 13 tests on a local validator
```

`--validator legacy` makes Anchor start `solana-test-validator`. Without it, Anchor 1.0.2 tries to start surfpool.

**A build for any real cluster must leave out `--features localnet`.** That build drops `mock_swap` from the allowlist and switches `declare_id!` to the deployed id.

## Devnet

**Deployed 2026-12-23:** `6quxXmGYgUsDYEPPa9rAARPyFXb8bDgRL2ifiFaWuNDQ`. Its upgrade authority is the deployer's CLI key. `DEVNET_VAULT_PROGRAM_ID` in `packages/shared/src/vault.ts` names it, and the app and agent use it by default on devnet.

Devnet now **only accepts new deployments built for SBPF v3** (SIMD-0500; still inactive on mainnet). It refuses v0, v1 and v2 builds with "Detected sbpf_version required by the executable which are not enabled". Two things follow:

- **Build** with platform-tools v1.56, since the default tools have no v3 standard library:
  `npm run build:devnet` runs `cargo build-sbf --tools-version v1.56 --arch v3` and writes to `target/devnet/`.
- **Deploy** with a Solana CLI ≥ 4.0. The pinned 3.1.10 CLI refuses to load a v3 ELF. Anza's last macOS build is 4.3.0, from `https://release.anza.xyz/v4.3.0/solana-release-aarch64-apple-darwin.tar.bz2`; use its `bin/solana` for the deploy only. Then:

```sh
solana program deploy -u d --program-id .keys-devnet/shade_vault-keypair.json target/devnet/shade_vault.so
```

`.keys-devnet/` holds the devnet program keypair and is not in git. Once the program is deployed, it no longer matters: the upgrade authority controls upgrades.

**Smoke test on devnet.** The faucet is rate-limited, so a funded keypair pays, in hundredths of a SOL. It gets back everything except the vault's rent.

```sh
SOLANA_CLUSTER=devnet SOLANA_RPC_URL=https://api.devnet.solana.com FUNDER_KEYPAIR=~/.config/solana/id.json \
SOLANA_VAULT_PROGRAM_ID=6quxXmGYgUsDYEPPa9rAARPyFXb8bDgRL2ifiFaWuNDQ pnpm --filter agent exec tsx scripts/vault-smoke.ts
```

## Phantom on devnet

Run by hand on 2026-12-24 with a real Phantom wallet on devnet: wallet picker, sign-in, create
vault, deposit, set delegate, an agent tick, withdraw and revoke all pass, each checked on chain.
Signatures and findings: [../docs/phantom-devnet-smoke-results.md](../docs/phantom-devnet-smoke-results.md).

Two things to know before repeating it:

- **Create a strategy before setting the delegate.** The enclave publishes its delegate key only for
  accounts that already have an opened strategy, so a fresh vault shows "Waiting for the agent's
  delegate key" until one exists.
- **A SOL-only vault can only ever HOLD**, so the simulated-swap leg stays untested. The mock model
  buys only *with* USDC, and only an asset it holds none of. For a swap, fund the vault with devnet
  USDC and no SOL, and pick a risk preset above `conservative`, whose $5 max-trade rejects the
  mock's buy.

## Localnet against the app and agent

```sh
# 1. A validator with the vault preloaded at its localnet id
solana-test-validator -r --bpf-program CwM26Q7SXMuDoDzzoU8nW5qUuxZakr4VQTnbhHtBuo72 target/deploy/shade_vault.so

# 2. Our own builders against the real program: create, deposit, delegate, withdraw, revoke
pnpm --filter agent exec tsx scripts/vault-smoke.ts

# 3. The app and agent on localnet
#    app:   NEXT_PUBLIC_SOLANA_CLUSTER=localnet NEXT_PUBLIC_SOLANA_RPC_URL=http://127.0.0.1:8899
#    agent: SOLANA_CLUSTER=localnet SOLANA_RPC_URL=http://127.0.0.1:8899 MARKET=solana
```

On localnet the only tradable asset is SOL, unless you create a USDC-like mint and name it in `NEXT_PUBLIC_SOLANA_USDC_MINT` and `SOLANA_USDC_MINT`.

Off mainnet, the agent's trades are priced at the reference price and recorded as `simulated`. Prices come from Pyth when `PYTH_API_KEY` is set, and from Jupiter's price API otherwise. Jupiter, the only swap venue, runs on mainnet only.

## Keys

`keys/*.json` are **localnet-only** program keypairs. They fix the program ids that `Anchor.toml`, `declare_id!` and `LOCALNET_VAULT_PROGRAM_ID` agree on. Never deploy them to devnet or mainnet. For a new cluster, generate a fresh keypair and put its address in the `#[cfg(not(feature = "localnet"))] declare_id!` in `lib.rs`. Don't run `anchor keys sync`: it would overwrite the localnet id. Build with `npm run build:devnet` (Anchor's own key check reads only the first `declare_id!`, so `anchor build` needs `--ignore-keys`). Then set `NEXT_PUBLIC_VAULT_PROGRAM_ID` and `SOLANA_VAULT_PROGRAM_ID`, or add the id to `defaultVaultProgramId`.
