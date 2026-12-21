# Handoff: move ShadeGPT.AI's DeFi side to Solana + Arcium

_Written 2026-12-21 to start a new session. Read this file first, then `CLAUDE.md`, then [private-defi-feasibility.md](private-defi-feasibility.md). Facts marked **(unverified)** come from secondary sources, so confirm them before building on them._

## The decision driving this

The user wants a **dark liquidity pool**. Depositors earn fees plus AI credits, and the pool backs **private, leveraged agent trading** of NEAR, USDC, BTC, ETH and SOL. The study of 2026-12-21 found that **NEAR can't host it**:

- NEAR has no encrypted contract state.
- Confidential Intents hides who moves funds, but not a contract's state. It reportedly runs on a 7-validator permissioned private shard (unverified).
- near.com's confidential perps (Hyperliquid) unlink the trader, but the positions stay on a public book.

**Arcium** (MPC encrypted compute) is the only route found to hidden positions, and it runs **only on Solana**. So the DeFi side moves to Solana.

**Open question to settle first: full migration or two chains?** Most of this codebase is **not NEAR-specific**:

- the TEE agent
- sealed envelopes
- guardrails
- encrypted inference
- memory
- receipts
- the UI

The chain-specific code is listed under "NEAR-specific" below. The recommended framing is **Solana becomes the trading and DeFi chain**. NEAR Intents stays as the optional cross-chain on-ramp (any chain → SOL or USDC), and NEAR AI E2EE stays the inference engine, since inference doesn't depend on the chain. Ask the user before deleting the NEAR path. It has testnet work in progress (see `SESSION-HANDOFF.md`).

## What the product is (target)

- **Pool (working name SHLP):** a JLP-style pool on Solana.
  - Custodies hold USDC, SOL, BTC and ETH, plus NEAR if a liquid Solana representation exists (to check).
  - The pool token is an SPL mint, priced at virtual price = (custody value at the oracle, net of reserves for traders' unrealized profit) ÷ supply.
  - The pool is the counterparty to perps.
  - Fees go to LPs: open, close, borrow (rising with utilization), swap and the liquidation remainder.
  - AUM, OI and utilization caps.
  - JLP references: [docs](https://docs.jup.ag/user-docs/earn/jlp/earn), [How JLP works](https://hub.jup.ag/guides/jlp/How-JLP-Works).
- **Dark part (Arcium MXE):** per-user positions and collateral are stored **encrypted**.
  - Open, close and liquidate run as MPC circuits against the public Pyth price.
  - Only the aggregates LPs need are revealed: AUM and OI per asset. That is privacy level **L3**.
- **Agents:** the existing Shade Agent (TEE) proposes, and `guardrails.ts` decides.
  - New leverage guardrails: max leverage, max OI per agent, a liquidation buffer, and a daily fee budget.
  - Rejected, never clamped. Copilot (user signs) first.
- **AI credits:** a share of pool fees accrues to SHLP holders as a **non-transferable inference allowance**. It is not a second token.
- **UI:** the collapsible left sidebar already exists (`app/components/Sidebar.tsx`, `app/lib/nav.ts`). Swap, Perps, Pool and Stake are preview pages (`app/components/Planned.tsx`) with `PreviewNote`, which rule 4 requires until they are live.
- **Later:** an AI Copilot (hover-to-explain, chat on every page, a Copilot tab). It is in ROADMAP, after the DeFi core.

## Non-negotiable constraints

These come from memory, ROADMAP and CLAUDE.md.

1. **Non-custodial pool.**
   - Funds sit in the program's vaults. There is no admin withdraw, and upgrades go through a timelock or multisig.
   - The TEE agent is **keeper only**: it calls permissionless instructions and has no special rights over funds.
   - Never design a pooled balance that we or the enclave control. Netting all users inside the TEE was rejected as pooled custody, and an enclave upgrade would strand it.
2. **The user keeps an exit that doesn't depend on the enclave.** The enclave's keys are derived from its measurement (dstack `GetKey`), so a code update changes them.
   - On NEAR, this was solved by adding the user's own key to the trading account.
   - On Solana, use a **per-user PDA vault owned by our program**: the user's wallet is the authority and can always withdraw, and the agent's key is a **delegate limited on chain**.
   - This is the "vault contract end state" already in ROADMAP, and Solana programs make it easier than NEAR did.
3. **Rule 2:** trade-limit logic stays in `packages/shared/src/guardrails.ts` and runs before signing. On-chain limits in the vault program are a second layer, not a replacement.
4. **Rule 3:** no plaintext strategy data reaches our server. The server stores account ids, sealed blobs, timestamps and statuses. Arcium ciphertexts are fine to relay.
5. **Rule 5:** every new integration (Solana RPC, Arcium, Pyth, pool program) gets an adapter with a mock. Real transactions stay behind `EXECUTION_ENABLED`.
6. **Rule 1:** update `ROADMAP.md` at each milestone. Use real dates (from `git log` or the current date).
7. Be honest about privacy levels in the UI (L0–L3, defined in the feasibility doc).

## Arcium: what we know

- **Status:** Mainnet Alpha on Solana, **permissioned**, launched early 2026 (dates conflict). The first app was Umbra. Multichain support is a roadmap item, not a feature.
  - [Solana Compass](https://solanacompass.com/news/arcium-launches-mainnet-alpha-on-solana-bringing-mpc-based-encrypted-computation-to-production), [multichain roadmap](https://docs.arcium.com/solana-integration-and-multichain-coordination/multichain-expansion)
- **Use cases:** Arcium lists dark pools, perps and prediction markets, but **no live encrypted perps product was found**. We would be early. ([build](https://www.arcium.com/build))
- **Model:**
  - A Solana (Anchor) program plus an **MXE** bound to a cluster of MPC nodes.
  - Circuits are written in **Arcis**: `#[encrypted]` modules, with `#[instruction]` entrypoints.
  - Every encrypted step is queue → compute → **callback** instruction, so it is asynchronous.
  - Only values that are declared as outputs can leave a circuit.
  - The `arcium` CLI wraps Anchor, and tests use the TS client (`@arcium-hq/client`).
  - Sources: [developers](https://docs.arcium.com/developers), [Arcis I/O](https://docs.arcium.com/developers/arcis/input-output), [hello world](https://docs.arcium.com/developers/hello-world), [Helius overview](https://helius.dev/blog/solana-privacy)
- **Fees:** paid in **SOL**, not ARX. A base price plus a priority fee, split 70/20/10 between nodes, recovery nodes and the treasury. ([tokenomics](https://www.arcium.com/tokenomics), [Purplepaper](https://cdn.prod.website-files.com/67086aa28c40f80ff00c0a83/6a0c17cfa916c36e30bb9e3d_purple-paper-may-2026.pdf))
- **Latency (the only figures found):** one community poker spike measured **~3.7–4.6 s per MPC step** on devnet. It needed ~7 SOL of devnet SOL and a dedicated RPC. These are single-developer numbers, not official. ([holdem-arcium-spike](https://github.com/drptbl/holdem-arcium-spike))
- **Design consequence:** seconds per step is fine for opening and closing, but **dangerous for liquidations** in fast markets. Liquidation needs extra margin (a wider buffer, a lower max leverage) and possibly a public fallback path. Measure this first.

## Other Solana privacy and agent pieces

- **Token-2022 Confidential Balances** (encrypted SPL balances with ZK ElGamal proofs). Reported **re-enabled on mainnet in June 2026** after the 2025 soundness bug (unverified; check the feature gate).
  - This is a candidate for **L2**: hiding deposit and collateral amounts in transit, cheaper than MPC.
  - Sources: [Certora](https://www.certora.com/blog/beyond-encrypted-transfers-pillars-privacy-solana), [xroot.dev](https://xroot.dev/blog/solana-confidential-transfers-native-vs-rings), [Solana docs](https://solana.com/developers/docs/tokens/extensions/confidential-transfer/transfer-tokens), [2025 post-mortem](https://solana.com/news/post-mortem-june-25-2025)
- **TEE agents signing on Solana:** dstack can derive a Solana ed25519 key inside the enclave, and Phala's examples sign and submit Solana transactions. Our `agent/src/enclave/keys.ts` already derives ed25519 keys, so the key code largely carries over. ([Phala example](https://phala.network/posts/phala-blormmy), [dstack](https://docs.phala.network/dstack/overview))
- **Pyth** is native to Solana and is the oracle for fills, AUM and liquidations.
- **NEAR Chain Signatures** can sign Solana transactions (EdDSA), and NEAR Intents moves assets onto Solana (`sol.omft.near`, USDC). This is useful only if we keep NEAR as the on-ramp.

## Codebase map: what changes

**Chain-agnostic (keep as is):**

| Area | Files |
|---|---|
| Sealed-envelope crypto | `packages/shared/src/envelope.ts`, `jcs.ts` |
| Guardrails, levers, decisions | `packages/shared/src/guardrails.ts`, `levers.ts`, `decision.ts`, `strategy.ts` |
| Receipts and memory | `packages/shared/src/receipt.ts`, `memory.ts`, `app/lib/client/memory.ts` |
| Inference (E2EE) | `agent/src/llm/*`, `packages/shared/src/phalaE2ee.ts` |
| Tick loop | `agent/src/loop.ts`, `state.ts` |
| Enclave keys and attestation | `agent/src/enclave/*`, `packages/shared/src/attestation.ts` (strip the NEAR bits) |
| UI shell | `Sidebar.tsx`, `nav.ts`, `ui.tsx`, `game.tsx`, the agent pages, `action.ts`, `toast.ts`, `poll.ts` |
| Server store | `app/lib/server/*` (it only holds ciphertext) |

**NEAR-specific (replace or put behind a chain adapter):**

| NEAR piece | File(s) | Solana replacement |
|---|---|---|
| Wallet connection | `app/lib/client/wallet.ts`, `@near-wallet-selector/*`, `app/app/layout.tsx` | Solana Wallet Standard / `@solana/wallet-adapter` (Phantom, Solflare, Backpack) |
| Sign-in and approvals (NEP-413) | `packages/shared/src/nep413.ts` | Sign-In With Solana: `signMessage` ed25519 over a domain-separated message; verify with `@noble/curves` (already a dependency) |
| Implicit trading account | `packages/shared/src/trading.ts`, `agent/src/adapters/tradingAccount.ts`, `app/lib/client/testnetSetup.ts`, `TestnetSetupCard.tsx` | Per-user **PDA vault** in our program: user = authority, agent = limited delegate |
| Recovery key | `packages/shared/src/recovery.ts`, `app/lib/client/recovery.ts` | Not needed: the user is the vault authority |
| Withdraw sweep | `packages/shared/src/withdraw.ts`, `agent/src/adapters/withdraw.ts`, `WithdrawCard.tsx` | A user-signed `withdraw` instruction on the vault, with no agent involved |
| Hand-written transactions | `agent/src/adapters/nearTx.ts`, `near.ts` | `@solana/kit` (web3.js v2) transaction building; keep the "minimal dependencies in the enclave" spirit |
| Market and execution | `agent/src/adapters/market.ts`, `execution.ts`, `refTestnet.ts` | `SolanaMarket` (Pyth prices, pool quotes) + `PoolExecutor` / `PerpsExecutor` (our program + Arcium), with mocks |
| Asset registry | `packages/shared/src/assets.ts` (intents ids) | SPL mints: USDC, wSOL, BTC (cbBTC/wBTC?), ETH (Wormhole wETH?). **Verify the mints**, and decide whether NEAR is tradable on Solana |
| Agent key statement and AddKey card | `AgentKeyCard.tsx`, `keys.ts` (intents registration) | The enclave's Solana pubkey statement → set as delegate on the user's vault |
| Config | `agent/src/config.ts`, `app/lib/server/config.ts` | `SOLANA_RPC_URL`, `SOLANA_CLUSTER=devnet\|mainnet`, Arcium cluster/MXE ids, program ids |

## Proposed phases (for the new session to refine)

1. **Decide the scope**, with the user: full migration or Solana for DeFi plus NEAR kept. Record it in ROADMAP and in memory.
2. **Arcium spike on devnet.**
   - A minimal MXE holding one encrypted position (open, close, liquidate against a mocked price).
   - Measure latency and cost per step. This decides whether L3 liquidations are viable.
3. **Chain adapter seam in the agent and the app.** Wallet, sign-in message, account model and executor go behind interfaces. Keep the NEAR implementations as one adapter, and add Solana mocks. Run `pnpm test` green throughout.
4. **Vault program** (Anchor): per-user PDA, user authority, agent delegate with on-chain caps, deposit and withdraw. Add tests.
5. **Pool program:** custodies, SPL pool-token mint and burn at virtual price, Pyth, caps, timelocked parameters, a permissionless keeper. Swap liquidity only at first. Add property tests.
6. **Perps on the pool,** first with public positions (fast, auditable), then move the position book into the Arcium MXE. Add the agent leverage guardrails and the `PerpsExecutor`. Copilot only.
7. **Swap tab and chart, live.** Direct (the wallet signs) and Private modes. Candles come from a public feed cached by our server. Agent markers come from decrypted receipts.
8. **AI credits,** then mainnet after an **external audit** and a **counsel review**: leverage, the yield-bearing pool token, geo-restrictions. near.com blocks US and Canada for perps.

## Risks to keep in view

- Arcium is permissioned alpha, has no reference perps app, and takes seconds per MPC step. **Liquidation safety is the crux.**
- LP solvency when traders are profitable in a trending market. Simulate caps and fees before launch.
- Oracle risk: Pyth staleness and confidence bands, and circuit breakers.
- Keeper liveness: keep keeper methods permissionless and publish a reference keeper.
- Two audits (vault plus pool/perps, and the Arcis circuits).
- The current testnet smoke test (`SESSION-HANDOFF.md`, `SMOKE-TEST-TESTNET.md`) is NEAR-based. Decide whether to finish it or park it.
- Uncommitted work: at the time of writing, the working tree on branch `finetune-v3` had many uncommitted changes, including this session's sidebar and docs. Commit or branch before a large refactor.

## Prompt to start the new session

> Read `docs/solana-arcium-handoff.md`, `docs/private-defi-feasibility.md`, `CLAUDE.md` and `ROADMAP.md`. We're moving ShadeGPT.AI's DeFi side to Solana with Arcium for the dark pool. Start in plan mode: confirm the scope decision with me (full migration vs Solana for DeFi + NEAR kept), then plan phase 2 (Arcium devnet spike) and phase 3 (chain adapter seam).
