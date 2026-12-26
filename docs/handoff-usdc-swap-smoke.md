# Handoff: devnet USDC pass — make the agent produce a simulated swap

Written 2026-12-24, after the Phantom devnet run. Read first: `CLAUDE.md`,
[phantom-devnet-smoke-results.md](phantom-devnet-smoke-results.md) (what already passed and the six
findings), and `solana/README.md` › "Phantom on devnet".

## Goal

The Phantom run passed all eight steps, but **the `simulated` execution leg was never reached**:
every tick returned HOLD, so nothing touched `VaultSwapExecutor`, and the on-chain USDC cap was
never tested. This session's job is one recorded **simulated SWAP** on devnet, which also exercises
the USDC token leg and the per-mint cap.

## Why the last run could not swap

`agent/src/llm/model.ts:82` needs **both**:

1. `balances.USDC - levers.reserveFloorUsdc >= 10`, and
2. a target among SOL/ETH/NEAR that is in `allowedAssets` **and whose balance is exactly 0**.

The vault held 0.42 WSOL and no USDC, so both failed (SOL is skipped because it is non-zero; ETH and
NEAR have no devnet mint). The fix is the mirror image: **USDC in the vault, and zero SOL.**

## State as of 2026-12-24

- Wallet `2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4`, about **3.10 devnet SOL**.
- Vault `5NEiyMiRvb9iKgegEfYvvhSrVKWDP5j1da1tvP8snTcL` (program `6quxXmGYgUsDYEPPa9rAARPyFXb8bDgRL2ifiFaWuNDQ`):
  **0.42 WSOL, 0 USDC**, `delegate: null` (revoked). Stale `caps` and `maxTradesPerDay: 10` remain —
  inert, and overwritten by the next `set_delegate`.
- Both ATAs already exist, so no new rent: USDC `G6KQLnEtyjEgz7GCbYqaWY14X9b4uncd53RUPCqfFsWg`,
  WSOL `5ekkXwEijgsxbC135u2UPRE9NWDeQZj64XjE3V6XAgKk`.
- A strategy exists for this account. It was on 13 consecutive HOLDs against a
  `pauseAfterConsecutiveHolds` of 15, so **assume it has auto-paused and un-pause it.**
- `agent/.env`: `ENGINE=nearai` (restored), Helius devnet RPC in `SOLANA_RPC_URL`,
  `EXECUTION_ENABLED=0`, `MARKET=solana`.
- The deploy wallet `4SQPGm4K…DvPQ` still holds about 1.145 SOL. Untouched; leave it that way.

Read the live state any time, read-only:

```sh
cd agent && set -a && . ./.env && set +a && \
  pnpm exec tsx scripts/vault-state.ts 2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4
```

## Get devnet USDC

Circle's public faucet, <https://faucet.circle.com>, no account needed: pick **Solana Devnet**, paste
the wallet address. Reported limit is 20 USDC per address every 2 hours — unconfirmed against
Circle's own FAQ, so treat it as a hint. Coinbase's CDP faucet
(<https://portal.cdp.coinbase.com/products/faucet>) also covers Solana Devnet in smaller amounts.
The mint must be `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`, which is what `assets.ts` and the
on-chain cap both use. **20 USDC is plenty**; the swap will be about $19.90.

## Steps

1. **Faucet 20 USDC** to the wallet. Confirm it arrived before spending anything.
2. **Empty the vault of SOL.** Withdraw the whole 0.42 WSOL in the UI. The target asset must have a
   balance of exactly 0 or the mock picks nothing. Returns ~0.42 SOL, costs a fee.
3. **Deposit the USDC** into the vault (~20). Leave vault SOL at 0.
4. **Un-pause the strategy** and check its levers: risk preset **above `conservative`** (whose $5
   max-trade rejects the buy), `maxTradeUsd` ≥ the trade size, which is `min(100, USDC - 0.1)` ≈ 19.9,
   `allowedAssets` includes USDC and SOL.
5. **Re-set the delegate** (it was revoked). The delegate key is deterministic, so it is the same
   `7UkzM2tYg2h4B8UhNpdWsDjhshoptSzVcxZdwE8vdgbL` that already holds 0.01 SOL — but the top-up is
   unconditional, so this costs **another 0.01 SOL** and leaves it at 0.02. Verify the key the UI
   offers against the enclave's own derivation before signing:

   ```sh
   cd agent && pnpm exec tsx -e '
     import fs from "node:fs";
     import { hexToBytes } from "@noble/hashes/utils.js";
     import { keysFromRoot } from "./src/enclave/keys";
     const root = hexToBytes(fs.readFileSync("data/dev-root.key","utf8").trim());
     console.log(keysFromRoot(root).solanaDelegateFor("2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4").publicKey);
   '
   ```

6. **Watch one tick.** Expect `SWAP USDC → SOL` for about $19.90, a passing guardrail verdict, and a
   receipt recorded **`simulated`** — `VaultSwapExecutor` only sends on mainnet with
   `EXECUTION_ENABLED=1`. In the UI the activity log should show a TRADE, not a HOLD.
7. **Record it**: update [phantom-devnet-smoke-results.md](phantom-devnet-smoke-results.md), the
   ROADMAP item and `solana/README.md`.

## Engine choice

`ENGINE=nearai` is restored, so the tick now makes a real NEAR AI call on the user's credits and the
decision is **not deterministic** — it may well HOLD, which does not prove the leg. For a
deterministic result set `ENGINE=mock` and `MOCK_LLM=swap` in `agent/.env` for the run, then restore
`nearai`. **Ask the user which they want before starting**; the mock is free and certain, NEAR AI is
the production path.

## Gotchas carried over

- **Do not put a keyed RPC in any `NEXT_PUBLIC_*` var** — it is bundled into the browser's JS. The
  agent's `SOLANA_RPC_URL` is the safe place. The user rotates their own keys; give them the line to
  paste rather than asking for the key.
- **`pnpm dev` runs both under `pnpm --parallel`**: editing `app/.env.local` restarts Next.js and can
  kill the agent into an orphan that still holds :8080 with no log output. If the agent goes quiet,
  check `curl localhost:8080/healthz` for an advancing `lastTickAt` before assuming it is alive.
- The user usually runs `pnpm dev` in their **own terminal**, so its log is not readable from the
  session. Agree up front who watches the log.
- `EXECUTION_ENABLED=0` and devnet only. Never mainnet.
- Devnet SOL is scarce: state the cost before spending, and send leftovers to the user's wallet.

## Expected cost

About **0.011 SOL** net: 0.01 delegate top-up plus a few fees at 0.00008 each. The 0.42 withdrawn and
the 20 USDC come back; vault and ATA rent (~0.0027) stays locked while the accounts exist.

## 2026-12-23: unblocked

The E2EE 429 was scoped to `z-ai/glm-5.3-flash`'s TEE pool, not the key or the account (a fresh
key failed the same way). **`Qwen/Qwen3.8-27B` serves a working confidential endpoint** and
returns a valid strict-schema decision. To run the swap pass, set in `agent/.env`:

```
NEARAI_MODEL=Qwen/Qwen3.8-27B
TICK_SECONDS=60
```

`TICK_SECONDS=60` because the confidential call takes ~19s, close to the old 20s tick.

With 15 USDC in the vault and `maxTradeUsd` at $5, the model proposes `USDC -> SOL` for $5,
which is 33% of the vault and so clears the 70% allocation cap that blocked every mock proposal.
Then resume the strategy and watch for a `simulated` receipt -- the one unproven leg.
