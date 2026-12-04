# Shade Vaults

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
| `agent` | The Shade Agent: the tick loop, enclave keys and attestation (dstack), and adapters for market (1Click + intents.near), signals, execution and NEAR AI. Each adapter has a mock. |
| `app` | Next.js 16 UI and API: wallet sign-in, Strategy Builder, levers, vault dashboard, copilot approvals, attestation modal. The SQLite store holds public account ids and ciphertext. |
| `deploy` | `Dockerfile` (targets `web`, `agent`), `compose.yaml` (app host), `agent.dstack.yaml` (agent in a TEE). |

## Run it locally (everything on mocks)

```sh
pnpm install
cp app/.env.example app/.env.local
cp agent/.env.example agent/.env
pnpm dev            # web on :3000, agent ticking every 20s
```

Open http://localhost:3000 and click **Connect wallet**. The dev wallet makes a throwaway `dev-xxxx.testnet` account. The badge shows **Dev enclave**: the agent isn't in a TEE, and the UI says so everywhere. Build a strategy, and within a tick or two a Copilot proposal appears under **Approvals**. Approve it, and the mock market fills it. The vault then shows the new balance and a decrypted receipt.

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

Written against public API shapes but **not yet exercised against the live services**. Each sits behind its adapter, so a correction stays in one file:

| Integration | File | Notes |
|---|---|---|
| **Confidential balances** | `agent/src/adapters/market.ts` | Live mode reads the public `intents.near` balance (`mt_batch_balance_of`) and labels it "intents balance (public)". Confidential Mode's private-shard balance API slots in here. |
| **Execution** | `agent/src/adapters/execution.ts` | Builds and signs a NEP-413 `transfer` intent to the 1Click deposit address. Publishing it to the solver relay is behind `EXECUTION_ENABLED=1`. Test it with a small amount first. |
| **NEAR AI** | `agent/src/llm/nearai.ts` | Chat completions plus the per-response signature endpoint. Confirm the model name and both endpoints for your account. |
| **dstack** | `agent/src/enclave/dstack.ts` | The `GetKey` / `GetQuote` socket calls. In `packages/shared/src/attestation.ts`, the browser checks key binding and measurements, but not Intel's DCAP signature chain. Use a DCAP verifier for that; the modal offers the raw quote. |
| **Asset ids** | `packages/shared/src/assets.ts` | Check the four ids against `GET /v0/tokens`. |

Known limits:
- Receipts are readable only in the browser that created the receipt key.
- Several strategies on one account share its balance.
- Deposits count toward the daily drawdown baseline.
