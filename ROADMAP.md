# ShadeGPT.AI Roadmap

Major milestones, features, and architecture decisions. Each entry is dated (YYYY-MM-DD) when it is completed. Where a commit exists, its hash is included. This file is for high-level planning — minor UI tweaks, bug fixes and small self-contained changes are not tracked here.

**Status key:** ✅ Done · 🚧 In progress · ⬜ Planned

_Last updated: 2026-12-08_

---

## Completed

| Date | Item | Ref |
|---|---|---|
| 2026-12-03 | Pivoted to private agentic trading on NEAR: Encrypted Strategy Vaults, a Shade Agent running in a TEE, NEAR AI decisions, deterministic guardrails, and execution through NEAR Intents | `df0c00e` |
| 2026-12-03 | Built the core platform: shared schemas, sealed-envelope crypto (X25519 → HKDF → AES-256-GCM), guardrails (`validateDecision`), attestation and NEP-413 checks, the agent tick loop, the app API, and the SQLite store, which holds only ciphertext | `df0c00e` |
| 2026-12-03 | Built the first app screens: wallet sign-in, Strategy Builder with levers, vault dashboard, Copilot approvals, and the attestation modal | `df0c00e` |
| 2026-12-04 | Added the **Agents** tab: a marketplace using a sample roster, plus My Agents and Create Agent | `01a510a` |
| 2026-12-04 | Added the **Vaults** tab: shared strategy vaults using sample data | `01a510a` |
| 2026-12-04 | Added agent Types, with one page per agent for profile, metrics and strategy | `52842a6` |
| 2026-12-05 | Restructured the app around per-agent pages: each agent's page now carries its own Copilot approvals and encrypted activity log. Wallet, trading keys and funding moved into an account sidebar opened from the header. Vaults became a placeholder for pooled curator vaults, and the sample vault roster was removed | `4db3913` |
| 2026-12-05 | Gave the agent a memory of its own trades: strategy state keeps the last 20 executed swaps, shown to the model in the prompt so theses about order, count or spacing can be followed | `02a8a4e` |
| 2026-12-05 | Gave agents **short-term and long-term memory**, borrowing LangGraph's concepts without the dependency. Short-term (enclave): the sealed strategy state is now a checkpoint with a lifetime trade counter, recent non-executed outcomes and the model's own notes. Long-term (browser): every decrypted receipt is archived in IndexedDB, and a deterministic digest (lifetime stats, top block reasons, lessons) is sealed back to the enclave. The agent page has a Memory card with Forget | — |
| 2026-12-07 | Made the account drawer report the **right account**. Its top panel was headed with the user's account id but rendered the agent's sealed snapshot — the *trading* account, less the 0.5 NEAR gas reserve — so it matched nothing in the user's wallet. On testnet it now shows the connected account's own on-chain holdings, read in one call alongside the trading account's; the agent's day change and drawdown moved into the trading-account section, where they belong. The agent also no longer reports a failed balance read as zero: `ft_balance_of` and `view_account` errors throw instead of resolving to 0, because a zeroed portfolio reaches `drawdownPct` as a 100% loss and pauses the strategy. One shared poll of the trading-account status replaces three. | — |

| 2026-12-07 | Funded the trading account with **tokens, not just NEAR**, and stopped reporting landed swaps as failures. The account card gained an asset dropdown (NEAR, USDC) that sends USDC as an `ft_transfer` signed by the user's wallet — which can attach the 1 yoctoNEAR the agent's own keys cannot — plus a NearBlocks link and a plain statement that the trading account is public, not shielded. Because Rhea's router finds no path to `usdc.itachicara.testnet`, the card also swaps NEAR for it directly against pool 1103 (`near_deposit` + `ft_transfer_call` in one transaction, 1% slippage), so a user with no testnet USDC can still fund. **Broadcast correctness:** `broadcast` only treated a NEAR `TIMEOUT_ERROR` as "may still be in flight", but a provider's own timeout (dRPC's "Request timeout on the free plan") arrives with no `cause.name`, so a swap that had already executed was reported as failed — and the model, told it failed, proposed it again and traded twice. `mayBeInFlight` now inverts the test: only a coded rejection from the node proves the transaction was never applied; anything else polls by hash and reports `pending`. The browser's RPC reads likewise fall back to a second endpoint and name the host, because a rate-limited public RPC answers 429 without CORS headers and the browser reports only "Failed to fetch". | — |

| 2026-12-07 | Made **Forget** clear both of an agent's memories. It cleared only the browser's long-term archive and the sealed digest; the enclave's short-term checkpoint — its executed-trade log, lifetime counter, blocked proposals and self-written notes — survived, so an agent kept insisting a finished sequence was done after the user had wiped its memory. Forget now nulls the strategy's `state` as an edit does, and a one-shot `state_cleared_at` barrier stops the tick already in flight from writing its stale checkpoint back. The `confirm()` was replaced by a modal naming each memory, what is lost from it, that trade-counting theses restart at zero, and that funds, strategy and levers are untouched. | — |

| 2026-12-07 | Made the **encrypted activity log readable**. It rendered the newest 100 receipts as one flat list, and because almost every evaluation holds, a single executed trade sat behind forty near-identical "Hold" rows. The log now filters by outcome — trades, holds, blocked, approvals, failed — with counts taken from the agent's whole history so they don't shift as you page; folds a run of three or more consecutive holds into one expandable row; and pages 25 entries at a time. A hold is not a heartbeat, so the card explains what the rows are: one evaluation each, one model call each, at the rate the **Evaluate every** lever sets. The Memory card pages its lessons and gained a "What this digest was built from" panel listing the receipts behind the digest. `FilterGroup`, `Pager` and `usePaged` landed in `ui.tsx` as shared primitives, and the agent marketplace's private filter chips were replaced by the shared one, so the app has one filter pattern instead of three. On testnet a receipt's `intentHash` now links to NearBlocks. | — |
| 2026-12-07 | **Cut inference cost, and let an idle agent stand down.** The NEAR AI dashboard showed a call about every 28 s, with no cached tokens, about $1.10/day: a dev override of 20 s, an unfunded dev agent, and an agent that had finished its thesis but kept holding. **Stand-down (decided in code, not by the model):** a `pauseAfterConsecutiveHolds` lever (default 15, 0 = never) pauses a strategy as `idle`, and an optional `maxLifetimeTrades` lever is a new `trade_limit` guardrail that pauses it as `complete`. Both levers are defaulted or optional, so already-sealed strategies still parse, and presets don't govern them. Each pause writes one receipt, and the agent page shows the reason next to Resume. **Backoff:** past 5 holds in a row, each further hold doubles the interval, up to 8×; a ≥1% price move drops back to the plain interval. **Free pre-check:** an agent settled into holding, with prices, balances and signals unchanged, skips the model with no receipt, but still runs it every 4 intervals. **Exits every tick:** stop-loss and take-profit now run ahead of the interval gate, so a long interval can't delay them. One that was refused waits for the schedule. **Capability boundary:** the model may set `suggestPause` (surfaced in the UI as a one-click Pause), and `parseDecision` now rejects any key outside the schema, so it can't express terminate or forget. **Prompt:** the context is ordered stable to volatile and sent as compact JSON, and `spendable_usdc` moved from limits to portfolio. **Caching probe:** NEAR AI does cache prompt prefixes (`z-ai/glm-5.3-flash`: 2,368 of 2,432 tokens cached on an identical call 5 s later), but the cache had expired 6 minutes later (0 cached). At a 15-minute interval a strategy never hits its own cache, so the gain from ordering comes from short intervals and from the system prompt, which every agent shares. | — |

| 2026-12-08 | **End-to-end encrypted the decision prompt** (NEAR AI E2EE v4), closing the one place plaintext strategy data still left the enclave. The prompt — thesis, balances, prices, positions and limits — went to NEAR AI over plain TLS, so the gateway could read all of it, and the only guarantee was a best-effort ECDSA signature fetched afterwards. The agent now encrypts the whole request body to a quote-bound model key taken from a TDX attestation report it verifies itself (X25519 → HKDF-SHA256 → XChaCha20-Poly1305, Padme-padded), leaving the gateway only routing metadata: model id, stream flag and two public keys. Built on `@nearai/inference-sdk` rather than hand-rolled: the v4 frame, six AAD constructions, Padme bucketing, Gateway TLS binding and DCAP verification are NEAR's to keep in step with their spec, and `packages/shared/src/envelope.ts` stays untouched. Because the SDK's chat surface is `Pick<OpenAI.Chat.Completions, "create">`, the request body, the `json_schema` response format and its 400-fallback are unchanged, so `prompt.ts` and `parseDecision` needed no edits. **Config:** `NEARAI_E2EE` defaults on, and `readConfig` refuses `0` in production without `ALLOW_DEV=1`, alongside `ATTESTATION=dev` and `MARKET=mock`; `NEARAI_TCB_UPTODATE=1` narrows the accepted Intel TCB set. **Receipts:** `LlmAttestation` gained `encrypted`, `modelPubKey`, `signatureKind`, `tcbStatus` and `responseVerified`, all defaulted so receipts sealed under the old schema still parse, and the activity log shows the attested key and whether the signed receipt verified. A verification failure marks the receipt; it never loses the tick. **Verified against the live API** (`z-ai/glm-5.3-flash`): 2 model reports, `UpToDate`, GPU evidence verified, receipt `provider_tee`; the SDK hardcodes `maxRetries: 0`, and since it has no client-level timeout the 60s bound moved onto each `create()` call, which was confirmed to honour it. **Known limits:** no request-level forward secrecy (a long-lived model key, so its compromise would expose captured ciphertext); no `cache_salt` yet; verification needs egress to `api.trustedservices.intel.com` and `nras.attestation.nvidia.com` | — |
| 2026-12-08 | **Rebranded to ShadeGPT.AI**: UI, docs, package and compose names, browser preference keys, the NEP-413 recipient (now `shadegpt`) and every message a wallet signs. Signatures made before the change no longer verify. Key-derivation labels, `@shade/*` packages and database names are unchanged, so trading accounts and stored data carry over | — |

## In progress

| Started | Item | Notes |
|---|---|---|
| 2026-12-04 | 🚧 **Earn** tab (`/earn`): private lending and borrowing, shown as a UI preview | Uses sample markets with a kinked utilization rate model. Nothing executes yet. Committed in `f1ae2cb`. |
| 2026-12-04 | 🚧 Testnet trading integration: a Rhea Finance adapter and a hand-written NEAR transaction builder/signer, so the enclave needs no chain SDK | Committed in `f57a7c7`; not yet validated on chain. |
| 2026-12-08 | 🚧 **In-app withdrawal: the agent sweeps the trading account back to its owner** — built, not yet validated on chain | The only way out used to be the user's recovery key driven by hand through near-cli-rs, which is not shippable. Now the wallet signs one NEP-413 request (`withdrawRequestMessage`, `WithdrawRequest`, `verifyWithdrawRequest` in `packages/shared/src/withdraw.ts`), the browser seals it under `aad.withdraw`, and the enclave sweeps the account. **The destination is inside the signature** — owner or nothing; there is no "withdraw to" field in the request, the API or the enclave — which is also why replay is not a theft vector, and why the *signed expiry* (30 min), not the enclave's RAM, is what stops a stale request firing later. The signing key must still be full access on the owner (`fullAccessKeysQuorum`), which is what proves the server-supplied owner id is really the user's. **Not a trade, so outside `guardrails.ts`**, on the same footing as `AddKey`: a limit here would be a limit on the user. **One step per tick, recomputed from chain:** unwrap wNEAR → `ft_transfer` USDC → native `Transfer` of the balance less a 0.05 NEAR floor that keeps the account alive, so the sweep is idempotent, resumable after a partial failure, and a no-op once finished. Unwrapping rather than transferring wNEAR means the owner only ever has to be registered on USDC, which the user pays for themselves (`planOwnerUsdcRegistration`). Adds a `Transfer` action (borsh variant 3) to the hand-rolled builder, `withdraw_requests` to the store, and a `Withdraw` section to the account drawer. Withdrawing does **not** pause strategies: they find a near-zero balance and hold. The agent's work query is deliberately *not* filtered to accounts with strategies, unlike recovery authorizations — someone withdrawing has often deleted theirs. |
| 2026-12-06 | ❌ Funded agent trading sub-account (`shade.<account>`) — **superseded the same day** | The agent signs as a sub-account the user creates and funds, holding a full-access key there and nowhere else, so the most it can ever move is what the user funded; the user keeps a full-access key too so they can withdraw without the agent. Rejected both a platform-held pooled deposit account (money-transmission risk) and per-contract FunctionCall keys on the user's own account (a FunctionCall key can't attach the deposits a swap needs, so it could never have worked). **The named form is unreachable from a browser:** Meteor blocked the create transaction with "Full access key request blocked" — deliberate policy, it never grants a website full access — and only the parent signing `CreateAccount` + `AddKey`/FullAccess can create a named sub-account. Replaced by the implicit account below; the custody reasoning, the derived key, the executor and the guardrail scoping all carry over. A NEAR sell was also merged into **one** transaction (`near_deposit` and `ft_transfer_call` both target `wrap.testnet`): split, the second reused the first's nonce, because `accessKeyNonce` reads at `finality: "final"` while `broadcast_tx_commit` returns a block or two earlier. |
| 2026-12-06 | 🚧 Fund-only trading account: enclave-derived **implicit** account — **built, not yet validated on chain** | The wallet signs only a `Transfer` and two `storage_deposit`s, plus one NEP-413 message; no `CreateAccount`, no `AddKey`. The account id is the 64-hex implicit account of the enclave's per-user trading key (`implicitAccountId`), so a transfer creates it with the agent's key and the server has no say in which account it is. **Recovery key:** the wallet signs a recovery authorization naming owner and trading account; the signing key is the key authorized. It is sealed to the enclave (`recovery_auths`, `aad.recovery`), and the agent adds exactly that key, signing `AddKey` as the account itself, only if every `NEAR_RPC_CHECK_URLS` endpoint agrees it is full access on the owner. An earlier draft that copied all of the owner's full-access keys (capped at 10) was rejected: it handed stale or shared keys control of the funds. **Activation window:** 0.05 NEAR first; the UI offers funding only once the key is verified on chain; until then `balances()` reads zero and the executor refuses to broadcast. **Also in this change:** the browser accepts the trading-key statement only with a passing attestation verdict (it previously trusted the server-relayed identity key); statement message `v2`; per-account `TxSigner` (lock and local nonce, shared by executor and activator); `send_tx` with `EXECUTED_OPTIMISTIC` and timeout polling instead of `broadcast_tx_commit`. |

## Next up: validate on chain and go to mainnet

So far the app has been exercised mostly on mocks. The next milestones are proving each component against the real blockchain and then bounding mainnet risk.

- ⬜ Run the full loop on NEAR testnet end to end: wallet sign-in → seal strategy → agent tick → Copilot approval → signed swap → receipt in the vault
- ⬜ Validate the implicit trading account on testnet:
  - Meteor signs a plain `Transfer` to a 64-hex id, `storage_deposit`, and `signMessage` returning a usable `publicKey`.
  - ✅ The agent's `AddKey` lands (2026-12-07): the recovery key is verified on the trading account.
  - ✅ A NEAR→USDC swap lands (2026-12-07): `$0.10` NEAR→USDC executed from the trading account, and the user's own wallet swapped 1 NEAR for 2.1 USDC against pool 1103.
  - In-app withdrawal: sign the request, then confirm over two or three agent runs that USDC and NEAR arrive and ~0.05 NEAR remains. Re-run against an already-swept account (expect a no-op) and once with the owner unregistered on USDC.
  - Withdrawal with the user's own recovery key via near-cli-rs: still the fallback for a lost or upgraded enclave, where there is no agent to ask.
  - Recovery after losing the enclave key.
  - Re-measure the 0.05 NEAR activation amount.
  - Recovery by importing the implicit account into a browser wallet is untested and probably unsupported: seed-phrase wallets derive their own implicit account.
- ⬜ Authenticate strategy ownership: the owner account id in a work row is server-supplied, and the sealed payload only binds it to itself, so the server can seal a strategy under any account id. The recovery authorization closes this for activation; trading needs a NEP-413 signature over the payload too.
- ⬜ Trust less in RPC: the key checks require agreeing reads from two endpoints, which a coordinated or shared upstream could still fake. Replace with state proofs or a light client.
- 🚧 Confirm guardrails hold on-chain: max trade size, Autopilot cap, reserve floor, slippage, quote freshness, allocation cap, drawdown, take-profit/stop-loss. Smoke test started 2026-12-08, tracked in `SMOKE-TEST-TESTNET.md`
- ⬜ Let the lever panel set small values: the Max single trade slider starts at $10, above the Conservative ceiling of $5, and the drawdown and slippage minimums are too high to test on a few dollars of testnet capital
- ⬜ Run the agent in a real TEE (Phala / dstack), add its measurement to the allowlist, and confirm browser attestation passes
- ⬜ Bound the mainnet blast radius of the `intents.near` signing key (no allowances or per-token limits exist today) before any mainnet execution with real funds, then do a small live swap behind `EXECUTION_ENABLED`
- ⬜ Vault contract as the end state: deploy a contract onto the same implicit account and give the agent a function-call key limited to named methods, so its authority is bounded by code rather than by the funded balance — the contract attaches the deposits a swap needs, so the agent never holds spending power. Needs a contract, tests and an audit. The implicit account is a real upgrade path, since its key holder can deploy to it later. Prior art: github.com/0xileri/SpactVault PR #23.
- ⬜ The `TxSigner` nonce lives in RAM: after a restart, the first transaction reads the chain nonce at `finality: "final"` again, which can trail a transaction sent just before the restart.
- ⬜ A withdrawal sweep reads `ft_balance_of`, so tokens refunded into Rhea's internal deposits are invisible to it and it can report "complete" with funds still inside the exchange. Same root cause as the item below; fix both together.
- ⬜ Count tokens stranded inside Rhea: a refunded `ft_transfer_call` leaves them in the exchange's internal deposits, invisible to `ft_balance_of`, so both `RefTestnetMarket.balances` and `readAccountHoldings` would understate the account. Either read `get_deposits` on `ref-finance-101.testnet` or have the agent sweep them back after a refund.
- ⬜ Decide whether the account drawer should list testnet tokens the agent cannot trade. Today it lists only `wrap.testnet` and `usdc.itachicara.testnet`, so a wallet holding e.g. bridged USDC (`3e2210e1…ea7eb`, 6 decimals) sees a total lower than its wallet shows.
- ⬜ Replace sample data in the **Agents** and **Earn** tabs with live data
- ⬜ Let the model perform a pause, not only suggest one, behind an `allowAgentPause` lever (phase 2 of the capability boundary). Never terminate, never forget.
- ⬜ Keep stop-loss and take-profit running on a strategy paused as `complete` (today they stop while it is paused), or refuse the trade limit while a position is open.
- ⬜ Tune `MATERIAL_MOVE_PCT` (1%) and the pre-check's forced-run multiple against real testnet holding patterns. A thesis that reacts to sub-1% moves is evaluated less often once it has settled into holding.
- ⬜ Give the browser's receipt archive a retention policy. The *server* already prunes (`pruneReceipts`, 7 days after the browser acknowledges a receipt), but the browser's IndexedDB archive has none — `app/lib/client/memory.ts` deletes only on Forget — so a long-running agent grows it without bound. At `EVAL_INTERVAL_OVERRIDE_SEC=20` that is ~4,300 receipts a day.
- ⬜ Decide whether to coalesce unchanged holds at the source. The loop writes a receipt for every hold even when no input moved; a "hold, unchanged since last evaluation" step in `agent/src/loop.ts` would cut the volume where it starts, but it trades away audit granularity, so it needs a decision before it is built. Related: the event-driven evaluations item below.

## Future features and improvements

**Agent memory**
- ⬜ Hybrid full-text + vector search over lessons and trade post-mortems, once lessons outgrow the digest's recency-based set
- 🚧 Event-driven evaluations: deterministic triggers (price move, volume spike, news) wake the model, instead of only a fixed interval. Started 2026-12-07: a quiet agent now skips the model unless prices move ≥1% or balances or signals change; volume and news triggers remain
- ⬜ An enclave-held monotonic counter so a replayed old digest or deleted checkpoint can't hide a rollback
- ⬜ An LLM-written reflection over the full history, alongside the deterministic digest
- ⬜ Export/import agent memory as an encrypted file, so clearing site data or switching devices doesn't lose history
- ⬜ Revisit LangGraph only if the agent becomes a multi-step graph that needs interrupts or resume

**Private inference**
- ⬜ Send a per-session `cache_salt` inside the encrypted body, so KV-cache timing can't be used to tell whether two requests shared a prefix
- ⬜ Self-host a PCCS collateral cache, so the enclave need not reach Intel on each attestation refresh (hourly today); `createTdxQuoteVerifier({ pccsUrl })` already takes it. Routing through `cloud.near.ai` is the quicker alternative, at the cost of putting the verified party in the verification path
- ⬜ Hand-roll E2EE v4 in `packages/shared` if we ever want zero third-party crypto in the decision path; the protocol is pinned by NEAR's spec, so this is only worth it to drop the dependency
- ⬜ Streaming E2EE (`encrypted_event` / `encrypted_end` frames, with the authenticated terminal frame enforced) if a decision ever needs to stream
- ⬜ Reconsider whether a receipt that fails to verify should force a HOLD; today it marks the receipt and the decision stands

**Earn (private lending)**
- ⬜ Seal positions to the enclave. Run the pool ledger, interest accrual and liquidation in the agent.
- ⬜ Cross-chain pools (ETH, SOL) for deeper liquidity
- ⬜ Loops (multiply)
- ⬜ Agent-run boosted yields that move capital between yield markets

**Agents**
- ⬜ Let users publish their own agents to the marketplace
- ⬜ Have auditor agents score live track records, replacing the placeholder stars
- ⬜ **Privacy-first training layers** (Medium priority): opt-in data sharing tiers for model training — users choose between sharing prompts only or prompts + traits + trade actions. Creates layers of data to show successful strategies and results for people learning to build agents, while keeping user funds and account ids private

**Vaults (pooled, curator-run; placeholder today)**
- ⬜ Pooled deposits: many accounts deposit into one vault and share returns pro rata
- ⬜ Curator strategies from trusted providers: RWA looping, stablecoin lending and more
- ⬜ Let agents deposit into and withdraw from vaults as one step of a trading or yield strategy
- ⬜ Connect vault deposits to on-chain balances

**Privacy and security**
- ⬜ **Auditing agent for marketplace safety**: an agentic auditor that validates agents submitted to the marketplace, keeping strategy data private while checking that levers, prompts, and guardrails are not malicious. Can be reused as a service for third-party projects
- ⬜ Confidential balances through NEAR Intents Confidential Mode
- ⬜ Full Intel DCAP signature-chain verification of attestation quotes
- ⬜ Make receipts readable across browsers and devices

**Agent running costs**
- ⬜ Meter inference per call and per strategy, and surface accrued cost next to capital at risk
- ⬜ Decide whether to charge it from the sub-account, with its own guardrail cap

**Known limits to fix**
- ⬜ Give each strategy its own balance instead of sharing the account's trading sub-account
- ⬜ Stop deposits from counting toward the daily drawdown baseline

**Deployment**
- ⬜ Production deploy of the app host, with TLS
- ⬜ Pin the agent image digest and deploy it on Phala Cloud / dstack
