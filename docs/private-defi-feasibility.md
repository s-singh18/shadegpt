# Private DeFi on NEAR: a dark liquidity pool for leveraged agent trading

_Researched 2026-12-21 from public sources: NEAR and Aurora Intents docs, Jupiter docs, Arcium docs, and news coverage. Most facts about NEAR's 2026 privacy launches come from secondary reporting, and the sources disagree. Those facts are marked **(unverified)** until they are checked against NEAR's own documentation. This is a design study, not legal advice._

## What we asked

1. Can we build a **dark liquidity pool** on NEAR? Users would deposit into it. It would back **leveraged agent trading** of the common pairs (NEAR, USDC, BTC, ETH and SOL) and pay depositors yield plus **AI credits**.
2. If NEAR can't host it, can **Arcium**'s encrypted compute provide the dark part?
3. Since Jupiter's JLP is a pool token, what **token** would our pool need?
4. How does each answer change the way our agents can trade on mainnet?

## Short answer

| Goal | Verdict |
|---|---|
| A *dark* pool on NEAR today, with hidden orders, hidden positions and hidden matching | **Not available as a building block.** NEAR has nothing like an encrypted smart-contract state. What it does have is **Confidential Intents**: a private shard with 7 permissioned validators, bridged to mainnet over TEE (unverified). It hides *who* moves funds and swaps. It does not hide a contract's state. |
| A pool on NEAR whose *orders and owners* are private | **Feasible, and the recommended path.** A non-custodial pool contract on NEAR. Agents' orders stay sealed inside our TEE until execution. Positions are held by per-user trading accounts funded through Confidential Intents, so they **can't be linked to the user's wallet**. Position sizes on the contract are still public. |
| Private leverage *now*, without building a pool | **Feasible.** near.com already offers confidential perps on Hyperliquid (Sept 2026, unverified): users are unlinked from their positions, but positions stay on Hyperliquid's public book. Our agents could trade Hyperliquid in the same way, through Chain Signatures and Confidential Intents. |
| Truly hidden positions, using Arcium | **Possible, but only on Solana, and not soon.** Arcium's mainnet is an alpha on Solana: anyone can deploy an app to it, but only a curated set of operators run the MPC nodes. Its multichain support is a roadmap item. A dark perps book would be a Solana program plus an Arcium MXE, which means a second chain, a second audit and a second custody model. It's a later phase, not the foundation. |
| A pool token like JLP | **Yes, it's required.** A NEP-141 share token priced at net AUM ÷ supply. Working name **SHLP**, which is a placeholder. AI credits go to depositors as a **non-transferable allowance**, not as a second token. |

## 1. What "private" can honestly mean

We rate every product on one scale, and the UI should say which level a product reaches:

| Level | What is hidden | Mechanism available on NEAR |
|---|---|---|
| **L0** | nothing | a plain contract call from the user's wallet |
| **L1: order privacy** | strategy, thesis and orders before execution | sealed to our TEE agent (`packages/shared/src/envelope.ts`); what we run today |
| **L2: identity privacy** | the link between the user's wallet and the account that trades | funding through Confidential Intents into a per-user implicit trading account (`packages/shared/src/trading.ts`) |
| **L3: state privacy** | position sizes, collateral and liquidation prices | needs encrypted shared state: an Arcium MXE (Solana), or a TEE that owns the book (custody conflict, §3.4) |

**Where we are:** L1 is live on testnet. L2 needs the 1Click `confidentiality` quote parameter (Aurora's docs describe it as a single added field, unverified). L3 isn't available on NEAR at all.

## 2. What exists on NEAR today

- **Confidential Intents.**
  - Announced in Feb 2026, and reported generally available by mid-2026 (unverified).
  - Swaps and transfers go through a NEAR private shard, so origin and destination can't be linked on chain.
  - Aurora's docs say the destination isn't hidden and settlement stays auditable.
  - The private shard reportedly has **7 permissioned validators**, so trust rests on them and on the TEE bridge, not on zero-knowledge proofs.
  - Sources: [Aurora: confidential intents](https://docs.intents.aurora.dev/confidential-intents), [Aurora: confidential swaps](https://docs.intents.aurora.dev/intents-swap/confidential-swaps), [The Defiant](https://thedefiant.io/news/blockchains/near-confidential-payments-intents-launch-sc5363), [Glitchwire](https://glitchwire.com/news/nears-confidential-intents-reaches-general-availability-bringing-privacy-infrast/), [Incrypted](https://incrypted.com/en/the-near-blockchain-has-switched-to-confidential-by-default-mode/).
- **Confidential perps on near.com.**
  - Hyperliquid provides the engine and liquidity. Collateral arrives through Intents from 35+ chains.
  - Each user gets a dedicated Hyperliquid account with confidential deposits and withdrawals.
  - Positions **still appear on Hyperliquid's book**: it is the *link* between trader and position that is hidden.
  - Reported as 50+ markets at up to 40x leverage. Cross margin was added in late October.
  - No independent privacy audit of the whole path has been published.
  - Restricted in the US and Canada.
  - All unverified. Sources: [Crypto Briefing](https://cryptobriefing.com/near-protocol-private-perps-hyperliquid/), [Cumbernauld Media](https://cumbernauld-media.com/near-confidential-perps-hyperliquid-wallet-unlink/), [Finwire](https://finwire.io/news/crypto-news/nears-private-perps-now-share-margin-who-can-see-the-risk), [Altcoin Buzz](https://www.altcoinbuzz.io/near-s-confidential-perpetuals-cover-50-hyperliquid-markets).
- **Native perps on NEAR.** We found no NEAR-native dark pool or encrypted order book.
  - Veax is described as a hybrid AMM with swaps and perps, built with Orderly. We haven't checked its oracle or its status ([Alchemy listing](https://www.alchemy.com/dapps/veax)).
  - Pyth price feeds are native on NEAR ([NEAR blog](https://medium.com/nearprotocol/pyth-price-feeds-launch-on-near-protocol-bringing-equity-commodities-and-market-data-on-chain-ac8c271e03c3)).
- **Chain Signatures.** A NEAR account or contract can sign for Bitcoin, EVM chains and EdDSA chains, Solana included ([NEAR blog](https://pages.near.org/blog/chain-signatures-adds-eddsa-support-cross-chain-signing-for-solana-ton-stellar-sui-aptos)). This is how an agent on NEAR could trade on Hyperliquid or Solana.
- **TEE dark-pool prior art elsewhere.**
  - A Stellar prototype keeps the order book inside an Intel TEE ([Stellar blog](https://stellar.org/blog/developers/building-a-dark-pool-on-stellar-mpc-fhe-and-tees-compared)).
  - NovaTEE combines TEEs with threshold cryptography for private settlement ([IACR 2025/209](https://eprint.iacr.org/2025/209)).

  Both designs have to trust the TEE hardware against side channels and supply-chain attacks.

## 3. Recommended design: the Shade Liquidity Pool (SHLP)

This is a JLP-style pool, rebuilt around what NEAR can actually hide.

### 3.1 Mechanics (taken from JLP)

From [Jupiter's JLP docs](https://docs.jup.ag/user-docs/earn/jlp/earn) and [How JLP works](https://hub.jup.ag/guides/jlp/How-JLP-Works):

- **Custodies.**
  - The pool holds each asset in its own custody: USDC, wNEAR, BTC (`nep141:btc.omft.near`, unverified), ETH (`eth.omft.near`) and SOL (`sol.omft.near`). The last two are already in `packages/shared/src/assets.ts`.
  - Each custody has a target weight.
  - Mint and burn fees are dynamic and rise when a deposit pushes the pool further from its targets.
- **Pool token.**
  - SHLP is a NEP-141 token.
  - **Virtual price** = (custody value in USD, from the oracle, net of what is reserved for traders' unrealized profit) ÷ SHLP supply.
  - Mint at the virtual price plus the fee. Burn at the virtual price less the fee.
- **The pool is the counterparty.**
  - Traders open long and short positions on NEAR, BTC, ETH and SOL against USDC.
  - Traders' profits are paid out of the pool, and their losses flow into it.
  - Fill price is the oracle price (Pyth) plus spread and impact. There's no order book to front-run.
- **Fees to LPs.**
  - Open and close fees.
  - Borrow fees that grow with utilization. JLP's formula: hourly = utilization × 0.01% × size.
  - Swap fees.
  - The remainder of each liquidation.
  - Jupiter returns 75% of fees to JLP. Our split is a parameter, and part of it funds AI credits (§3.5).
- **Risk caps.**
  - A per-custody cap on open interest.
  - A maximum leverage per asset.
  - Utilization caps that stop new positions when reserves run low.
  - An AUM cap on minting.

  These protect LPs. JLP's main risks are falling asset prices and profitable traders.

### 3.2 Non-custodial by construction

This follows the 2026-12-06 decision: no pooled or platform-controlled balance.

- Funds sit in the **pool contract**, not in any account we or the enclave control.
- Deposits and withdrawals are user-signed calls. Nobody can block a burn of SHLP except the contract's own rules: utilization reserves and an optional cooldown.
- There is no admin withdraw. Parameter changes (fees, caps, oracle ids) go through a timelock, and upgrades through a DAO or multisig with a delay.
- **The TEE agent is only a keeper.** It calls permissionless methods (liquidate, execute a due limit order, update the funding index) that anyone could call. It gets a small keeper fee, and it holds no special rights over funds.

### 3.3 Where privacy comes from

| Threat | Mitigation | Level |
|---|---|---|
| Our server reads strategies or orders | Sealed to the enclave, as today | L1 |
| Front-running of agent orders | The order exists only inside the TEE until the agent signs the `open_position`, which fills at the oracle price. There's no public order to front-run | L1 |
| A watcher links a position to the user's wallet | Positions are held by the user's **implicit trading account**, funded with a Confidential Intents transfer, so the on-chain record never shows that wallet → that account | L2 |
| A watcher reads position size, side and liquidation price | **Not mitigated on NEAR.** The contract's state is public. See §3.4 and §4 | L3 needed |

Honest UI wording: **"Private orders, unlinked owner, visible position."**

### 3.4 Why not have the TEE own the book (L3 on NEAR)?

The enclave could net every user's sealed orders and hold one aggregate position on the pool. Per-user positions would then be invisible. We reject this for now:

- **It is pooled custody.** The enclave would control margin pooled across users. That fails the "total independent control" test that the custody model rests on.
- **The enclave key is ephemeral.** It's derived from the measurement, so an enclave upgrade would strand the pooled margin.

The only way back is attested upgrades plus a contract that enforces per-user withdrawal proofs, which is essentially a rollup. Revisit this only once Confidential Intents lets contracts run on the private shard.

### 3.5 AI credits for depositors

- **Source:** a fixed share of pool fees, say 5–10% (a parameter), goes to an inference budget.
- **Form:** an **allowance kept in the pool contract** per SHLP holder, accrued per second like a staking reward. It's non-transferable and can't be redeemed for cash, and it's spent only on our agents' inference. The agent meters calls against it (ROADMAP: "Meter inference per call").
- **Why not a second token:** a tradable rewards token adds a market and new securities questions, and it leaks holder activity. The allowance can stay private, as a sealed balance the enclave debits, while the accrual stays public.
- **Effect:** LPs get yield in pool fees plus credits to run their own agents, which aligns liquidity with agent usage.

### 3.6 How this changes the agents (mainnet)

- **New guardrails in `packages/shared/src/guardrails.ts`.** They reject, never clamp:
  - Max leverage per strategy, and per preset.
  - Max notional and open interest per agent.
  - A minimum liquidation buffer (the oracle distance to the liquidation price).
  - A max borrow-fee or funding budget per day.
  - Agent leverage is allowed only under Copilot, until it has been proven.
- **A `PerpsExecutor`** behind `agent/src/adapters/execution.ts`, with a mock, and gated by `EXECUTION_ENABLED` (rule 5).
- **Prompt and receipts:** `ExecutionReceipt` (`packages/shared/src/receipt.ts`) gains position fields (side, size, entry, liquidation price, funding paid). The prompt gains the open positions and their liquidation distance, computed in code.
- **Stop-loss and take-profit** already run ahead of the model in `agent/src/loop.ts`. Liquidation-buffer exits join them.
- **Fine-tuning:** leverage adds new families to `agent/finetune/` (open or close, buffer checks). v3's lesson applies: compute the checks in code first.

## 4. Arcium: the L3 option, on Solana

- **Status.**
  - Mainnet Alpha has been live on Solana since 2026-02-02. **Deploying an app is permissionless** (`arcium deploy` with the mainnet cluster offset, no allowlist). **Running MPC nodes is permissioned**: a curated operator set, to be opened in later upgrades. (Correction of 2026-12-21, from the user; the docs show the same deploy flow for mainnet: [deployment](https://docs.arcium.com/developers/deployment).)
  - Its first app was Umbra. Dark pools, perps and prediction markets are listed as use cases, but **we found no live encrypted perps product**.
  - The multichain page is a roadmap, not a feature.
  - Sources: [Arcium build](https://www.arcium.com/build), [Solana Compass](https://solanacompass.com/news/arcium-launches-mainnet-alpha-on-solana-bringing-mpc-based-encrypted-computation-to-production), [multichain roadmap](https://docs.arcium.com/solana-integration-and-multichain-coordination/multichain-expansion), [encrypted compute comparison](https://medium.com/@leosereinn/encrypted-compute-ranked-a-framework-for-evaluating-programmable-privacy-networks-d54bb9a0ebab).
- **Model.**
  - A Solana program and an **MXE** (MPC execution environment). Circuits are written in Arcis (`#[encrypted]` modules).
  - Every encrypted step takes three instructions: queue, compute on a node cluster, then a callback.
  - Clients encrypt inputs, and only the declared outputs leave the circuit.
  - We found no published fees or latency.
  - Sources: [Arcium developers](https://docs.arcium.com/developers), [Arcis I/O](https://docs.arcium.com/developers/arcis/input-output), [Helius overview](https://helius.dev/blog/solana-privacy).
- **What a dark perps book would look like:**
  - Positions and collateral are stored encrypted in the MXE.
  - Open, close and liquidate run as MPC circuits against a public oracle price.
  - Only the pool's aggregate AUM and open interest per asset are revealed, which LPs need to price the pool token.
  - Funds sit in a Solana program vault.
- **How NEAR would connect to it:**
  - Each user's agent gets a Solana address through Chain Signatures (EdDSA).
  - Collateral moves NEAR → Solana through Intents: `sol.omft.near` and USDC.
  - The agent signs the encrypted order client-side, inside the TEE.
- **Costs:**
  - A second chain and language (Rust, Anchor and Arcis) with its own audit.
  - Cross-chain latency on every margin top-up.
  - Liveness and trust in a permissioned MPC cluster.
  - Liquidations under MPC latency.
  - Chain Signatures' MPC network inside the trust path.
- **Verdict:** prototype this on Solana devnet in **P5**, after SHLP on NEAR works. If Arcium adds NEAR, or NEAR's private shard becomes programmable, the encrypted book can move next to SHLP.

## 5. Phasing

| Phase | Scope | Exit criteria |
|---|---|---|
| **P0** | Finish testnet validation (ROADMAP "Next up") | The full loop runs on testnet, and withdrawal and guardrails are confirmed on chain |
| **P1** | Swap tab with Direct (public) and Private (sealed order, trading account) modes; chart with agent trade markers from decrypted receipts | A testnet swap in both modes; the markers match receipts |
| **P2** | L2 funding: Confidential Intents (1Click `confidentiality`) into the trading account on mainnet | On a block explorer, no visible link from wallet to trading account |
| **P3** | SHLP contract on NEAR testnet: custodies, mint and burn, oracle (Pyth), and keeper only. No perps yet, swap liquidity only | Property tests on mint and burn pricing; no admin path to funds; an external audit is booked |
| **P4** | Perps on SHLP plus the agent leverage guardrails, the `PerpsExecutor` and receipts; Copilot only | Testnet fuzzing of liquidation and LP solvency; guardrail rejects are reachable end to end |
| **P4b** | Alternative or bridge: agent leverage on Hyperliquid through Chain Signatures with L2 funding (the near.com model) | A small Copilot trade, with the position unlinked from the wallet |
| **P5** | L3: an Arcium MXE prototype of the encrypted position book on Solana devnet | Positions are hidden, AUM is still provable, and the liquidation latency is measured |
| **P6** | AI credits from pool fees, and SHLP on mainnet after the audit and counsel review | — |

## 6. Open questions and risks

- **Verify against primary sources:**
  - Confidential Intents' validator set and trust model.
  - The `confidentiality` parameter in the 1Click API.
  - What near.com perps actually hide.
  - The BTC asset id on `intents.near`.
- **LP solvency.** In a trending market a profitable trader base drains the pool. Caps, reserves and fee curves need simulation before launch.
- **Oracle risk.** Pyth staleness and confidence bands; a manipulation-resistant fallback for thin assets (NEAR); circuit breakers.
- **Keeper liveness.** If our TEE is down, liquidations stall. Keep the methods permissionless and publish a reference keeper.
- **Regulation.** Leverage and perps, a yield-bearing pool token, and US and Canada access: near.com geo-restricts its perps. Counsel is needed before P4 on mainnet.
- **Mainnet key blast radius.** `intents.near` grants full control of the intents balance. It's already in the ROADMAP and must be fixed before L2 funding with real money.
- **Name.** SHLP is a placeholder. Check that it isn't already taken.
