# Handoff: move ShadeGPT.AI to Solana + Arcium, then build confidential swaps and a dark pool

_Written 2026-12-21 to start a new session, on branch `private-defi-solana`. Read this file first, then `CLAUDE.md`, `ROADMAP.md` and [private-defi-feasibility.md](private-defi-feasibility.md). Facts marked **(unverified)** come from secondary sources, so confirm them before building on them._

## The goal

There are three deliverables, in this order:

1. **Move the app to Solana.** Wallet, sign-in, the trading account and execution change. The rest of the codebase carries over.
2. **Confidential swaps.** A user, or their agent, swaps without the amount and direction being tied to them on chain.
3. **A dark liquidity pool** (working name **SHLP**). LPs deposit and earn fees plus AI credits. The pool is the counterparty for **private, leveraged agent trading** of SOL, BTC, ETH and NEAR against USDC. Positions stay encrypted.

**Deferred on purpose:** liquidation design and latency, a mainnet launch, the audit and counsel. The user said to "worry about liquidations later". Design so a liquidation path can be added, but don't let it block phases 1 to 5.

## Why Solana + Arcium

The 2026-12-21 study found that **NEAR can't host a dark pool**:

- NEAR has no encrypted contract state.
- Confidential Intents hides *who* moves funds, not a contract's state.
- near.com's confidential perps leave positions on Hyperliquid's public book.

**Arcium** (MPC encrypted compute) is the only route we found to hidden balances and positions, and it runs **only on Solana**.

## Arcium: the facts that matter

- **Mainnet Alpha** has been live since 2026-02-02. Its first app was **Umbra**, a shielded finance layer: shielded transfers and encrypted swaps. ([The Block](https://www.theblock.co/news/ecosystems/2026-02-02-arcium-launches-privacy-preserving-mainnet-alpha-on-solana-as-umbra-debuts-shielded-finance-layer-387564))
- **Who can do what:**
  - **Deploying an app is permissionless.** Any developer can write Arcis circuits, use `arcium_anchor` and deploy to mainnet with `arcium deploy --cluster-offset <mainnet offset>` (reportedly `2026`), with no allowlist.
  - **Running MPC nodes is permissioned.** A curated operator set runs them, and that is still true after the June 2026 ARX token launch. Opening node operation is tied to later upgrades (Hydra, Cerberus, the Blackthorn GPU fleet).
  - So the trust assumption is the curated cluster, not our team. The UI and docs should say so. (Source: the user, 2026-12-21. The [deployment docs](https://docs.arcium.com/developers/deployment) show the same `arcium deploy` flow for devnet and mainnet. They recommend validating on devnet first and using a dedicated RPC rather than the default.)
- **Programming model:**
  - An Anchor program plus an **MXE**.
  - Circuits are written in **Arcis**: `#[encrypted]` modules with `#[instruction]` entrypoints.
  - Every encrypted step is **queue → MPC compute → callback instruction**, so it is asynchronous.
  - Only values that are declared as outputs leave a circuit.
  - Tests use the TS client `@arcium-hq/client`.
  - Docs: [developers](https://docs.arcium.com/developers), [Arcis I/O](https://docs.arcium.com/developers/arcis/input-output), [hello world](https://docs.arcium.com/developers/hello-world), [Helius overview](https://helius.dev/blog/solana-privacy).
- **Fees** are paid in **SOL**. ([tokenomics](https://www.arcium.com/tokenomics))
- **Latency:** the only figure found is one developer's poker spike, at **~3.7–4.6 s per MPC step** on devnet. ([holdem-arcium-spike](https://github.com/drptbl/holdem-arcium-spike)) That is fine for swaps, deposits and opening positions. Liquidations are deferred.
- **Prior art to read before designing:**
  - Umbra (live; shielded transfers and encrypted swaps).
  - **C-SPL**, Arcium's confidential SPL token standard. Whether it is live is unclear (unverified).
  - [Arcsilence](https://github.com/Ashar20/Arcsilence), a repo for a dark pool on Arcium. It is not a deployment.
  - We found **no live encrypted perps product**, so we would be early.

## Other Solana pieces

- **Token-2022 Confidential Balances** (ElGamal plus ZK proofs) were reportedly re-enabled in June 2026 (unverified; check the feature gate). They could hide deposit and withdrawal amounts more cheaply than MPC. ([Certora](https://www.certora.com/blog/beyond-encrypted-transfers-pillars-privacy-solana), [Solana docs](https://solana.com/developers/docs/tokens/extensions/confidential-transfer/transfer-tokens))
- **Pyth** is native to Solana and prices fills, AUM and, later, liquidations.
- **Signing from the TEE:** dstack can derive an ed25519 Solana key inside the enclave. `agent/src/enclave/keys.ts` already derives ed25519 keys. ([Phala example](https://phala.network/posts/phala-blormmy))
- **Jupiter's aggregator API** is the public routing fallback for **Direct** (public) swaps.

## Design sketch (for the new session to refine)

### Custody: the rules that must hold

These come from memory and the 2026-12-06 decision.

- **No pooled or platform-controlled balance.** Funds sit in program-owned token accounts. There is no admin withdraw, and upgrades go through a timelock or multisig.
- **The TEE agent is a limited delegate or a keeper, never an owner.**
- **The user always has an exit that doesn't depend on our enclave.**
  - Plain vault: the user's wallet is the PDA authority and can always withdraw.
  - Encrypted balances in an MXE: the exit depends on the **Arcium cluster** being live, not on us.

  **Open question:** what is the emergency exit if the cluster stalls? Look at Arcium's recovery set, and consider a timelocked, user-signed public-withdraw fallback. Raise this with the user, since it extends the custody rule.
- The rejected design stays rejected: netting everyone's orders inside our TEE is pooled custody.

### Per-user vault (replaces NEAR's implicit trading account, recovery key and withdraw sweep)

- An Anchor program with a PDA per user. The user is the authority and can deposit and withdraw at any time.
- The enclave key is a **delegate**, with on-chain caps on assets, max notional and allowed instructions. This sits on top of `guardrails.ts`, never instead of it (rule 2).

### Confidential swaps: options to compare in plan mode

| Option | How it works | Privacy | Notes |
|---|---|---|---|
| **A. Direct** | Wallet or vault → Jupiter route | L0/L1: strategy sealed, trade public | Needed anyway as the public mode, and the quickest to ship |
| **B. Integrate Umbra** | Shielded balance, then an Umbra encrypted swap | L2/L3 | Depends on Umbra's SDK and terms. Check its liquidity, the assets it supports and how it handles custody |
| **C. Our own MXE swap against SHLP** | Users hold **encrypted balances** in our MXE; a swap circuit debits and credits them at the Pyth price against pool custodies. Only the **net flow per batch or epoch** is revealed, and that is what settles the custody token accounts | L3 for amounts and direction | Shares state with the dark pool, so swaps and perps run on one encrypted ledger. Per-swap custody changes would leak trades, so batching is required |

**Leaning C, with A as the public mode**, because the encrypted ledger is the same thing the dark pool needs. Confirm with the user.

### Dark pool (SHLP) and private leveraged agent trading

- **Pool token:** an SPL mint, minted and burned at virtual price. Virtual price = (custody value at Pyth, net of reserves for traders' unrealized profit) ÷ supply. The pool is the counterparty to traders.
- **Fees to LPs:** open, close, borrow (rising with utilization), swap, and later the liquidation remainder.
- **Caps:** AUM, OI and utilization. Parameter changes are timelocked.
- **The MXE stores** per-user collateral and positions as ciphertext. Open and close circuits run against the public Pyth price. They reveal only the aggregates LPs need: AUM, plus OI per asset per side, which may need rounding or delay. JLP references: [docs](https://docs.jup.ag/user-docs/earn/jlp/earn), [How JLP works](https://hub.jup.ag/guides/jlp/How-JLP-Works).
- **Agents:**
  - The Shade Agent proposes and `guardrails.ts` decides.
  - New guardrails, rejected and never clamped: max leverage, max OI per agent, liquidation buffer, daily fee budget.
  - A `PerpsExecutor` and a `ConfidentialSwapExecutor`, both behind `EXECUTION_ENABLED` with mocks (rule 5).
  - Copilot first: the user signs.
- **AI credits:** a share of pool fees accrues to SHLP holders as a **non-transferable inference allowance**. It is not a second token.
- **Liquidations:** deferred. Keep a `liquidate` instruction in the interface, and keep max leverage low until it is designed.

## Codebase map

**Chain-agnostic (keep as is):**

| Area | Files |
|---|---|
| Sealed-envelope crypto | `packages/shared/src/envelope.ts`, `jcs.ts` |
| Guardrails, levers, decisions | `packages/shared/src/guardrails.ts`, `levers.ts`, `decision.ts`, `strategy.ts` |
| Receipts and memory | `packages/shared/src/receipt.ts`, `memory.ts`, `app/lib/client/memory.ts` |
| Inference (E2EE; NEAR AI is chain-agnostic) | `agent/src/llm/*`, `packages/shared/src/phalaE2ee.ts` |
| Tick loop | `agent/src/loop.ts`, `state.ts` |
| Enclave keys and attestation | `agent/src/enclave/*`, `packages/shared/src/attestation.ts` (strip the NEAR bits) |
| UI shell | `Sidebar.tsx`, `nav.ts`, `ui.tsx`, `game.tsx`, `Planned.tsx`, agent pages, `action.ts`, `toast.ts`, `poll.ts` |
| Server store | `app/lib/server/*` (ciphertext only) |

**NEAR-specific (replace, or put behind a chain adapter):**

| NEAR piece | File(s) | Solana replacement |
|---|---|---|
| Wallet | `app/lib/client/wallet.ts`, `@near-wallet-selector/*`, `app/app/layout.tsx` | Wallet Standard / `@solana/wallet-adapter` |
| Sign-in and approvals (NEP-413) | `packages/shared/src/nep413.ts` | Sign-In With Solana (`signMessage`, ed25519, verified with `@noble/curves`) |
| Implicit trading account | `packages/shared/src/trading.ts`, `agent/src/adapters/tradingAccount.ts`, `app/lib/client/testnetSetup.ts`, `TestnetSetupCard.tsx` | Per-user PDA vault |
| Recovery key | `packages/shared/src/recovery.ts`, `app/lib/client/recovery.ts` | Not needed: the user is the vault authority |
| Withdraw sweep | `packages/shared/src/withdraw.ts`, `agent/src/adapters/withdraw.ts`, `WithdrawCard.tsx` | A user-signed `withdraw` instruction |
| Transactions | `agent/src/adapters/nearTx.ts`, `near.ts` | `@solana/kit` |
| Market and execution | `agent/src/adapters/market.ts`, `execution.ts`, `refTestnet.ts` | `SolanaMarket` (Pyth + quotes), `DirectSwapExecutor` (Jupiter), `ConfidentialSwapExecutor`, `PerpsExecutor`, all with mocks |
| Assets | `packages/shared/src/assets.ts` | SPL mints. **Verify** the USDC, wSOL, BTC and ETH mints, and whether NEAR has a liquid Solana form |
| Agent key card | `AgentKeyCard.tsx`, `keys.ts` | Set the enclave's pubkey as the vault delegate |
| Config | `agent/src/config.ts`, `app/lib/server/config.ts` | `SOLANA_RPC_URL`, `SOLANA_CLUSTER`, program ids, Arcium cluster offset and MXE ids |

## Phases

1. **Confirm scope with the user.** Is NEAR removed entirely, or kept as an Intents on-ramp? (Recommended: keep NEAR AI inference, since it doesn't depend on the chain.) Pick swap option A/B/C, and decide the custody exit if the Arcium cluster stalls. Record the decisions in ROADMAP and memory.
2. **Toolchain plus an Arcium devnet spike.** Install Anchor, Solana and the `arcium` CLI. Build a minimal MXE: deposit to an encrypted balance, swap at a mocked price, withdraw. Measure time and SOL per step.
3. **Chain adapter seam.** Put wallet, sign-in, account model and executors behind interfaces. Add Solana mocks first, and keep `pnpm test` green throughout.
4. **Vault program** (Anchor): a PDA per user, a delegate with on-chain caps, deposit and withdraw, with tests. Wire it into the account drawer (Deposit, Agent key, Withdraw).
5. **Swaps.** Ship Direct (Jupiter) first, then Confidential (Umbra or our MXE). Make the Swap page live, with privacy labels and a chart.
6. **Pool program and MXE:** the SHLP mint and burn, custodies, the Pyth price, caps and the encrypted position book (open and close). Add the leverage guardrails, `PerpsExecutor` and the live Pool and Perps pages.
7. **Agents trade it:** Copilot first, receipts with position fields, and agent markers on the chart.
8. **Later:** liquidations, AI credits, mainnet, an audit (programs plus circuits) and counsel (leverage, a yield-bearing token, geo-restrictions).

## Risks

- **No reference encrypted perps app exists**, and Arcium is still alpha: a curated node set, and seconds per step.
- **Batching:** confidential swaps leak trades unless pool settlement is batched.
- **LP solvency** if traders win in a trending market. Simulate the caps.
- **Pyth staleness**, so circuit breakers are needed.
- **Keeper liveness**, so keeper calls must be permissionless.
- **The NEAR testnet smoke test** (`SESSION-HANDOFF.md`, `SMOKE-TEST-TESTNET.md`) is parked. Decide whether to finish or retire it.
- **`pnpm lint`** fails on an existing `Date.now` purity error in `app/components/agents/ActivityLog.tsx`.
- **e2e:** the Copilot flow already fails (noted in ROADMAP).

## Prompt to start the new session

> Read `docs/solana-arcium-handoff.md`, `docs/private-defi-feasibility.md`, `CLAUDE.md` and `ROADMAP.md`. We're moving ShadeGPT.AI to Solana and using Arcium to build confidential swaps and a dark liquidity pool for private leveraged agent trading. Liquidations are out of scope for now. Start in plan mode: settle the phase 1 questions with me (what stays on NEAR, swap option A/B/C, the custody exit if the Arcium cluster stalls), then plan phase 2 (toolchain + Arcium devnet spike) and phase 3 (chain adapter seam).
