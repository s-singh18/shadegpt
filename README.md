# ShadeNet AI

A private, agentic, cross-chain trading platform on NEAR. Each strategy is an **Encrypted Strategy Vault**. You write a plain-English thesis and set hard limits ("levers"), and both are encrypted in your browser to an agent running inside a TEE. The agent (a **Shade Agent**) evaluates the strategy against live signals with a NEAR AI model. A deterministic guardrail layer, not the model, decides whether a trade may be signed. Trades go through **NEAR Intents** solvers, not a public mempool.

```
 browser ──seal(strategy, levers)──▶ web (Next.js + SQLite: sealed blobs only) ◀──pull/push, sealed──  Shade Agent (TEE)
   ▲  verifies TEE attestation                                                                       │  NEAR AI model (proposes)
   │  opens receipts/approvals with its own key                                                      │  guardrails.ts (decides)
   └──────────── NEP-413 signatures (sign-in, copilot approvals) ────────────────────────────────────┘  1Click / NEAR Intents (executes)
```

## Layout

| Path | What |
|---|---|
| `packages/shared` | Schemas (levers, strategy, LLM decision, receipts), the sealed-envelope crypto, **`validateDecision` (the guardrails)**, attestation and NEP-413 verification. Pure TypeScript, shared by browser, server and enclave. |
| `agent` | The Shade Agent: the tick loop, enclave keys and attestation (dstack), and adapters for market (1Click + intents.near on mainnet, Rhea Finance on testnet), signals, execution and NEAR AI. Each adapter has a mock. `adapters/nearTx.ts` builds, signs and broadcasts real NEAR transactions (Borsh written out by hand, so the enclave image pulls in no chain SDK). |
| `app` | Next.js 16 UI and API: wallet sign-in, Strategy Builder, levers, per-agent pages (metrics, Copilot approvals, activity log), the account sidebar (balance, trading keys, funding), attestation modal. The SQLite store holds public account ids and ciphertext. |
| `deploy` | `Dockerfile` (targets `web`, `agent`), `compose.yaml` (app host), `agent.dstack.yaml` (agent in a TEE). |

## Run it locally (everything on mocks)

```sh
pnpm install
cp app/.env.example app/.env.local
cp agent/.env.example agent/.env
pnpm dev            # web on :3000, agent ticking every 20s
```

Open http://localhost:3000 and click **Connect wallet**. The dev wallet makes a throwaway `dev-xxxx.testnet` account. The badge shows **Dev enclave**: the agent isn't in a TEE, and the UI says so everywhere. Build a strategy, and within a tick or two a Copilot proposal appears on that agent's page. Approve it, and the mock market fills it. The agent's activity log then shows a decrypted receipt, and the account sidebar (click your account name, top right) shows the new balance.

## Tests

```sh
pnpm test           # shared: guardrails/envelopes/attestation; agent: full tick loop; app: store ↔ real agent loop
pnpm typecheck
pnpm --filter ./app test:e2e   # builds, starts app + agent, drives the browser flow, greps DB + logs for canaries
```

## Security model

- **Strategies.** The browser checks the enclave's attestation first: `report_data` must commit to the agent's keys, and the measurement must be on the allowlist compiled into the site. Only then does it seal `{thesis, levers, receiptPubKey}` to the enclave's X25519 key (X25519 → HKDF-SHA256 → AES-256-GCM). The record id and account are bound in as associated data. A second copy is sealed to the user's own key so they can edit it. The server can read neither.
- **Guardrails are code.** `packages/shared/src/guardrails.ts` runs in the enclave before anything is signed. It checks pause and daily drawdown, allowed assets, balance, max trade size, the **$500 Autopilot hard cap**, the USDC reserve floor, allocation after the trade (from the solver's quote, not the model's numbers), quote freshness, and slippage. Over-limit trades are rejected, never clamped down. Take-profit and stop-loss fire deterministically, without the model.
- **Copilot approvals** are NEP-413 signatures over a hash of the exact proposal. On approval the enclave verifies the signature and that the key belongs to the account. It then re-quotes and re-runs every guardrail before executing.
- **Signing key.** The agent derives one ed25519 key per account inside the TEE and signs a statement binding it to the account with its attested identity key. The UI verifies that statement before offering to register the key on `intents.near` (`add_public_key`). Revoking is `remove_public_key`. No private key ever leaves the browser or the enclave.
- **Metadata.** The agent pulls work and pushes results on a fixed, jittered schedule for all users. Deposit quotes go out from the server, not the browser. Signals are fetched inside the enclave and reduced to numbers. Logs carry counts only. The e2e test greps the database and both logs for a canary thesis.
- **What the server stores:** account ids, sealed blobs, timestamps, statuses (active/paused, pending/approved…), the public attestation report, and the agent-key statements.

## Trading on NEAR testnet (`MARKET=testnet`)

The mainnet path (NEAR Intents + 1Click) cannot run on testnet: `intents.testnet` is an empty
account with no contract, and the 1Click API is mainnet-only. So testnet mode talks directly to
**Rhea Finance** (ex-Ref), whose testnet exchange is `ref-finance-101.testnet`, swapping
`wrap.testnet` ↔ `usdc.itachicara.testnet` through pool `1103`. It implements the same `Market`
and `Executor` interfaces, so the loop, guardrails, approvals and receipts are untouched.

Balances in this mode are **public**. Testnet mode exists to prove the decision → approval →
signed execution path end to end, not to demonstrate privacy.

Two differences worth knowing:

- **One access key per contract.** A NEAR FunctionCall access key permits exactly one
  `receiver_id`, and a public key can appear only once on an account, so the agent derives a
  separate key per contract (`agentKeyForReceiver`). Each is registered on the user's own
  account with no allowance and an explicit method list, so the agent can swap and can never
  move NEAR out, add keys or delete the account. The user's full-access key is untouched.
- **Setup is on-chain and one-time.** The "Trading access" section of the account sidebar (click your account name, top right) registers
  those keys and the two NEP-145 `storage_deposit`s. It reads chain state first and asks only
  for what is missing, so re-running it after a partial failure is safe. It needs more than one
  wallet confirmation: a NEAR transaction has a single receiver, and these target different
  contracts.

```
# agent/.env
ENGINE=nearai
NEARAI_MODEL=z-ai/glm-5.3-flash   # first-party Private TEE
NEARAI_REASONING_EFFORT=low       # see below
MARKET=testnet
NEAR_RPC_URL=https://rpc.testnet.fastnear.com   # any host with a test/testnet label
EXECUTION_ENABLED=0               # flip to 1 only after a dry run

# app/.env.local
NEXT_PUBLIC_NEAR_NETWORK=testnet
NEXT_PUBLIC_DEV_WALLET=0          # the dev wallet has no real testnet account
ACCOUNT_KEY_CHECK=rpc
```

`NEARAI_REASONING_EFFORT` is not an optimization. The Private TEE models are reasoning models,
and unbounded they spend the entire `max_tokens` budget thinking and return truncated JSON that
`parseDecision` then rejects. Measured on `z-ai/glm-5.3-flash`: ~1500 reasoning tokens
unbounded versus ~20 at `low`, same decision. Note `none` is **not** honoured (~1000 reasoning
tokens), so `low` is the floor.

## Configuration

Agent (`agent/.env.example`): `ATTESTATION=dev|tee`, `ENGINE=mock|nearai`, `MARKET=mock|live`, `SIGNALS=mock|live`, `EXECUTION_ENABLED=0|1`, `ACCOUNT_KEY_CHECK=off|rpc`. With `NODE_ENV=production`, the agent refuses to start with any dev setting unless `ALLOW_DEV=1`. The web server likewise refuses missing secrets or `ACCOUNT_KEY_CHECK=off`.

Web (`app/.env.example`, `deploy/env.example`):
- Server-side: `INTERNAL_TOKEN`, `SESSION_SECRET`, `DEPOSITS=mock|live`, `ACCOUNT_KEY_CHECK`.
- Build-time: `NEXT_PUBLIC_ENCLAVE_MEASUREMENTS` (comma-separated allowlist), `NEXT_PUBLIC_ALLOW_DEV_ENCLAVE`, `NEXT_PUBLIC_DEV_WALLET`, `NEXT_PUBLIC_NEAR_NETWORK`.

## Deploy

1. **App host:** `cp deploy/env.example deploy/.env`, fill in the secrets, then `DOMAIN=… docker compose -f deploy/compose.yaml --profile tls up -d --build`.
2. **Agent:** push the `agent` image, pin its digest in `deploy/agent.dstack.yaml`, and deploy it on Phala Cloud / dstack with the secrets as encrypted env vars.
3. **Allowlist:** read the agent's `measurementHash` from the enclave badge, set `ENCLAVE_MEASUREMENTS`, and rebuild `web`. Until then the UI refuses to seal anything.

## MVP status: what is real and what is a stand-in

Working and tested on mocks: the full loop, from sealing through guardrails and approvals to execution, receipts, the dashboard and attestation checks.

**Earn** (`/earn`, private lending and borrowing) is a UI preview on sample data (`app/lib/earn.ts`): NEAR and USDC pools, with APYs derived from a kinked utilization rate model. Nothing executes yet. Roadmap: positions sealed to the enclave, with pool ledger, interest accrual and liquidation in the agent → cross-chain pools (ETH, SOL) for deeper liquidity → loops (multiply) → agent-run boosted yields that move capital between yield markets.

Written against public API shapes but **not yet exercised against the live services**. Each sits behind its adapter, so a correction stays in one file:

| Integration | File | Notes |
|---|---|---|
| **Confidential balances** | `agent/src/adapters/market.ts` | Live mode reads the public `intents.near` balance (`mt_batch_balance_of`) and labels it "intents balance (public)". Confidential Mode's private-shard balance API slots in here. |
| **Execution (mainnet)** | `agent/src/adapters/execution.ts` | Builds and signs a NEP-413 `transfer` intent to the 1Click deposit address. Publishing it to the solver relay is behind `EXECUTION_ENABLED=1`. Test it with a small amount first. |
| **Execution (testnet)** | `agent/src/adapters/refTestnet.ts` | Direct `ft_transfer_call` into Rhea pool 1103. Quotes, prices and the Borsh transaction layout are verified against testnet; the broadcast path is behind `EXECUTION_ENABLED=1`. |
| **NEAR AI** | `agent/src/llm/nearai.ts` | **Verified working.** Chat completions and the per-response signature endpoint (`GET /signature/{chat_id}`) both return 200 against `cloud-api.near.ai`. Use a NEAR AI first-party Private TEE model: the `anthropic/*`, `openai/*`, `google/*` and `x-ai/*` ids on the gateway route to third parties and leave the enclave. |
| **dstack** | `agent/src/enclave/dstack.ts` | The `GetKey` / `GetQuote` socket calls. In `packages/shared/src/attestation.ts`, the browser checks key binding and measurements, but not Intel's DCAP signature chain. Use a DCAP verifier for that; the modal offers the raw quote. |
| **Asset ids** | `packages/shared/src/assets.ts` | Check the four mainnet intents ids against `GET /v0/tokens`. The testnet registry below them is verified on chain. |

Known limits:
- Receipts are readable only in the browser that created the receipt key.
- Several strategies on one account share its balance.
- Deposits count toward the daily drawdown baseline.
