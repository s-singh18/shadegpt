# Handoff: real swap execution on devnet

_Written 2026-12-23, after the Phantom devnet smoke test passed with a **simulated** swap._

## The question this answers

The smoke test ended with `SIMULATED $3.50 USDC → SOL`. **Nothing was sent.** There is no signature,
no balance change: the agent priced the trade at the oracle and stopped. The goal now is to see real
`USDC → SOL` and `SOL → USDC` swaps land on devnet. Privacy is explicitly **not** required for this —
the strategy may stay sealed, but the swap itself can be in the clear.

## State at handoff

| thing | value |
| --- | --- |
| wallet | `2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4` (~3.5 SOL) |
| vault PDA | `5NEiyMiRvb9iKgegEfYvvhSrVKWDP5j1da1tvP8snTcL` |
| vault holdings | **15 USDC, 0 SOL** |
| vault program (devnet) | `6quxXmGYgUsDYEPPa9rAARPyFXb8bDgRL2ifiFaWuNDQ` |
| delegate | `7UkzM2tYg2h4B8UhNpdWsDjhshoptSzVcxZdwE8vdgbL`, caps USDC `max_in` 50, WSOL `max_in` 0.25, 10 trades/day |
| devnet USDC mint | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` |
| agent | `ENGINE=nearai`, `NEARAI_MODEL=Qwen/Qwen3.8-27B`, `TICK_SECONDS=60`, `EXECUTION_ENABLED=0` |

Note the vault holds **no SOL**, so `SOL → USDC` cannot be tested until SOL (as WSOL) is deposited.

## Why nothing executes today: three stacked blockers

**1. The agent refuses to send off mainnet.** `agent/src/adapters/solanaVault.ts:329-332`:

```ts
if (this.cfg.solana.cluster !== "mainnet-beta") {
  return { status: "simulated", ..., note: `No swap venue on ${this.cfg.solana.cluster}: priced at the oracle, not sent.` };
}
```

A hard cluster check, before `EXECUTION_ENABLED` is even consulted.

**2. The route is Jupiter, and Jupiter is mainnet-only.** The executor re-quotes via
`market.jupiterQuote()` and builds the transaction from Jupiter's `/swap/v1/swap-instructions`.
There is no devnet Jupiter deployment, so this cannot be pointed at devnet.

**3. The deployed program's allowlist would reject any other venue.** `solana/programs/shade_vault/src/lib.rs:48-63`:

```rust
const JUPITER_V6: Pubkey = pubkey!("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
const COMPUTE_BUDGET: Pubkey = pubkey!("ComputeBudget111111111111111111111111111111");
#[cfg(feature = "localnet")]
const MOCK_SWAP: Pubkey = pubkey!("sRBWN8uvaJNH2WYARBGPhXWZoo7Hz6kHDwewpP8Cvak");
```

`begin_swap` requires every instruction between it and `end_swap` to be on this list
(`ProgramNotAllowed` otherwise). `MOCK_SWAP` is compiled **out** of the devnet build. So even a
hand-built Orca swap would be rejected on chain by the program as deployed.

**Blocker 3 is the decisive one: it cannot be worked around from the agent. It needs a program change
and a devnet redeploy.**

## Options

### A. Localnet with `mock_swap` — free, already built, not devnet

`solana/programs/mock_swap` exists and the 13 localnet tests already drive
`begin_swap → mock_swap → end_swap` with the real delegate signing and real token movement. This
proves the entire execution path except "it was devnet". Zero SOL, zero new code.

Take this first if the goal is *behavioural* confidence in the swap path.

### B. Ship `mock_swap` to devnet behind a `devnet` feature — recommended for a true devnet run

1. Add a `devnet` feature in `shade_vault/Cargo.toml`; gate `MOCK_SWAP` on `any(feature = "localnet", feature = "devnet")`.
2. Build and deploy `mock_swap` to devnet (SBPF v3, Agave 4.3.0 CLI — see `solana/README.md`).
3. Rebuild `shade_vault` with `--features devnet` and **upgrade** the existing devnet program
   (cheaper than a fresh deploy; the upgrade authority is already yours).
4. In the agent, replace the mainnet gate with a cluster-aware venue: on devnet, quote at the oracle
   as now but build `mock_swap` instructions instead of Jupiter's, then let the existing
   `buildVaultSwapInstructions` wrap them.
5. Set `EXECUTION_ENABLED=1` with `SOLANA_CLUSTER=devnet`.

Gives real transactions, real `begin_swap`/`end_swap` checks, real delegate signatures, real SPL
movement, both directions. Cost: one program deploy plus one upgrade in devnet SOL (budget ~1-3 SOL;
**confirm before spending** — reclaim with `solana program close` afterwards).

Risk to weigh: a `devnet` feature that allowlists a mock venue must never be built for mainnet. Keep
the mainnet build path (`npm run build:devnet` is misnamed for this) explicit and tested.

### C. Allowlist Orca Whirlpools — real AMM, more work

Orca's Whirlpools program has **the same id on devnet and mainnet**,
`whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc`, so one allowlist entry covers both. That is also the
catch: adding it widens the **mainnet** attack surface, so it is a real security decision, not a test
convenience. `end_swap` already bounds the outcome (`min_out`), which is the mitigation.

You would also need a devnet Whirlpool holding the devnet USDC mint above against WSOL, with
liquidity. Existing devnet pools generally use Orca's own test mints, so expect to create and seed a
pool yourself — more devnet SOL and a chunk of work.

### D. Mainnet with dust — rejected

Real Jupiter, real fills, no code change. But it spends real money and the standing instruction for
this project is no mainnet. Not recommended.

## Recommended order

1. **A** to confirm the path end to end for free.
2. **B** for the devnet run you actually asked for, both directions.
3. **C** later, as the real-venue step, bundled with the mainnet readiness work.

## Before SOL → USDC can be tested

The vault holds no SOL. Deposit WSOL (the smoke test used the deposit flow at ~0.02-0.6 SOL) and keep
it under the delegate's `max_in` of 0.25 WSOL per trade, or raise that cap with `set_delegate`.
**Ask before spending devnet SOL**, and state the expected cost first.

## Still open from the last session

- Rotate the Helius API key (it passed through a chat transcript).
- Repeat the wallet run with **Solflare**.
- Pre-existing lint failure, untouched and out of scope: `app/components/agents/ActivityLog.tsx:76`.
