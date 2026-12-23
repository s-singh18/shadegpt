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

  **Decided 2026-12-21:** a timelocked multisig holds the MXE authority, and a commitment escape hatch is added. See [Phase 1 decisions](#phase-1-decisions-2026-12-21).
- The rejected design stays rejected: netting everyone's orders inside our TEE is pooled custody.

### Per-user vault (replaces NEAR's implicit trading account, recovery key and withdraw sweep)

**Built 2026-12-23 (phase 4)** as `solana/programs/shade_vault`. The full design is in [solana/README.md](../solana/README.md). In brief:

- **Accounts.** A `Vault` PDA (`["vault", owner]`) per user holds tokens in its own ATAs. Deposit is a plain transfer.
- **Withdraw.** `withdraw` is owner-only, works in every delegate state, and has no admin path.
- **Delegate.** The enclave's per-account key (`EnclaveKeys.solanaDelegateFor`) is the **delegate**. The owner sets it with `set_delegate(delegate, caps, max_trades_per_day)`, where the caps are a per-mint `max_in` (up to 4 mints), and removes it with `revoke_delegate`. The owner's transaction also tops up the delegate with 0.01 SOL for fees.
- **Swaps** use Jupiter's flash-fill pattern for programs, which avoids CPI size limits: one transaction runs `begin_swap` → Jupiter's setup and swap instructions → `end_swap`.
  - `begin_swap` checks the caps and the daily count, and requires every instruction up to the matching `end_swap` to come from an allowlist (Jupiter v6, ComputeBudget, ATA). It then lends `amount_in` to the delegate's ATA.
  - `end_swap` requires the vault's output ATA to grow by `min_out`, returns any unspent input, and counts the trade. Jupiter is told to deliver to the vault's ATA with `destinationTokenAccount`.
- **Worst case for a compromised delegate:** bad routing down to `min_out`, at most `max_in × max_trades_per_day`. A Pyth floor in `end_swap` is next.
- **The browser** trusts a delegate only from an enclave-signed `AgentSolanaDelegateStatement` under a passing attestation verdict, as it does for the NEAR trading key. Both the browser and the agent build instructions with `packages/shared/src/vault.ts`; neither uses an Anchor client.
- **Prices** come from Pyth Hermes when `PYTH_API_KEY` is set (its hosted API has needed a key since 2026-08-26), and from Jupiter's keyless price API otherwise.
- **Devnet:** deployed 2026-12-23 at `6quxXmGYgUsDYEPPa9rAARPyFXb8bDgRL2ifiFaWuNDQ`, built for SBPF v3, which devnet requires since SIMD-0500. See [solana/README.md](../solana/README.md#devnet).

#### Encrypting the vault: the options compared (2026-12-23)

| Option | What it hides | Why or why not |
|---|---|---|
| **Plain vault (shipped)** | Only the strategy, which stays sealed in the enclave. Balances and every trade are public | Works with Jupiter today, and its exit is the simplest possible: the owner's wallet withdraws |
| **Token-2022 confidential transfers** | Balances and transfer amounts | **Rejected.** No DEX accepts confidential balances, so every swap would first un-shield its amount, which leaks exactly what we want hidden. It also only works for mints that enable the extension, which USDC and wSOL do not |
| **Arcium MXE encrypted ledger (next)** | Per-user balances and each trade's size and direction; only the net flow per epoch is revealed | The ledger the dark pool needs anyway (option C below), proven on localnet in `spikes/arcium_ledger`. `Vault.mode` is reserved so a vault can move to it. The user's exit then depends on the Arcium cluster, so it ships with the timelocked MXE authority and the commitment escape hatch |

#### NEAR deprecated in the app (2026-12-23)

The app signs in Solana wallets only. Wallet Standard (Phantom, Solflare, Backpack) runs through our own picker. The NEAR Wallet Selector, the NEAR dev wallet, and the NEAR-only cards and routes are deleted. The app refuses `CHAIN=near`. The agent keeps its NEAR backend behind `CHAIN=near`, marked `@deprecated`, along with the shared NEP-413 checks, so NEAR integrations can come back later. The server's NEAR tables and `/api/internal` fields stay until that backend is retired.

### Confidential swaps: options to compare in plan mode

| Option | How it works | Privacy | Notes |
|---|---|---|---|
| **A. Direct** | Wallet or vault → Jupiter route | L0/L1: strategy sealed, trade public | Needed anyway as the public mode, and the quickest to ship |
| **B. Integrate Umbra** | Shielded balance, then an Umbra encrypted swap | L2/L3 | Depends on Umbra's SDK and terms. Check its liquidity, the assets it supports and how it handles custody |
| **C. Our own MXE swap against SHLP** | Users hold **encrypted balances** in our MXE; a swap circuit debits and credits them at the Pyth price against pool custodies. Only the **net flow per batch or epoch** is revealed, and that is what settles the custody token accounts | L3 for amounts and direction | Shares state with the dark pool, so swaps and perps run on one encrypted ledger. Per-swap custody changes would leak trades, so batching is required |

**Decided 2026-12-21: A first, then C.** The encrypted ledger is the same thing the dark pool needs.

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

## Phase 1 decisions (2026-12-21)

1. **Only agent inference stays on NEAR.** NEAR AI E2EE stays the default engine and Phala the opt-in, for agent strategies and decisions. Wallet, sign-in, custody, execution and assets move to Solana. NEAR Intents and 1Click are dropped. NEAR stays a traded asset only if it has a liquid SPL form (checked in phase 2). Arcium is used only for the confidential DeFi side. Blackthorn inference is deferred ([below](#blackthorn-deferred)).
2. **Swaps: A (Direct, Jupiter) first, then C (our own MXE ledger).** Umbra (B) is not integrated.
3. **The NEAR testnet code is retired.** It moves behind the chain adapter in phase 3 and is deleted once the Solana vault replaces it in phase 4. The parked smoke test is not finished. _Revised 2026-12-23: the NEAR code is removed from the app only. The agent's NEAR backend stays, deprecated, behind `CHAIN=near`, so NEAR integrations can be explored again later._
4. **Exit if the Arcium cluster stalls.**

   **Arcium's own recovery is not enough on its own:**
   - Only the **MXE authority** can start a cluster migration or key recovery (`arcium migrate-cluster`). The docs describe no timeout and no permissionless trigger. The authority can be transferred (`set-mxe-authority`), but renouncing it is not documented. ([cluster migration](https://docs.arcium.com/clusters/cluster-migration), [deployment](https://docs.arcium.com/developers/deployment))
   - The recovery set (at least 4 Recovery Peers, staked separately from the cluster's Arx nodes) holds shares of the MXE **key**. State lives in Solana accounts. The reconstruction threshold is not documented. ([network stakeholders](https://docs.arcium.com/getting-started/network-stakeholders))
   - A queued computation expires after 180 slots if it is not promoted, and the payer can reclaim the fee. ([queue ordering](https://docs.arcium.com/computations/queue-ordering-and-fault-handling))

   So recovery alone would make the user's exit depend on whoever holds the authority, which is us.

   **Design, two layers:**
   - **(a) The MXE authority is a timelocked multisig**, never a single team key. It handles the normal path, which is migrating to a new cluster.
   - **(b) A commitment escape hatch.** Every circuit that changes a user's balance also reveals `c = SHA3-256(owner ‖ balances ‖ epoch ‖ salt)`. Arcis documents SHA3-256 with `.reveal()` ([primitives](https://docs.arcium.com/developers/arcis/primitives)). The callback stores `c` in the user's ledger account. The same circuit returns `(balances, salt)` as `Enc<Shared>`, so only the user can open it. Every state change goes through MPC, so the last stored commitment is always current.
     - **Trigger:** a public pending request older than T (default 7 days) with no callback since it was queued. Once that holds, anyone can call `enter_exit_mode`.
     - **Exit mode** is one-way. It freezes the MXE instructions. Each user calls `exit_withdraw(balances, salt)`, and the program recomputes the SHA3-256 on chain and pays out from custody.
     - **Privacy cost:** none in normal operation. Balances are revealed only at exit.
   - **Known limits:**
     - Per-user account writes reveal *when* an account was touched. Epoch batching mitigates this, and so would dummy writes.
     - Open perps positions in exit mode need marking at the last Pyth price. That is deferred along with liquidations.
   - **To prove in the phase 2 spike** (all three proven on localnet; see [arcium-spike.md](arcium-spike.md)). The spike also found that a stalled cluster can finish old computations after exit mode, so every callback must do nothing once exit mode is on:
     - The client can decrypt `Enc<Shared>` offline.
     - SHA3-256 over secret values works in a circuit.
     - The on-chain SHA3-256 cost. Solana's syscall is Keccak-256, which pads differently.

## Phases

1. **Confirm scope with the user.** _Done 2026-12-21; see above._ Is NEAR removed entirely, or kept as an Intents on-ramp? (Recommended: keep NEAR AI inference, since it doesn't depend on the chain.) Pick swap option A/B/C, and decide the custody exit if the Arcium cluster stalls. Record the decisions in ROADMAP and memory.
2. **Toolchain plus an Arcium devnet spike.** _Localnet done 2026-12-21, devnet not run yet. Results and the design changes they force are in [arcium-spike.md](arcium-spike.md)._ Install Anchor, Solana and the `arcium` CLI. Build a minimal MXE: deposit to an encrypted balance, swap at a mocked price, withdraw. Measure time and SOL per step.
3. **Chain adapter seam.** Put wallet, sign-in, account model and executors behind interfaces. Add Solana mocks first, and keep `pnpm test` green throughout.
4. **Vault program** (Anchor): a PDA per user, a delegate with on-chain caps, deposit and withdraw, with tests. Wire it into the account drawer (Deposit, Agent key, Withdraw). _Built and tested on localnet 2026-12-23, along with Solana-only wallets in the app; not deployed to devnet yet (blocked on SOL). See [Per-user vault](#per-user-vault-replaces-nears-implicit-trading-account-recovery-key-and-withdraw-sweep)._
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

## Blackthorn (deferred)

_Researched 2026-12-21. The user decided to keep NEAR AI (default) and Phala (opt-in) for agent inference for now, and to use Arcium only for confidential DeFi. These notes are for when Blackthorn is reconsidered._

- **Modes:**
  - **CVM** runs Intel TDX with NVIDIA Confidential Computing GPUs (B300). The model is `deepseek-ai/DeepSeek-V4.1-Flash-1214`, at $0.30/M input, $0.03/M cached and $1.20/M output. It accepts text and image input.
  - **Sealed** runs on the GPU only, with keys held by MPC parties and no CPU TEE. The model is `qwen4-35b-a3b-bllm`, an "abliterated" Qwen4-35B-A3B. It is free for approved accounts and only reachable through the CLI.
- **Attestation (CVM):** the client verifies a `fides-ratls/2` RA-TLS quote.
  - The TDX quote's REPORT_DATA binds the TLS SPKI, the client's nonce and each GPU's SPDM evidence.
  - RTMR3 pins the model id, the container digest and the weights manifest.
  - The allowlist is signed by Arcium.
- **The plain OpenAI SDK against `bt-api.arcium.com/v1` is not end-to-end encrypted.** TLS ends in Arcium's gateway, an SEV-SNP VM that reads the request. This has the same gap that keeps Phala opt-in, so it must never be used. End-to-end encryption needs the `blackthorn` CLI (`--mode cvm serve` on loopback, version 0.9.13 or later), or `@arcium/blackthorn-sdk`, which appears only in a portal code sample.
- **No signed per-response receipt.** There is only a session attestation, re-checked at least every 5 minutes. This is weaker than NEAR AI's signed responses.
- **Structured output:** `response_format` is listed, but `json_schema` support is unconfirmed. Our `json_object` fallback would cover the gap.
- **Unresolved:** the docs give a context of 131k for CVM, while the API JSON says 1M. A community client reports a default reply cap of 512 tokens, so set `max_tokens`. No rate limits are published.
- **Custom weights are not self-serve.** They need a "dedicated Blackthorn unit, or bLLM on your own NVIDIA fleet", and our weights would have to be signed into Arcium's allowlist. A LoRA on their Qwen4-35B-A3B base would be the ask. Our own-model plan stays as it is: self-host on a Phala GPU TEE.
- **Arcis/MPC circuits can't run LLM inference.** They take seconds per step.
- **Sources:** [Blackthorn docs](https://docs.arcium.com/blackthorn), [models](https://www.arcium.com/blackthorn/models), [status](https://www.arcium.com/blackthorn/status), [blackthorn-chat](https://github.com/miliansolberg/blackthorn-chat).
