# Handoff: finish the NEAR → Solana move (phase 4 follow-ups)

_Written 2026-12-23, at the end of the session that built phase 4._ Read `CLAUDE.md` first; its rules apply. Then read, as needed:

- `ROADMAP.md`: the "Solana phase 4" row under In progress, and the "Solana vault (phase 4)" list under Next up
- `solana/README.md`: the vault design, the devnet deploy, and the SBPF v3 build
- `docs/solana-arcium-handoff.md`: why the vault is plain now and Arcium comes next

## Where things stand

- **Branch `private-defi-solana`. Nothing from phase 4 is committed.** The working tree holds all of it: deleted NEAR files, the new `solana/` workspace, and the shared, app and agent changes. Commit only when the user asks.
- **Another session works in parallel** on the Arcium spike (`spikes/arcium_ledger`). It has moved that spike to Anchor 1.2.2 and Agave 4.4.2, and it also edits `ROADMAP.md`. Re-read ROADMAP before you edit it, and don't revert its changes.
- **The app is Solana-only.** Wallet Standard runs through our own picker (`app/lib/client/solanaWallet.ts`, `walletPicker.ts` and `components/WalletPicker.tsx`). The NEAR wallet and the NEAR-only UI are deleted, and the app refuses `CHAIN=near`. The agent keeps its NEAR backend behind `CHAIN=near`, marked deprecated. **Keep it:** the user wants the option to bring NEAR back.
- **The vault program is deployed on devnet** at `6quxXmGYgUsDYEPPa9rAARPyFXb8bDgRL2ifiFaWuNDQ`.
  - `DEVNET_VAULT_PROGRAM_ID` in `packages/shared/src/vault.ts` names it, and the app and agent use it by default on devnet.
  - `agent/scripts/vault-smoke.ts` passed every on-chain step against it: create, deposit, set delegate, a stranger's withdraw refused, withdraw and revoke.
  - Its upgrade authority is the user's CLI key (`4SQP…DvPQ`), which holds about 1.14 devnet SOL.
  - Devnet accepts only SBPF v3. Build with `cd solana && npm run build:devnet`. Deploy with a Solana CLI ≥ 4.0: the pinned 3.1.10 refuses v3, and Anza's last macOS build is 4.3.0.
- **Agent on devnet** (`agent/.env`): `CHAIN=solana`, `MARKET=solana`, `SOLANA_CLUSTER=devnet`.
  - Prices come from Jupiter's keyless `/price/v3`, using mainnet mints. **The user doesn't want a Pyth key for now.**
  - Trades are `simulated` off mainnet, because Jupiter runs on mainnet only.
- **App** (`app/.env.local`): `CHAIN=solana`, `DEPOSITS=live`, `NEXT_PUBLIC_SOLANA_CLUSTER=devnet`, `NEXT_PUBLIC_DEV_WALLET=0`.
  - The user signs in with Phantom in Testnet Mode, on Solana devnet. Sign-in works.
- **Checks:** `pnpm typecheck` is clean. `pnpm test` passes: shared 124, app 56, agent 216. `pnpm lint` shows only the existing `ActivityLog.tsx` `Date.now` purity error. Playwright passes 2 of 3; the Copilot flow fails, a known issue recorded in ROADMAP.

## Latest state (2026-12-23, end of the bug-fix session)

- **Committed `90357ed`:** the CSP follows the configured RPC, vault read errors show, and Holdings falls back to the vault's on-chain balances. See "Bugs to fix first" below.
- **Uncommitted, SOL-first account balances:** `shownAssets()` in `app/lib/client/solana.ts` is the one display rule. SOL always shows; any other asset with a mint on this cluster (devnet USDC) shows only while it's held; NEAR never shows.
  - It's used by the drawer's wallet line, its vault line, `Holdings` (both the snapshot and the on-chain fallback) and `VaultCard`'s balance list.
  - The drawer's headline shows the vault's SOL until the first snapshot (with `DEPOSITS=live`), then the snapshot's USD value.
  - It's display only. Create, deposit, withdraw and delegate caps still cover USDC too, because the agent needs USDC to trade against SOL.
- **Dev server stopped** at the user's request. Restart with `rm -rf app/.next && pnpm dev`.
- **The live Phantom walk is running in another session** (`docs/handoff-phantom-devnet-smoke.md`). It owns the ROADMAP update for the walk.
- **RPC key:** put the Helius devnet URL in the agent's `SOLANA_RPC_URL` only. A keyed `NEXT_PUBLIC_SOLANA_RPC_URL` ends up in the browser bundle; the CSP never shows the key, but the JavaScript does. If the browser hits 429s, the follow-up is a same-origin RPC proxy (`/api/rpc`, forwarding reads and sends with the key held server-side), so the CSP can go back to `'self'`.
- **Seen in the user's Phantom:** wallet `2H89…aB4` holds about 3.53 devnet SOL and 0 of our devnet USDC (`4zMMC…`). The "Unknown Token Gh9Z…" in Phantom is a different mint, which we ignore.
- **Done 2026-12-23 (uncommitted): NEAR copy.** The Landing, swap, stake, earn, perps and pool pages, the Earn sample data (`lib/earn.ts`: SOL market, jitoSOL loop), the catalog's agent briefs and prompts, and a StrategyBuilder example now say Solana. Copy no longer claims hidden balances or Confidential Intents; it names the Arcium ledger as a later phase. The catalog id `intents-arbitrage` is kept, because saved agents may reference it.
- **Still open:** the allocation-cap rows in `LeverPanel` and the asset picker in `GuardrailPreview` list every asset in `ASSETS`, NEAR included. The "Perp funding rates (SOL, ETH, NEAR)" label is accurate: the agent fetches all three (`agent/src/adapters/signals/index.ts`).

## Bugs to fix first (seen by the user in the browser)

> **Fixed 2026-12-23 (uncommitted):** 1–3 below. The CSP's `connect-src` is built from `app/lib/solanaEndpoint.ts`, which the client also uses: the RPC's origin and its websocket, never its path or key. NEAR hosts and MyNearWallet are gone. `VaultBalance` and `TradingAccessLine` show read errors. `Holdings` shows the vault's on-chain balances (unpriced) until the first snapshot when `DEPOSITS=live`. 4 is left alone. Tests: `app/test/solanaEndpoint.test.ts`.

### 1. The drawer can't read balances: "Couldn't read your wallet: Failed to fetch", and the vault stuck on "…"

**Cause, confirmed:** `app/next.config.ts:14`. The CSP's `connect-src` still lists only NEAR RPC hosts (`rpc.*.near.org`, `*.fastnear.com`, `near-testnet.drpc.org`). So the browser blocks every call to the Solana RPC: `api.devnet.solana.com`, or whatever `NEXT_PUBLIC_SOLANA_RPC_URL` names. That blocks:

- `readWalletHoldings` and `readVault` in `app/lib/client/solana.ts`, and with them the drawer's wallet line, the vault balance and the vault card
- `sendInstructions` after Phantom signs: the blockhash fetch, confirmation polling, and `sendSigned` for the `signTransaction` fallback

So create, deposit, delegate and withdraw from the UI will fail as well, even though Phantom itself can send.

**Fix:**

- Build `connect-src` from the configured RPC. Read `NEXT_PUBLIC_SOLANA_RPC_URL`, or the default for `NEXT_PUBLIC_SOLANA_CLUSTER`: `https://api.devnet.solana.com`, `https://api.mainnet-beta.solana.com`, or `http://127.0.0.1:8899` on localnet. Allow its `wss://` and `ws://` form too, in case subscriptions are ever used.
- Drop the NEAR hosts.
- Drop the `form-action` MyNearWallet hosts on line 18, and update the comment on lines 5-7.
- Keep the CSP otherwise tight: no wildcard https.

The public devnet RPC also answers HTTP 429 under load, as the smoke script hit. Suggest a private devnet RPC through `NEXT_PUBLIC_SOLANA_RPC_URL`, and make sure the CSP follows it.

### 2. The vault balance shows "…" forever on error

`VaultBalance` in `app/components/account/AccountDrawer.tsx` shows "…" whenever `useVault()` has no data, and never shows its error. Show the error, as `WalletLine` does. Check `VaultCard` and `VaultDelegateCard` for the same gap.

### 3. "Waiting for the agent's first sealed snapshot…" at the top of the wallet tab

`Holdings` (`app/components/account/Holdings.tsx`) renders the agent's sealed snapshot, which only arrives after an agent is activated and ticks. With `DEPOSITS=live`, consider showing the vault's on-chain balances (from `useVault`, priced from the snapshot when there is one) until the first snapshot lands. Then the user sees their deposit straight away. Keep rule 4: no sample data without a `PreviewNote`.

### 4. Ignore: the hydration error on sign-out

It comes from the user's **Dark Reader** extension, which injects `data-darkreader-*` attributes on `<html>`. It isn't our bug. Only if the user asks, add `suppressHydrationWarning` to the `<html>` in `app/app/layout.tsx`; that affects only `<html>`'s own attributes.

## Then: verify the full devnet flow in the browser (Phantom on devnet)

Run `pnpm dev` from a fresh start after any `.env` change: `rm -rf app/.next && pnpm dev`. The last stale-module error came from a dev server running since Dec 20, before the NEAR files were deleted.

Go through each step and fix what breaks:

1. **Sign in.** The picker lists Phantom.
2. **The drawer** shows wallet SOL and devnet USDC (mint `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`).
3. **Create the vault.** One transaction: `init_vault` plus the ATAs.
4. **Deposit SOL.** It wraps into the vault's wSOL ATA, and the vault balance updates.
5. **Agent access.** The attested delegate shows. This needs the agent running and `NEXT_PUBLIC_ALLOW_DEV_ENCLAVE=1` locally. Set the caps and trades per day, then Set delegate, which includes the 0.01 SOL fee top-up.
6. **Create and activate a strategy.** On the agent's tick, `MARKET=solana` reads the vault and the trade is recorded `simulated`.
7. **Withdraw.** Use partial and Max; SOL unwraps back to the wallet. Then **Revoke**.

Notes for this run:

- In `solanaWallet.ts`, `wrap()` prefers `solana:signAndSendTransaction`, except on localnet. Phantom sends on its own selected network, so Testnet Mode must be set to devnet.
- USDC on devnet: Circle's devnet faucet funds the mint above, so USDC deposits can be tested too.

## Other open items (details in ROADMAP › Next up)

- **NEAR leftovers in `app/`.** `grep -rniE "near|nep-?413|intents|1click|rhea" app/components app/lib app/app` finds about 70 hits.
  - Some must stay, because the deprecated agent backend still uses them: the server tables and `/api/internal` fields for recovery auths, withdraw requests and trading keys.
  - Remove the rest: UI copy, comments, and the `NEAR_RPC_URL` and `ACCOUNT_KEY_CHECK=rpc` settings. Solana addresses are the key, so no RPC key check is needed.
  - Check what `ACCOUNT_KEY_CHECK` still does on the app server under `CHAIN=solana`, and remove it if nothing.
- **Stale comment** at `app/lib/client/solana.ts:44`: it says the vault isn't on devnet.
- **Before mainnet:**
  - Price from Pyth rather than Jupiter: a key, or Pyth's sponsored price accounts read over RPC.
  - Add a Pyth floor in `end_swap`.
  - Run a mainnet canary swap with small caps.
  - Mainnet may require SBPF v3 as well; its SIMD-0500 is still inactive.
- **Move `solana/` to Anchor 1.2.2** to match the spike, so a plain `anchor build` produces v3.
- **Arcium encrypted ledger mode** for the vault (`Vault.mode = 1`) comes next, once the plain vault is verified in the browser.
- **The e2e Copilot flow fails** because the mock model's $100 buy exceeds the max-trade lever (see ROADMAP).

## Gotchas learned this session

- **The id check.** `solana/programs/shade_vault/src/lib.rs` has two `declare_id!`s, split by `#[cfg(feature = "localnet")]`. Anchor's key check reads only the first, so `anchor build` without `localnet` needs `--ignore-keys`. **Don't run `anchor keys sync`**: it would overwrite the localnet id.
- **The golden IDL.** Our instruction builders are hand-written. If the program interface changes, copy `solana/target/idl/shade_vault.json`, from a localnet build, into `packages/shared/test/fixtures/`.
- **Decoding accounts.** The kit RPC returns account data as a base64 *string*. Decode it with `Buffer.from(x, "base64")` in Node, or `atob` in the browser, before calling `decodeVault`.
- **Funding.** The devnet faucet is rate-limited. `vault-smoke.ts` takes `FUNDER_KEYPAIR` and returns whatever is left at the end.
