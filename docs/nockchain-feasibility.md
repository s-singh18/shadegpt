# Nockchain integration: feasibility

_Researched 2026-12-12 from docs.nockchain.org, nockchain.org and the web. Decision: don't integrate now; watch for the triggers below._

## What we asked

1. **Secure inference communications** with Nockchain, and move the AI inference side there first.
2. **Earn NOCK** by serving inference from our private (fine-tuned) models.
3. Keep trading on NEAR, which has the cross-chain assets.
4. Later, treat Nockchain as an **L0 hub** like NEAR: wrapped ETH and SOL, cross-chain trading, and dark liquidity pools.

## Verdicts

| Goal | Verdict |
|---|---|
| Secure inference traffic | **Not feasible.** No encryption primitives; proofs are not zero-knowledge. |
| Earn NOCK for inference | **Only indirectly**, through mining rewards. There is no paid-inference market. |
| Trading stays on NEAR | Yes. Nothing on Nockchain replaces it. |
| Nockchain as L0 hub with dark pools | **Speculative, likely 2027 or later.** The prerequisites are "not started" on the official roadmap. |

### 1. Securing inference traffic

- Nockchain documents **no encryption, key exchange or messaging primitives**. Signatures are Schnorr over the Cheetah curve, and the hash is Tip5. ([cryptographic foundations](https://docs.nockchain.org/transaction-engine/overview/cryptographic-foundations.md))
- Transactions are public: "Mining proofs do not hide values, participants, or public chain state." Private NOCK is in development. ([current design](https://docs.nockchain.org/start-here/current-design.md))
- The general prover, the Open Proof Machine, is a spec, not shipped code. Its proofs are "Not zero-knowledge … no masking", and it publishes no performance figures. ([OPM limits](https://docs.nockchain.org/open-proof-machine/limits.md))
- **Our current stack is already stronger:**
  - NEAR AI E2EE v4 encrypts each request to the model's own attested key (`agent/src/llm/nearai.ts`).
  - Phala ACI v2.1 is the opt-in alternative (`packages/shared/src/phalaE2ee.ts`).
- **The only thing Nockchain could add is an audit trail.** We could post hash commitments of inference receipts in note data: a public timestamp showing the decision existed before the trade, with no plaintext on chain.

### 2. Earning NOCK for inference

- Nockchain has two live mining lanes. The ZK lane proves a fixed puzzle the protocol picks: "The workload is selected by the protocol, not requested by a customer." ([compute networks](https://docs.nockchain.org/compute-networks/compute-networks.md))
- The **AI lane** (the Logos upgrade, block 126,000) pays the block reward for "Pearl-compatible noised INT8 tiled matrix work over caller-chosen models, merge-mined with Pearl".
  - Only a winning tile gets a STARK certificate.
  - Nodes "do not rerun an entire inference workload", so **nobody checks that the inference output is correct**.
  - Model and prompt privacy is left to a service layer outside consensus.
  - ([AI compute network](https://docs.nockchain.org/compute-networks/compute-networks/ai-compute-network.md))
- Pearl-style work can't prove that its matrices came from real customer jobs, so miners can be paid for synthetic work. ([arXiv 2606.04819](https://arxiv.org/pdf/2606.04819))
- **None of these exist yet** (all "in development" or "proposed", with no dates):
  - an API to submit jobs
  - billing or a payment asset
  - a customer proof market
  - LLM-inference mining
  - ([ZK compute network](https://docs.nockchain.org/compute-networks/compute-networks/zk-compute-network.md), [technical roadmap](https://docs.nockchain.org/start-here/technical-roadmap.md))
- **So the only NOCK on offer is a mining reward.** That would be a separate GPU-operations project, not part of this repo's enclave agent. Paid private inference for third parties is already on our roadmap (Cerebra: TEE-hosted models served to other agents), and it doesn't need Nockchain.

### 3. Nockchain as an L0 hub with dark pools

**Bridges**
- Nockchain to Base was **one-way** as of 2025-12-19 (Milestone 19), with wrapped NOCK on Base. Withdrawals from Base back to Nockchain (Milestone 33) are **"Not started"**. ([roadmap](https://www.nockchain.org/roadmap))
- The bridge is a **3-of-5 multisig**: "five nodes operated by four parties", with no light client and no ZK verification. ([Nock Community Co.](https://docs.nockchain.org/organizations/nock-community-co.md), [bridge post](https://www.nockchain.org/writings/wallet-sdk-bridge))
- There are **no bridges to Ethereum, Solana or NEAR**, and no wrapped ETH, SOL or BTC on Nockchain.

**Programmability**
- There are **no smart contracts and no token standard**. The base layer has only signature, time, hash-preimage and burn locks: "constrained payment policies; they are not arbitrary smart contracts". ([current design](https://docs.nockchain.org/start-here/current-design.md))
- NockApps run off chain; the framework is "alpha-grade" and Nockup is "experimental". Settling app proofs on chain is in development. ([FAQ](https://docs.nockchain.org/start-here/faq.md), [applications](https://docs.nockchain.org/money/applications.md))

**Dark pools**
- There is no Nockchain-native work on them. "Private contracts" and a "Privacy Pool App" are roadmap items that have not started.
- ZK alone also doesn't hide orders before they match. Existing designs (Renegade, for example) add MPC or TEEs for that, and we already have TEEs.

**Ecosystem**
- No native DEX. Liquidity is wrapped NOCK/USDC on Base (Aerodrome, Uniswap V3), plus Kraken and some smaller centralized exchanges. ([ecosystem](https://www.nockchain.org/ecosystem))
- No oracles and no public testnet.
- No documented NEP-413-style message signing for login. The Iris wallet (v0.1.0) has an undocumented connect API.
- SDKs: `@nockbox/iris-wasm` (alpha). It needs a gRPC-web proxy such as Envoy in the browser. ([iris-rs](https://github.com/nockbox/iris-rs))

## Compared with NEAR (what we use today)

| Capability | NEAR | Nockchain |
|---|---|---|
| Cross-chain execution | NEAR Intents, 35+ chains | One-way multisig bridge to Base |
| Signing on other chains | Chain Signatures (MPC) | None |
| Agents in TEEs | Shade Agents | None |
| Private swaps | Confidential Intents | Roadmap only |
| Login message signing | NEP-413 | Undocumented |
| Smart contracts | Yes | No (fixed set of transaction locks only) |

## Secondary-source claims (check before relying on them)

- Mainnet launch date of 2025-05-21 (third-party sources; not in the official docs).
- The wrapped NOCK contract address on Base (from CoinEx).
- Q2/Q4 2026 estimates for Base-to-Nockchain withdrawals. The official roadmap gives no date.
- The bridge signer list (from a pre-launch post, though it matches the docs' "five nodes, four parties").
- That the code is unaudited (Datawallet).

## Re-evaluate when any of these ship

- On-chain verification of NockApp or OPM proofs
- A token standard and smart contracts
- Base-to-Nockchain withdrawals, or a trust-minimized bridge
- A customer proof or inference market with billing (job API, pricing, payment asset)
- Private transactions or zero-knowledge proofs
- A public testnet

## If we integrate later: where it hooks in

- **Inference engine:**
  - Implement `DecisionModel` (`agent/src/llm/model.ts:8`).
  - Add a branch in `agent/src/llm/engine.ts:9`.
  - Add a value to `ENGINE` (`agent/src/config.ts:20,184`).
  - Extend `LlmAttestation.provider` (`packages/shared/src/receipt.ts:42`), defaulting any new fields so existing receipts still parse.
  - Test with an injected fake transport, as `agent/test/phala.test.ts` does.
- **Receipt anchoring (the low-risk option):**
  - Write an `Anchor` adapter with a mock (rule 5), called after `model.decide` in `agent/src/loop.ts`.
  - Batch commitments into one Merkle root per several ticks, because blocks are about 150 s apart and fees grow with size.
  - Gate real publishing behind `EXECUTION_ENABLED`.
  - Post hashes only, never strategy data (rule 3).
- **Execution or market on Nockchain:**
  - First make the NEAR-specific parts chain-neutral: `packages/shared/src/assets.ts`, `packages/shared/src/trading.ts`, `agent/src/enclave/keys.ts` and the NEAR-named config fields.
  - Then add `Market` and `Executor` implementations (`agent/src/adapters/`).
- **Wrapped NOCK as an asset:** trade it on Base through NEAR Intents, if Intents lists the token. It then needs only a new entry in `assets.ts`, with no Nockchain code.
