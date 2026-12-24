# Handoff: live Phantom smoke test on devnet

Written 2026-12-23. Read first: `CLAUDE.md`, `solana/README.md` (the "Devnet" section), and the phase 4 row and "Next up → Solana vault" in `ROADMAP.md`.

## Goal

Run the app's whole Solana user path once, by hand, with a real Phantom wallet on devnet. Nobody has done this yet. Every check so far was scripted (`agent/scripts/vault-smoke.ts`) or ran on localnet. The user clicks through it in their browser. The session runs the app and agent, watches the logs, checks each step on chain, and writes down what broke.

**Path to test:**
1. The wallet picker lists Phantom.
2. Sign in.
3. Create a vault.
4. Deposit.
5. Set the agent as delegate.
6. One agent tick on `MARKET=solana`. It should be recorded as `simulated`, because nothing executes off mainnet.
7. Withdraw.
8. Revoke the delegate.

## State (2026-12-23)

- **Vault program on devnet:** `6quxXmGYgUsDYEPPa9rAARPyFXb8bDgRL2ifiFaWuNDQ`. `DEVNET_VAULT_PROGRAM_ID` in `packages/shared/src/vault.ts` names it, so the app and agent use it by default on devnet. `vault-smoke.ts` passes against it.
- **App env (`app/.env.local`):** already on devnet (`CHAIN=solana`, `NEXT_PUBLIC_SOLANA_CLUSTER=devnet`, `NEXT_PUBLIC_ALLOW_DEV_ENCLAVE=1`, `NEXT_PUBLIC_DEV_WALLET=0`). `NEXT_PUBLIC_SOLANA_RPC_URL` is unset, which means the public devnet RPC.
- **Agent env (`agent/.env`):** `CHAIN=solana`, `MARKET=solana`, `SOLANA_CLUSTER=devnet`, `SOLANA_RPC_URL=https://api.devnet.solana.com`, `EXECUTION_ENABLED=0`, and `ENGINE=nearai`, which makes real model calls with the user's key.
- **Devnet assets:** SOL, and Circle's devnet USDC (`SOLANA_ASSETS.devnet` in `packages/shared/src/assets.ts`).
- **Prices:** without `PYTH_API_KEY`, the agent prices from Jupiter's keyless price API. That's accepted on devnet, where trades are only simulated (decision of 2026-12-23).
- **Delegate top-up:** setting the delegate also sends `DELEGATE_FEE_TOPUP_LAMPORTS` = 0.01 SOL to the enclave's delegate key, for its fees.
- **Deploy wallet:** `4SQPGm4K…DvPQ` (`~/.config/solana/id.json`) holds about 1.145 devnet SOL. Treat it as scarce.
- **User's devnet wallet:** `2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4`. It is probably the Phantom account the user will test with; confirm with the user.

## Steps

1. **Before starting anything:** check the Phantom wallet's devnet balance. The run needs a few hundredths of a SOL: the vault's and its token accounts' rent, the 0.01 SOL delegate top-up, fees, and the deposit itself (keep it small, for example 0.02 SOL).
   - If the wallet is short, ask the user before sending. Then send only what's needed from the deploy wallet to `2H89…aB4`.
   - USDC is optional. A SOL-only vault exercises the whole path. For USDC, the user can get devnet USDC from Circle's faucet.
2. **Pick the engine with the user.**
   - `ENGINE=mock` is deterministic and free. `MOCK_LLM=rule` is the fear-driven starter buy. Known issue: its $100 buy is blocked by the max-trade guardrail unless the strategy's max-trade lever is above $100 (see the e2e item in ROADMAP). `hold` and `swap` are the other modes.
   - `ENGINE=nearai` is the production path, but uses the user's NEAR AI credits.
   - A HOLD tick still proves the loop; a simulated SWAP proves more.
3. **Start the app and agent:** `pnpm dev` (web on :3000 plus the agent). Keep its output in a log file in your scratchpad, and stop only the processes you started.
4. **Ask the user to set Phantom to devnet:** Settings → Developer Settings → Testnet Mode, then Solana Devnet. Then walk them through the path one step at a time.
5. **After each step, check it on chain** with `solana account` / `solana balance -u devnet`, or by decoding the vault with `decodeVault` from `@shade/shared`:
   - after **create**, the vault PDA exists with the right owner;
   - after **deposit**, the vault's balance went up;
   - after **set delegate**, the vault names the enclave's per-account delegate key and its caps, and the delegate key received 0.01 SOL;
   - after the **tick**, the agent log shows the vault read, the decision, the guardrail verdict and `simulated`, and the activity log in the UI shows it;
   - after **withdraw**, the funds are back in Phantom;
   - after **revoke**, the delegate is cleared.
6. **Write down every failure** with the step, the UI message, the agent log line and the transaction signature if there is one. Fix what's in scope, rerun only the failed step, and keep fixes small. Run `pnpm typecheck` and `pnpm test` after any code change.
7. **Record the result.** In `ROADMAP.md`, mark the "live Phantom (and Solflare) run on devnet" item done with the real date, or note what's blocking it, and add follow-ups. Add a short "Phantom on devnet" note to `solana/README.md`. If Solflare is installed, repeat the path with it, or leave it as a follow-up.

## Gotchas

- **The public devnet RPC rate-limits (HTTP 429).**
  - A dedicated RPC (the user has a Helius devnet URL) can go into the **agent's** `SOLANA_RPC_URL`. Ask the user for it; never write it into the repo or logs.
  - Do **not** put a keyed URL into `NEXT_PUBLIC_SOLANA_RPC_URL`: anything `NEXT_PUBLIC_*` is bundled into the browser's JavaScript.
- **Commitment:** a load-balanced RPC can lose a `processed` blockhash ("Blockhash not found"). Use `confirmed`.
- **Always pass `-u devnet`** (or `-u d`) to the Solana CLI. Its default RPC is mainnet.
- **CLI version:** the user's default Solana CLI is 3.1.10, which is fine for balances and account reads. Only deploying needs 4.x.
- **`grep` in this shell is ugrep;** use `/usr/bin/grep` for GNU flags.

## Rules for this work

- **Devnet SOL is scarce.**
  - Never fund throwaway accounts and keep the SOL.
  - Claim back rent where you can.
  - If SOL must be sent somewhere, send it to `2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4`.
  - State the expected cost before anything that spends devnet SOL.
- **No commits** unless the user asks. Don't print or copy `~/.config/solana/id.json`.
- **Stop only the processes you started.**
- **No mainnet:** keep `EXECUTION_ENABLED=0`.
