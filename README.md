# ShadeGPT.AI

A private, agentic, cross-chain trading platform on NEAR. Each strategy is an **Encrypted Strategy Vault**. You write a plain-English thesis and set hard limits ("levers"), and both are encrypted in your browser to an agent running inside a TEE. The agent (a **Shade Agent**) evaluates the strategy against live signals with a model served from a TEE (NEAR AI Cloud with the prompt end-to-end encrypted to the model, by default; Phala Confidential AI as an opt-in). A deterministic guardrail layer, not the model, decides whether a trade may be signed. Trades go through **NEAR Intents** solvers, not a public mempool.

```
 browser ──seal(strategy, levers)──▶ web (Next.js + SQLite: sealed blobs only) ◀──pull/push, sealed──  Shade Agent (TEE)
   ▲  verifies TEE attestation                                                                       │  TEE-hosted model (proposes)
   │  opens receipts/approvals with its own key                                                      │  guardrails.ts (decides)
   └──────────── NEP-413 signatures (sign-in, copilot approvals) ────────────────────────────────────┘  1Click / NEAR Intents (executes)
```

## Layout

| Path | What |
|---|---|
| `packages/shared` | Schemas (levers, strategy, LLM decision, receipts), the sealed-envelope crypto, **`validateDecision` (the guardrails)**, attestation and NEP-413 verification. Pure TypeScript, shared by browser, server and enclave. |
| `agent` | The Shade Agent: the tick loop, enclave keys and attestation (dstack), and adapters for market (1Click + intents.near on mainnet, Rhea Finance on testnet), signals, execution and inference (`llm/phala.ts`, `llm/nearai.ts`). Each adapter has a mock. `adapters/nearTx.ts` builds, signs and broadcasts real NEAR transactions (Borsh written out by hand, so the enclave image pulls in no chain SDK). |
| `app` | Next.js 16 UI and API: wallet sign-in, Strategy Builder, levers, per-agent pages (metrics, Copilot approvals, activity log), the account sidebar (balance, trading keys, funding), attestation modal. The SQLite store holds public account ids and ciphertext. |
| `deploy` | `Dockerfile` (targets `web`, `agent`), `compose.yaml` (app host), `agent.dstack.yaml` (agent in a TEE). |

## Run it locally (everything on mocks)

```sh
pnpm install
cp app/.env.example app/.env.local
cp agent/.env.example agent/.env
pnpm dev            # web on :3000, agent ticking every 20s
```

`pnpm dev` runs both together and stops both together (Ctrl-C, or either one exiting). The agent's output also goes to `agent/.dev.log`. It refuses to start while the agent port (8080) is still held, and names the process holding it.

Open http://localhost:3000 and click **Connect wallet**. Pick an installed Solana wallet (Phantom, Solflare, Backpack), or **Dev wallet**, a test key kept in this browser. The badge shows **Dev enclave**: the agent isn't in a TEE, and the UI says so everywhere. Build a strategy, and within a tick or two a Copilot proposal appears on that agent's page. Approve it, and the mock market fills it. The agent's activity log then shows a decrypted receipt, and the account sidebar (click your account name, top right) shows the new balance.

## Tests

```sh
pnpm test           # shared: guardrails/envelopes/attestation; agent: full tick loop; app: store ↔ real agent loop
pnpm typecheck
pnpm --filter ./app test:e2e   # builds, starts app + agent, drives the browser flow, greps DB + logs for canaries
```

## Security model

- **Strategies.** The browser checks the enclave's attestation first: `report_data` must commit to the agent's keys, and the measurement must be on the allowlist compiled into the site. Only then does it seal `{thesis, levers, receiptPubKey}` to the enclave's X25519 key (X25519 → HKDF-SHA256 → AES-256-GCM). The record id and account are bound in as associated data. A second copy is sealed to the user's own key so they can edit it. The server can read neither.
- **Guardrails are code.** `packages/shared/src/guardrails.ts` runs in the enclave before anything is signed. It checks pause and daily drawdown, allowed assets, balance, max trade size, the **$500 Autopilot hard cap**, the USDC reserve floor, allocation after the trade (from the solver's quote, not the model's numbers), quote freshness, and slippage. Over-limit trades are rejected, never clamped down. Take-profit and stop-loss fire deterministically, without the model.
- **Prices come from Pyth, not a DEX.** Every USD limit above is computed from oracle prices. On Solana mainnet the vault path reads Pyth's sponsored push accounts over RPC, checking the owner, the feed id and a `publish_time` at most 60 s old, and falls back only to Pyth Hermes (`PYTH_API_KEY`, needed for ETH). If an asset has no fresh Pyth price, the tick holds; it never falls back to Jupiter's DEX-derived price, which trading against thin pools can move. On mainnet Jupiter's quote is valued at Pyth prices, so a route that pays less than Pyth shows up as price impact and is refused. Perps get the same check: a perp open is refused (`perp_oracle_divergence`) when Jupiter's mark or quoted entry is more than 1% from Pyth's SOL/USD, or when Pyth has no fresh price. Closes and stops are never refused for it.
- **Copilot approvals** are NEP-413 signatures over a hash of the exact proposal. On approval the enclave verifies the signature and that the key belongs to the account. It then re-quotes and re-runs every guardrail before executing.
- **Signing key.** The agent derives one ed25519 key per account inside the TEE and signs a statement binding it to the account with its attested identity key. The UI verifies that statement before offering to register the key on `intents.near` (`add_public_key`). Revoking is `remove_public_key`. No private key ever leaves the browser or the enclave. **Known limit:** a key registered on `intents.near` has full control of that account's whole intents balance — it can `ft_withdraw` anywhere and remove your other keys — so the mainnet path has no bound on blast radius yet. Testnet mode bounds it with a separate trading account the user funds; mainnet needs the same treatment (see `ROADMAP.md`).
- **Prompts (NEAR AI, `ENGINE=nearai`, the default).** The decision prompt is end-to-end encrypted to
  the model (NEAR AI E2EE v4). The agent takes the model's public key from a TDX attestation
  report it verifies itself, checks that key against the report's signer, then encrypts the whole
  request body to it (X25519 → HKDF-SHA256 → XChaCha20-Poly1305, with the body padded to a Padme
  bucket). NEAR AI's gateway sees only routing metadata: the model id, the stream flag and two
  public keys. The response carries a signature that is verified byte-for-byte against the
  request, and the receipt records the attested key, the TCB status and whether that check
  passed. Verification needs egress to `api.trustedservices.intel.com` and
  `nras.attestation.nvidia.com`; neither sees the prompt, and both are anchored in keys compiled
  into the verifier, so they are trusted for availability only — a hostile one makes verification
  *fail*, it cannot forge a pass. If no attested model key can be verified, the prompt is not sent
  and the strategy holds. A *receipt* that cannot be verified is different on this path: the
  decision stands and the receipt is marked `responseVerified: false`. `NEARAI_E2EE=0` restores
  the old plaintext path for debugging and is refused in production without `ALLOW_DEV=1`.
  **Known limit:** there is no forward secrecy at the request level, because requests are
  encrypted to a long-lived model key, so compromise of that key would expose previously captured
  ciphertext.
- **Prompts (Phala, `ENGINE=phala`, opt-in).** Not the default, because it is **not end-to-end
  encrypted**. The decision prompt only ever reaches attested TEEs, but there is one more of them
  than on the NEAR AI path, so be precise about it. The agent
  connects to Phala's gateway with `@phala/aci-verifier`, which fetches the gateway's attestation
  with a fresh nonce, verifies its TDX quote against Intel DCAP collateral, checks the workload
  keyset digest, its expiry and the measured compose hash (against `PHALA_COMPOSE_HASHES` when
  set), and pins TLS to the attested key. The prompt goes over that pinned channel. **TLS
  terminates inside the gateway's TEE, so the gateway sees the plaintext prompt**, and it forwards
  it to the model's TEE over an attested upstream session. Phala's optional E2EE v2 also decrypts
  at the gateway, so it would not change this, and it is not used. Every response carries a
  signed receipt, and the agent checks it before using the decision: the signature, `aci/1`, that
  it names the keyset we attested, that its body hashes are of our exact request and response
  bytes, the model, and that every upstream hop recorded `verified` and `required`. Requests ask
  for zero-data-retention routing (`PHALA_ZDR=1`). **Failure is closed, twice:** with no verified
  gateway the prompt is never sent (that strategy records an `error` receipt and holds); and a
  response whose receipt fails any check is discarded, even if it parsed, and the strategy holds
  with an `llm_invalid` receipt. That is stricter than the NEAR path above. **Known limits:**
  the gateway is inside the trust boundary, so pin its compose hash once a release is reviewed
  (production warns while `PHALA_COMPOSE_HASHES` is empty); and the SDK mapping in
  `agent/src/llm/phalaAci.ts` was written from Phala's docs and has not yet run against the live
  gateway (see the integration table).
- **Metadata.** The agent pulls work and pushes results on a fixed, jittered schedule for all users. Deposit quotes go out from the server, not the browser. Signals are fetched inside the enclave and reduced to numbers. Logs carry counts only. The e2e test greps the database and both logs for a canary thesis.
- **What the server stores:** account ids, sealed blobs, timestamps, statuses (active/paused, pending/approved…, and a withdrawal's pending/failed), the public attestation report, and the agent-key statements. With `AI_CREDITS=1`, also one blob with every account's AI usage and proved deposits, sealed by the enclave to itself.
- **AI allowance (`AI_CREDITS=1`, off by default).** The enclave counts each account's model use against a daily tier set by its pool deposit. A deposit is proved by opening the ledger's on-chain commitment: the browser seals the opening to the enclave (opt-in, and it shows the enclave the whole private balance), or the enclave uses its own copy if it is already the ledger's delegate. Deposits count on mainnet only: elsewhere everyone gets the free tier unless `AI_CREDITS_TEST_TIERS=1`. A deposit counts after 24 hours, and the enclave re-checks the chain every 10 minutes. Requests and replies use the sealed chat queue at a fixed size, and usage is returned only to a reply key known to be the owner's. Our server could hand the enclave an older usage blob after a restart; that only gives usage back, at our cost.

## Custody model

ShadeGPT.AI holds no user funds and no key of its own. Each user's capital sits in a trading account
they fund themselves (testnet mode): the NEAR-implicit account of the enclave's trading key for
them, which the user's own Transfer creates. Nothing is pooled, and there is no
platform balance or ledger anywhere in the code (the AI allowance is a usage limit, not money) — the server stores account ids, sealed
blobs, timestamps and statuses, and nothing with an amount in it.

What the agent can do is bounded by that one account. Inside it, the enclave's key is full access:
that is the point, and it is the honest version — the enclave *can* move what you funded, within
the guardrails, which is what you hired it for. What it cannot do is touch anything you did not
fund, because it holds no key anywhere else. The user's own full-access key is added to the
trading account before the UI offers to fund it, so they can withdraw at any time without the
agent, or revoke it by removing the agent's key.

Day to day, withdrawing does not need that key: the **Withdraw** section of the account sidebar
asks the wallet for one NEP-413 request and the agent sweeps the account back to the owner —
owner or nothing, because the destination is inside the message the user signs. The recovery key
is the fallback for the case the agent cannot cover: a lost or upgraded enclave, where there is no
agent left to ask.

The design goal is that no one but the user can move their assets without them. That is the test
the regulators' definitions turn on (FinCEN FIN-2019-G001's "total independent control", MiCA's
"means of access"), and it is why a pooled deposit account was rejected: stored value held on
users' behalf is money transmission in most US states. **This is a design posture, not legal
advice.** Get counsel's review before running this on mainnet with real funds.


## Trading on NEAR testnet (`MARKET=testnet`)

The mainnet path (NEAR Intents + 1Click) cannot run on testnet: `intents.testnet` is an empty
account with no contract, and the 1Click API is mainnet-only. So testnet mode talks directly to
**Rhea Finance** (ex-Ref), whose testnet exchange is `ref-finance-101.testnet`, swapping
`wrap.testnet` ↔ `usdc.itachicara.testnet` through pool `1103`. It implements the same `Market`
and `Executor` interfaces, so the loop, guardrails, approvals and receipts are untouched.

Balances in this mode are **public**. Testnet mode exists to prove the decision → approval →
signed execution path end to end, not to demonstrate privacy.

Two differences worth knowing:

- **The agent trades from a separate account, not yours.** A NEAR FunctionCall access key cannot
  attach a deposit, and every action in a swap needs one — `near_deposit` attaches the wrap amount,
  `ft_transfer_call` attaches 1 yoctoNEAR — so a scoped key cannot sign a swap at all. The agent's
  key must be full access, so it goes on a separate account: the NEAR-implicit account of the
  enclave's trading key for you (64 hex characters). See `packages/shared/src/trading.ts`.
- **Your wallet never signs `CreateAccount` or `AddKey`.** Wallets refuse to grant a website full
  access (Meteor blocks it outright), so a named `shade.<you>` sub-account is unreachable from a
  browser. An implicit account needs neither: a plain `Transfer` to its id creates it, with the
  agent's key on it. The agent then adds **your** key, signing as the account itself.
- **Which key is yours is proven, not guessed.** Your wallet signs a NEP-413 message naming your
  account and the trading account; the key that signs is the key the agent adds. The browser seals
  that authorization to the enclave. The agent adds the key only if two independent RPC endpoints
  (`NEAR_RPC_CHECK_URLS`) agree it is full access on your account, and it never adds any other.
  Your key is how you withdraw without asking the agent, and why an enclave upgrade — which
  changes the measurement, so the agent's key, so the trading account — cannot strand your funds.
- **Withdrawing is one signature.** The "Withdraw" section of the account sidebar asks the wallet to
  sign a request naming your account, the trading account, a request id and a 30-minute expiry; the
  browser seals it to the enclave. The agent then sweeps the account over its next two or three
  runs — unwrap wNEAR, send USDC, send native NEAR less a 0.05 NEAR floor that keeps the account
  alive — reading the chain before each step, so a partial failure resumes instead of restarting.
  The destination is inside the signature, so no field anywhere in that path can redirect the funds;
  a withdrawal is not a trade, so the guardrails do not bound it, and it does not pause your agents.
  Sending USDC needs your own account registered on the token, which the card has you do first.
- **Setup is on-chain and staged.** The "Agent trading account" section of the account sidebar
  (click your account name, top right) has three steps: sign the authorization and send a small
  0.05 NEAR activation transfer plus the two NEP-145 `storage_deposit`s; wait for the agent's next
  run to add your key; then fund the account. Until your key is on it, the enclave is the only key
  holder, so the UI offers no funding, the market reports a zero balance and the executor refuses
  to broadcast. Setup reads chain state first and asks only for what is missing, so re-running it
  after a partial failure is safe.
- **Only an attested enclave's account is shown.** The trading-key statement is accepted only from
  a report that passed attestation; otherwise our server could name an account of its own.

```
# agent/.env
ENGINE=nearai
NEARAI_MODEL=z-ai/glm-5.3-flash   # first-party Private TEE
NEARAI_REASONING_EFFORT=low       # see below
MARKET=testnet
NEAR_RPC_URL=https://near-testnet.drpc.org   # any host with a test/testnet label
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

Agent (`agent/.env.example`): `ATTESTATION=dev|tee`, `ENGINE=mock|nearai|phala`, `PHALA_AI_API_KEY`, `PHALA_MODEL` (default `qwen/qwen4-35b-a3b`), `PHALA_COMPOSE_HASHES`, `PHALA_ZDR=0|1` (default 1), `NEARAI_E2EE=0|1` (default 1), `NEARAI_TCB_UPTODATE=0|1`, `MARKET=mock|live`, `SIGNALS=mock|live`, `EXECUTION_ENABLED=0|1`, `ACCOUNT_KEY_CHECK=off|rpc`. With `NODE_ENV=production`, the agent refuses to start with any dev setting unless `ALLOW_DEV=1`. The web server likewise refuses missing secrets or `ACCOUNT_KEY_CHECK=off`.

Web (`app/.env.example`, `deploy/env.example`):
- Server-side: `INTERNAL_TOKEN`, `SESSION_SECRET`, `DEPOSITS=mock|live`, `ACCOUNT_KEY_CHECK`.
- Build-time: `NEXT_PUBLIC_ENCLAVE_MEASUREMENTS` (comma-separated allowlist), `NEXT_PUBLIC_ALLOW_DEV_ENCLAVE`, `NEXT_PUBLIC_DEV_WALLET`, `NEXT_PUBLIC_NEAR_NETWORK`.

## Deploy

1. **App host:** `cp deploy/env.example deploy/.env`, fill in the secrets, then `DOMAIN=… docker compose -f deploy/compose.yaml --profile tls up -d --build`.
2. **Agent:** push the `agent` image, pin its digest in `deploy/agent.dstack.yaml`, and deploy it on Phala Cloud / dstack with the secrets as encrypted env vars.
3. **Allowlist:** read the agent's `measurementHash` from the enclave badge, set `ENCLAVE_MEASUREMENTS`, and rebuild `web`. Until then the UI refuses to seal anything.

**Reference deployment (decided 2026-12-26):**

| Part | Where | ~Cost/month |
|---|---|---|
| App host | a DigitalOcean droplet. It holds only ciphertext, so it needs no TEE | $12–24 |
| Agent | Phala Cloud, tdx.small (1 vCPU / 2 GB); move to tdx.medium (2 vCPU / 4 GB, ~$85) if load needs it | ~$42 |

The agent must run in a TEE that users can attest, so it does not go on ICP canisters (node providers can read canister state), Akash (TEE attestation not ready) or AWS (no Intel TDX). With GCP credits, dstack-cloud on GCP TDX VMs is the self-hosting path. See ROADMAP › Hosting and agent payments.

## MVP status: what is real and what is a stand-in

Working and tested on mocks: the full loop, from sealing through guardrails and approvals to execution, receipts, the dashboard and attestation checks.

**Earn** (`/earn`, private lending and borrowing) is a UI preview on sample data (`app/lib/earn.ts`): NEAR and USDC pools, with APYs derived from a kinked utilization rate model. Nothing executes yet. Roadmap: positions sealed to the enclave, with pool ledger, interest accrual and liquidation in the agent → cross-chain pools (ETH, SOL) for deeper liquidity → loops (multiply) → agent-run boosted yields that move capital between yield markets.

Written against public API shapes but **not yet exercised against the live services**. Each sits behind its adapter, so a correction stays in one file:

| Integration | File | Notes |
|---|---|---|
| **Confidential balances** | `agent/src/adapters/market.ts` | Live mode reads the public `intents.near` balance (`mt_batch_balance_of`) and labels it "intents balance (public)". Confidential Mode's private-shard balance API slots in here. |
| **Execution (mainnet)** | `agent/src/adapters/execution.ts` | Builds and signs a NEP-413 `transfer` intent to the 1Click deposit address. Publishing it to the solver relay is behind `EXECUTION_ENABLED=1`. Test it with a small amount first. |
| **Execution (testnet)** | `agent/src/adapters/refTestnet.ts` | Direct `ft_transfer_call` into Rhea pool 1103. Quotes, prices and the Borsh transaction layout are verified against testnet; the broadcast path is behind `EXECUTION_ENABLED=1`. |
| **Phala Confidential AI** (opt-in) | `agent/src/llm/phala.ts`, `agent/src/llm/phalaAci.ts` | **Not yet verified live.** Receipt checking in `phala.ts` is covered by tests against a fake gateway. `phalaAci.ts` wraps `@phala/aci-verifier` (0.12.0, installed), imported statically so esbuild inlines it into the agent bundle. Its field mapping now uses the package's own types, so a drift fails typecheck; everything still fails closed. One live Phala tick is still needed to prove the receipt-signature and E2EE-key paths against a real gateway before `PHALA_E2EE` is turned up. |
| **NEAR AI** (default) | `agent/src/llm/nearai.ts` | **Verified working.** Chat completions and the per-response signature endpoint (`GET /signature/{chat_id}`) both return 200 against `cloud-api.near.ai`. Use a NEAR AI first-party Private TEE model: the `anthropic/*`, `openai/*`, `google/*` and `x-ai/*` ids on the gateway route to third parties and leave the enclave. |
| **dstack** | `agent/src/enclave/dstack.ts` | The `GetKey` / `GetQuote` socket calls. In `packages/shared/src/attestation.ts`, the browser checks key binding and measurements, but not Intel's DCAP signature chain. Use a DCAP verifier for that; the modal offers the raw quote. |
| **Asset ids** | `packages/shared/src/assets.ts` | Check the four mainnet intents ids against `GET /v0/tokens`. The testnet registry below them is verified on chain. |

Known limits:
- Receipts are readable only in the browser that created the receipt key.
- Several strategies on one account share its balance — now the trading account's balance, so they share agent capital rather than the user's whole wallet.
- Deposits count toward the daily drawdown baseline.
