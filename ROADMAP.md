# Shadenet Roadmap

What's built, what's in progress, and what's next. Each entry is dated (YYYY-MM-DD) when it is completed. Where a commit exists, its hash is included.

**Status key:** ✅ Done · 🚧 In progress · ⬜ Planned

_Last updated: 2026-12-05_

---

## Completed

| Date | Item | Ref |
|---|---|---|
| 2026-12-03 | Moved the project to private agentic trading on NEAR: Encrypted Strategy Vaults, a Shade Agent running in a TEE, NEAR AI decisions, deterministic guardrails, and execution through NEAR Intents | `df0c00e` |
| 2026-12-03 | Renamed the project to Shadenet | `957549f` |
| 2026-12-03 | Built the core platform: shared schemas, sealed-envelope crypto (X25519 → HKDF → AES-256-GCM), guardrails (`validateDecision`), attestation and NEP-413 checks, the agent tick loop, the app API, and the SQLite store, which holds only ciphertext | `df0c00e` |
| 2026-12-03 | Built the first app screens: wallet sign-in, Strategy Builder with levers, vault dashboard, Copilot approvals, and the attestation modal | `df0c00e` |
| 2026-12-03 | Added tests: shared (guardrails, envelopes, attestation), agent (full tick loop), app (store ↔ real agent loop), and an e2e canary test | `df0c00e` |
| 2026-12-04 | Added the main UI arcade theme | `01a510a` |
| 2026-12-04 | Added the **Agents** tab: a marketplace using a sample roster, plus My Agents and Create Agent | `01a510a` |
| 2026-12-04 | Added the **Vaults** tab: shared strategy vaults using sample data | `01a510a` |
| 2026-12-04 | Added agent Types, with one page per agent for profile, metrics and strategy | `52842a6` |
| 2026-12-04 | Switched the UI to a violet synthwave theme with gold-orange lettering | `e67f23c` |
| 2026-12-04 | Fixed the dev-server reload loop: the SQLite file now defaults to `../.data/shade.sqlite`, outside the watched `app/` tree, so WAL churn no longer triggers endless recompiles | `f57a7c7` |
| 2026-12-05 | Moved everything agent-related out of Vaults. Each agent's page now carries its own Copilot approvals and encrypted activity log. The confidential balance, trading keys (testnet setup, or the `intents.near` signing key on mainnet) and funding moved into an account sidebar opened from the account name in the header, with Wallet/Activity tabs and a hide/show toggle for balances. The top-level Approvals tab was removed; `/approvals` and `/vault` redirect to My agents. Vaults is now a placeholder for pooled curator vaults, and the sample vault roster was deleted | `4db3913` |
| 2026-12-05 | Fixed the agent dying at boot under `MARKET=testnet`: the RPC check matched the bare substring `testnet`, so FastNEAR's real `test.rpc.fastnear.com` (the host `agent/.env.example` itself recommended) was refused and `main()` exited before the first tick. Now matches a `test`/`testnet` hostname label and allows loopback, with a regression test in `agent/test/config.test.ts` and a loud fatal banner plus a `listen` error handler so a boot crash is never silent again | `f57a7c7` |
| 2026-12-05 | Made the default new-agent levers testnet-friendly (`packages/shared/src/levers.ts`): USDC reserve floor $100 → $0.10, conservative preset's max trade $250 → $5, and default `allowedAssets` narrowed from all four assets to `TESTNET_ASSETS` (USDC/NEAR) since cross-chain isn't wired up yet. Previously a real testnet portfolio (~$9.47) was always below the reserve floor, so the agent could never pass guardrails and held forever. `balanced`/`aggressive` presets are unchanged. Updated `LeverPanel.tsx`'s reserve-floor input step (50 → 1) and the tests that relied on the old all-assets default (`guardrails.test.ts`, `loop.test.ts`, `app/test/store.test.ts`) | `f57a7c7` |
| 2026-12-05 | Made the account sidebar slide in from the right and slide back out on close (also on Escape and backdrop click), with a fading backdrop. The exit is timed so the dialog never sticks open, and reduced-motion users get no animation. Shared by every `Drawer` (`app/components/ui.tsx`, keyframes in `app/app/globals.css`) | `4db3913` |
| 2026-12-05 | Gave the agent a memory of its own trades. Strategy state now keeps the last 20 **executed** swaps (`trades` in `agent/src/state.ts`, defaulted so older sealed state still opens), and the prompt shows them to the model as `recent_trades` (newest first, with `seconds_ago`), so theses about order, count or spacing ("alternate NEAR→USDC then USDC→NEAR", "six max", "wait 60s") can be followed. Before this the model saw only balances, so with simulated (unbroadcast) swaps USDC stayed at 0 and it proposed NEAR→USDC every time. Proposed or simulated trades are not recorded, since they moved no balances. Tests in `agent/test/loop.test.ts` | `02a8a4e` |

## In progress

| Started | Item | Notes |
|---|---|---|
| 2026-12-04 | 🚧 **Earn** tab (`/earn`): private lending and borrowing, shown as a UI preview | Uses sample markets from `app/lib/earn.ts`. APYs come from a kinked utilization rate model. Nothing executes yet. Committed in `f1ae2cb`. |
| 2026-12-04 | 🚧 Testnet trading through Rhea Finance (`agent/src/adapters/refTestnet.ts`) | Swaps `wrap.testnet` ↔ `usdc.itachicara.testnet` in pool 1103. Quotes and prices were checked against testnet. Broadcasting is behind `EXECUTION_ENABLED=1`. Committed in `f57a7c7`; not yet validated on chain. |
| 2026-12-04 | 🚧 Hand-written NEAR transaction builder and signer (`agent/src/adapters/nearTx.ts`) | Borsh is written out by hand, so the enclave pulls in no chain SDK. Has unit tests. Committed in `f57a7c7`; not yet validated on chain. |
| 2026-12-04 | 🚧 Testnet trading setup, in the account sidebar's **Trading access** section | Registers each contract's agent keys and the NEP-145 storage deposits. Safe to re-run. Committed in `4db3913`; not yet validated on chain. |

## Next up: test and validate on chain

So far the app has been exercised mostly on mocks. The next milestone is proving that each component works against the real blockchain.

- ⬜ Run the full loop on NEAR testnet: wallet sign-in → seal strategy → agent tick → Copilot approval → signed swap on Rhea → receipt in the vault
- ⬜ Run the testnet setup card end to end with a real wallet. Confirm the keys are FunctionCall-only, with no allowance and an explicit method list.
- ⬜ Dry run with `EXECUTION_ENABLED=0`, then do a small live swap with `EXECUTION_ENABLED=1`
- ⬜ Check that each guardrail rejects over-limit trades on chain: max trade size, $500 Autopilot cap, reserve floor, slippage, and quote freshness
- ⬜ Confirm that take-profit and stop-loss fire deterministically against live prices
- ⬜ Check the **Agents** tab against real agent data instead of the sample roster
- ⬜ Check the **Earn** tab: connect pools to a live ledger once lending is built
- ⬜ Run the agent in a real TEE (Phala / dstack), add its measurement to the allowlist, and confirm the browser's attestation check passes
- ⬜ Check the four mainnet NEAR Intents asset ids against `GET /v0/tokens`
- ⬜ Mainnet execution: publish a NEP-413 transfer intent to the solver relay, starting with a small amount
- ⬜ Add an on-chain e2e test, or a scripted runbook, that can be re-run after each change
- ⬜ Surface *why* a tick produced no proposal. Receipt reasons are sealed to the browser and the agent log is counts-only, so diagnosing "my bot did nothing" currently means reading the DB and chain by hand. Consider an unsealed, non-sensitive reason code (`hold` / `blocked` / `llm_invalid`) in the tick log or on `/healthz`.
- ⬜ Warn in the UI when a connected account cannot trade: not NEP-145 storage-registered on `wrap.testnet` / `usdc.itachicara.testnet`, zero wNEAR (native NEAR is not wrapped automatically), or a balance under `reserveFloorUsdc` (default $0.10 since 2026-12-05). Today this is indistinguishable from an idle agent.
- ⬜ The testnet setup check can fail with "Failed to fetch". The browser reads chain state straight from `test.rpc.fastnear.com`, so a CORS error, rate limit or network drop surfaces as that bare message. Retry with backoff, say what failed, or proxy the read through `/api`.
- ⬜ On testnet, hide or explain anything that targets `intents.near`. That contract exists only on mainnet, so registering the intents signing key on testnet can never succeed. The sidebar now shows the intents key card only on mainnet.
- ⬜ Account sidebar **Activity** tab: one feed of deposits, withdrawals and every agent's trades (placeholder today)
- ⬜ Delete the stale duplicate `app/data/shade.sqlite`, left beside the live `.data/shade.sqlite`; it is a trap when debugging.
- ⬜ An approval shows **executed** in Approval history even when `EXECUTION_ENABLED=0` only simulated it (`handleApproval` in `agent/src/loop.ts` maps "simulated" to "executed"). Add a `simulated` approval status; that needs the `approvals.status` CHECK constraint in `app/lib/server/db.ts` migrated (SQLite needs a table rebuild).
- ⬜ The `maxAllocationPct` guardrail blocks buying an asset that is already over its cap. On a wallet that is nearly all NEAR, every USDC→NEAR swap is rejected, even at `aggressive` (70% ceiling). Decide whether that is intended, and if it is, tell the user up front in the lever panel or the strategy brief rather than only in a blocked receipt.
- ⬜ Keep a separate lifetime trade counter if theses need "at most N trades" beyond the 20 trades kept in `state.trades`.

## Future features and improvements

**Earn (private lending)**
- ⬜ Seal positions to the enclave. Run the pool ledger, interest accrual and liquidation in the agent.
- ⬜ Cross-chain pools (ETH, SOL) for deeper liquidity
- ⬜ Loops (multiply)
- ⬜ Agent-run boosted yields that move capital between yield markets

**Agents**
- ⬜ Let users publish their own agents to the marketplace
- ⬜ Have auditor agents score live track records, replacing the placeholder stars

**Vaults (pooled, curator-run; placeholder today)**
- ⬜ Pooled deposits: many accounts deposit into one vault and share returns pro rata (like Jupiter's curated vaults on Solana)
- ⬜ Curator strategies from trusted providers: RWA looping, stablecoin lending and more
- ⬜ Let agents deposit into and withdraw from vaults as one step of a trading or yield strategy. Vaults stay separate from agents.
- ⬜ Connect vault deposits to on-chain balances

**Privacy and security**
- ⬜ Confidential balances through NEAR Intents Confidential Mode (live mode currently reads the public `intents.near` balance)
- ⬜ Full Intel DCAP signature-chain verification of attestation quotes
- ⬜ Make receipts readable across browsers and devices. Today only the browser that created the receipt key can read them.

**Known limits to fix**
- ⬜ Give each strategy on an account its own balance. Today they share one.
- ⬜ Stop deposits from counting toward the daily drawdown baseline

**Deployment**
- ⬜ Production deploy of the app host, with TLS
- ⬜ Pin the agent image digest and deploy it on Phala Cloud / dstack
